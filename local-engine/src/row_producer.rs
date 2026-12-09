//! XML→row production port (Phase 4 spike): `parseManagedObjectBody`,
//! `createFillSink`, `createRowWriter`, export-time helpers, and the
//! `parseXmlStream` tag/body walker from `src/lib/fill.ts` / `xmlscan.ts`.
//! No MDB writing happens here — rows are emitted to a caller-provided sink.

use crate::fill_schema::{resolve_class, FillSchema, Resolved};
use crate::row_model::{CellValue, FillRow, IdCol, MetaCols, OrderedValues};
use std::collections::HashMap;
use std::io::{self, Read};
use std::sync::Arc;

/* -------------------------------------------------------------------------------------------- */
/* Small JS-semantics helpers                                                                     */
/* -------------------------------------------------------------------------------------------- */

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// JS `&lt; &gt; &quot; &apos; &amp;` global replaces in that order (&amp; last).
pub fn decode_text(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn is_space_byte(c: u8) -> bool {
    c == 32 || c == 9 || c == 10 || c == 13
}

/// Port of xmlscan `attrValue` over a string view.
pub fn attr_value_str(s: &str, name: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut from = 0usize;
    while from <= s.len() {
        let rel = s[from..].find(name)?;
        let idx = from + rel;
        let before = if idx == 0 { 32 } else { bytes[idx - 1] };
        if !is_space_byte(before) {
            from = idx + 1;
            continue;
        }
        let mut j = idx + name.len();
        while j < bytes.len() && is_space_byte(bytes[j]) {
            j += 1;
        }
        if bytes.get(j) != Some(&b'=') {
            from = idx + 1;
            continue;
        }
        j += 1;
        while j < bytes.len() && is_space_byte(bytes[j]) {
            j += 1;
        }
        let quote = *bytes.get(j)?;
        if quote != b'"' && quote != b'\'' {
            from = idx + 1;
            continue;
        }
        let value_start = j + 1;
        let end = s[value_start..].find(quote as char)? + value_start;
        return Some(decode_text(&s[value_start..end]));
    }
    None
}

/// `rangeAttr` from fill.ts: value of the `name` attribute inside [from, to).
fn range_attr(s: &str, from: usize, to: usize) -> Option<String> {
    let bytes = s.as_bytes();
    let mut i = from;
    while i + 4 <= to {
        match s[i..to].find("name") {
            Some(rel) => {
                let at = i + rel;
                if at == from || is_space_byte(bytes[at - 1]) {
                    let mut j = at + 4;
                    while j < to && is_space_byte(bytes[j]) {
                        j += 1;
                    }
                    if j < to && bytes[j] == b'=' {
                        j += 1;
                        while j < to && is_space_byte(bytes[j]) {
                            j += 1;
                        }
                        if j < to && (bytes[j] == b'"' || bytes[j] == b'\'') {
                            let quote = bytes[j] as char;
                            let value_start = j + 1;
                            if let Some(end_rel) = s[value_start..to].find(quote) {
                                let end = value_start + end_rel;
                                if end <= to {
                                    return Some(decode_text(&s[value_start..end]));
                                }
                            }
                        }
                    }
                }
                i = at + 4;
            }
            None => return None,
        }
    }
    None
}

fn find_from(s: &str, needle: &str, from: usize) -> Option<usize> {
    if from > s.len() {
        return None;
    }
    s[from..].find(needle).map(|rel| from + rel)
}

/* -------------------------------------------------------------------------------------------- */
/* Object body parsing (fill.ts parseManagedObjectBody / parseP / findListClose)                  */
/* -------------------------------------------------------------------------------------------- */

#[derive(Debug, Clone, Default)]
pub struct ObjectListData {
    pub items: Vec<Vec<(Option<String>, String)>>,
    pub scalars: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ObjectBody {
    /// Flat [name, value, name, value, …] pairs in document order.
    pub params: Vec<String>,
    /// (list name, data) in first-insertion order (JS Map semantics).
    pub lists: Vec<(String, ObjectListData)>,
}

impl ObjectBody {
    fn set_list(&mut self, name: String, data: ObjectListData) {
        if let Some(existing) = self.lists.iter_mut().find(|(n, _)| *n == name) {
            existing.1 = data;
        } else {
            self.lists.push((name, data));
        }
    }
}

/// Parses the `<p>` children inside [from, to) of a list item (stops at a nested list).
fn parse_p(block: &str, from: usize, to: usize, out: &mut Vec<(Option<String>, String)>) {
    let mut p = find_from(block, "<p", from);
    let mut l = find_from(block, "<list", from);
    while let Some(p_at) = p {
        if p_at >= to {
            return;
        }
        if let Some(l_at) = l {
            if l_at < p_at {
                return;
            }
        }
        let c = block.as_bytes().get(p_at + 2).copied();
        let gt: usize = if c == Some(b'>') {
            p_at + 2
        } else if c.is_some_and(is_space_byte) {
            match find_from(block, ">", p_at + 3) {
                Some(gt) if gt < to => gt,
                _ => return,
            }
        } else {
            p = find_from(block, "<p", p_at + 2);
            continue;
        };
        if gt >= to {
            return;
        }
        if block.as_bytes().get(gt.saturating_sub(1)) == Some(&b'/') {
            // self-closing <p .../>
            let next = gt + 1;
            p = find_from(block, "<p", next);
            if let Some(l_at) = l {
                if l_at < next {
                    l = find_from(block, "<list", next);
                }
            }
            continue;
        }
        let close = match find_from(block, "</p>", gt + 1) {
            Some(close) if close < to => close,
            _ => return,
        };
        let name = if gt == p_at + 2 {
            None
        } else {
            range_attr(block, p_at + 3, gt)
        };
        out.push((name, decode_text(&block[gt + 1..close]).trim().to_string()));
        let next = close + 4;
        p = find_from(block, "<p", next);
        if let Some(l_at) = l {
            if l_at < next {
                l = find_from(block, "<list", next);
            }
        }
    }
}

fn find_list_close(s: &str, start: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut i = start;
    loop {
        let open = find_from(s, "<list", i);
        let close = find_from(s, "</list>", i)?;
        if let Some(open_at) = open {
            if open_at < close {
                depth += 1;
                i = open_at + 5;
                continue;
            }
        }
        depth -= 1;
        if depth == 0 {
            return Some(close);
        }
        i = close + 7;
    }
}

/// Parses one managed-object body: flat `<p>` params + top-level `<list>` blocks.
pub fn parse_managed_object_body(body: &[u8]) -> ObjectBody {
    let s: String = String::from_utf8_lossy(body).into_owned();
    let mut result = ObjectBody::default();
    let mut p = find_from(&s, "<p ", 0);
    let mut l = find_from(&s, "<list ", 0);
    let mut i = 0usize;
    while p.is_some() || l.is_some() {
        let take_param = match (p, l) {
            (Some(p_at), Some(l_at)) => p_at < l_at,
            (Some(_), None) => true,
            _ => false,
        };
        if take_param {
            let p_at = p.expect("param branch");
            let Some(gt_rel) = find_from(&s, ">", p_at + 3) else { break };
            let gt = gt_rel;
            if s.as_bytes()[gt - 1] == b'/' {
                i = gt + 1;
                p = find_from(&s, "<p ", i);
                if let Some(l_at) = l {
                    if l_at < i {
                        l = find_from(&s, "<list ", i);
                    }
                }
                continue;
            }
            let Some(close) = find_from(&s, "</p>", gt + 1) else { break };
            if let Some(name) = range_attr(&s, p_at + 3, gt) {
                result.params.push(name);
                result.params.push(decode_text(&s[gt + 1..close]).trim().to_string());
            }
            i = close + 4;
            p = find_from(&s, "<p ", i);
            if let Some(l_at) = l {
                if l_at < i {
                    l = find_from(&s, "<list ", i);
                }
            }
        } else {
            let l_at = l.expect("list branch");
            let Some(gt) = find_from(&s, ">", l_at + 6) else { break };
            let name = range_attr(&s, l_at + 6, gt);
            let Some(close) = find_list_close(&s, gt + 1) else { break };
            let block = &s[gt + 1..close];
            let mut items: Vec<Vec<(Option<String>, String)>> = Vec::new();
            let mut j = 0usize;
            loop {
                let Some(it) = find_from(block, "<item>", j) else { break };
                let Some(end_rel) = find_from(block, "</item>", it + 6) else { break };
                let mut item: Vec<(Option<String>, String)> = Vec::new();
                parse_p(block, it + 6, end_rel, &mut item);
                items.push(item);
                j = end_rel + 7;
            }
            let scalars: Vec<String> = if items.is_empty() {
                let mut direct: Vec<(Option<String>, String)> = Vec::new();
                parse_p(block, 0, block.len(), &mut direct);
                direct.into_iter().map(|(_, v)| v).collect()
            } else {
                Vec::new()
            };
            if let Some(name) = name {
                result.set_list(name, ObjectListData { items, scalars });
            }
            i = close + 7;
            l = find_from(&s, "<list ", i);
            if let Some(p_at) = p {
                if p_at < i {
                    p = find_from(&s, "<p ", i);
                }
            }
        }
    }
    result
}

/* -------------------------------------------------------------------------------------------- */
/* Tag/body walker (xmlscan.ts parseXmlStream)                                                    */
/* -------------------------------------------------------------------------------------------- */

pub trait TagSink {
    fn on_tag(&mut self, tag: &[u8], self_close: bool) -> bool;
    fn on_body(&mut self, body: &[u8]);
}

const OPEN_TAG: &[u8] = b"<managedObject";
const CLOSE_TAG: &[u8] = b"</managedObject>";
const MAX_TAG_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const CHUNK: usize = 4 * 1024 * 1024;

fn find_subslice(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > haystack.len() || needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|rel| from + rel)
}

/// Streaming walker with chunk-boundary handling identical in structure to
/// `parseXmlStream` (phases 0–3). Bodies are assembled only when `on_tag`
/// returns true; oversized bodies (>64 MiB) are abandoned and the walker
/// resyncs (phase 2 skipping), exactly like the JS implementation.
pub fn parse_xml_stream<R: Read>(mut reader: R, sink: &mut dyn TagSink) -> io::Result<()> {
    let mut buf: Vec<u8> = Vec::with_capacity(CHUNK + 64 * 1024);
    let mut eof = false;
    let mut pos = 0usize;
    let mut tag_start = 0usize;
    let mut body_start = 0usize;
    let mut scan_from = 0usize;
    let mut phase = 0u8;
    let mut chunks: Vec<u8> = Vec::new();

    macro_rules! refill {
        ($keep_from:expr) => {{
            let keep_from: usize = $keep_from;
            if keep_from >= buf.len() {
                buf.clear();
            } else if keep_from > 0 {
                buf.drain(..keep_from);
            }
            if eof {
                false
            } else {
                let old = buf.len();
                buf.resize(old + CHUNK, 0);
                let mut n = 0usize;
                let mut hit_eof = false;
                while n < CHUNK {
                    match reader.read(&mut buf[old + n..]) {
                        Ok(0) => {
                            hit_eof = true;
                            break;
                        }
                        Ok(k) => n += k,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                if hit_eof {
                    eof = true;
                }
                buf.truncate(old + n);
                n > 0
            }
        }};
    }

    // Prime the buffer like the JS first chunk.
    if !refill!(0) && buf.is_empty() {
        return Ok(());
    }

    'outer: loop {
        match phase {
            0 => {
                match find_subslice(&buf, OPEN_TAG, pos) {
                    Some(q) => {
                        tag_start = q;
                        pos = q + OPEN_TAG.len();
                        phase = 1;
                    }
                    None => {
                        pos = pos.max(buf.len().saturating_sub(OPEN_TAG.len() - 1));
                        if !refill!(pos) {
                            break;
                        }
                        pos = 0;
                    }
                }
            }
            1 => {
                match find_subslice(&buf, b">", pos) {
                    Some(gt) => {
                        let self_close = gt > pos && buf[gt - 1] == b'/';
                        let tag_end = if self_close { gt - 1 } else { gt };
                        let want_body = {
                            let tag = &buf[pos..tag_end];
                            sink.on_tag(tag, self_close) && !self_close
                        };
                        pos = gt + 1;
                        if self_close {
                            phase = 0;
                        } else if want_body {
                            chunks.clear();
                            body_start = pos;
                            scan_from = pos;
                            phase = 3;
                        } else {
                            phase = 2;
                        }
                    }
                    None => {
                        if buf.len().saturating_sub(pos) > MAX_TAG_BYTES {
                            pos = tag_start + OPEN_TAG.len();
                            phase = 0;
                            continue;
                        }
                        if !refill!(tag_start) {
                            break;
                        }
                        pos -= tag_start;
                        tag_start = 0;
                    }
                }
            }
            2 => {
                match find_subslice(&buf, OPEN_TAG, pos) {
                    Some(q) => {
                        tag_start = q;
                        pos = q + OPEN_TAG.len();
                        phase = 1;
                    }
                    None => {
                        pos = pos.max(buf.len().saturating_sub(OPEN_TAG.len() - 1));
                        if !refill!(pos) {
                            break;
                        }
                        pos = 0;
                    }
                }
            }
            _ => {
                // Phase 3: assemble the body of a wanted object.
                match find_subslice(&buf, CLOSE_TAG, scan_from) {
                    Some(q) => {
                        if q > body_start {
                            chunks.extend_from_slice(&buf[body_start..q]);
                        }
                        sink.on_body(&chunks);
                        chunks.clear();
                        pos = q + CLOSE_TAG.len();
                        phase = 0;
                    }
                    None => {
                        let cut = body_start.max(buf.len().saturating_sub(CLOSE_TAG.len() - 1));
                        if cut > body_start {
                            chunks.extend_from_slice(&buf[body_start..cut]);
                        }
                        if chunks.len() > MAX_BODY_BYTES {
                            chunks.clear();
                            pos = cut;
                            phase = 2;
                            continue 'outer;
                        }
                        if !refill!(cut) {
                            if !buf.is_empty() {
                                let rest: Vec<u8> = buf.clone();
                                chunks.extend_from_slice(&rest);
                            }
                            if !chunks.is_empty() {
                                sink.on_body(&chunks);
                            }
                            break 'outer;
                        }
                        body_start = 0;
                        scan_from = 0;
                    }
                }
            }
        }
    }
    Ok(())
}

/* -------------------------------------------------------------------------------------------- */
/* Fill sink (fill.ts createFillSink)                                                             */
/* -------------------------------------------------------------------------------------------- */

#[derive(Debug, Default, Clone)]
pub struct FillStats {
    pub objects: u64,
    pub parent_rows: u64,
    pub child_rows: u64,
    pub skipped_class: HashMap<String, u64>,
    pub unknown_params: HashMap<String, u64>,
    pub unknown_lists: HashMap<String, u64>,
}

fn bump(map: &mut HashMap<String, u64>, key: String) {
    *map.entry(key).or_insert(0) += 1;
}

struct BuildCtx {
    cls: Option<Arc<crate::fill_schema::FillClass>>,
    values: Vec<String>,
    parent: OrderedValues,
    id_values: Option<HashMap<String, String>>,
    flat_rows: Option<Vec<FillRow>>,
}

#[derive(Clone, Copy)]
enum Dest {
    Parent,
    FlatRow(usize),
}

pub struct FillSink<'a> {
    schema: &'a FillSchema,
    pub stats: FillStats,
    current: Option<Resolved>,
    pending_self: Vec<Resolved>,
    ctx: BuildCtx,
    emit: Box<dyn FnMut(&[FillRow]) + 'a>,
}

impl<'a> FillSink<'a> {
    pub fn new(schema: &'a FillSchema, emit: Box<dyn FnMut(&[FillRow]) + 'a>) -> Self {
        FillSink {
            schema,
            stats: FillStats::default(),
            current: None,
            pending_self: Vec::new(),
            ctx: BuildCtx {
                cls: None,
                values: Vec::new(),
                parent: OrderedValues::new(),
                id_values: None,
                flat_rows: None,
            },
            emit,
        }
    }

    fn id_map(&mut self) -> &HashMap<String, String> {
        if self.ctx.id_values.is_none() {
            let cls = self.ctx.cls.clone().expect("ctx class set before id_map");
            let mut map = HashMap::new();
            for (i, id) in cls.ids.iter().enumerate() {
                map.insert(id.key.clone(), self.ctx.values[i].clone());
            }
            self.ctx.id_values = Some(map);
        }
        self.ctx.id_values.as_ref().expect("just built")
    }

    fn dest_for(
        &mut self,
        table: &Arc<crate::row_model::FillTable>,
        plan_ids: &[IdCol],
        meta: MetaCols,
    ) -> Dest {
        let parent_name = self.ctx.cls.as_ref().expect("ctx class").table.name.clone();
        if table.name == parent_name {
            return Dest::Parent;
        }
        let existing = self
            .ctx
            .flat_rows
            .as_ref()
            .and_then(|rows| rows.iter().position(|r| r.table.name == table.name));
        if let Some(at) = existing {
            return Dest::FlatRow(at);
        }
        let id_values = self.id_map().clone();
        let mut values = OrderedValues::new();
        for id in plan_ids {
            if let Some(v) = id_values.get(&id.key) {
                values.set(id.col, CellValue::Text(v.clone()));
            }
        }
        let rows = self.ctx.flat_rows.get_or_insert_with(Vec::new);
        rows.push(FillRow {
            table: table.clone(),
            values,
            meta,
        });
        self.stats.child_rows += 1;
        Dest::FlatRow(rows.len() - 1)
    }

    fn dest_set(&mut self, dest: Dest, col: usize, value: CellValue) {
        match dest {
            Dest::Parent => self.ctx.parent.set(col, value),
            Dest::FlatRow(at) => {
                if let Some(rows) = self.ctx.flat_rows.as_mut() {
                    if let Some(row) = rows.get_mut(at) {
                        row.values.set(col, value);
                    }
                }
            }
        }
    }

    fn child_row(
        &mut self,
        db_class: &str,
        list_name: &str,
        plan: &crate::fill_schema::ChildList,
        n: usize,
        items: &[(Option<String>, String)],
    ) -> OrderedValues {
        let id_values = self.id_map().clone();
        let mut row = OrderedValues::new();
        for id in &plan.ids {
            if let Some(v) = id_values.get(&id.key) {
                row.set(id.col, CellValue::Text(v.clone()));
            }
        }
        if let Some(list_id_col) = plan.list_id_col {
            row.set(list_id_col, CellValue::Int(n as i64 + 1));
        }
        for (pn, pv) in items {
            let col = match pn {
                Some(name) => plan.values.get(&lower(name)).copied(),
                None => plan.flat_value_col,
            };
            match col {
                Some(col) => row.set(col, CellValue::Text(pv.clone())),
                None => {
                    if let Some(name) = pn {
                        bump(
                            &mut self.stats.unknown_params,
                            format!("{db_class}.{list_name}.{name}"),
                        );
                    }
                }
            }
        }
        row
    }

    fn build(&mut self, resolved: &Resolved, parsed: &ObjectBody) {
        let cls = resolved.cls.clone();
        let mut parent = OrderedValues::new();
        for (i, id) in cls.ids.iter().enumerate() {
            parent.set(id.col, CellValue::Text(resolved.values[i].clone()));
        }
        self.ctx.cls = Some(cls.clone());
        self.ctx.values = resolved.values.clone();
        self.ctx.parent = parent;
        self.ctx.id_values = None;
        self.ctx.flat_rows = None;

        // Flat <p> parameters.
        for pi in (0..parsed.params.len()).step_by(2) {
            let name = parsed.params[pi].clone();
            let value = parsed.params[pi + 1].clone();
            let col = {
                let mut cache = cls.param_lookup.borrow_mut();
                if let Some(hit) = cache.get(&name).copied() {
                    hit
                } else {
                    let resolved_col = cls.cols.get(&lower(&name)).copied();
                    cache.insert(name.clone(), resolved_col);
                    resolved_col
                }
            };
            if let Some(col) = col {
                self.ctx.parent.set(col, CellValue::Text(value.clone()));
                continue;
            }
            let flat_plans = {
                let mut cache = cls.flat_param_lookup.borrow_mut();
                if let Some(hit) = cache.get(&name).cloned() {
                    hit
                } else {
                    let resolved_plans = self.schema.flat_params.get(&lower(&name)).cloned();
                    cache.insert(name.clone(), resolved_plans.clone());
                    resolved_plans
                }
            };
            let hit = flat_plans.and_then(|plans| {
                // JS: first plan whose dn regex matches and whose ids all resolve.
                let id_values = self.id_map().clone();
                plans
                    .into_iter()
                    .find(|p| p.re.is_match(&resolved.dn) && p.ids.iter().all(|id| id_values.contains_key(&id.key)))
            });
            match hit {
                Some(plan) => {
                    let dest = self.dest_for(&plan.table, &plan.ids, plan.meta);
                    self.dest_set(dest, plan.col, CellValue::Text(value.clone()));
                }
                None => bump(&mut self.stats.unknown_params, format!("{}.{}", cls.db_class, name)),
            }
        }

        // Empty rows for every same-distName block table of the parent class.
        for block in cls.blocks.clone() {
            if block.table.name == cls.table.name {
                continue;
            }
            let already = self
                .ctx
                .flat_rows
                .as_ref()
                .is_some_and(|rows| rows.iter().any(|r| r.table.name == block.table.name));
            if already {
                continue;
            }
            let id_values = self.id_map().clone();
            if block.ids.iter().all(|id| id_values.contains_key(&id.key)) {
                self.dest_for(&block.table, &block.ids, block.meta);
            }
        }

        self.stats.parent_rows += 1;
        let mut child_rows: Vec<FillRow> = Vec::new();

        for (name, data) in &parsed.lists {
            if let Some(child) = cls.lists.get(&lower(name)).cloned() {
                let items: Vec<Vec<(Option<String>, String)>> = if !data.items.is_empty() {
                    data.items.clone()
                } else {
                    data.scalars
                        .iter()
                        .map(|v| vec![(None, v.clone())])
                        .collect()
                };
                for (n, item) in items.iter().enumerate() {
                    let values = self.child_row(&cls.db_class, name, &child, n, item);
                    child_rows.push(FillRow {
                        table: child.table.clone(),
                        values,
                        meta: child.meta,
                    });
                    self.stats.child_rows += 1;
                }
                continue;
            }

            let flat_plan = self.schema.flat.get(&lower(name)).and_then(|plans| {
                let id_values = self.id_map().clone();
                plans
                    .iter()
                    .find(|p| p.re.is_match(&resolved.dn) && p.ids.iter().all(|id| id_values.contains_key(&id.key)))
                    .cloned()
            });
            if let Some(plan) = flat_plan {
                let dest = self.dest_for(&plan.table, &plan.ids, plan.meta);
                if !data.items.is_empty() {
                    for item in &data.items {
                        for (pn, pv) in item {
                            let Some(pn) = pn else { continue };
                            match plan.values.get(&lower(pn)) {
                                Some(col) => {
                                    let col = *col;
                                    self.dest_set(dest, col, CellValue::Text(pv.clone()));
                                }
                                None => bump(
                                    &mut self.stats.unknown_params,
                                    format!("{}.{}.{}", cls.db_class, name, pn),
                                ),
                            }
                        }
                    }
                } else {
                    for v in &data.scalars {
                        match plan.flat_value_col {
                            Some(col) => self.dest_set(dest, col, CellValue::Text(v.clone())),
                            None => bump(
                                &mut self.stats.unknown_params,
                                format!("{}.{}", cls.db_class, name),
                            ),
                        }
                    }
                }
                continue;
            }

            // Export/template name drift: adopt a scalar list when the class has exactly one.
            if data.items.is_empty() && cls.scalar_lists.len() == 1 {
                let fallback = cls.scalar_lists[0].clone();
                for (n, v) in data.scalars.iter().enumerate() {
                    let values = self.child_row(&cls.db_class, name, &fallback, n, &[(None, v.clone())]);
                    child_rows.push(FillRow {
                        table: fallback.table.clone(),
                        values,
                        meta: fallback.meta,
                    });
                    self.stats.child_rows += 1;
                }
                continue;
            }

            bump(&mut self.stats.unknown_lists, format!("{}.{}", cls.db_class, name));
        }

        let mut out: Vec<FillRow> = Vec::with_capacity(1 + child_rows.len());
        out.push(FillRow {
            table: cls.table.clone(),
            values: std::mem::take(&mut self.ctx.parent),
            meta: cls.meta,
        });
        out.extend(child_rows);
        if let Some(mut flat_rows) = self.ctx.flat_rows.take() {
            out.append(&mut flat_rows);
        }
        (self.emit)(&out);
    }

    fn flush_self(&mut self) {
        if self.pending_self.is_empty() {
            return;
        }
        let list = std::mem::take(&mut self.pending_self);
        let empty = ObjectBody::default();
        for resolved in &list {
            self.build(resolved, &empty);
        }
    }

    pub fn finish(&mut self) {
        self.flush_self();
    }
}

impl TagSink for FillSink<'_> {
    fn on_tag(&mut self, tag: &[u8], self_close: bool) -> bool {
        let text = String::from_utf8_lossy(tag).into_owned();
        let (Some(cls_name), Some(dn)) = (attr_value_str(&text, "class"), attr_value_str(&text, "distName")) else {
            return false;
        };
        self.stats.objects += 1;
        let resolved = resolve_class(self.schema, &cls_name, &dn);
        let Some(resolved) = resolved else {
            bump(&mut self.stats.skipped_class, cls_name);
            return false;
        };
        if self_close {
            self.pending_self.push(resolved);
            false
        } else {
            self.current = Some(resolved);
            true
        }
    }

    fn on_body(&mut self, body: &[u8]) {
        let current = self.current.take();
        if !self.pending_self.is_empty() {
            self.flush_self();
        }
        if let Some(resolved) = current {
            let parsed = parse_managed_object_body(body);
            self.build(&resolved, &parsed);
        }
    }
}

