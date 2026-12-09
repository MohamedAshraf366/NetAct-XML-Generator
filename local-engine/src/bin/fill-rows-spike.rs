//! SPIKE (Phase 4): Rust XML→row production parity CLI. No MDB is opened for
//! writing (the template is read through jetdb for schema only) and no MDB is
//! produced — output is canonical rows JSON, H/R lines, or converted rows.
//!
//! Usage: fill-rows-spike --template <template.mdb> --xml <export.xml[.gz|.rar]>
//!                        [--format rows|lines|converted] [--out <file>]
//!                        [--export-ms <epoch-ms>] [--stats]
//! Exit codes: 0 ok · 2 usage · 3 schema/io error (message on stderr).

use netact_engine::archive;
use netact_engine::fill_schema::build_fill_schema;
use netact_engine::row_model::{CellValue, FillRow};
use netact_engine::row_producer::{
    export_time_from_xml, parse_xml_stream, wall_clock_ms, FillSink, FillStats, RowWriter, TableIdMode,
};
use netact_engine::value_conversion::{convert_fill_row, Converted};
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::io::{self, BufWriter, Read as _, Write};
use std::process::ExitCode;
use std::rc::Rc;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn usage() -> ! {
    eprintln!(
        "usage: fill-rows-spike --template <template.mdb> --xml <export> [--format rows|lines|converted] [--out <file>] [--export-ms <n>] [--stats]"
    );
    std::process::exit(2);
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
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut ProcessMemoryCountersEx, cb: u32) -> i32;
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
                let kb: u64 = rest.trim().trim_end_matches("kB").trim().parse().unwrap_or(0);
                return kb * 1024;
            }
        }
    }
    0
}

fn cell_json(value: &CellValue) -> serde_json::Value {
    match value {
        CellValue::Text(s) => json!({"s": s}),
        CellValue::Int(n) => json!({"n": n}),
    }
}

fn row_json(row: &FillRow) -> serde_json::Value {
    json!({
        "table": row.table.name,
        "values": row.values.iter().map(|(idx, v)| json!([idx, cell_json(v)])).collect::<Vec<_>>(),
        "meta": {
            "status": row.meta.status,
            "modified": row.meta.modified,
            "imported": row.meta.imported,
        },
    })
}

fn converted_json(value: &Converted) -> serde_json::Value {
    match value {
        Converted::Null => json!({"null": true}),
        Converted::Bool(b) => json!({"bool": b}),
        Converted::Byte(n) => json!({"byte": n}),
        Converted::Int(n) => json!({"int": n}),
        Converted::Long(n) => json!({"long": n}),
        Converted::Decimal(s) => json!({"decimal": s}),
        Converted::Double(f) => {
            if f.is_nan() {
                json!({"double": "NaN"})
            } else if f.is_infinite() {
                json!({"double": if *f > 0.0 { "Infinity" } else { "-Infinity" }})
            } else {
                json!({"double": f})
            }
        }
        Converted::Text(s) => json!({"text": s}),
        Converted::DateMs(ms) => json!({"dateMs": ms}),
    }
}

fn sorted_map_json(map: &std::collections::HashMap<String, u64>) -> serde_json::Value {
    let mut entries: Vec<(&String, &u64)> = map.iter().collect();
    entries.sort();
    serde_json::Value::Object(
        entries
            .into_iter()
            .map(|(k, v)| (k.clone(), json!(v)))
            .collect(),
    )
}

fn stats_json(stats: &FillStats) -> serde_json::Value {
    json!({
        "objects": stats.objects,
        "parentRows": stats.parent_rows,
        "childRows": stats.child_rows,
        "skippedClass": sorted_map_json(&stats.skipped_class),
        "unknownParams": sorted_map_json(&stats.unknown_params),
        "unknownLists": sorted_map_json(&stats.unknown_lists),
    })
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut template: Option<String> = None;
    let mut xml: Option<String> = None;
    let mut out: Option<String> = None;
    let mut format = "rows".to_string();
    let mut export_ms_override: Option<i64> = None;
    let mut stats_flag = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--template" => {
                template = args.get(i + 1).cloned();
                i += 2;
            }
            "--xml" => {
                xml = args.get(i + 1).cloned();
                i += 2;
            }
            "--out" => {
                out = args.get(i + 1).cloned();
                i += 2;
            }
            "--format" => {
                format = args.get(i + 1).cloned().unwrap_or_else(|| usage());
                i += 2;
            }
            "--export-ms" => {
                export_ms_override = args.get(i + 1).and_then(|v| v.parse::<i64>().ok());
                i += 2;
            }
            "--stats" => {
                stats_flag = true;
                i += 1;
            }
            "-h" | "--help" => usage(),
            other => {
                eprintln!("unknown argument: {other}");
                usage()
            }
        }
    }
    let (Some(template), Some(xml)) = (template, xml) else { usage() };
    if !matches!(format.as_str(), "rows" | "lines" | "converted") {
        eprintln!("unknown --format {format}");
        usage();
    }

    match run(&template, &xml, &format, &out, export_ms_override, stats_flag) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::from(3)
        }
    }
}

