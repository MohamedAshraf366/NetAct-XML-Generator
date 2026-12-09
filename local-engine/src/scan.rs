//! Streaming RAML XML scan.
//!
//! This is a faithful port of the proven POC scanner in `poc/rust-scan`, which
//! itself replicates `src/lib/xmlscan.ts` byte-for-byte at the semantic level:
//! one pass, `<managedObject>` tags read up to the first `>`, self-closing
//! handling, duplicate distNames merged (last parameter wins), selected
//! parameter scan with an all-parameter fallback, entity decoding in the
//! reference order (&amp; last), and the same 64 KiB tag / 64 MiB body limits.
//!
//! Two engine additions on top of the POC: an explicit capture-all mode
//! (`wanted: None`) and cooperative cancellation + byte progress, which the
//! job manager needs.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use memchr::{memchr, memmem};

const OPEN: &[u8] = b"<managedObject";
const CLOSE: &[u8] = b"</managedObject>";
const DIST: &[u8] = b"distName=\"";
const P_PARAM: &[u8] = b"<p name=\"";
const MAX_TAG: usize = 64 * 1024;
const MAX_BODY: usize = 64 * 1024 * 1024;
const CHUNK: usize = 8 * 1024 * 1024;

#[derive(Debug, Default)]
pub struct DbObject {
    pub cls: String,
    pub version: String,
    pub p: HashMap<String, String>,
}

/// Which distNames to keep (`None` = capture every managed object) and,
/// optionally, which parameter names to keep (`None` = keep every parameter).
#[derive(Debug, Clone, Default)]
pub struct ScanPolicy {
    pub wanted: Option<HashSet<String>>,
    pub params: Option<HashSet<String>>,
}

impl ScanPolicy {
    pub fn wanted(wanted: HashSet<String>, params: Option<HashSet<String>>) -> Self {
        ScanPolicy {
            wanted: Some(wanted),
            params,
        }
    }
    pub fn capture_all(params: Option<HashSet<String>>) -> Self {
        ScanPolicy {
            wanted: None,
            params,
        }
    }
}

pub struct ScanOutcome {
    pub scanned: u64,
    pub objects: HashMap<String, DbObject>,
}

struct ChunkReader<R: Read> {
    r: R,
    buf: Vec<u8>,
    eof: bool,
    total: u64,
    cancel: Option<Arc<AtomicBool>>,
    progress: Option<Arc<dyn Fn(u64) + Send + Sync>>,
}

impl<R: Read> ChunkReader<R> {
    fn new(
        r: R,
        cancel: Option<Arc<AtomicBool>>,
        progress: Option<Arc<dyn Fn(u64) + Send + Sync>>,
    ) -> Self {
        Self {
            r,
            buf: Vec::with_capacity(CHUNK + 64 * 1024),
            eof: false,
            total: 0,
            cancel,
            progress,
        }
    }

    fn cancelled_error() -> io::Error {
        io::Error::new(io::ErrorKind::Interrupted, "cancelled")
    }

    /// Drop `keep_from` consumed bytes, then append up to CHUNK more. Returns false at EOF.
    fn fill(&mut self, keep_from: usize) -> io::Result<bool> {
        if let Some(flag) = &self.cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(Self::cancelled_error());
            }
        }
        let keep = keep_from.min(self.buf.len());
        if keep > 0 {
            self.buf.drain(..keep);
        }
        if self.eof {
            return Ok(false);
        }
        let old = self.buf.len();
        self.buf.resize(old + CHUNK, 0);
        let mut n = 0usize;
        while n < CHUNK {
            match self.r.read(&mut self.buf[old + n..]) {
                Ok(0) => {
                    self.eof = true;
                    break;
                }
                Ok(k) => n += k,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                    if self.cancel.as_ref().is_some_and(|f| f.load(Ordering::Relaxed)) {
                        return Err(Self::cancelled_error());
                    }
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        self.buf.truncate(old + n);
        self.total += n as u64;
        if let Some(progress) = &self.progress {
            progress(self.total);
        }
        Ok(n > 0)
    }
}

#[inline]
fn is_space(c: u8) -> bool {
    c == 32 || c == 9 || c == 10 || c == 13
}

