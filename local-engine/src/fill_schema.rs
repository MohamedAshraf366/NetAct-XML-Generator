//! Fill schema discovery port (`buildFillSchema` + `resolveClass` in
//! `src/lib/fill.ts`), reading the template through jetdb instead of
//! `mdb-reader`. Phase 4 spike: the production JS schema builder remains the
//! reference; this module is only exercised by the parity harness/tests.

use crate::row_model::{meta_of, FillCol, FillTable, IdCol, MetaCols};
use jetdb::{read_catalog, read_table_def, read_table_rows, CatalogEntry, ObjectType, PageReader, Value as JetValue};
use regex::Regex;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const META: [&str; 5] = [
    "template_name",
    "template_set",
    "status",
    "last_modified",
    "last_actual_import",
];

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// `String(s).split(",").map(trim)` — keeps empty entries (JS semantics).
pub fn split_params(s: &str) -> Vec<String> {
    s.split(',').map(|x| x.trim().to_string()).collect()
}

/// `String(s).split(",").map(trim).filter(Boolean)`.
pub fn split_list(s: &str) -> Vec<String> {
    split_params(s).into_iter().filter(|x| !x.is_empty()).collect()
}

/// XML item params omit the mapping prefix (`pCA_csiReportPeriodicity` <- `csiReportPeriodicity`).
pub fn suffix_keys(target: &str) -> Vec<String> {
    let mut keys = vec![lower(target)];
    for (i, b) in target.bytes().enumerate() {
        if b == b'_' {
            keys.push(lower(&target[i + 1..]));
        }
    }
    keys
}

/* -------------------------------------------------------------------------------------------- */
/* DN format compilation (fill.ts compileDnFormat / compileDnCapture)                            */
/* -------------------------------------------------------------------------------------------- */

fn placeholder_at(bytes: &[u8], start: usize) -> Option<(usize /* width */, u8 /* kind */, usize /* next index */)> {
    if bytes.get(start) != Some(&b'%') {
        return None;
    }
    let mut j = start + 1;
    let digits_start = j;
    while j < bytes.len() && bytes[j].is_ascii_digit() {
        j += 1;
    }
    let kind = *bytes.get(j)?;
    if !matches!(kind, b'd' | b's' | b'i') {
        return None;
    }
    let width: usize = if j > digits_start {
        std::str::from_utf8(&bytes[digits_start..j]).ok()?.parse().ok()?
    } else {
        0
    };
    Some((width, kind, j + 1))
}

/// `PLMN-PLMN/MRBTS-%d/LNBTS-%d` -> anchored case-insensitive match regex.
pub fn compile_dn_format(format: &str) -> Result<Regex, String> {
    let bytes = format.as_bytes();
    let mut pat = String::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some((_, _, next)) = placeholder_at(bytes, i) {
            pat.push_str("[^/]+");
            i = next;
            continue;
        }
        let ch = format[i..].chars().next().expect("char boundary");
        pat.push_str(&regex::escape(&ch.to_string()));
        i += ch.len_utf8();
    }
    Regex::new(&format!("(?i)^{pat}$")).map_err(|e| format!("invalid DN format '{format}': {e}"))
}

/// Same format, but every placeholder becomes a capture group.
/// JS emits `(\d{width}+)` for `%<width>d` (stacked quantifier = one or more
/// repetitions of exactly `width` digits); we emit the equivalent
/// `(\d{width}(?:\d{width})*)`, which the Rust regex engine accepts and which
/// captures identically, including adjacent `%5d%d` splits.
pub fn compile_dn_capture(format: &str) -> Result<(Regex, usize), String> {
    let bytes = format.as_bytes();
    let mut pat = String::new();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some((width, kind, next)) = placeholder_at(bytes, i) {
            if kind == b's' {
                pat.push_str("([^/]+)");
            } else if width > 0 {
                pat.push_str(&format!(r"(\d{{{width}}}(?:\d{{{width}}})*)"));
            } else {
                pat.push_str(r"(\d+)");
            }
            count += 1;
            i = next;
            continue;
        }
        let ch = format[i..].chars().next().expect("char boundary");
        pat.push_str(&regex::escape(&ch.to_string()));
        i += ch.len_utf8();
    }
    let re = Regex::new(&format!("(?i)^{pat}$")).map_err(|e| format!("invalid DN format '{format}': {e}"))?;
    Ok((re, count))
}

