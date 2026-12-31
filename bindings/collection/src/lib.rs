//! An in-process collection client backed by Blood and SQLite on Linux.
//! Open each collection on its own thread or share it on the opening
//! thread. Drop it to release the lock. Reopen on a transport failure,
//! then check the affected files before deciding whether to retry a save.
//!
//! `Collection::rescan` ingests changes made outside the application.
//! A record is a snapshot. Pass its revision to guard a later edit.
//! The host's private index lives in `.mdbase/blood`.
#![forbid(unsafe_code)]
mod data;
mod error;
mod ops;
pub use data::*;
pub use error::{Error, HostKind, Result};
pub use ops::*;

use mdbase_blood::{Engine, Session};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    fmt, io,
    path::{Path, PathBuf},
};

pub const CONFIG_FILE: &str = "mdbase.yaml";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Default)]
pub struct InitOptions {
    pub name: Option<String>,
    pub timezone: Option<String>,
}

/// How to decide a single replacement of an existing note at the same path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitMode {
    /// The default file journal with its own commit marker.
    Journal,
    /// Decide an eligible replacement in the same transaction as its record.
    Sqlite,
}

/// Persistent journal mode for the folder's SQLite state, independent of
/// file verification and the recoverable Markdown journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateJournal {
    /// Local filesystem with all clients on the same machine.
    Wal,
    /// Use SQLite's rollback journal.
    Delete,
}

#[derive(Debug, Clone)]
pub struct OpenOptions {
    root: PathBuf,
    state_dir: Option<PathBuf>,
    options: Value,
}

fn path_text(path: &Path) -> Result<&str> {
    path.to_str()
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .ok_or_else(|| Error::InvalidPath {
            path: path.display().to_string(),
            reason: "expected a nonempty UTF-8 path".into(),
        })
}

fn detected_zone() -> Option<String> {
    let valid = |s: &String| {
        let path = Path::new(s);
        !s.is_empty()
            && !path.is_absolute()
            && path
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
            && Path::new("/usr/share/zoneinfo").join(path).is_file()
    };
    std::env::var("TZ")
        .ok()
        .filter(valid)
        .or_else(|| {
            let link = std::fs::read_link("/etc/localtime").ok()?;
            let (_, zone) = link.to_str()?.split_once("zoneinfo/")?;
            Some(zone.to_owned()).filter(valid)
        })
        .or_else(|| {
            std::fs::read_to_string("/etc/timezone")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(valid)
        })
}

impl OpenOptions {
    pub fn state_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.state_dir = Some(path.into());
        self
    }
    /// Select the decision protocol for this handle. Outside edit checks
    /// are unchanged. Creates, moves and batches retain the file marker.
    pub fn commit_mode(mut self, mode: CommitMode) -> Self {
        self.options["commit_mode"] = match mode {
            CommitMode::Journal => "journal",
            CommitMode::Sqlite => "sqlite",
        }
        .into();
        self
    }
    /// Persist this mode when opening. Omitting it keeps the stored mode.
    pub fn state_journal(mut self, mode: StateJournal) -> Self {
        self.options["state_journal"] = match mode {
            StateJournal::Wal => "wal",
            StateJournal::Delete => "delete",
        }
        .into();
        self
    }
    pub fn take_over(mut self, yes: bool) -> Self {
        self.options["take_over"] = yes.into();
        self
    }
    pub fn constrained(mut self) -> Self {
        self.options["constrained"] = true.into();
        self
    }
    pub fn timezone(mut self, tz: impl Into<String>) -> Self {
        self.options["timezone"] = Value::String(tz.into());
        self
    }
    /// The host accepts this metadata for compatibility. There is no
    /// daemon connection or remote registration in a local folder.
    pub fn client(mut self, name: impl Into<String>, version: impl Into<String>) -> Self {
        self.options["client"] = json!([name.into(), version.into()]);
        self
    }
    /// Use Linux directory notifications plus target and resource reads for
    /// ordinary updates. Use the default if outside writers can use mmap,
    /// external hard links or network storage. Other platforms fall back to
    /// the full comparison.
    pub fn check_with_events(mut self) -> Self {
        self.options["write_check"] = "events".into();
        self
    }
    /// Opt in to checking only touched records and known resources on
    /// non-structural writes. Use the default for whole-folder checks.
    pub fn check_targets_only(mut self) -> Self {
        self.options["write_check"] = "targets".into();
        self
    }
    pub fn open(mut self) -> Result<Collection> {
        let root = path_text(&self.root)?;
        if let Some(dir) = self.state_dir {
            self.options["state_dir"] = path_text(&dir)?.into();
        }
        let input = json!({"root":root,"options":self.options});
        let (mut session, reply) = Engine::new()?.open_folder(&input.to_string())?;
        let canonical: String = decode(&self.root, "open", serde_json::from_str(&reply)?)?;
        let root = PathBuf::from(canonical);
        let catalog = request(&mut session, &root, "catalog", json!({}))?;
        Ok(Collection {
            root,
            session: RefCell::new(session),
            catalog: RefCell::new(catalog),
        })
    }
}