/* -------------------------------------------------------------------------------------------- */
/* Row writer (fill.ts createRowWriter)                                                           */
/* -------------------------------------------------------------------------------------------- */

pub enum TableIdMode {
    /// Single-stream: ids assigned from 1 in first-emission order.
    Counter,
    /// Parallel workers: deterministic sorted-name ids (fillWorker.ts).
    Fixed(HashMap<String, usize>),
}

pub struct RowWriter {
    export_ms: i64,
    mode: TableIdMode,
    counter: usize,
    table_meta: HashMap<String, (usize, i64)>, // table name -> (id, nms_index)
    declared: std::collections::HashSet<String>,
    chunk: String,
    pending: usize,
}

fn escape_value(value: &CellValue) -> String {
    let s = value.as_text();
    if s.is_empty() {
        return "!".to_string();
    }
    if s == "!" {
        return "\\!".to_string();
    }
    if !s.contains('\\') && !s.contains('\t') && !s.contains('\n') && !s.contains('\r') {
        return s;
    }
    s.replace('\\', "\\\\")
        .replace('\t', "\\t")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}

impl RowWriter {
    pub fn new(export_ms: i64, mode: TableIdMode) -> Self {
        RowWriter {
            export_ms,
            mode,
            counter: 0,
            table_meta: HashMap::new(),
            declared: std::collections::HashSet::new(),
            chunk: String::new(),
            pending: 0,
        }
    }

