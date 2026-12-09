use crate::config::{EngineConfig, TOKEN_HEADER};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::Serialize;

#[derive(Serialize)]
pub struct ApiError {
    pub error: String,
}

pub type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

pub fn unauthorized(message: &str) -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::UNAUTHORIZED,
        Json(ApiError {
            error: message.to_string(),
        }),
    )
}

/// Constant-time equality for the pairing token (lengths are not secret).
fn token_equal(expected: &str, presented: &str) -> bool {
    let a = expected.as_bytes();
    let b = presented.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// Every sensitive endpoint requires the pairing token, presented either as
/// `x-netact-engine-token: <token>` or `Authorization: Bearer <token>`.
/// `/health` and `/capabilities` are intentionally open (they expose no data
/// and no filesystem access) so the website can detect the engine first.
pub fn require_token(headers: &HeaderMap, cfg: &EngineConfig) -> ApiResult<()> {
    let presented = headers
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .map(|s| s.trim().to_string())
        });
    match presented {
        Some(token) if token_equal(&cfg.token, &token) => Ok(()),
        _ => Err(unauthorized(
            "This local engine requires its pairing token. Run `netact-engine token` locally and paste the token into the website once.",
        )),
    }
}