/** distName shape without instance ids — one class resolution per shape. */
pub fn dn_shape(dn: &str) -> String {
    dn.split('/')
        .map(|segment| match segment.find('-') {
            Some(dash) => &segment[..dash],
            None => segment,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/* -------------------------------------------------------------------------------------------- */
/* Schema structures (mirroring FillSchema and friends in fill.ts)                               */
/* -------------------------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct ClassRule {
    pub db_class: String,
    pub re: Regex,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ChildList {
    pub table: Arc<FillTable>,
    pub ids: Vec<IdCol>,
    pub list_id_col: Option<usize>,
    pub values: HashMap<String, usize>,
    pub flat_value_col: Option<usize>,
    pub meta: MetaCols,
}

#[derive(Debug, Clone)]
pub struct FlatList {
    pub table: Arc<FillTable>,
    pub re: Regex,
    pub ids: Vec<IdCol>,
    pub values: HashMap<String, usize>,
    pub flat_value_col: Option<usize>,
    pub meta: MetaCols,
}

#[derive(Debug, Clone)]
pub struct FlatParam {
    pub table: Arc<FillTable>,
    pub re: Regex,
    pub ids: Vec<IdCol>,
    pub col: usize,
    pub meta: MetaCols,
}

#[derive(Debug, Clone)]
pub struct BlockTable {
    pub table: Arc<FillTable>,
    pub ids: Vec<IdCol>,
    pub meta: MetaCols,
}

pub struct FillClass {
    pub db_class: String,
    pub table: Arc<FillTable>,
    pub ids: Vec<IdCol>,
    pub id_re: Regex,
    pub id_offset: usize,
    /// lower-case XML parameter -> table column index (meta columns excluded).
    pub cols: HashMap<String, usize>,
    /// Runtime caches (JS `paramLookup` / `flatParamLookup`).
    pub param_lookup: RefCell<HashMap<String, Option<usize>>>,
    pub flat_param_lookup: RefCell<HashMap<String, Option<Vec<Arc<FlatParam>>>>>,
    pub lists: HashMap<String, ChildList>,
    pub scalar_lists: Vec<ChildList>,
    pub blocks: Vec<BlockTable>,
    pub meta: MetaCols,
}

pub struct SimpleEntry {
    pub cls: Option<Arc<FillClass>>,
    pub re: Regex,
}

pub struct FillSchema {
    pub table_names: HashSet<String>,
    pub rules: HashMap<String, Vec<ClassRule>>,
    pub classes: HashMap<String, Option<Arc<FillClass>>>,
    pub flat: HashMap<String, Vec<FlatList>>,
    pub flat_params: HashMap<String, Vec<Arc<FlatParam>>>,
    pub cache: RefCell<HashMap<String, Option<Arc<FillClass>>>>,
    pub simple: HashMap<String, SimpleEntry>,
    pub stats: (usize, usize), // (classes, lists)
}

#[derive(Clone)]
pub struct Resolved {
    pub cls: Arc<FillClass>,
    pub dn: String,
    pub values: Vec<String>,
}

/* -------------------------------------------------------------------------------------------- */
/* JS value semantics over jetdb Values                                                           */
/* -------------------------------------------------------------------------------------------- */

type RowMap = HashMap<String, JetValue>;

fn js_truthy(v: &JetValue) -> bool {
    match v {
        JetValue::Null => false,
        JetValue::Bool(b) => *b,
        JetValue::Text(s) => !s.is_empty(),
        JetValue::Byte(n) => *n != 0,
        JetValue::Int(n) => *n != 0,
        JetValue::Long(n) => *n != 0,
        JetValue::BigInt(n) => *n != 0,
        JetValue::Float(f) => *f != 0.0 && !f.is_nan(),
        JetValue::Double(f) => *f != 0.0 && !f.is_nan(),
        JetValue::Money(s) | JetValue::Numeric(s) => !s.is_empty() && s != "0" && s != "0.0",
        JetValue::Timestamp(f) => *f != 0.0,
        _ => true,
    }
}

/// JS `Number::toString` approximation (see module docs in the spike report):
/// integral values below 1e15 print as integers; outside [1e-6, 1e21) JS uses
/// exponential notation, which we reproduce; in between both engines emit the
/// same shortest round-trip decimal digits.
fn js_number_to_string(f: f64) -> String {
    if f == 0.0 {
        return "0".to_string();
    }
    if f.is_nan() {
        return "NaN".to_string();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
    }
    let abs = f.abs();
    if abs >= 1e21 || abs < 1e-6 {
        let text = format!("{f:e}"); // e.g. "1.5e21", "-2e-7"
        if let Some((mantissa, exp)) = text.split_once('e') {
            let exp_val: i64 = exp.parse().unwrap_or(0);
            let exp_text = if exp_val >= 0 { format!("+{exp_val}") } else { exp_val.to_string() };
            return format!("{mantissa}E{exp_text}").replace('E', "e");
        }
        return text;
    }
    format!("{f}")
}

/// JS `String(value)` over mdb-reader values (null -> "null").
fn js_string(v: &JetValue) -> String {
    match v {
        JetValue::Null => "null".to_string(),
        JetValue::Text(s) => s.clone(),
        JetValue::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        JetValue::Byte(n) => n.to_string(),
        JetValue::Int(n) => n.to_string(),
        JetValue::Long(n) => n.to_string(),
        JetValue::BigInt(n) => n.to_string(),
        JetValue::Float(f) => js_number_to_string(*f as f64),
        JetValue::Double(f) => js_number_to_string(*f),
        JetValue::Money(s) | JetValue::Numeric(s) => s.clone(),
        JetValue::Timestamp(f) => js_number_to_string(*f),
        JetValue::Guid(s) => s.clone(),
        JetValue::DateTimeExtended(s) => s.clone(),
        JetValue::Binary(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        _ => format!("{v:?}"),
    }
}

/// JS `Number(value)`.
fn js_number(v: &JetValue) -> f64 {
    match v {
        JetValue::Null => 0.0,
        JetValue::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        JetValue::Byte(n) => *n as f64,
        JetValue::Int(n) => *n as f64,
        JetValue::Long(n) => *n as f64,
        JetValue::BigInt(n) => *n as f64,
        JetValue::Float(f) => *f as f64,
        JetValue::Double(f) => *f,
        JetValue::Timestamp(f) => *f,
        JetValue::Text(s) | JetValue::Money(s) | JetValue::Numeric(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                match t {
                    "Infinity" | "+Infinity" => f64::INFINITY,
                    "-Infinity" => f64::NEG_INFINITY,
                    _ => t.parse::<f64>().unwrap_or(f64::NAN),
                }
            }
        }
        JetValue::DateTimeExtended(_) | JetValue::Guid(_) | JetValue::Binary(_) => f64::NAN,
        _ => f64::NAN,
    }
}

fn field<'v>(row: &'v RowMap, name: &str) -> Option<&'v JetValue> {
    row.get(&lower(name))
}
fn field_string(row: &RowMap, name: &str) -> String {
    match field(row, name) {
        Some(v) => js_string(v),
        None => "undefined".to_string(), // JS String(undefined) for an absent key
    }
}

/* -------------------------------------------------------------------------------------------- */
/* Schema builder (jetdb-backed)                                                                  */
/* -------------------------------------------------------------------------------------------- */

struct SchemaBuilder<'a> {
    reader: &'a mut PageReader,
    catalog: Vec<CatalogEntry>,
    table_names: HashSet<String>,
    cache: HashMap<String, Option<Arc<FillTable>>>,
}