    fn flush_if_ready(&mut self, sink: &mut dyn FnMut(&str)) {
        if !self.chunk.is_empty() {
            let text = std::mem::take(&mut self.chunk);
            sink(&text);
        }
        self.pending = 0;
    }

    /// Encodes rows like JS `write`: an `H` declaration on first encounter per
    /// table, then sparse `R` lines (nms_id default first, values in insertion
    /// order with empty text omitted, then status/last_modified/
    /// last_actual_import meta pairs). Flushes like JS at ~4 MiB pending
    /// (chunk boundaries do not affect the concatenated output).
    pub fn write_rows(&mut self, rows: &[FillRow], sink: &mut dyn FnMut(&str)) {
        for row in rows {
            if !self.declared.contains(&row.table.name) {
                self.declared.insert(row.table.name.clone());
                let id = match &self.mode {
                    TableIdMode::Fixed(map) => map.get(&row.table.name).copied().unwrap_or(0),
                    TableIdMode::Counter => {
                        self.counter += 1;
                        self.counter
                    }
                };
                let nms_index = row.table.col_index("nms_id").map(|i| i as i64).unwrap_or(-1);
                self.table_meta.insert(row.table.name.clone(), (id, nms_index));
                let col_names: Vec<&str> = row.table.cols.iter().map(|c| c.name.as_str()).collect();
                self.chunk
                    .push_str(&format!("H\t{id}\t{}\t{}\n", row.table.name, col_names.join("\t")));
                self.pending += 64 + row.table.cols.len() * 12;
            }
            let (id, nms_index) = self.table_meta[&row.table.name];
            let mut line = format!("R\t{id}");
            let mut pair_count = 0usize;
            if nms_index >= 0 && !row.values.has(nms_index as usize) {
                line.push_str(&format!("\t{nms_index}:1"));
                pair_count += 1;
            }
            for (idx, value) in row.values.iter() {
                if value.is_empty_text() {
                    continue;
                }
                line.push_str(&format!("\t{idx}:{}", escape_value(value)));
                pair_count += 1;
            }
            if let Some(status) = row.meta.status {
                line.push_str(&format!("\t{status}:ACTUAL"));
                pair_count += 1;
            }
            if let Some(modified) = row.meta.modified {
                line.push_str(&format!("\t{modified}:{}", self.export_ms));
                pair_count += 1;
            }
            if let Some(imported) = row.meta.imported {
                line.push_str(&format!("\t{imported}:{}", self.export_ms));
                pair_count += 1;
            }
            line.push('\n');
            self.chunk.push_str(&line);
            self.pending += 12 + pair_count * 4;
            if self.pending >= 4 * 1024 * 1024 {
                self.flush_if_ready(sink);
            }
        }
    }

