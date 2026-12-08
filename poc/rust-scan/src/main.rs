// Standalone POC of the NetAct XML "wanted objects" scan.
//
// Replicates the byte-level semantics of src/lib/xmlscan.ts:
//   - find <managedObject ...>, read the tag up to the first '>'
//   - keep only objects whose distName is in the wanted set (32-bit FNV prefilter + exact check)
//   - collect <p name="...">value</p> children, decoded and trimmed, last value wins
//   - merge repeated objects with the same distName
//
// It is deliberately streaming: a fixed read buffer, per-object bodies assembled only for kept
// objects, so memory stays flat regardless of file size. It does not use an XML parser, matching
// the original's byte-scanning behaviour (including its quirks).

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::process::ExitCode;
use std::time::Instant;

use memchr::{memchr, memmem};

const OPEN: &[u8] = b"<managedObject";
const CLOSE: &[u8] = b"</managedObject>";
const DIST: &[u8] = b"distName=\"";
const MAX_TAG: usize = 64 * 1024;
const MAX_BODY: usize = 64 * 1024 * 1024;
const CHUNK: usize = 8 * 1024 * 1024;

struct DbObject {
    cls: String,
    version: String,
    p: HashMap<String, String>,
}

struct ChunkReader<R: Read> {
    r: R,
    buf: Vec<u8>,
    eof: bool,
    total: u64,
}

impl<R: Read> ChunkReader<R> {
    fn new(r: R) -> Self {
        Self {
            r,
            buf: Vec::with_capacity(CHUNK + 64 * 1024),
            eof: false,
            total: 0,
        }
    }

