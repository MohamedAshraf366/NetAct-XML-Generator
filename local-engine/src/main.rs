//! netact-engine binary.
//!
//! Subcommands:
//!   serve                start the localhost HTTP service (default)
//!   token                print the pairing token for this installation
//!   rotate-token         replace the pairing token and print the new one
//!   scan --xml <path>    one-shot streaming XML scan (same engine as the
//!                        HTTP `scan` operation; used by benchmarks/tests)
//!
//! Configuration is via environment variables (see local-engine/README.md).

use netact_engine::archive;
use netact_engine::config::{load_or_create_token, rotate_token, EngineConfig};
use netact_engine::scan::{scan_reader, write_canonical_json, ScanPolicy};
use netact_engine::server;
use netact_engine::storage;
use std::collections::HashSet;
use std::io::{self, BufWriter, Write};
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

fn usage() -> ! {
    eprintln!(
        "usage:\n  netact-engine [serve] [--port <n>]\n  netact-engine token\n  netact-engine rotate-token\n  netact-engine scan --xml <path|-> [--wanted <file>|-] [--params <file>|-] [--out <file>] [--stats]"
    );
    std::process::exit(2);
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(|s| s.as_str()) {
        None | Some("serve") => run_serve(&args).await,
        Some("token") => run_token(false),
        Some("rotate-token") => run_token(true),
        Some("scan") => run_scan_cli(&args[2..]),
        Some("--version") | Some("-V") => {
            println!("netact-engine {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some("--help") | Some("-h") => usage(),
        Some(other) => {
            eprintln!("unknown command: {other}");
            usage()
        }
    }
}

async fn run_serve(args: &[String]) -> ExitCode {
    let mut cfg = match EngineConfig::from_env() {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("[netact-engine] configuration error: {e}");
            return ExitCode::from(2);
        }
    };
    // Optional --port override on the command line.
    let mut i = 2;
    while i < args.len() {
        if args[i] == "--port" {
            match args.get(i + 1).and_then(|v| v.parse::<u16>().ok()) {
                Some(port) => cfg.preferred_port = port,
                None => usage(),
            }
            i += 2;
        } else {
            eprintln!("unknown serve argument: {}", args[i]);
            usage();
        }
    }
    match server::serve(Arc::new(cfg)).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("[netact-engine] server stopped: {e}");
            ExitCode::from(1)
        }
    }
}

