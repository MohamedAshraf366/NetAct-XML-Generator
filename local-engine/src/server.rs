//! Localhost HTTP API.
//!
//! The listener binds `127.0.0.1` only — never `0.0.0.0`. CORS is restricted
//! to configured origins and answers Chrome's Private-Network-Access
//! preflight (`Access-Control-Request-Private-Network`) for those origins,
//! which is what allows an HTTPS page (Vercel) to talk to a loopback
//! service. CORS is not authentication: every job endpoint additionally
//! requires the pairing token (see `auth.rs`).

use crate::archive;
use crate::auth::{require_token, ApiError};
use crate::config::{EngineConfig, PORT_FALLBACK_RANGE};
use crate::errors::EngineError;
use crate::jobs::{JobManager, JobState};
use crate::scan::ScanPolicy;
use crate::storage;
use axum::body::Body;
use axum::extract::{Multipart, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tower_http::cors::{AllowOrigin, CorsLayer};

const JSON_BODY_MAX: usize = 64 * 1024 * 1024;
const FIELD_TEXT_MAX: usize = 64 * 1024;
const FIELD_JSON_MAX: usize = 64 * 1024 * 1024;

pub struct AppState {
    cfg: Arc<EngineConfig>,
    jobs: Arc<JobManager>,
}

type ApiResponse<T> = Result<T, (StatusCode, Json<ApiError>)>;

fn err(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    (
        status,
        Json(ApiError {
            error: message.into(),
        }),
    )
}
fn bad_request(message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    err(StatusCode::BAD_REQUEST, message)
}
fn unprocessable(message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    err(StatusCode::UNPROCESSABLE_ENTITY, message)
}

fn platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

const FILL_UNSUPPORTED_REASON: &str = "The Rust engine does not include the MDB fill writer yet (the template-database/schema step needs the existing JavaScript + Java Jackcess pipeline). Use Automatic or Cloud processing for /fill; the engine currently supports the streaming XML scan operation.";

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": true,
        "name": "netact-local-engine",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": platform(),
        "operations": ["scan"],
        "fillSupported": false,
    }))
}

