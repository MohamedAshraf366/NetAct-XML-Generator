use thiserror::Error;

/// Errors surfaced by the engine. Messages are written for end users: they never
/// contain the pairing token or other secrets, and paths are only echoed for
/// files the caller themselves supplied.
#[derive(Debug, Error)]
pub enum EngineError {
    #[error("cancelled")]
    Cancelled,

    #[error("invalid request: {0}")]
    Validation(String),

    #[error("unsupported: {0}")]
    Unsupported(String),

    #[error("{0}")]
    Message(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl EngineError {
    pub fn validation(message: impl Into<String>) -> Self {
        EngineError::Validation(message.into())
    }
    pub fn unsupported(message: impl Into<String>) -> Self {
        EngineError::Unsupported(message.into())
    }
    pub fn message(message: impl Into<String>) -> Self {
        EngineError::Message(message.into())
    }
}

pub type EngineResult<T> = Result<T, EngineError>;