fn run_token(rotate: bool) -> ExitCode {
    let data_dir = storage::default_data_dir();
    if let Err(e) = std::fs::create_dir_all(storage::jobs_dir(&data_dir)) {
        eprintln!("could not create data directory {}: {e}", data_dir.display());
        return ExitCode::from(3);
    }
    let token_file = storage::token_file(&data_dir);
    let result = if rotate {
        rotate_token(&token_file)
    } else {
        load_or_create_token(&token_file)
    };
    match result {
        Ok(token) => {
            println!("{token}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("could not read token: {e}");
            ExitCode::from(3)
        }
    }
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

fn read_lines(path: &str) -> Result<Vec<String>, ()> {
    let text = std::fs::read_to_string(path).map_err(|_| ())?;
    Ok(text.lines().map(|l| l.trim_end_matches('\r').to_string()).filter(|l| !l.is_empty()).collect())
}

fn run_scan_cli(args: &[String]) -> ExitCode {
    let mut xml_path: Option<String> = None;
    let mut wanted_path: Option<String> = None;
    let mut params_path: Option<String> = None;
    let mut out_path: Option<String> = None;
    let mut stats = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--xml" => {
                xml_path = args.get(i + 1).cloned();
                i += 2;
            }
            "--wanted" => {
                wanted_path = args.get(i + 1).cloned();
                i += 2;
            }
            "--params" => {
                params_path = args.get(i + 1).cloned();
                i += 2;
            }
            "--out" => {
                out_path = args.get(i + 1).cloned();
                i += 2;
            }
            "--stats" => {
                stats = true;
                i += 1;
            }
            "--help" | "-h" => usage(),
            other => {
                eprintln!("unknown argument: {other}");
                usage()
            }
        }
    }
    let Some(xml) = xml_path else { usage() };

    // CLI semantics (documented divergence from the POC binary):
    //   --wanted omitted  -> capture every managed object
    //   --wanted -        -> capture nothing (counting only)
    //   --wanted <file>   -> capture exactly the listed distNames
    let wanted: Option<HashSet<String>> = match &wanted_path {
        None => None,
        Some(p) if p == "-" => Some(HashSet::new()),
        Some(p) => match read_lines(p) {
            Ok(lines) => Some(lines.into_iter().collect()),
            Err(()) => {
                eprintln!("cannot read wanted set {p}");
                return ExitCode::from(3);
            }
        },
    };
    //   --params omitted or '-' -> keep every parameter
    let params: Option<HashSet<String>> = match &params_path {
        None => None,
        Some(p) if p == "-" => None,
        Some(p) => match read_lines(p) {
            Ok(lines) if lines.is_empty() => None,
            Ok(lines) => Some(lines.into_iter().collect()),
            Err(()) => {
                eprintln!("cannot read parameter set {p}");
                return ExitCode::from(3);
            }
        },
    };
    let policy = ScanPolicy {
        wanted,
        params,
    };

    let started = Instant::now();
    let outcome = scan_one(&xml, &policy);
    let (outcome, extracted_cleanup) = match outcome {
        Ok(pair) => pair,
        Err(e) => {
            eprintln!("scan failed: {e}");
            return ExitCode::from(3);
        }
    };
    let scan_ms = started.elapsed().as_secs_f64() * 1000.0;

    let write_started = Instant::now();
    let write_result: io::Result<()> = (|| {
        match &out_path {
            Some(p) => {
                let file = std::fs::File::create(p)?;
                let mut writer = BufWriter::new(file);
                write_canonical_json(&mut writer, &outcome.objects, outcome.scanned)?;
                writer.flush()
            }
            None => {
                let stdout = io::stdout();
                let mut writer = BufWriter::new(stdout.lock());
                write_canonical_json(&mut writer, &outcome.objects, outcome.scanned)?;
                writer.flush()
            }
        }
    })();
    if let Some(path) = &extracted_cleanup {
        let _ = std::fs::remove_file(path);
        if let Some(dir) = path.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    }
    if let Err(e) = write_result {
        eprintln!("write failed: {e}");
        return ExitCode::from(3);
    }
    let write_ms = write_started.elapsed().as_secs_f64() * 1000.0;

    if stats {
        eprintln!(
            "{{\"impl\":\"rust-engine\",\"scanMs\":{:.3},\"writeMs\":{:.3},\"totalMs\":{:.3},\"scanned\":{},\"matched\":{},\"peakMB\":{:.1}}}",
            scan_ms,
            write_ms,
            started.elapsed().as_secs_f64() * 1000.0,
            outcome.scanned,
            outcome.objects.len(),
            peak_memory_bytes() as f64 / (1024.0 * 1024.0)
        );
    }
    ExitCode::SUCCESS
}

fn scan_one(xml: &str, policy: &ScanPolicy) -> Result<(netact_engine::scan::ScanOutcome, Option<std::path::PathBuf>), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    if xml == "-" {
        let stdin = io::stdin();
        let outcome = scan_reader(stdin.lock(), policy, Some(cancel), None).map_err(|e| e.to_string())?;
        return Ok((outcome, None));
    }
    let path = std::path::Path::new(xml);
    let kind = archive::sniff(path).map_err(|e| e.to_string())?;
    let work_dir = std::env::temp_dir().join(format!("netact-scan-cli-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&work_dir);
    let configured_unrar = std::env::var_os("NETACT_UNRAR_PATH").map(std::path::PathBuf::from);
    let max_extract = std::env::var("NETACT_ENGINE_MAX_EXTRACT_MB")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(8192)
        * 1024
        * 1024;
    let mut opened = archive::open_for_scan(path, kind, &work_dir, configured_unrar.as_deref(), max_extract, &cancel)
        .map_err(|e| e.to_string())?;
    let extracted = opened.extracted_path.take();
    let outcome = scan_reader(opened.reader, policy, Some(cancel), None).map_err(|e| e.to_string())?;
    Ok((outcome, extracted))
}