impl<'a> SchemaBuilder<'a> {
    fn entry(&self, name: &str) -> Option<&CatalogEntry> {
        self.catalog
            .iter()
            .find(|e| e.object_type == ObjectType::Table && lower(&e.name) == lower(name))
    }

    fn table(&mut self, name: &str) -> Option<Arc<FillTable>> {
        if let Some(hit) = self.cache.get(name) {
            return hit.clone();
        }
        let result = if !self.table_names.contains(name) {
            None
        } else {
            let entry = self.entry(name)?.clone();
            let def = read_table_def(self.reader, &entry.name, entry.table_page).ok()?;
            let mut sorted: Vec<_> = def.columns.iter().collect();
            sorted.sort_by_key(|c| (c.display_index, c.col_num));
            let cols: Vec<FillCol> = sorted
                .iter()
                .map(|c| FillCol {
                    name: c.name.clone(),
                    type_name: format!("{}", c.col_type),
                    type_byte: c.col_type.to_byte(),
                    size_bytes: c.col_size,
                    shown_size: def.shown_size(c),
                })
                .collect();
            let mut index: HashMap<String, usize> = HashMap::new();
            for (i, col) in cols.iter().enumerate() {
                index.insert(lower(&col.name), i); // JS Map: later duplicates overwrite
            }
            Some(Arc::new(FillTable {
                name: entry.name.clone(),
                cols,
                index,
            }))
        };
        self.cache.insert(name.to_string(), result.clone());
        result
    }