fn run(
    template: &str,
    xml: &str,
    format: &str,
    out: &Option<String>,
    export_ms_override: Option<i64>,
    stats_flag: bool,
) -> Result<(), String> {
    let started = Instant::now();
    let schema = build_fill_schema(template)?;

    let xml_path = std::path::Path::new(xml);
    let kind = archive::sniff(xml_path).map_err(|e| e.to_string())?;
    let work_dir = std::env::temp_dir().join(format!("netact-fill-spike-{}", std::process::id()));
    std::fs::create_dir_all(&work_dir).map_err(|e| format!("cannot create work dir: {e}"))?;
    let cancel = Arc::new(AtomicBool::new(false));
    let configured_unrar = std::env::var_os("NETACT_UNRAR_PATH").map(std::path::PathBuf::from);
    let mut opened = archive::open_for_scan(xml_path, kind, &work_dir, configured_unrar.as_deref(), 8192 * 1024 * 1024, &cancel)
        .map_err(|e| e.to_string())?;
    let extracted_path = opened.extracted_path.take();

    // Peek the first 16 KiB for the export timestamp (like fillDatabase).
    let mut head: Vec<u8> = Vec::new();
    {
        let mut tmp = [0u8; 4096];
        while head.len() < 16384 {
            let n = opened.reader.read(&mut tmp).map_err(|e| format!("cannot read xml: {e}"))?;
            if n == 0 {
                break;
            }
            let take = n.min(16384 - head.len());
            head.extend_from_slice(&tmp[..take]);
        }
    }
    let head_text = String::from_utf8_lossy(&head).into_owned();
    let export_ms = export_ms_override
        .or_else(|| export_time_from_xml(&head_text).and_then(|t| wall_clock_ms(&t)))
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });
    let chained = io::Cursor::new(head).chain(opened.reader);

    let sink_writer: Box<dyn Write> = match out {
        Some(dest) => Box::new(BufWriter::new(
            std::fs::File::create(dest).map_err(|e| format!("cannot create {dest}: {e}"))?,
        )),
        None => Box::new(BufWriter::new(io::stdout())),
    };
    let out_rc = Rc::new(RefCell::new(sink_writer));
    let rows_emitted = Rc::new(Cell::new(0u64));
    let conversion_errors = Rc::new(Cell::new(0u64));
    let writer_rc = Rc::new(RefCell::new(RowWriter::new(export_ms, TableIdMode::Counter)));
    let format_owned = format.to_string();
    if format == "rows" {
        out_rc.borrow_mut().write_all(b"{\"rows\":[").map_err(|e| format!("write failed: {e}"))?;
    }

    let stats: FillStats;
    {
        let out_emit = out_rc.clone();
        let rows_emit = rows_emitted.clone();
        let errors_emit = conversion_errors.clone();
        let writer_emit = writer_rc.clone();
        let emit: Box<dyn FnMut(&[FillRow])> = Box::new(move |rows: &[FillRow]| {
            let mut out = out_emit.borrow_mut();
            match format_owned.as_str() {
                "lines" => {
                    let mut writer = writer_emit.borrow_mut();
                    writer.write_rows(rows, &mut |text: &str| {
                        let _ = out.write_all(text.as_bytes());
                    });
                    rows_emit.set(rows_emit.get() + rows.len() as u64);
                }
                "converted" => {
                    for row in rows {
                        let outcome = convert_fill_row(row, export_ms);
                        conversion_errors_add(&errors_emit, outcome.errors.len() as u64);
                        let doc = match &outcome.cells {
                            Some(cells) => json!({
                                "table": row.table.name,
                                "cells": cells.iter().map(|c| c.as_ref().map(converted_json).unwrap_or_else(|| json!({"null": true}))).collect::<Vec<_>>(),
                                "errors": outcome.errors,
                            }),
                            None => json!({
                                "table": row.table.name,
                                "dropped": true,
                                "errors": outcome.errors,
                            }),
                        };
                        let _ = writeln!(out, "{doc}");
                        rows_emit.set(rows_emit.get() + 1);
                    }
                }
                _ => {
                    // rows (canonical JSON, streamed; prefix written before sink)
                    if rows_emit.get() > 0 && !rows.is_empty() {
                        let _ = out.write_all(b",");
                    }
                    for (i, row) in rows.iter().enumerate() {
                        if i > 0 {
                            let _ = out.write_all(b",");
                        }
                        let _ = write!(out, "{}", row_json(row));
                        rows_emit.set(rows_emit.get() + 1);
                    }
                }
            }
        });
        let mut sink = FillSink::new(&schema, emit);
        let parse_result = parse_xml_stream(chained, &mut sink);
        if let Err(e) = parse_result {
            if let Some(path) = &extracted_path {
                let _ = std::fs::remove_file(path);
            }
            let _ = std::fs::remove_dir(&work_dir);
            return Err(format!("xml scan failed: {e}"));
        }
        sink.finish();
        stats = sink.stats.clone();
    }

    // Format-specific tails (emit closure dropped with the sink).
    {
        let mut out = out_rc.borrow_mut();
        match format {
            "rows" => {
                let _ = write!(out, "],\"stats\":{}}}\n", stats_json(&stats));
            }
            "lines" => {
                let mut writer = writer_rc.borrow_mut();
                writer.finish(&mut |text: &str| {
                    let _ = out.write_all(text.as_bytes());
                });
            }
            _ => {}
        }
        out.flush().map_err(|e| format!("write failed: {e}"))?;
    }

    if let Some(path) = &extracted_path {
        let _ = std::fs::remove_file(path);
    }
    let _ = std::fs::remove_dir(&work_dir);

    if stats_flag {
        eprintln!(
            "{{\"impl\":\"rust-fill-spike\",\"format\":\"{}\",\"ms\":{:.1},\"rows\":{},\"objects\":{},\"parentRows\":{},\"childRows\":{},\"conversionErrors\":{},\"peakMB\":{:.1}}}",
            format,
            started.elapsed().as_secs_f64() * 1000.0,
            rows_emitted.get(),
            stats.objects,
            stats.parent_rows,
            stats.child_rows,
            conversion_errors.get(),
            peak_memory_bytes() as f64 / (1024.0 * 1024.0)
        );
    }
    Ok(())
}

fn conversion_errors_add(counter: &Rc<Cell<u64>>, delta: u64) {
    counter.set(counter.get() + delta);
}
