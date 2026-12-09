//! In-process job manager: each scan job gets a private directory under the
//! engine data dir, runs on a worker thread (bounded concurrency), and
//! exposes progress through atomic counters. State is intentionally
//! in-memory only - restarting the engine drops job records (temp dirs are
//! swept on the next start), which the website surfaces as "start again".

use crate::archive::{self, InputKind};
use crate::config::EngineConfig;
use crate::errors::{EngineError, EngineResult};
use crate::scan::{self, ScanPolicy};
use crate::storage;
use rand::RngCore;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const MAX_CONCURRENT_JOBS: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
}

impl JobState {
    pub fn is_finished(self) -> bool {
        matches!(self, JobState::Done | JobState::Failed | JobState::Cancelled)
    }
}

pub struct Job {
    pub id: String,
    pub operation: String,
    pub dir: PathBuf,
    pub input_path: PathBuf,
    pub input_kind: InputKind,
    pub total_bytes: u64,
    pub created_unix: u64,
    state: Mutex<JobState>,
    stage: Mutex<String>,
    started_unix: Mutex<Option<u64>>,
    finished_unix: Mutex<Option<u64>>,
    error: Mutex<Option<String>>,
    bytes_read: AtomicU64,
    scanned: AtomicU64,
    matched: AtomicU64,
    cancel: Arc<AtomicBool>,
}

impl Job {
    pub fn state(&self) -> JobState {
        *self.state.lock().expect("job state lock")
    }
    fn set_state(&self, state: JobState) {
        *self.state.lock().expect("job state lock") = state;
    }
    fn set_stage(&self, stage: &str) {
        *self.stage.lock().expect("job stage lock") = stage.to_string();
    }
    fn set_error(&self, message: String) {
        *self.error.lock().expect("job error lock") = Some(message);
    }
    fn set_finished(&self, state: JobState) {
        *self.finished_unix.lock().expect("job finished lock") = Some(storage::now_unix());
        self.set_state(state);
    }
    pub fn result_path(&self) -> PathBuf {
        self.dir.join("result.json")
    }

    pub fn view(&self) -> serde_json::Value {
        let state = self.state();
        let bytes_read = self.bytes_read.load(Ordering::Relaxed);
        let progress_percent = if self.total_bytes > 0 {
            Some(((bytes_read as f64 / self.total_bytes as f64) * 100.0).min(100.0))
        } else {
            None
        };
        let started = *self.started_unix.lock().expect("job started lock");
        let finished = *self.finished_unix.lock().expect("job finished lock");
        let elapsed = match (started, finished) {
            (Some(s), Some(f)) => f.saturating_sub(s),
            (Some(s), None) => storage::now_unix().saturating_sub(s),
            _ => 0,
        };
        serde_json::json!({
            "id": self.id,
            "operation": self.operation,
            "state": state,
            "stage": self.stage.lock().expect("job stage lock").clone(),
            "progressPercent": progress_percent,
            "bytesRead": bytes_read,
            "totalBytes": self.total_bytes,
            "scanned": self.scanned.load(Ordering::Relaxed),
            "matchedObjects": self.matched.load(Ordering::Relaxed),
            "createdAt": self.created_unix,
            "startedAt": started,
            "finishedAt": finished,
            "elapsedSeconds": elapsed,
            "error": self.error.lock().expect("job error lock").clone(),
            "resultReady": state == JobState::Done,
        })
    }
}

struct Gate {
    active: Mutex<usize>,
    changed: Condvar,
    max: usize,
}

impl Gate {
    fn acquire(&self, cancel: &AtomicBool) -> bool {
        let mut active = self.active.lock().expect("gate lock");
        loop {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            if *active < self.max {
                *active += 1;
                return true;
            }
            let (guard, _timed_out) = self
                .changed
                .wait_timeout(active, Duration::from_millis(100))
                .expect("gate lock");
            active = guard;
        }
    }
    fn release(&self) {
        let mut active = self.active.lock().expect("gate lock");
        *active = active.saturating_sub(1);
        self.changed.notify_all();
    }
}

pub struct JobManager {
    cfg: Arc<EngineConfig>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    gate: Arc<Gate>,
}

impl JobManager {
    pub fn new(cfg: Arc<EngineConfig>) -> Self {
        JobManager {
            cfg,
            jobs: Mutex::new(HashMap::new()),
            gate: Arc::new(Gate {
                active: Mutex::new(0),
                changed: Condvar::new(),
                max: MAX_CONCURRENT_JOBS,
            }),
        }
    }

    /// Removes finished job records older than the TTL and sweeps their (and
    /// any orphaned) temp directories.
    pub fn sweep_expired(&self) {
        let ttl = Duration::from_secs(self.cfg.job_ttl_hours * 3600);
        let cutoff = storage::now_unix().saturating_sub(self.cfg.job_ttl_hours * 3600);
        let mut keep: HashSet<String> = HashSet::new();
        {
            let mut map = self.jobs.lock().expect("jobs lock");
            map.retain(|id, job| {
                let finished = job.state().is_finished();
                let finished_at = job.finished_unix.lock().expect("job finished lock").unwrap_or(job.created_unix);
                let expired = finished && finished_at < cutoff;
                if !expired {
                    keep.insert(id.clone());
                }
                !expired
            });
        }
        storage::sweep_job_dirs(&self.cfg.jobs_dir(), ttl, &keep);
    }

    pub fn get(&self, id: &str) -> Option<Arc<Job>> {
        self.jobs.lock().expect("jobs lock").get(id).cloned()
    }