/// XML-unescape in the same order as src/lib/xmlscan.ts (global replaces, &amp; last).
fn decode(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Byte-level port of attrValue() from xmlscan.ts (latin1 view == bytes).
fn attr_value(s: &[u8], name: &[u8]) -> Option<String> {
    let mut from = 0usize;
    while from <= s.len() {
        let rel = memmem::find(&s[from..], name)?;
        let idx = from + rel;
        let before = if idx == 0 { 32 } else { s[idx - 1] };
        if !is_space(before) {
            from = idx + 1;
            continue;
        }
        let mut j = idx + name.len();
        let mut c = s.get(j).copied().unwrap_or(0);
        while is_space(c) {
            j += 1;
            c = s.get(j).copied().unwrap_or(0);
        }
        if c != b'=' {
            from = idx + 1;
            continue;
        }
        j += 1;
        c = s.get(j).copied().unwrap_or(0);
        while is_space(c) {
            j += 1;
            c = s.get(j).copied().unwrap_or(0);
        }
        if c != b'"' && c != b'\'' {
            from = idx + 1;
            continue;
        }
        let quote = c;
        let value_start = j + 1;
        if let Some(end_rel) = memchr(quote, &s[value_start..]) {
            let raw = &s[value_start..value_start + end_rel];
            let text = String::from_utf8_lossy(raw);
            return Some(decode(&text));
        }
        from = idx + 1;
    }
    None
}

fn cls_for_dn(dn: &str) -> &'static str {
    if dn.ends_with("/LNCEL_FDD-0") {
        "NOKLTE:LNCEL_FDD"
    } else if dn.ends_with("/LNCEL_TDD-0") {
        "NOKLTE:LNCEL_TDD"
    } else if dn.contains("/LNREL-") {
        "NOKLTE:LNREL"
    } else if dn.contains("/NRCELL-") {
        "com.nokia.srbts.nrbts:NRCELL"
    } else {
        "NOKLTE:LNCEL"
    }
}

