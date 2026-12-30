use super::{Engine, Session, invalid};
use serde_json::{Value, json};
use std::{fmt, io};

/// Distinguishes a failed native call or JSON conversion from the complete
/// rejection returned by Blood. Even an unsuccessful batch carries the
/// result of each operation for inspection.
#[derive(Debug)]
pub enum CollectionError {
    Transport(io::Error),
    Rejected(Value),
}

impl fmt::Display for CollectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(e) => e.fmt(f),
            Self::Rejected(reply) => {
                let code = reply["error"]["code"]
                    .as_str()
                    .or_else(|| {
                        reply["results"]
                            .as_array()?
                            .iter()
                            .find_map(|r| r["error"]["code"].as_str())
                    })
                    .unwrap_or("operation_failed");
                write!(f, "Blood rejected the request ({code})")
            }
        }
    }
}
impl std::error::Error for CollectionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(e) => Some(e),
            Self::Rejected(_) => None,
        }
    }
}
impl From<io::Error> for CollectionError {
    fn from(error: io::Error) -> Self {
        Self::Transport(error)
    }
}

impl Session {
    /// Send one complete session command, preserving domain rejections.
    /// Supports collection, typed history, replica and planner sessions.
    pub fn call(&mut self, command: &Value) -> io::Result<Value> {
        let input = serde_json::to_vec(command)?;
        Ok(serde_json::from_slice(&self.exchange(&input)?)?)
    }
}

/// A versioned snapshot with no implicit disk writes. All successful
/// responses keep the original JSON shape, including changes and diagnostics.
pub struct Collection {
    session: Session,
    version: u64,
    usable: bool,
}
type Result<T> = std::result::Result<T, CollectionError>;

impl Collection {
    /// Open a JSON object mapping collection-relative paths to UTF-8 source.
    pub fn open(files: Value) -> Result<Self> {
        Self::open_in(&Engine::new()?, files, None)
    }

    /// Optional mtimes are Unix milliseconds keyed by the same paths.
    pub fn open_in(engine: &Engine, files: Value, mtimes: Option<Value>) -> Result<Self> {
        let mut me = Self {
            session: engine.session()?,
            version: 0,
            usable: true,
        };
        let mut input = json!({"action":"open"});
        input["files"] = files;
        if let Some(times) = mtimes {
            input["mtimes"] = times;
        }
        me.apply(input)?;
        Ok(me)
    }

    /// Version of the last successful command.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// Return the complete source map and available modification times.
    pub fn snapshot(&mut self) -> Result<Value> {
        self.apply(json!({"action":"snapshot", "include_mtimes":true}))
    }

    /// Execute operations against a temporary snapshot, then discard it.
    pub fn plan(&mut self, operations: Vec<Value>) -> Result<Value> {
        self.batch("plan", self.version, operations)
    }

    /// Apply a group of operations atomically to this in-memory snapshot.
    pub fn run(&mut self, operations: Vec<Value>) -> Result<Value> {
        self.run_if(self.version, operations)
    }

    /// Run a group only if the snapshot still matches the observed version.
    pub fn run_if(&mut self, version: u64, operations: Vec<Value>) -> Result<Value> {
        self.batch("run", version, operations)
    }

    /// Single-operation convenience for reads, queries and writes. Use
    /// `run` when you need the complete list of affected source files.
    pub fn execute(&mut self, operation: Value) -> Result<Value> {
        let mut reply = self.run(vec![operation])?;
        reply["results"]
            .as_array_mut()
            .and_then(Vec::pop)
            .ok_or_else(|| invalid("missing operation response").into())
    }

    /// Apply source replacements and deletions (JSON null) from the host.
    pub fn sync(&mut self, version: u64, changes: Value, mtimes: Option<Value>) -> Result<Value> {
        let mut input = json!({"action":"sync","if_version":version});
        input["changes"] = changes;
        if let Some(times) = mtimes {
            input["mtimes"] = times;
        }
        self.apply(input)
    }

    pub fn close(self) -> io::Result<()> {
        self.session.close()
    }

    fn batch(&mut self, action: &str, version: u64, operations: Vec<Value>) -> Result<Value> {
        let mut input = json!({"action":action, "if_version":version});
        input["operations"] = Value::Array(operations);
        self.apply(input)
    }

    fn apply(&mut self, input: Value) -> Result<Value> {
        if !self.usable {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "discard session after a transport failure",
            )
            .into());
        }
        self.usable = false;
        let reply = self.session.call(&input)?;
        let version = reply["version"]
            .as_u64()
            .ok_or_else(|| invalid("missing snapshot version"))?;
        let valid = reply["valid"]
            .as_bool()
            .ok_or_else(|| invalid("missing snapshot validity"))?;
        if !valid && version != self.version {
            return Err(invalid("rejected command advanced the snapshot").into());
        }
        self.version = version;
        self.usable = true;
        if valid {
            Ok(reply)
        } else {
            Err(CollectionError::Rejected(reply))
        }
    }
}