    fn rows(&mut self, table_name: &str) -> Result<Vec<RowMap>, String> {
        let entry = self
            .entry(table_name)
            .ok_or_else(|| format!("table {table_name} not found"))?
            .clone();
        let def = read_table_def(self.reader, &entry.name, entry.table_page)
            .map_err(|e| format!("cannot read definition of {table_name}: {e}"))?;
        let result = read_table_rows(self.reader, &def)
            .map_err(|e| format!("cannot read rows of {table_name}: {e}"))?;
        Ok(result
            .rows
            .iter()
            .map(|values| {
                let mut map: RowMap = HashMap::new();
                for (i, col) in def.columns.iter().enumerate() {
                    if let Some(v) = values.get(i) {
                        map.insert(lower(&col.name), v.clone());
                    }
                }
                map
            })
            .collect())
    }
}

/// Builds the fill schema from a template MDB copy (read-only; jetdb).
pub fn build_fill_schema(mdb_path: &str) -> Result<FillSchema, String> {
    let mut reader = PageReader::open(mdb_path).map_err(|e| format!("cannot open template {mdb_path}: {e}"))?;
    let catalog = read_catalog(&mut reader).map_err(|e| format!("cannot read catalog of {mdb_path}: {e}"))?;
    let table_names: HashSet<String> = catalog
        .iter()
        .filter(|e| e.object_type == ObjectType::Table && !e.is_system())
        .map(|e| e.name.clone())
        .collect();

    let mut builder = SchemaBuilder {
        reader: &mut reader,
        catalog: catalog.clone(),
        table_names: table_names.clone(),
        cache: HashMap::new(),
    };

    let filters_raw = builder.rows("IMPORT_CLASS_FILTER")?;
    let mut filters: Vec<RowMap> = filters_raw
        .into_iter()
        .filter(|r| {
            field(r, "raml2_dn_format").is_some_and(js_truthy)
                && field(r, "class").is_some_and(js_truthy)
                && field(r, "raml2_dn_parameters").is_some_and(js_truthy)
        })
        .collect();
    // OSS first (stable sort, like JS Array.prototype.sort).
    filters.sort_by_key(|r| field_string(r, "class_filter_name") != "OSS");

    let mut filter_order: Vec<String> = Vec::new();
    let mut filter_by_class: HashMap<String, RowMap> = HashMap::new();
    for r in &filters {
        let class = field_string(r, "class");
        if !filter_by_class.contains_key(&class) {
            filter_order.push(class.clone());
            filter_by_class.insert(class, r.clone());
        }
    }

    // OSS format groups (block tables share their parent's exact OSS dn format).
    let mut oss_format: HashMap<String, String> = HashMap::new();
    let mut by_format: HashMap<String, Vec<String>> = HashMap::new();
    for r in &filters {
        if field_string(r, "class_filter_name") != "OSS" || !field(r, "raml2_dn_format").is_some_and(js_truthy) {
            continue;
        }
        let class = field_string(r, "class");
        if oss_format.contains_key(&class) {
            continue;
        }
        let format = lower(&field_string(r, "raml2_dn_format"));
        by_format.entry(format.clone()).or_default().push(class.clone());
        oss_format.insert(class, format);
    }

    // XML class -> candidate rules (indexed by every trailing db-class suffix).
    let mut rules: HashMap<String, Vec<ClassRule>> = HashMap::new();
    let mut oss_rules: HashMap<String, ClassRule> = HashMap::new();
    let mut rule_by_class: HashMap<String, ClassRule> = HashMap::new();
    for r in &filters {
        let db_class = field_string(r, "class");
        let rule = ClassRule {
            db_class: db_class.clone(),
            re: compile_dn_format(&field_string(r, "raml2_dn_format"))?,
            ids: split_list(&field_string(r, "raml2_dn_parameters")),
        };
        oss_rules.entry(db_class.clone()).or_insert_with(|| rule.clone());
        rule_by_class.entry(db_class.clone()).or_insert_with(|| rule.clone());
        let parts: Vec<&str> = db_class.split('_').collect();
        for i in (0..parts.len()).rev() {
            let key = lower(&parts[i..].join("_"));
            let list = rules.entry(key).or_default();
            if !list.iter().any(|existing| existing.db_class == db_class) {
                list.push(rule.clone());
            }
        }
    }

    let list_rows_all = builder.rows("IMPORT_LIST_MAPPING")?;
    let list_rows: Vec<RowMap> = list_rows_all
        .into_iter()
        .filter(|r| field_string(r, "list_mapping_name") == "OSS")
        .collect();
    let mut lists_by_class: HashMap<String, Vec<RowMap>> = HashMap::new();
    for r in &list_rows {
        lists_by_class.entry(field_string(r, "class")).or_default().push(r.clone());
    }

    let mut classes: HashMap<String, Option<Arc<FillClass>>> = HashMap::new();
    let mut list_count = 0usize;

    for db_class in &filter_order {
        let filter = filter_by_class.get(db_class).expect("ordered key exists");
        let Some(t) = builder.table(&format!("A_{db_class}")) else {
            classes.insert(db_class.clone(), None);
            continue;
        };
        let (id_re, capture_count) = compile_dn_capture(&field_string(filter, "raml2_dn_format"))?;
        let mut id_names = split_params(&field_string(filter, "raml2_dn_parameters"));
        let mut id_offset = 0usize;
        if id_names.first().is_some_and(|first| first.is_empty()) {
            id_names.remove(0);
            id_offset = capture_count.saturating_sub(id_names.len());
        }
        if capture_count != id_names.len() + id_offset {
            id_names = split_list(&field_string(filter, "raml2_dn_parameters"));
            id_offset = 0;
        }
        let ids: Vec<IdCol> = id_names
            .iter()
            .filter_map(|k| t.col_index(&lower(k)).map(|col| IdCol { col, key: lower(k) }))
            .collect();
        if ids.len() != id_names.len() {
            classes.insert(db_class.clone(), None);
            continue;
        }

        let mut cols: HashMap<String, usize> = HashMap::new();
        for (i, col) in t.cols.iter().enumerate() {
            if !META.contains(&lower(&col.name).as_str()) {
                cols.insert(lower(&col.name), i);
            }
        }

        let mut lists: HashMap<String, ChildList> = HashMap::new();
        let mut scalar_lists: Vec<ChildList> = Vec::new();
        for r in lists_by_class.get(db_class).cloned().unwrap_or_default() {
            if js_number(field(&r, "mapping_type").unwrap_or(&JetValue::Null)) != 1.0
                || !field(&r, "child_class").is_some_and(js_truthy)
            {
                continue;
            }
            let name = field_string(&r, "list");
            let child_class = field_string(&r, "child_class");
            let Some(child) = builder.table(&format!("A_{child_class}")) else {
                continue;
            };
            let mut key_cols: HashSet<String> = ids.iter().map(|i| lower(&t.cols[i.col].name)).collect();
            let list_id = child.col_index("listid");
            if list_id.is_some() {
                key_cols.insert("listid".to_string());
            }
            let mut values: HashMap<String, usize> = HashMap::new();
            for (i, col) in child.cols.iter().enumerate() {
                let lc = lower(&col.name);
                if key_cols.contains(&lc) || META.contains(&lc.as_str()) {
                    continue;
                }
                values.insert(lc, i);
            }
            let flat_value_col = if values.len() == 1 {
                values.values().next().copied()
            } else {
                values.get(&lower(&name)).copied()
            };
            let child_ids: Option<Vec<IdCol>> = ids
                .iter()
                .map(|i| {
                    child
                        .col_index(&lower(&t.cols[i.col].name))
                        .map(|col| IdCol { col, key: i.key.clone() })
                })
                .collect();
            let Some(child_ids) = child_ids else { continue };
            let plan = ChildList {
                table: child.clone(),
                ids: child_ids,
                list_id_col: list_id,
                values,
                flat_value_col,
                meta: meta_of(&child),
            };
            // JS: lists.set(name, plan) overwrites; scalarLists push on flatValueCol.
            let is_scalar = plan.flat_value_col.is_some();
            if is_scalar {
                scalar_lists.push(plan.clone());
            }
            lists.insert(lower(&name), plan);
            list_count += 1;
        }

        let mut blocks: Vec<BlockTable> = Vec::new();
        if let Some(format) = oss_format.get(db_class) {
            for block_class in by_format.get(format).cloned().unwrap_or_default() {
                if block_class == *db_class {
                    continue;
                }
                let (Some(bt), Some(brule)) = (builder.table(&format!("A_{block_class}")), rule_by_class.get(&block_class)) else {
                    continue;
                };
                let block_ids: Vec<IdCol> = brule
                    .ids
                    .iter()
                    .filter_map(|k| bt.col_index(&lower(k)).map(|col| IdCol { col, key: lower(k) }))
                    .collect();
                if block_ids.len() != brule.ids.len() {
                    continue;
                }
                blocks.push(BlockTable {
                    meta: meta_of(&bt),
                    table: bt,
                    ids: block_ids,
                });
            }
        }

        classes.insert(
            db_class.clone(),
            Some(Arc::new(FillClass {
                db_class: db_class.clone(),
                table: t.clone(),
                ids,
                id_re,
                id_offset,
                cols,
                param_lookup: RefCell::new(HashMap::new()),
                flat_param_lookup: RefCell::new(HashMap::new()),
                lists,
                scalar_lists,
                blocks,
                meta: meta_of(&t),
            })),
        );
    }

    // mapping_type=2 flattened lists (matched by distName shape).
    let mut flat: HashMap<String, Vec<FlatList>> = HashMap::new();
    for r in &list_rows {
        if js_number(field(r, "mapping_type").unwrap_or(&JetValue::Null)) != 2.0
            || !field(r, "parameter_prefix_list").is_some_and(js_truthy)
        {
            continue;
        }
        let db_class = field_string(r, "class");
        let (Some(rule), Some(dest)) = (oss_rules.get(&db_class), builder.table(&format!("A_{db_class}"))) else {
            continue;
        };
        let ids: Vec<IdCol> = rule
            .ids
            .iter()
            .filter_map(|k| dest.col_index(&lower(k)).map(|col| IdCol { col, key: lower(k) }))
            .collect();
        if ids.len() != rule.ids.len() {
            continue;
        }
        let mut values: HashMap<String, usize> = HashMap::new();
        for target in split_list(&field_string(r, "parameter_prefix_list")) {
            let Some(col) = dest.col_index(&lower(&target)) else { continue };
            for key in suffix_keys(&target) {
                values.entry(key).or_insert(col);
            }
        }
        if values.is_empty() {
            continue;
        }
        let name = field_string(r, "list");
        let dest_cols: HashSet<usize> = values.values().copied().collect();
        let flat_value_col = if dest_cols.len() == 1 {
            dest_cols.iter().next().copied()
        } else {
            values.get(&lower(&name)).copied()
        };
        flat.entry(lower(&name)).or_default().push(FlatList {
            table: dest.clone(),
            re: rule.re.clone(),
            ids,
            values,
            flat_value_col,
            meta: meta_of(&dest),
        });
        list_count += 1;
    }

    // IMPORT_PARAMETER_FILTER (OSS): parent params stored in same-distName blocks.
    let pf_rows_all = builder.rows("IMPORT_PARAMETER_FILTER")?;
    let mut pf_keys: Vec<String> = Vec::new();
    let mut pf_by_class: HashMap<String, Vec<RowMap>> = HashMap::new();
    for r in pf_rows_all {
        if !field(&r, "parameter").is_some_and(js_truthy)
            || !field(&r, "class").is_some_and(js_truthy)
            || field_string(&r, "parameter_filter_name") != "OSS"
        {
            continue;
        }
        let class = field_string(&r, "class");
        if !pf_by_class.contains_key(&class) {
            pf_keys.push(class.clone());
        }
        pf_by_class.entry(class).or_default().push(r);
    }
    let mut flat_params: HashMap<String, Vec<Arc<FlatParam>>> = HashMap::new();
    for db_class in &pf_keys {
        let (Some(rule), Some(dest)) = (rule_by_class.get(db_class), builder.table(&format!("A_{db_class}"))) else {
            continue;
        };
        let ids: Vec<IdCol> = rule
            .ids
            .iter()
            .filter_map(|k| dest.col_index(&lower(k)).map(|col| IdCol { col, key: lower(k) }))
            .collect();
        if ids.len() != rule.ids.len() {
            continue;
        }
        let meta = meta_of(&dest);
        for r in &pf_by_class[db_class] {
            let Some(col) = dest.col_index(&lower(&field_string(r, "parameter"))) else {
                continue;
            };
            let xml_name = lower(&match field(r, "external_name") {
                Some(v) if !matches!(v, JetValue::Null) => js_string(v),
                _ => field_string(r, "parameter"),
            });
            flat_params.entry(xml_name).or_default().push(Arc::new(FlatParam {
                table: dest.clone(),
                re: rule.re.clone(),
                ids: ids.clone(),
                col,
                meta,
            }));
        }
    }

    let mut simple: HashMap<String, SimpleEntry> = HashMap::new();
    for (key, list) in &rules {
        if let Some(first) = list.first() {
            if list.iter().all(|rule| rule.db_class == first.db_class) {
                simple.insert(
                    key.clone(),
                    SimpleEntry {
                        cls: classes.get(&first.db_class).cloned().unwrap_or(None),
                        re: first.re.clone(),
                    },
                );
            }
        }
    }

    Ok(FillSchema {
        table_names,
        rules,
        classes,
        flat,
        flat_params,
        cache: RefCell::new(HashMap::new()),
        simple,
        stats: (filter_order.len(), list_count),
    })
}