async fn capabilities(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let rar = archive::find_unrar(state.cfg.unrar_path.as_deref());
    Json(serde_json::json!({
        "name": "netact-local-engine",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": platform(),
        "operations": {
            "scan": {
                "supported": true,
                "inputFormats": ["xml", "xml.gz", "rar"],
                "outputFormat": "canonical JSON {scanned, objects:[{dn, cls, version, p}]}",
                "notes": "Streaming one-pass scan with selected-parameter and all-parameter modes, matching src/lib/xmlscan.ts semantics."
            },
            "fill": {
                "supported": false,
                "reason": FILL_UNSUPPORTED_REASON
            }
        },
        "archive": {
            "rar": rar.is_some(),
            "rarTool": rar.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()),
        },
        "limits": {
            "maxUploadBytes": state.cfg.max_upload_bytes,
            "maxExtractBytes": state.cfg.max_extract_bytes,
            "maxConcurrentJobs": 2,
            "jobTtlHours": state.cfg.job_ttl_hours,
        },
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateJobJson {
    operation: String,
    input_path: Option<String>,
    dist_names: Option<Vec<String>>,
    params: Option<Vec<String>>,
}

fn validate_string_list(values: &[String], label: &str) -> Result<HashSet<String>, (StatusCode, Json<ApiError>)> {
    if values.len() > 500_000 {
        return Err(unprocessable(format!("{label} list is too large (max 500000 entries)")));
    }
    let mut set = HashSet::with_capacity(values.len());
    for value in values {
        if value.is_empty() || value.len() > 1024 {
            return Err(unprocessable(format!("{label} entries must be 1-1024 characters")));
        }
        set.insert(value.clone());
    }
    Ok(set)
}

fn policy_from(dist_names: Option<Vec<String>>, params: Option<Vec<String>>) -> ApiResponse<ScanPolicy> {
    let wanted = match dist_names {
        Some(list) => Some(validate_string_list(&list, "distNames")?),
        None => None,
    };
    let params_set = match params {
        Some(list) => Some(validate_string_list(&list, "params")?),
        None => None,
    };
    Ok(ScanPolicy {
        wanted,
        params: params_set,
    })
}

fn check_operation(operation: &str) -> ApiResponse<()> {
    match operation {
        "scan" => Ok(()),
        "fill" => Err(unprocessable(FILL_UNSUPPORTED_REASON)),
        other => Err(bad_request(format!("unknown operation '{other}' (supported: scan)"))),
    }
}

async fn create_job(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if let Err(error) = require_token(&headers, &state.cfg) {
        return error.into_response();
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if content_type.contains("multipart/form-data") {
        return create_job_multipart(state, request).await.into_response();
    }
    create_job_json(state, request).await.into_response()
}

async fn create_job_json(state: Arc<AppState>, request: Request<Body>) -> ApiResponse<Response> {
    let bytes = axum::body::to_bytes(request.into_body(), JSON_BODY_MAX)
        .await
        .map_err(|_| bad_request("could not read request body"))?;
    let payload: CreateJobJson = serde_json::from_slice(&bytes).map_err(|e| bad_request(format!("invalid JSON body: {e}")))?;
    check_operation(&payload.operation)?;
    let raw_path = payload
        .input_path
        .clone()
        .ok_or_else(|| bad_request("inputPath is required for JSON job submission (or upload the file with multipart/form-data)"))?;
    let policy = policy_from(payload.dist_names, payload.params)?;
    let canonical = state.cfg.validate_input_path(&raw_path).map_err(|e| unprocessable(e.to_string()))?;
    let kind = archive::sniff(&canonical).map_err(|e| match e {
        EngineError::Unsupported(m) => unprocessable(m),
        other => err(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    })?;
    let total = std::fs::metadata(&canonical).map(|m| m.len()).unwrap_or(0);
    if total > state.cfg.max_upload_bytes {
        return Err(err(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("input file exceeds the {} MB engine limit", state.cfg.max_upload_bytes / (1024 * 1024)),
        ));
    }
    let job = state
        .jobs
        .create_scan_job(canonical, kind, total, policy)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok((StatusCode::ACCEPTED, Json(job.view())).into_response())
}

async fn field_to_string(mut field: axum::extract::multipart::Field<'_>, cap: usize) -> ApiResponse<String> {
    let mut data: Vec<u8> = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(|_| bad_request("malformed multipart field"))? {
        if data.len() + chunk.len() > cap {
            return Err(err(StatusCode::PAYLOAD_TOO_LARGE, "multipart field is too large"));
        }
        data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).map_err(|_| bad_request("multipart field is not valid UTF-8"))
}

async fn create_job_multipart(state: Arc<AppState>, request: Request<Body>) -> ApiResponse<Response> {
    use axum::extract::FromRequest;
    let mut multipart = Multipart::from_request(request, &())
        .await
        .map_err(|_| bad_request("malformed multipart/form-data body"))?;

    // Stage into a fresh job directory first; the job is registered only
    // after every validation passed, and the directory is removed on error.
    let job_id = state.jobs.new_job_id();
    let job_dir = state.cfg.jobs_dir().join(&job_id);
    tokio::fs::create_dir_all(&job_dir)
        .await
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, format!("could not create job directory: {e}")))?;
    let cleanup = CleanupDir(job_dir.clone());

    let mut operation: Option<String> = None;
    let mut dist_raw: Option<String> = None;
    let mut params_raw: Option<String> = None;
    let mut saved_len: Option<u64> = None;

    while let Some(field) = multipart.next_field().await.map_err(|_| bad_request("malformed multipart body"))? {
        match field.name() {
            Some("operation") => operation = Some(field_to_string(field, FIELD_TEXT_MAX).await?),
            Some("distNames") => dist_raw = Some(field_to_string(field, FIELD_JSON_MAX).await?),
            Some("params") => params_raw = Some(field_to_string(field, FIELD_JSON_MAX).await?),
            Some("file") => {
                if saved_len.is_some() {
                    return Err(bad_request("only one input file per job"));
                }
                let dest = job_dir.join("input.bin");
                let mut file = tokio::fs::File::create(&dest)
                    .await
                    .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, format!("could not stage upload: {e}")))?;
                let mut total: u64 = 0;
                let mut field = field;
                while let Some(chunk) = field.chunk().await.map_err(|_| bad_request("malformed file upload"))? {
                    total += chunk.len() as u64;
                    if total > state.cfg.max_upload_bytes {
                        return Err(err(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            format!("uploaded file exceeds the {} MB engine limit", state.cfg.max_upload_bytes / (1024 * 1024)),
                        ));
                    }
                    tokio::io::AsyncWriteExt::write_all(&mut file, &chunk)
                        .await
                        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, format!("could not stage upload: {e}")))?;
                }
                tokio::io::AsyncWriteExt::flush(&mut file).await.ok();
                saved_len = Some(total);
            }
            _ => {
                // Unknown fields are drained with a cap and ignored.
                field_to_string(field, FIELD_TEXT_MAX).await?;
            }
        }
    }

    let operation = operation.ok_or_else(|| bad_request("missing multipart field 'operation'"))?;
    check_operation(&operation)?;
    let total = saved_len.ok_or_else(|| bad_request("missing multipart file field 'file'"))?;
    if total == 0 {
        return Err(bad_request("the uploaded file is empty"));
    }
    let dist_names: Option<Vec<String>> = match &dist_raw {
        Some(raw) => Some(serde_json::from_str(raw).map_err(|e| unprocessable(format!("distNames must be a JSON array of strings: {e}")))?),
        None => None,
    };
    let params: Option<Vec<String>> = match &params_raw {
        Some(raw) => Some(serde_json::from_str(raw).map_err(|e| unprocessable(format!("params must be a JSON array of strings: {e}")))?),
        None => None,
    };
    let policy = policy_from(dist_names, params)?;
    let input_path = job_dir.join("input.bin");
    let kind = archive::sniff(&input_path).map_err(|e| match e {
        EngineError::Unsupported(m) => unprocessable(m),
        other => err(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    })?;

    let job = state
        .jobs
        .register_scan_job(job_id, job_dir.clone(), input_path, kind, total, policy)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    cleanup.forget();
    Ok((StatusCode::ACCEPTED, Json(job.view())).into_response())
}