    pub fn new_job_id(&self) -> String {
        let map = self.jobs.lock().expect("jobs lock");
        loop {
            let mut bytes = [0u8; 8];
            rand::thread_rng().fill_bytes(&mut bytes);
            let candidate: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
            if !map.contains_key(&candidate) {
                return candidate;
            }
        }
    }

    pub fn create_scan_job(
        &self,
        input_path: PathBuf,
        kind: InputKind,
        total_bytes: u64,
        policy: ScanPolicy,
    ) -> EngineResult<Arc<Job>> {
        let id = self.new_job_id();
        let dir = self.cfg.jobs_dir().join(&id);
        std::fs::create_dir_all(&dir)?;
        self.register_scan_job(id, dir, input_path, kind, total_bytes, policy)
    }

    /// Registers and starts a scan job in a caller-prepared directory (used
    /// by the multipart upload handler, which stages the file first).
    pub fn register_scan_job(
        &self,
        id: String,
        dir: PathBuf,
        input_path: PathBuf,
        kind: InputKind,
        total_bytes: u64,
        policy: ScanPolicy,
    ) -> EngineResult<Arc<Job>> {
        let job = Arc::new(Job {
            id: id.clone(),
            operation: "scan".to_string(),
            dir: dir.clone(),
            input_path,
            input_kind: kind,
            total_bytes,
            created_unix: storage::now_unix(),
            state: Mutex::new(JobState::Queued),
            stage: Mutex::new("queued".to_string()),
            started_unix: Mutex::new(None),
            finished_unix: Mutex::new(None),
            error: Mutex::new(None),
            bytes_read: AtomicU64::new(0),
            scanned: AtomicU64::new(0),
            matched: AtomicU64::new(0),
            cancel: Arc::new(AtomicBool::new(false)),
        });
        self.jobs.lock().expect("jobs lock").insert(id.clone(), job.clone());

        let worker_job = job.clone();
        let cfg = self.cfg.clone();
        let gate = self.gate.clone();
        std::thread::Builder::new()
            .name(format!("netact-job-{id}"))
            .spawn(move || run_scan_job(worker_job, cfg, gate, policy))
            .map_err(|e| EngineError::message(format!("could not start worker thread: {e}")))?;
        Ok(job)
    }

    pub fn cancel(&self, id: &str) -> bool {
        match self.get(id) {
            Some(job) if !job.state().is_finished() => {
                job.cancel.store(true, Ordering::Relaxed);
                true
            }
            _ => false,
        }
    }

    /// Deletes a finished job's record and temp directory.
    pub fn delete(&self, id: &str) -> EngineResult<()> {
        let job = self.get(id).ok_or_else(|| EngineError::validation("job not found"))?;
        if !job.state().is_finished() {
            return Err(EngineError::validation("cancel the job before deleting it"));
        }
        self.jobs.lock().expect("jobs lock").remove(id);
        let _ = std::fs::remove_dir_all(&job.dir);
        Ok(())
    }
}

fn run_scan_job(job: Arc<Job>, cfg: Arc<EngineConfig>, gate: Arc<Gate>, policy: ScanPolicy) {
    if !gate.acquire(&job.cancel) {
        job.set_finished(JobState::Cancelled);
        return;
    }
    *job.started_unix.lock().expect("job started lock") = Some(storage::now_unix());
    job.set_state(JobState::Running);
    job.set_stage(if job.input_kind == InputKind::Rar { "extract" } else { "scan" });

    let work = run_scan_inner(&job, &cfg, &policy);
    gate.release();

    match work {
        Ok(()) => job.set_finished(JobState::Done),
        Err(EngineError::Cancelled) => job.set_finished(JobState::Cancelled),
        Err(error) => {
            job.set_error(truncate(&error.to_string(), 500));
            job.set_finished(JobState::Failed);
        }
    }
}

fn run_scan_inner(job: &Arc<Job>, cfg: &EngineConfig, policy: &ScanPolicy) -> EngineResult<()> {
    if job.cancel.load(Ordering::Relaxed) {
        return Err(EngineError::Cancelled);
    }
    let mut opened = archive::open_for_scan(
        &job.input_path,
        job.input_kind,
        &job.dir,
        cfg.unrar_path.as_deref(),
        cfg.max_extract_bytes,
        &job.cancel,
    )?;
    let extracted_path = opened.extracted_path.take();
    if job.input_kind == InputKind::Rar {
        job.set_stage("scan");
    }
    let progress_job = job.clone();
    let progress: Arc<dyn Fn(u64) + Send + Sync> = Arc::new(move |total: u64| {
        progress_job.bytes_read.store(total, Ordering::Relaxed);
    });
    let outcome = scan::scan_reader(opened.reader, policy, Some(job.cancel.clone()), Some(progress));
    if let Some(path) = &extracted_path {
        let _ = std::fs::remove_file(path);
    }
    let outcome = outcome.map_err(|e| {
        if job.cancel.load(Ordering::Relaxed) {
            EngineError::Cancelled
        } else {
            EngineError::Io(e)
        }
    })?;
    job.scanned.store(outcome.scanned, Ordering::Relaxed);
    job.matched.store(outcome.objects.len() as u64, Ordering::Relaxed);

    job.set_stage("write");
    let result_file = std::fs::File::create(job.result_path())?;
    let mut writer = BufWriter::new(result_file);
    scan::write_canonical_json(&mut writer, &outcome.objects, outcome.scanned)?;
    job.bytes_read.store(job.total_bytes, Ordering::Relaxed);
    Ok(())
}

fn truncate(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}
