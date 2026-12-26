use thiserror::Error;

#[derive(Debug, Error)]
pub enum ClueDocsError {
    #[error("{0}")]
    Message(String),
    #[error("The requested item could not be found.")]
    NotFound,
    #[error("That path is not valid: {0}")]
    InvalidPath(String),
    #[error("This search cannot run: {0}")]
    InvalidQuery(String),
    #[error("The index is busy. Please wait for the current operation to finish.")]
    Busy,
    #[error("Indexing was cancelled.")]
    Cancelled,
    #[error("File system error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Local database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("Data format error: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("Export error: {0}")]
    Export(String),
}

pub type Result<T> = std::result::Result<T, ClueDocsError>;

impl ClueDocsError {
    pub fn message(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }
}