/* -------------------------------------------------------------------------------------------- */
/* Class resolution (fill.ts resolveClass / idsFor / idsForExact)                                 */
/* -------------------------------------------------------------------------------------------- */

fn captured_values(cls: &FillClass, dn: &str) -> Option<Vec<String>> {
    let caps = cls.id_re.captures(dn)?;
    let values: Vec<String> = caps
        .iter()
        .skip(1 + cls.id_offset)
        .map(|group| group.map(|m| m.as_str().to_string()).unwrap_or_default())
        .collect();
    if values.len() == cls.ids.len() {
        Some(values)
    } else {
        None
    }
}

fn ids_for(cls: &Arc<FillClass>, dn: &str, values: Vec<String>) -> Resolved {
    Resolved {
        cls: cls.clone(),
        dn: dn.to_string(),
        values,
    }
}

fn resolve_with(cls: &Arc<FillClass>, dn: &str, exact_only: bool) -> Option<Resolved> {
    if let Some(values) = captured_values(cls, dn) {
        return Some(ids_for(cls, dn, values));
    }
    if exact_only {
        return None;
    }
    // Fallback for formats whose DN has a PLMN prefix that is not part of the format.
    let segs: Vec<&str> = dn.split('/').collect();
    let off = if segs.first().is_some_and(|first| first.starts_with("PLMN-")) { 1 } else { 0 };
    if segs.len().saturating_sub(off) != cls.ids.len() {
        return None;
    }
    let values: Vec<String> = (0..cls.ids.len())
        .map(|i| {
            let seg = segs[off + i];
            match seg.find('-') {
                Some(dash) => seg[dash + 1..].to_string(),
                None => seg.to_string(),
            }
        })
        .collect();
    Some(ids_for(cls, dn, values))
}