fn fnv1a(bytes: &[u8]) -> u32 {
    let mut h = 0x811c9dc5u32;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// Returns the distName of a kept object when its body should be read.
fn on_tag(
    tag: &[u8],
    policy: &ScanPolicy,
    hashes: Option<&HashSet<u32>>,
    objs: &mut HashMap<String, DbObject>,
) -> Option<String> {
    let di = memmem::find(tag, DIST)?;
    let vs = di + DIST.len();
    let ve = vs + memchr(b'"', &tag[vs..])?;
    if let (Some(wanted), Some(hashes)) = (&policy.wanted, hashes) {
        if !hashes.contains(&fnv1a(&tag[vs..ve])) {
            return None;
        }
        let dn = String::from_utf8_lossy(&tag[vs..ve]).into_owned();
        if !wanted.contains(&dn) {
            return None;
        }
        return insert_object(tag, dn, objs);
    }
    let dn = String::from_utf8_lossy(&tag[vs..ve]).into_owned();
    insert_object(tag, dn, objs)
}

fn insert_object(tag: &[u8], dn: String, objs: &mut HashMap<String, DbObject>) -> Option<String> {
    let version = attr_value(tag, b"version");
    let entry = objs.entry(dn.clone()).or_insert_with(|| DbObject {
        cls: cls_for_dn(&dn).to_string(),
        version: String::new(),
        p: HashMap::new(),
    });
    if let Some(v) = version {
        if !v.is_empty() {
            entry.version = v;
        }
    }
    Some(dn)
}

/// Decode (only when the value actually contains an entity) and trim into one owned String.
fn decode_trim_owned(value: &[u8]) -> String {
    match std::str::from_utf8(value) {
        Ok(s) => {
            if s.contains('&') {
                decode(s).trim().to_string()
            } else {
                s.trim().to_string()
            }
        }
        Err(_) => {
            let c = String::from_utf8_lossy(value);
            decode(&c).trim().to_string()
        }
    }
}

/// One pass over the body for `<p name="NAME">value</p>` where NAME is wanted.
fn scan_params_selected(body: &[u8], obj: &mut DbObject, wanted: &HashSet<String>) {
    let n = body.len();
    let mut i = 0usize;
    while i < n {
        let Some(lt) = memchr(b'<', &body[i..]) else {
            break;
        };
        let start = i + lt;
        if start + P_PARAM.len() <= n && &body[start..start + P_PARAM.len()] == P_PARAM {
            let name_start = start + P_PARAM.len();
            if let Some(q) = memchr(b'"', &body[name_start..]) {
                let name_end = name_start + q;
                if body.get(name_end + 1) == Some(&b'>') {
                    if let Ok(name) = std::str::from_utf8(&body[name_start..name_end]) {
                        if wanted.contains(name) {
                            let val_start = name_end + 2;
                            if let Some(c) = memchr(b'<', &body[val_start..]) {
                                let val_end = val_start + c;
                                if body.len() - val_end >= 4 && &body[val_end..val_end + 4] == b"</p>" {
                                    obj.p.insert(name.to_string(), decode_trim_owned(&body[val_start..val_end]));
                                    i = val_end + 4;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
        }
        i = start + 1;
    }
}

/// Fallback path (no wanted-parameter set): keeps every `<p name="...">`.
fn scan_params_all(body: &[u8], obj: &mut DbObject) {
    let mut i = 0usize;
    while i < body.len() {
        let Some(rel) = memmem::find(&body[i..], b"<p") else {
            break;
        };
        let p = i + rel;
        if body.get(p + 2).copied().map(is_space) != Some(true) {
            i = p + 2;
            continue;
        }
        let Some(gt_rel) = memchr(b'>', &body[p + 3..]) else {
            break;
        };
        let gt = p + 3 + gt_rel;
        if body[gt - 1] == b'/' {
            i = gt + 1;
            continue;
        }
        let name = attr_value(&body[p + 3..gt], b"name");
        let Some(close_rel) = memmem::find(&body[gt + 1..], b"</p>") else {
            break;
        };
        let close = gt + 1 + close_rel;
        if let Some(name) = name {
            let text = String::from_utf8_lossy(&body[gt + 1..close]);
            let value = decode(&text).trim().to_string();
            obj.p.insert(name, value);
        }
        i = close + 4;
    }
}

fn scan_body(body: &[u8], policy: &ScanPolicy, objs: &mut HashMap<String, DbObject>, dn: &str) {
    if let Some(obj) = objs.get_mut(dn) {
        match &policy.params {
            Some(set) => scan_params_selected(body, obj, set),
            None => scan_params_all(body, obj),
        }
    }
}

pub fn scan_reader<R: Read>(
    reader: R,
    policy: &ScanPolicy,
    cancel: Option<Arc<AtomicBool>>,
    progress: Option<Arc<dyn Fn(u64) + Send + Sync>>,
) -> io::Result<ScanOutcome> {
    let hashes: Option<HashSet<u32>> = policy.wanted.as_ref().map(|wanted| wanted.iter().map(|d| fnv1a(d.as_bytes())).collect());

    let mut cr = ChunkReader::new(reader, cancel, progress);
    let mut objs: HashMap<String, DbObject> = HashMap::new();
    let mut scanned = 0u64;
    let mut pos = 0usize;

    'outer: loop {
        // Phase 0: find the next <managedObject marker.
        let tag_start;
        loop {
            if pos >= cr.buf.len() {
                if !cr.fill(pos)? {
                    break 'outer;
                }
                pos = 0;
                continue;
            }
            match memmem::find(&cr.buf[pos..], OPEN) {
                Some(i) => {
                    tag_start = pos + i;
                    break;
                }
                None => {
                    let keep = pos.max(cr.buf.len().saturating_sub(OPEN.len() - 1));
                    if !cr.fill(keep)? {
                        break 'outer;
                    }
                    pos = 0;
                }
            }
        }
        pos = tag_start + OPEN.len();

        // Phase 1: read the tag up to '>'.
        let gt;
        loop {
            if pos >= cr.buf.len() {
                let keep = tag_start;
                if !cr.fill(keep)? {
                    break 'outer;
                }
                pos -= keep;
                continue;
            }
            match memchr(b'>', &cr.buf[pos..]) {
                Some(i) => {
                    gt = pos + i;
                    break;
                }
                None => {
                    if cr.buf.len().saturating_sub(pos) > MAX_TAG {
                        pos = tag_start + OPEN.len();
                        continue 'outer;
                    }
                    let keep = tag_start;
                    if !cr.fill(keep)? {
                        break 'outer;
                    }
                    pos -= keep;
                }
            }
        }

        let self_close = gt > pos && cr.buf[gt - 1] == b'/';
        let tag_end = if self_close { gt - 1 } else { gt };
        scanned += 1;
        let current = on_tag(&cr.buf[pos..tag_end], policy, hashes.as_ref(), &mut objs);
        pos = gt + 1;
        if self_close {
            continue;
        }
        let Some(dn) = current else { continue };

        // Phase 3: assemble this object's body and scan its <p> children.
        let mut body: Vec<u8> = Vec::new();
        let mut body_start = pos;
        let mut scan_from = pos;
        let mut skip = false;
        loop {
            if scan_from <= cr.buf.len() {
                if let Some(i) = memmem::find(&cr.buf[scan_from..], CLOSE) {
                    let q = scan_from + i;
                    if !skip && q > body_start {
                        body.extend_from_slice(&cr.buf[body_start..q]);
                    }
                    if !skip {
                        scan_body(&body, policy, &mut objs, &dn);
                    }
                    pos = q + CLOSE.len();
                    break;
                }
            }
            let cut = body_start.max(cr.buf.len().saturating_sub(CLOSE.len() - 1));
            if !skip && cut > body_start {
                body.extend_from_slice(&cr.buf[body_start..cut]);
            }
            if body.len() > MAX_BODY {
                skip = true;
                body = Vec::new();
            }
            let had = cr.fill(cut)?;
            if !had {
                if !skip && !cr.buf.is_empty() {
                    body.extend_from_slice(&cr.buf);
                }
                if !skip && !body.is_empty() {
                    scan_body(&body, policy, &mut objs, &dn);
                }
                break 'outer;
            }
            body_start = 0;
            scan_from = 0;
        }
    }
    Ok(ScanOutcome { scanned, objects: objs })
}

fn json_escape(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Canonical result JSON: `{"scanned":N,"objects":[{"dn","cls","version","p"}...]}`
/// with objects sorted by distName and parameter keys sorted - identical in
/// shape to the POC/JavaScript canonical form used for parity comparisons.
pub fn write_canonical_json<W: Write>(out: &mut W, objs: &HashMap<String, DbObject>, scanned: u64) -> io::Result<()> {
    let mut entries: Vec<(&String, &DbObject)> = objs.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let mut w = io::BufWriter::new(out);
    w.write_all(format!("{{\"scanned\":{scanned},\"objects\":[").as_bytes())?;
    let mut buf = String::new();
    for (i, (dn, obj)) in entries.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        buf.clear();
        buf.push_str("{\"dn\":");
        json_escape(&mut buf, dn);
        buf.push_str(",\"cls\":");
        json_escape(&mut buf, &obj.cls);
        buf.push_str(",\"version\":");
        json_escape(&mut buf, &obj.version);
        buf.push_str(",\"p\":{");
        let mut keys: Vec<&String> = obj.p.keys().collect();
        keys.sort();
        for (k, key) in keys.iter().enumerate() {
            if k > 0 {
                buf.push(',');
            }
            json_escape(&mut buf, key);
            buf.push(':');
            json_escape(&mut buf, &obj.p[*key]);
        }
        buf.push_str("}}");
        w.write_all(buf.as_bytes())?;
    }
    w.write_all(b"]}")?;
    w.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scan_str(input: &str, policy: &ScanPolicy) -> ScanOutcome {
        scan_reader(Cursor::new(input.as_bytes().to_vec()), policy, None, None).expect("scan must succeed")
    }

    #[test]
    fn selected_params_duplicate_merge_and_entities() {
        let xml = concat!(
            r#"<?xml version="1.0"?><raml><cmData>"#,
            r#"<managedObject class="NOKLTE:LNCEL" version="v1" distName="PLMN-PLMN/MRBTS-9/LNBTS-9/LNCEL-1">"#,
            r#"<p name="angle"> 10 </p><p name="pMax">20</p><p name="ignored">x</p></managedObject>"#,
            r#"<managedObject class="NOKLTE:LNCEL" version="v3" distName="PLMN-PLMN/MRBTS-9/LNBTS-9/LNCEL-1">"#,
            r#"<p name="angle">99</p><p name="pMax">a&amp;b</p></managedObject>"#,
            r#"</cmData></raml>"#,
        );
        let policy = ScanPolicy::wanted(
            HashSet::from(["PLMN-PLMN/MRBTS-9/LNBTS-9/LNCEL-1".to_string()]),
            Some(HashSet::from(["angle".to_string(), "pMax".to_string()])),
        );
        let out = scan_str(xml, &policy);
        assert_eq!(out.scanned, 2);
        let obj = out.objects.get("PLMN-PLMN/MRBTS-9/LNBTS-9/LNCEL-1").expect("object kept");
        assert_eq!(obj.version, "v3");
        assert_eq!(obj.p.get("angle").map(String::as_str), Some("99"));
        assert_eq!(obj.p.get("pMax").map(String::as_str), Some("a&b"));
        assert!(!obj.p.contains_key("ignored"), "unwanted parameter must be filtered");
        assert_eq!(obj.cls, "NOKLTE:LNCEL");
    }

    #[test]
    fn all_params_fallback_and_self_closing() {
        let xml = concat!(
            r#"<managedObject version="v1" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-2">"#,
            r#"<p name="angle">1</p><p name="pMax">2</p></managedObject>"#,
            r#"<managedObject version="v9" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-3"/>"#,
        );
        let policy = ScanPolicy::capture_all(None);
        let out = scan_str(xml, &policy);
        assert_eq!(out.scanned, 2);
        let first = out.objects.get("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-2").expect("first kept");
        assert_eq!(first.p.len(), 2, "all-parameter fallback keeps every <p>");
        let second = out.objects.get("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-3").expect("self-closing registered");
        assert_eq!(second.version, "v9");
        assert!(second.p.is_empty());
    }

    #[test]
    fn cls_derivation_matches_reference_rules() {
        let xml = concat!(
            r#"<managedObject distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNCEL_FDD-0"><p name="x">1</p></managedObject>"#,
            r#"<managedObject distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNCEL_TDD-0"><p name="x">1</p></managedObject>"#,
            r#"<managedObject distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNREL-7"><p name="x">1</p></managedObject>"#,
            r#"<managedObject distName="PLMN-PLMN/MRBTS-1/NRBTS-1/NRCELL-1"><p name="x">1</p></managedObject>"#,
        );
        let out = scan_str(xml, &ScanPolicy::capture_all(None));
        let cls = |dn: &str| out.objects.get(dn).expect("kept").cls.as_str();
        assert_eq!(cls("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNCEL_FDD-0"), "NOKLTE:LNCEL_FDD");
        assert_eq!(cls("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNCEL_TDD-0"), "NOKLTE:LNCEL_TDD");
        assert_eq!(cls("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1/LNREL-7"), "NOKLTE:LNREL");
        assert_eq!(cls("PLMN-PLMN/MRBTS-1/NRBTS-1/NRCELL-1"), "com.nokia.srbts.nrbts:NRCELL");
    }

    #[test]
    fn entity_decode_order_amp_last() {
        // "&amp;lt;" must become "&lt;" (literal), not "<": &amp; is decoded last.
        assert_eq!(decode("a&amp;lt;b"), "a&lt;b");
        assert_eq!(decode("x&lt;y&gt;&quot;z&apos;"), "x<y>\"z'");
        assert_eq!(decode("plain"), "plain");
    }

    #[test]
    fn truncated_object_body_is_kept() {
        let xml = r#"<managedObject version="v1" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-5"><p name="angle">42</p>"#;
        let out = scan_str(xml, &ScanPolicy::capture_all(None));
        let obj = out.objects.get("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-5").expect("partial object kept");
        assert_eq!(obj.p.get("angle").map(String::as_str), Some("42"));
    }

    #[test]
    fn cancellation_is_reported() {
        let flag = Arc::new(AtomicBool::new(true));
        let xml = r#"<managedObject distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1"><p name="x">1</p></managedObject>"#;
        let result = scan_reader(
            Cursor::new(xml.as_bytes().to_vec()),
            &ScanPolicy::capture_all(None),
            Some(flag),
            None,
        );
        assert!(result.is_err(), "preset cancel flag must abort the scan");
    }

    #[test]
    fn canonical_json_shape() {
        let xml = r#"<managedObject version="v1" distName="ZZZ-1"><p name="b">2</p><p name="a">1</p></managedObject><managedObject version="v1" distName="AAA-1"/>"#;
        let out = scan_str(xml, &ScanPolicy::capture_all(None));
        let mut buf = Vec::new();
        write_canonical_json(&mut buf, &out.objects, out.scanned).expect("write");
        let text = String::from_utf8(buf).expect("utf8");
        // Sorted distNames (AAA-1 first), sorted parameter keys (a before b).
        let a_pos = text.find("AAA-1").expect("AAA object");
        let z_pos = text.find("ZZZ-1").expect("ZZZ object");
        assert!(a_pos < z_pos, "objects sorted by distName: {text}");
        let pa = text.find("\"a\":\"1\"").expect("param a");
        let pb = text.find("\"b\":\"2\"").expect("param b");
        assert!(pa < pb, "parameters sorted by name: {text}");
        assert!(text.starts_with("{\"scanned\":2,\"objects\":["), "shape: {text}");
    }
}