    /// Drop `keep_from` consumed bytes, then append up to CHUNK more. Returns false at EOF.
    fn fill(&mut self, keep_from: usize) -> io::Result<bool> {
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
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        self.buf.truncate(old + n);
        self.total += n as u64;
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
    wanted: &HashSet<String>,
    hashes: &HashSet<u32>,
    objs: &mut HashMap<String, DbObject>,
) -> Option<String> {
    let di = memmem::find(tag, DIST)?;
    let vs = di + DIST.len();
    let ve = vs + memchr(b'"', &tag[vs..])?;
    if !hashes.contains(&fnv1a(&tag[vs..ve])) {
        return None;
    }
    let dn = String::from_utf8_lossy(&tag[vs..ve]).into_owned();
    if !wanted.contains(&dn) {
        return None;
    }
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

const P_PARAM: &[u8] = b"<p name=\"";

/// Decode (only when the value actually contains an entity) and trim into one owned String.
/// Mirrors `decode(v).trim()` from xmlscan.ts without the intermediate String allocations.
fn decode_trim_owned(value: &[u8]) -> String {
    match std::str::from_utf8(value) {
        Ok(s) => {
            if s.contains('&') {
                decode(s).trim().to_string()
            } else {
                let t = s.trim();
                t.to_string()
            }
        }
        Err(_) => {
            let c = String::from_utf8_lossy(value);
            decode(&c).trim().to_string()
        }
    }
}

/// Production path: one pass over the body for `<p name="NAME">value</p>` where NAME is wanted.
///
/// A single-byte `memchr(b'<')` walk is much cheaper than restarting a substring searcher for
/// every `<p>` child: a real object carries hundreds of parameters of which we keep a handful.
fn scan_params_selected(body: &[u8], obj: &mut DbObject, wanted: &HashSet<String>) {
    let n = body.len();
    let mut i = 0usize;
    while i < n {
        let Some(lt) = memchr(b'<', &body[i..]) else {
            break;
        };
        let start = i + lt;
        // Fast reject: require the literal `<p name="` opening.
        if start + P_PARAM.len() <= n && &body[start..start + P_PARAM.len()] == P_PARAM {
            let name_start = start + P_PARAM.len();
            if let Some(q) = memchr(b'"', &body[name_start..]) {
                let name_end = name_start + q;
                if body.get(name_end + 1) == Some(&b'>') {
                    if let Ok(name) = std::str::from_utf8(&body[name_start..name_end]) {
                        if wanted.contains(name) {
                            let val_start = name_end + 2;
                            // `[^<]*` in the reference regex: the value runs to the next '<'.
                            if let Some(c) = memchr(b'<', &body[val_start..]) {
                                let val_end = val_start + c;
                                if body.len() - val_end >= 4 && &body[val_end..val_end + 4] == b"</p>" {
                                    obj.p
                                        .insert(name.to_string(), decode_trim_owned(&body[val_start..val_end]));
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

/// Fallback path (no wanted-parameter set): keeps every `<p name="...">` like scanParams(null).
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

fn scan<R: Read>(
    reader: R,
    wanted: &HashSet<String>,
    hashes: &HashSet<u32>,
    params: Option<&HashSet<String>>,
    objs: &mut HashMap<String, DbObject>,
    scanned: &mut u64,
) -> io::Result<()> {
    let mut cr = ChunkReader::new(reader);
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
        *scanned += 1;
        let current = on_tag(&cr.buf[pos..tag_end], wanted, hashes, objs);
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
                        if let Some(obj) = objs.get_mut(&dn) {
                            match params {
                                Some(set) => scan_params_selected(&body, obj, set),
                                None => scan_params_all(&body, obj),
                            }
                        }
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
                    if let Some(obj) = objs.get_mut(&dn) {
                        match params {
                            Some(set) => scan_params_selected(&body, obj, set),
                            None => scan_params_all(&body, obj),
                        }
                    }
                }
                break 'outer;
            }
            body_start = 0;
            scan_from = 0;
        }
    }
    Ok(())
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

fn write_json<W: Write>(
    out: &mut W,
    objs: &HashMap<String, DbObject>,
    scanned: u64,
) -> io::Result<()> {
    let mut entries: Vec<(&String, &DbObject)> = objs.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));

    let mut s = String::with_capacity(objs.len().saturating_mul(256) + 64);
    s.push_str("{\"scanned\":");
    s.push_str(&scanned.to_string());
    s.push_str(",\"objects\":[");
    for (i, (dn, obj)) in entries.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str("{\"dn\":");
        json_escape(&mut s, dn);
        s.push_str(",\"cls\":");
        json_escape(&mut s, &obj.cls);
        s.push_str(",\"version\":");
        json_escape(&mut s, &obj.version);
        s.push_str(",\"p\":{");
        let mut keys: Vec<&String> = obj.p.keys().collect();
        keys.sort();
        for (k, key) in keys.iter().enumerate() {
            if k > 0 {
                s.push(',');
            }
            json_escape(&mut s, key);
            s.push(':');
            json_escape(&mut s, &obj.p[*key]);
        }
        s.push_str("}}");
    }
    s.push_str("]}");
    out.write_all(s.as_bytes())
}

#[cfg(windows)]
fn peak_memory_bytes() -> u64 {
    #[repr(C)]
    struct ProcessMemoryCountersEx {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        private_usage: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(
            process: isize,
            counters: *mut ProcessMemoryCountersEx,
            cb: u32,
        ) -> i32;
    }

    let mut counters = unsafe { std::mem::zeroed::<ProcessMemoryCountersEx>() };
    counters.cb = std::mem::size_of::<ProcessMemoryCountersEx>() as u32;
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
    if ok != 0 {
        counters.peak_working_set_size as u64
    } else {
        0
    }
}

#[cfg(not(windows))]
fn peak_memory_bytes() -> u64 {
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmHWM:") {
                let kb: u64 = rest
                    .trim()
                    .trim_end_matches("kB")
                    .trim()
                    .parse()
                    .unwrap_or(0);
                return kb * 1024;
            }
        }
    }
    0
}

fn read_lines(path: &str) -> io::Result<Vec<String>> {
    let text = std::fs::read_to_string(path)?;
    Ok(text
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .filter(|l| !l.is_empty())
        .collect())
}

fn usage() -> ! {
    eprintln!(
        "usage: rust-scan --xml <path|-> [--wanted <file>] [--params <file>] [--out <file>] [--stats]"
    );
    std::process::exit(2);
}

/// Stable exit codes consumed by the Node dispatcher (src/lib/rustScan.ts):
///   0 ok, 2 usage / bad arguments, 3 I/O failure, 4 internal error.
fn io_failure() -> ExitCode {
    ExitCode::from(3)
}

fn main() -> ExitCode {
    let mut xml: Option<String> = None;
    let mut wanted_path: Option<String> = None;
    let mut params_path: Option<String> = None;
    let mut out_path: Option<String> = None;
    let mut stats = false;

    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--xml" => xml = args.next(),
            "--wanted" => wanted_path = args.next(),
            "--params" => params_path = args.next(),
            "--out" => out_path = args.next(),
            "--stats" => stats = true,
            "--version" | "-V" => {
                println!("rust-scan {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            "-h" | "--help" => usage(),
            other => {
                eprintln!("unknown argument: {other}");
                usage();
            }
        }
    }
    let Some(xml_path) = xml else { usage() };

    let wanted: HashSet<String> = match &wanted_path {
        Some(p) if p == "-" => HashSet::new(),
        Some(p) => match read_lines(p) {
            Ok(lines) => lines.into_iter().collect(),
            Err(e) => {
                eprintln!("cannot read wanted set {p}: {e}");
                return io_failure();
            }
        },
        None => HashSet::new(),
    };
    let hashes: HashSet<u32> = wanted.iter().map(|d| fnv1a(d.as_bytes())).collect();

    let params: Option<HashSet<String>> = match &params_path {
        Some(p) if p == "-" => None,
        Some(p) => match read_lines(p) {
            Ok(lines) if lines.is_empty() => None,
            Ok(lines) => Some(lines.into_iter().collect()),
            Err(e) => {
                eprintln!("cannot read parameter set {p}: {e}");
                return io_failure();
            }
        },
        None => None,
    };

    let started = Instant::now();
    let mut objs: HashMap<String, DbObject> = HashMap::new();
    let mut scanned = 0u64;

    let result = if xml_path == "-" {
        scan(
            io::stdin().lock(),
            &wanted,
            &hashes,
            params.as_ref(),
            &mut objs,
            &mut scanned,
        )
    } else {
        match File::open(&xml_path) {
            Ok(f) => scan(
                f,
                &wanted,
                &hashes,
                params.as_ref(),
                &mut objs,
                &mut scanned,
            ),
            Err(e) => {
                eprintln!("cannot open {xml_path}: {e}");
                return io_failure();
            }
        }
    };
    if let Err(e) = result {
        eprintln!("scan failed: {e}");
        return io_failure();
    }
    let scan_ms = started.elapsed().as_secs_f64() * 1000.0;

    let write_started = Instant::now();
    let write_result = match &out_path {
        Some(p) => match File::create(p) {
            Ok(f) => {
                let mut w = BufWriter::new(f);
                write_json(&mut w, &objs, scanned).and_then(|_| w.flush())
            }
            Err(e) => {
                eprintln!("cannot create {p}: {e}");
                return io_failure();
            }
        },
        None => {
            let stdout = io::stdout();
            let mut w = BufWriter::new(stdout.lock());
            write_json(&mut w, &objs, scanned).and_then(|_| w.flush())
        }
    };
    if let Err(e) = write_result {
        eprintln!("write failed: {e}");
        return io_failure();
    }
    let write_ms = write_started.elapsed().as_secs_f64() * 1000.0;

    if stats {
        eprintln!(
            "{{\"impl\":\"rust\",\"scanMs\":{:.3},\"writeMs\":{:.3},\"totalMs\":{:.3},\"scanned\":{},\"matched\":{},\"peakMB\":{:.1}}}",
            scan_ms,
            write_ms,
            started.elapsed().as_secs_f64() * 1000.0,
            scanned,
            objs.len(),
            peak_memory_bytes() as f64 / (1024.0 * 1024.0)
        );
    }
    ExitCode::SUCCESS
}