/// Resolve a managed object (class + distName) to its table and id values.
pub fn resolve_class(schema: &FillSchema, xml_class: &str, dn: &str) -> Option<Resolved> {
    if let Some(simple) = schema.simple.get(&lower(xml_class)) {
        let cls = simple.cls.as_ref()?;
        if !simple.re.is_match(dn) {
            return None;
        }
        return resolve_with(cls, dn, true).or_else(|| resolve_with(cls, dn, false));
    }

    let key = format!("{xml_class}\n{}", dn_shape(dn));
    if let Some(hit) = schema.cache.borrow().get(&key).cloned() {
        return hit.and_then(|cls| resolve_with(&cls, dn, false));
    }

    let mut chosen: Option<Arc<FillClass>> = None;
    let mut fallback: Option<Arc<FillClass>> = None;
    if let Some(candidates) = schema.rules.get(&lower(xml_class)) {
        for rule in candidates {
            if !rule.re.is_match(dn) {
                continue;
            }
            let Some(Some(cls)) = schema.classes.get(&rule.db_class) else {
                continue;
            };
            if dn.starts_with("PLMN-PLMN/") {
                chosen = Some(cls.clone());
            } else {
                fallback = Some(cls.clone());
            }
            if chosen.is_some() {
                break;
            }
        }
    }
    let cls = chosen.or(fallback);
    schema.cache.borrow_mut().insert(key, cls.clone());
    cls.and_then(|cls| resolve_with(&cls, dn, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dn_format_matching() {
        let re = compile_dn_format("PLMN-PLMN/MRBTS-%d/LNBTS-%d/LNCEL-%d").unwrap();
        assert!(re.is_match("PLMN-PLMN/MRBTS-1/LNBTS-22/LNCEL-333"));
        assert!(re.is_match("plmn-plmn/mrbts-1/lnbts-2/lncel-3"), "case-insensitive like JS /i");
        assert!(!re.is_match("PLMN-PLMN/MRBTS-1/LNBTS-2"));
        assert!(!re.is_match("PLMN-PLMN/MRBTS-1/LNBTS-2/LNCEL-3/EXTRA"));
    }

    #[test]
    fn dn_capture_width_semantics() {
        let (re, count) = compile_dn_capture("MRBTS-%d/ADCE-%5d%d").unwrap();
        assert_eq!(count, 3);
        let caps = re.captures("MRBTS-9/ADCE-1234567").expect("7-digit ADCE splits 5+2");
        assert_eq!(caps.get(1).unwrap().as_str(), "9");
        assert_eq!(caps.get(2).unwrap().as_str(), "12345");
        assert_eq!(caps.get(3).unwrap().as_str(), "67");
        let caps10 = re.captures("MRBTS-9/ADCE-1234567890").expect("10-digit ADCE splits 5+5");
        assert_eq!(caps10.get(2).unwrap().as_str(), "12345");
        assert_eq!(caps10.get(3).unwrap().as_str(), "67890");
        // 7 digits followed by a literal cannot match \d{5}+ (multiples of 5 only).
        let (re2, _) = compile_dn_capture("X-%5dY").unwrap();
        assert!(re2.is_match("X-1234567890Y"));
        assert!(!re2.is_match("X-1234567Y"));
    }

    #[test]
    fn split_helpers_match_js() {
        assert_eq!(split_params(",a, b ,"), vec!["".to_string(), "a".to_string(), "b".to_string(), "".to_string()]);
        assert_eq!(split_params(""), vec!["".to_string()]);
        assert_eq!(split_list("a, ,b,"), vec!["a".to_string(), "b".to_string()]);
        let keys = suffix_keys("pCA_csiReportPeriodicity");
        assert_eq!(keys[0], "pca_csireportperiodicity");
        assert!(keys.contains(&"csireportperiodicity".to_string()), "suffix after first underscore: {keys:?}");
        assert_eq!(dn_shape("PLMN-PLMN/MRBTS-12/LNBTS-3/LNCEL-44"), "PLMN/MRBTS/LNBTS/LNCEL");
        assert_eq!(dn_shape(""), "");
    }
}
