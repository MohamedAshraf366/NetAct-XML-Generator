use crate::errors::{EngineError, EngineResult};
use crate::storage;
use rand::RngCore;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 3717;
/// The engine tries the preferred port first, then the next few, so a busy
/// port is a logged inconvenience rather than a hard failure. The website
/// probes the configured URL (default `http://127.0.0.1:3717`).
pub const PORT_FALLBACK_RANGE: u16 = 20;
pub const TOKEN_HEADER: &str = "x-netact-engine-token";

fn env_u64(name: &str, fallback: u64) -> u64 {
    match std::env::var(name) {
        Ok(v) => v.trim().parse::<u64>().ok().filter(|n| *n > 0).unwrap_or(fallback),
        Err(_) => fallback,
    }
}

fn split_list(value: &str) -> Vec<String> {
    // Windows separates PATH-style lists with ';'.
    value.split(';').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

fn default_origins() -> Vec<String> {
    vec![
        "http://localhost:3000".to_string(),
        "http://127.0.0.1:3000".to_string(),
        // Any Vercel deployment of this site (production alias and previews).
        // CORS is not authentication - the pairing token still gates every
        // job endpoint - but operators can restrict this with
        // NETACT_ENGINE_ORIGINS to their exact site origin(s).
        "https://*.vercel.app".to_string(),
    ]
}

fn default_allowed_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        for sub in ["Downloads", "Documents", "Desktop"] {
            roots.push(profile.join(sub));
        }
    }
    roots
}

/// Runtime configuration. Secrets (the pairing token) live only in memory and
/// in the token file under the per-user data directory - never in the
/// frontend bundle, never on the command line.
#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub data_dir: PathBuf,
    pub token: String,
    pub preferred_port: u16,
    pub origins: Vec<String>,
    pub allowed_roots: Vec<PathBuf>,
    pub max_upload_bytes: u64,
    pub max_extract_bytes: u64,
    pub job_ttl_hours: u64,
    pub unrar_path: Option<PathBuf>,
}

impl EngineConfig {
    pub fn from_env() -> EngineResult<Self> {
        let data_dir = storage::default_data_dir();
        fs::create_dir_all(storage::jobs_dir(&data_dir))?;
        let token = load_or_create_token(&storage::token_file(&data_dir))?;

        let preferred_port = match std::env::var("NETACT_ENGINE_PORT") {
            Ok(v) => v.trim().parse::<u16>().map_err(|_| {
                EngineError::validation("NETACT_ENGINE_PORT must be a port number (1-65535)")
            })?,
            Err(_) => DEFAULT_PORT,
        };

        let origins = match std::env::var("NETACT_ENGINE_ORIGINS") {
            Ok(v) if !v.trim().is_empty() => split_list(&v),
            _ => default_origins(),
        };

        let allowed_root_values = match std::env::var("NETACT_ENGINE_ALLOWED_ROOTS") {
            Ok(v) if !v.trim().is_empty() => split_list(&v).into_iter().map(PathBuf::from).collect(),
            _ => default_allowed_roots(),
        };
        let mut allowed_roots = Vec::new();
        for root in allowed_root_values {
            if let Ok(canonical) = root.canonicalize() {
                allowed_roots.push(canonical);
            }
        }
        // Job uploads staged by the engine itself are always readable by jobs.
        if let Ok(canonical) = storage::jobs_dir(&data_dir).canonicalize() {
            allowed_roots.push(canonical);
        }

        let unrar_path = std::env::var_os("NETACT_UNRAR_PATH").map(PathBuf::from);

        Ok(EngineConfig {
            data_dir,
            token,
            preferred_port,
            origins,
            allowed_roots,
            max_upload_bytes: env_u64("NETACT_ENGINE_MAX_UPLOAD_MB", 8192) * 1024 * 1024,
            max_extract_bytes: env_u64("NETACT_ENGINE_MAX_EXTRACT_MB", 8192) * 1024 * 1024,
            job_ttl_hours: env_u64("NETACT_ENGINE_JOB_TTL_HOURS", 24),
            unrar_path,
        })
    }

    /// Test/seeding constructor with an explicit token and data directory.
    pub fn test_config(data_dir: PathBuf, token: impl Into<String>, allowed_roots: Vec<PathBuf>) -> Self {
        let mut roots = Vec::new();
        for root in &allowed_roots {
            if let Ok(canonical) = root.canonicalize() {
                roots.push(canonical);
            }
        }
        if let Ok(canonical) = storage::jobs_dir(&data_dir).canonicalize() {
            roots.push(canonical);
        }
        EngineConfig {
            data_dir,
            token: token.into(),
            preferred_port: 0,
            origins: default_origins(),
            allowed_roots: roots,
            max_upload_bytes: 1024 * 1024 * 1024,
            max_extract_bytes: 1024 * 1024 * 1024,
            job_ttl_hours: 24,
            unrar_path: None,
        }
    }

    pub fn jobs_dir(&self) -> PathBuf {
        storage::jobs_dir(&self.data_dir)
    }

    pub fn origin_allowed(&self, origin: &str) -> bool {
        origin_allowed_by(&self.origins, origin)
    }

    /// Validates a caller-supplied local path for the JSON job API: it must
    /// canonicalize and live under an allowed root. This is the only way the
    /// HTTP API references files by path; uploads are staged by the engine.
    pub fn validate_input_path(&self, raw: &str) -> EngineResult<PathBuf> {
        let candidate = Path::new(raw);
        if candidate.as_os_str().is_empty() {
            return Err(EngineError::validation("inputPath is empty"));
        }
        let canonical = candidate
            .canonicalize()
            .map_err(|_| EngineError::validation(format!("input file does not exist: {}", raw)))?;
        if !canonical.is_file() {
            return Err(EngineError::validation(format!("input path is not a file: {}", raw)));
        }
        if !self.allowed_roots.iter().any(|root| canonical.starts_with(root)) {
            return Err(EngineError::validation(
                "input file is outside the folders this engine is allowed to read (see NETACT_ENGINE_ALLOWED_ROOTS)",
            ));
        }
        Ok(canonical)
    }
}

pub fn origin_allowed_by(patterns: &[String], origin: &str) -> bool {
    patterns.iter().any(|pattern| origin_matches(pattern, origin))
}

fn origin_matches(pattern: &str, origin: &str) -> bool {
    if pattern == origin {
        return true;
    }
    // One-level (or deeper) subdomain wildcard over https: https://*.vercel.app
    if let Some(suffix) = pattern.strip_prefix("https://*.") {
        let Some(rest) = origin.strip_prefix("https://") else {
            return false;
        };
        let host = rest.split('/').next().unwrap_or("").split(':').next().unwrap_or("");
        return host.len() > suffix.len() && host.ends_with(suffix) && host.as_bytes()[host.len() - suffix.len() - 1] == b'.';
    }
    false
}

pub fn load_or_create_token(token_file: &Path) -> EngineResult<String> {
    if let Ok(existing) = fs::read_to_string(token_file) {
        let trimmed = existing.trim().to_string();
        if trimmed.len() >= 32 {
            return Ok(trimmed);
        }
    }
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    if let Some(parent) = token_file.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(token_file, format!("{token}\n"))?;
    Ok(token)
}

pub fn rotate_token(token_file: &Path) -> EngineResult<String> {
    let _ = fs::remove_file(token_file);
    load_or_create_token(token_file)
}