fn decode<T: DeserializeOwned>(root: &Path, method: &str, mut reply: Value) -> Result<T> {
    if let Some(e) = reply.get_mut("error") {
        let problem: error::Problem = serde_json::from_value(e.take())?;
        return Err(problem.into_error(root, method));
    }
    let value = reply
        .get_mut("ok")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing result from Blood"))?;
    Ok(serde_json::from_value(value.take())?)
}
fn request<T: DeserializeOwned>(
    session: &mut Session,
    root: &Path,
    name: &str,
    input: Value,
) -> Result<T> {
    let reply = session.call(&json!({"name":name,"input":input}))?;
    decode(root, name, reply)
}

pub struct Collection {
    root: PathBuf,
    session: RefCell<Session>,
    catalog: RefCell<Catalog>,
}
impl fmt::Debug for Collection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Collection")
            .field("root", &self.root)
            .finish_non_exhaustive()
    }
}
impl Collection {
    pub fn builder(root: impl AsRef<Path>) -> OpenOptions {
        OpenOptions {
            root: root.as_ref().into(),
            state_dir: None,
            options: json!({"preserve_order": !cfg!(feature = "node-maps")}),
        }
    }
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        Self::builder(root).open()
    }
    pub fn init(root: impl AsRef<Path>, options: InitOptions) -> Result<Self> {
        let mut builder = Self::builder(root);
        builder.options["init"] =
            json!({"name":options.name,"timezone":options.timezone.or_else(detected_zone)});
        builder.open()
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn close(self) {
        drop(self);
    }
    pub fn try_close(self) -> Result<()> {
        Ok(self.session.into_inner().close()?)
    }
    /// Access an additional host method through its JSON frame.
    pub fn call(&self, name: &str, input: Value) -> Result<Value> {
        let reply = self.send(name, input)?;
        if matches!(name, "rescan" | "settle" | "resolve_hold") {
            self.refresh_catalog()?;
        }
        Ok(reply)
    }
    fn send<T: DeserializeOwned>(&self, name: &str, input: Value) -> Result<T> {
        request(&mut self.session.borrow_mut(), &self.root, name, input)
    }
    fn target<T: DeserializeOwned>(&self, name: &str, target: impl Into<Target>) -> Result<T> {
        self.send(name, json!({"target":target.into().encode()}))
    }
    fn refresh_catalog(&self) -> Result<()> {
        *self.catalog.borrow_mut() = self.send("catalog", json!({}))?;
        Ok(())
    }
    /// Last catalog accepted at open, rescan or settle.
    pub fn catalog(&self) -> Catalog {
        self.catalog.borrow().clone()
    }
    pub fn types(&self) -> Vec<String> {
        self.catalog
            .borrow()
            .types()
            .iter()
            .map(|t| t.name.clone())
            .collect()
    }
    pub fn get(&self, target: impl Into<Target>) -> Result<Option<Record>> {
        self.target("get", target)
    }
    pub fn document(&self, target: impl Into<Target>) -> Result<Option<String>> {
        self.target("document", target)
    }
    pub fn links(&self, target: impl Into<Target>) -> Result<Links> {
        self.target("links", target)
    }
    pub fn query(&self, query: impl Into<Query>) -> Result<Page> {
        self.send("query", json!({"query":query.into().to_json()}))
    }
    pub fn validate_one(&self, target: impl Into<Target>) -> Result<Vec<Issue>> {
        self.target("validate_one", target)
    }
    pub fn validate(&self) -> Result<Vec<(String, Vec<Issue>)>> {
        #[derive(Deserialize)]
        struct Line {
            path: String,
            issues: Vec<Issue>,
        }
        let lines: Vec<Line> = self.send("validate", json!({}))?;
        Ok(lines
            .into_iter()
            .map(|line| (line.path, line.issues))
            .collect())
    }
    pub fn changes(&self, cursor: Option<&str>) -> Result<Changes> {
        self.send(
            "changes",
            cursor.map_or_else(|| json!({}), |value| json!({"cursor":value})),
        )
    }
    pub fn holds(&self) -> Result<Vec<Hold>> {
        self.send("holds", json!({}))
    }
    pub fn resolve_hold(&self, id: RecordId, how: Resolution) -> Result<()> {
        let (how, text) = match how {
            Resolution::KeepMine => ("keep_mine", None),
            Resolution::TakeTheirs => ("take_theirs", None),
            Resolution::KeepBoth => ("keep_both", None),
            Resolution::Use(body) => ("use", Some(body)),
            Resolution::Delete => ("delete", None),
        };
        let mut input = json!({"id":id,"how":how});
        if let Some(body) = text {
            input["text"] = body.into();
        }
        self.send::<()>("resolve_hold", input)?;
        self.refresh_catalog()
    }
    pub fn status(&self) -> Result<Status> {
        self.send("status", json!({}))
    }
    pub fn rescan(&self) -> Result<()> {
        self.send::<()>("rescan", json!({}))?;
        self.refresh_catalog()
    }
    pub fn settle(&self, max_wait_ms: u64) -> Result<bool> {
        let ok = self.send("settle", json!({"maxWaitMs":max_wait_ms}))?;
        self.refresh_catalog()?;
        Ok(ok)
    }
    fn single(&self, op: impl Into<Op>) -> Result<Record> {
        self.apply(op)?
            .into_iter()
            .next()
            .ok_or_else(|| Error::Engine {
                code: "missing_record".into(),
                help: "Reopen before retrying.".into(),
                message: "An accepted edit returned no record. Reopen before retrying.".into(),
            })
    }
    pub fn create(&self, op: Create) -> Result<Record> {
        self.single(op)
    }
    pub fn update(&self, op: Update) -> Result<Record> {
        self.single(op)
    }
    pub fn replace(&self, op: Replace) -> Result<Record> {
        self.single(op)
    }
    pub fn rename(&self, from: impl Into<Target>, to: impl Into<String>) -> Result<Record> {
        self.single(Rename::new(from, to))
    }
    pub fn delete(&self, target: impl Into<Target>) -> Result<()> {
        self.apply(Delete::at(target))?;
        Ok(())
    }
    pub fn apply(&self, op: impl Into<Op>) -> Result<Vec<Record>> {
        self.send("apply", json!({"ops":[op.into().encode()]}))
    }
    pub fn batch(&self, ops: impl IntoIterator<Item = Op>) -> Result<Vec<Record>> {
        let ops: Vec<_> = ops.into_iter().map(Op::encode).collect();
        self.send("batch", json!({"ops":ops}))
    }
}