    pub fn finish(&mut self, sink: &mut dyn FnMut(&str)) {
        self.flush_if_ready(sink);
    }
}

/* -------------------------------------------------------------------------------------------- */
/* Export-time helpers (fill.ts exportTimeFromXml / wallClockMs)                                  */
/* -------------------------------------------------------------------------------------------- */

pub fn export_time_from_xml(head: &str) -> Option<String> {
    let log_at = head.find("<log")?;
    let after = &head[log_at..];
    let tag_end = after.find('>')?;
    let tag = &after[..tag_end];
    let marker = "dateTime=\"";
    let at = tag.find(marker)? + marker.len();
    let rest = &tag[at..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Days-from-civil epoch ms (UTC interpretation of wall-clock components),
/// mirroring `wallClockMs`: fractional seconds truncated/padded to ms.
pub fn wall_clock_ms(iso: &str) -> Option<i64> {
    // Format: YYYY-MM-DD[T ]HH:MM:SS(.frac)?
    let bytes = iso.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |range: std::ops::Range<usize>| -> Option<i64> { iso[range].parse::<i64>().ok() };
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') || bytes.get(10) != Some(&b'T') && bytes.get(10) != Some(&b' ') {
        return None;
    }
    if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let year = num(0..4)?;
    let month = num(5..7)? as u32;
    let day = num(8..10)? as u32;
    let hour = num(11..13)?;
    let minute = num(14..16)?;
    let second = num(17..19)?;
    let mut ms: i64 = 0;
    if bytes.get(19) == Some(&b'.') {
        let frac_start = 20;
        let mut end = frac_start;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == frac_start {
            return None;
        }
        let frac = &iso[frac_start..end];
        let padded: String = format!("{:0<3}", &frac[..frac.len().min(3)]).chars().take(3).collect();
        ms = padded.parse().ok()?;
    }
    let days = crate::value_conversion::days_from_civil(year, month, day);
    Some(days * 86_400_000 + ((hour * 3600 + minute * 60 + second) * 1000 + ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_parse_params_and_lists() {
        let body = concat!(
            r#"<p name="angle"> 10 </p><p name="empty"></p>"#,
            r#"<list name="tags"><p>alpha</p><p>beta</p></list>"#,
            r#"<list name="items"><item><p name="a">1</p><p name="b">2</p></item><item><p name="a">3</p></item></list>"#,
        );
        let parsed = parse_managed_object_body(body.as_bytes());
        assert_eq!(parsed.params, vec!["angle".to_string(), "10".to_string(), "empty".to_string(), "".to_string()]);
        assert_eq!(parsed.lists.len(), 2);
        assert_eq!(parsed.lists[0].0, "tags");
        assert_eq!(parsed.lists[0].1.scalars, vec!["alpha".to_string(), "beta".to_string()]);
        assert_eq!(parsed.lists[1].1.items.len(), 2);
        assert_eq!(parsed.lists[1].1.items[0][1], (Some("b".to_string()), "2".to_string()));
    }

    #[test]
    fn body_parse_self_closing_param_skipped() {
        let body = r#"<p name="x"/><p name="y">2</p>"#;
        let parsed = parse_managed_object_body(body.as_bytes());
        assert_eq!(parsed.params, vec!["y".to_string(), "2".to_string()]);
    }

    #[test]
    fn export_time_helpers() {
        assert_eq!(
            export_time_from_xml(r#"<header><log dateTime="2025-06-01T12:00:00">x</log></header>"#).as_deref(),
            Some("2025-06-01T12:00:00")
        );
        assert_eq!(wall_clock_ms("2025-01-01T00:00:00"), Some(1735689600000));
        assert_eq!(wall_clock_ms("2025-01-01 00:00:00.5"), Some(1735689600500));
        assert!(wall_clock_ms("garbage").is_none());
    }
}
