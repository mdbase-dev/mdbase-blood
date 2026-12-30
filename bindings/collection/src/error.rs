use crate::Issue;
use serde::Deserialize;
use std::{
    fmt, io,
    path::{Path, PathBuf},
};

pub type Result<T, E = Error> = std::result::Result<T, E>;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKind {
    Library,
    Daemon,
    Obsidian,
    Other(String),
}
impl From<String> for HostKind {
    fn from(host: String) -> Self {
        match host.as_str() {
            "library" => Self::Library,
            "obsidian" => Self::Obsidian,
            "daemon" => Self::Daemon,
            _ => Self::Other(host),
        }
    }
}
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    NotACollection {
        root: PathBuf,
    },
    AlreadyHosted {
        root: PathBuf,
        host: Option<HostKind>,
        stale: bool,
    },
    InvalidPath {
        path: String,
        reason: String,
    },
    NotFound {
        target: String,
    },
    Conflict {
        reason: String,
        message: String,
        help: String,
    },
    Rejected {
        code: String,
        reason: Option<String>,
        message: String,
        issues: Vec<Issue>,
        help: String,
    },
    Query {
        code: String,
        message: String,
        location: Option<String>,
        help: String,
    },
    Engine {
        code: String,
        message: String,
        help: String,
    },
    Store(String),
    Io(io::Error),
}
#[derive(Deserialize)]
pub(crate) struct Problem {
    code: String,
    message: String,
    help: String,
    host: Option<String>,
    stale: Option<bool>,
    location: Option<String>,
    target: Option<String>,
    reason: Option<String>,
    path: Option<String>,
    issues: Option<Vec<Issue>>,
}
impl Problem {
    pub(crate) fn into_error(self, path: &Path, method: &str) -> Error {
        let Self {
            code,
            message,
            help,
            reason,
            issues,
            host,
            stale,
            path: target_path,
            target,
            location,
        } = self;
        match code.as_str() {
            "not_a_collection" => Error::NotACollection { root: path.into() },
            "already_hosted" => Error::AlreadyHosted {
                root: path.into(),
                host: host.map(Into::into),
                stale: stale.unwrap_or(false),
            },
            "invalid_path" => Error::InvalidPath {
                path: target_path.unwrap_or_else(|| path.display().to_string()),
                reason: reason.unwrap_or(message),
            },
            "not_found" => Error::NotFound {
                target: target.unwrap_or_else(|| "?".into()),
            },
            "conflict" => Error::Conflict {
                reason: reason.unwrap_or_else(|| "concurrent_modification".into()),
                message,
                help,
            },
            "store" => Error::Store(message),
            "io" => Error::Io(io::Error::other(message)),
            "invalid_query" | "invalid_expression" | "invalid_timezone" if method == "query" => {
                Error::Query {
                    code,
                    message,
                    location,
                    help,
                }
            }
            "invalid_request" | "invalid_record" | "forbidden" => Error::Rejected {
                code,
                reason,
                message,
                issues: issues.unwrap_or_default(),
                help,
            },
            _ if issues.is_some() => Error::Rejected {
                code,
                reason,
                message,
                issues: issues.unwrap_or_default(),
                help,
            },
            _ => Error::Engine {
                code,
                message,
                help,
            },
        }
    }
}
impl Error {
    pub fn code(&self) -> &str {
        match self {
            Self::NotACollection { .. } => "not_a_collection",
            Self::AlreadyHosted { .. } => "already_hosted",
            Self::InvalidPath { .. } => "invalid_path",
            Self::NotFound { .. } => "not_found",
            Self::Conflict { .. } => "conflict",
            Self::Store(_) => "store",
            Self::Io(_) => "io",
            Self::Rejected { code, .. } | Self::Query { code, .. } | Self::Engine { code, .. } => {
                code
            }
        }
    }
    pub fn help(&self) -> String {
        match self {
            Self::NotACollection { .. } => {
                "Use Collection::init to create a collection or select an existing root."
            }
            Self::AlreadyHosted { .. } => {
                "Close the other host first. Use take_over only after confirming it is gone."
            }
            Self::InvalidPath { .. } => {
                "Check the collection-relative path and directory permissions."
            }
            Self::NotFound { .. } => {
                "Check the path (it is exact and case-sensitive) or create the record."
            }
            Self::Rejected { help, .. }
            | Self::Query { help, .. }
            | Self::Conflict { help, .. }
            | Self::Engine { help, .. } => help,
            Self::Store(_) | Self::Io(_) => {
                "Check the folder before retrying. Reopen if a write may have committed."
            }
        }
        .into()
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotACollection { root } => {
                write!(f, "no collection at {}. {}", root.display(), self.help())
            }
            Self::AlreadyHosted { root, host, .. } => write!(
                f,
                "{} is already hosted ({host:?}). {}",
                root.display(),
                self.help()
            ),
            Self::InvalidPath { path, reason } => write!(f, "invalid path {path}: {reason}"),
            Self::NotFound { target } => write!(f, "no record at {target}. {}", self.help()),
            Self::Conflict { message, .. }
            | Self::Query { message, .. }
            | Self::Engine { message, .. }
            | Self::Rejected { message, .. }
            | Self::Store(message) => f.write_str(message),
            Self::Io(e) => e.fmt(f),
        }
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        if let Self::Io(e) = self {
            Some(e)
        } else {
            None
        }
    }
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::Io(io::Error::new(io::ErrorKind::InvalidData, e))
    }
}
