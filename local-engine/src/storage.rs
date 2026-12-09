use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Where per-install state (pairing token, job temp dirs, pid file) lives.
/// Override with `NETACT_ENGINE_HOME`; otherwise `%LOCALAPPDATA%\NetActEngine`
/// on Windows, falling back to the OS temp directory elsewhere.
pub fn default_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("NETACT_ENGINE_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("NetActEngine");
        }
    }
    std::env::temp_dir().join("netact-engine")
}

pub fn jobs_dir(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("jobs")
}

pub fn token_file(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("token.txt")
}

pub fn pid_file(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("engine.pid")
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Deletes job directories under `jobs_dir` whose modification time is older
/// than `max_age`, skipping directories named in `keep`. Returns the number
/// removed. Used both for orphaned dirs left by a previous process and for
/// periodic cleanup of finished jobs.
pub fn sweep_job_dirs(dir: &std::path::Path, max_age: Duration, keep: &HashSet<String>) -> usize {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let cutoff = SystemTime::now() - max_age;
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if keep.contains(&name) {
            continue;
        }
        let path = entry.path();
        let stale = fs::metadata(&path)
            .and_then(|m| m.modified())
            .map(|modified| modified < cutoff)
            .unwrap_or(false);
        if stale && fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}