/// Removes a staging job directory when the multipart handler bails out.
struct CleanupDir(PathBuf);
impl CleanupDir {
    fn forget(self) {
        std::mem::forget(self);
    }
}
impl Drop for CleanupDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn get_job(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResponse<Json<serde_json::Value>> {
    require_token(&headers, &state.cfg)?;
    let job = state.jobs.get(&id).ok_or_else(|| err(StatusCode::NOT_FOUND, "job not found"))?;
    Ok(Json(job.view()))
}

async fn cancel_job(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResponse<(StatusCode, Json<serde_json::Value>)> {
    require_token(&headers, &state.cfg)?;
    let job = state.jobs.get(&id).ok_or_else(|| err(StatusCode::NOT_FOUND, "job not found"))?;
    if job.state().is_finished() {
        return Err(err(StatusCode::CONFLICT, "job is already finished"));
    }
    state.jobs.cancel(&id);
    Ok((StatusCode::ACCEPTED, Json(job.view())))
}

async fn delete_job(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResponse<Json<serde_json::Value>> {
    require_token(&headers, &state.cfg)?;
    let job = state.jobs.get(&id).ok_or_else(|| err(StatusCode::NOT_FOUND, "job not found"))?;
    if !job.state().is_finished() {
        return Err(err(StatusCode::CONFLICT, "cancel the job before deleting it"));
    }
    state.jobs.delete(&id).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn get_result(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResponse<Response> {
    require_token(&headers, &state.cfg)?;
    let job = state.jobs.get(&id).ok_or_else(|| err(StatusCode::NOT_FOUND, "job not found"))?;
    if job.state() != JobState::Done {
        return Err(err(StatusCode::CONFLICT, "the result is not ready"));
    }
    let path = job.result_path();
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| err(StatusCode::NOT_FOUND, "result file is gone"))?;
    let size = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let stream = futures_util::stream::unfold(file, |mut file| async move {
        let mut buffer = vec![0u8; 64 * 1024];
        match file.read(&mut buffer).await {
            Ok(0) => None,
            Ok(n) => {
                buffer.truncate(n);
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buffer)), file))
            }
            Err(e) => Some((Err(e), file)),
        }
    });
    let body = Body::from_stream(stream);
    let mut response = Response::new(body);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Ok(value) = HeaderValue::from_str("attachment; filename=\"netact-scan-result.json\"") {
        response.headers_mut().insert(header::CONTENT_DISPOSITION, value);
    }
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&size.to_string()).unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    Ok(response)
}

pub fn router(cfg: Arc<EngineConfig>, jobs: Arc<JobManager>) -> Router {
    let origins = cfg.origins.clone();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _request: &axum::http::request::Parts| {
            origin
                .to_str()
                .map(|value| crate::config::origin_allowed_by(&origins, value))
                .unwrap_or(false)
        }))
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            axum::http::HeaderName::from_static("x-netact-engine-token"),
        ])
        .allow_private_network(true)
        .max_age(Duration::from_secs(600));

    let state = Arc::new(AppState { cfg, jobs });
    Router::new()
        .route("/health", get(health))
        .route("/capabilities", get(capabilities))
        .route("/jobs", post(create_job))
        .route("/jobs/{id}", get(get_job).delete(delete_job))
        .route("/jobs/{id}/cancel", post(cancel_job))
        .route("/jobs/{id}/result", get(get_result))
        .layer(axum::extract::DefaultBodyLimit::disable())
        .layer(cors)
        .with_state(state)
}

pub async fn serve(cfg: Arc<EngineConfig>) -> Result<(), EngineError> {
    let jobs = Arc::new(JobManager::new(cfg.clone()));
    jobs.sweep_expired();
    {
        let sweeper_jobs = jobs.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                sweeper_jobs.sweep_expired();
            }
        });
    }
    let app = router(cfg.clone(), jobs);

    let first = cfg.preferred_port;
    let attempts: Vec<u16> = if first == 0 {
        vec![0]
    } else {
        (0..=PORT_FALLBACK_RANGE).filter_map(|offset| first.checked_add(offset)).collect()
    };
    let mut last_error: Option<std::io::Error> = None;
    for port in attempts {
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => {
                let actual = listener.local_addr().map(|a| a.port()).unwrap_or(port);
                eprintln!(
                    "[netact-engine] listening on http://127.0.0.1:{actual} - data dir: {} - token file: {}",
                    cfg.data_dir.display(),
                    storage::token_file(&cfg.data_dir).display()
                );
                let _ = std::fs::write(storage::pid_file(&cfg.data_dir), std::process::id().to_string());
                return serve_on_listener(app, listener).await;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                last_error = Some(e);
                continue;
            }
            Err(e) => return Err(EngineError::Io(e)),
        }
    }
    Err(EngineError::message(format!(
        "no free loopback port in range {}..={} ({})",
        first,
        first.saturating_add(PORT_FALLBACK_RANGE),
        last_error.map(|e| e.to_string()).unwrap_or_default()
    )))
}

pub async fn serve_on_listener(app: Router, listener: tokio::net::TcpListener) -> Result<(), EngineError> {
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(EngineError::Io)
}
