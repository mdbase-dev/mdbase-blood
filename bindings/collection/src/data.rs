//! Types returned by the folder host. The host computes all record IDs,
//! materialized values, revision checks, link resolution and validation.
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use std::{fmt, str::FromStr};

fn parse_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    if s.len() != 2 * N || !s.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = [0; N];
    for (i, value) in bytes.iter_mut().enumerate() {
        *value = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(bytes)
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RecordId(pub [u8; 16]);
impl RecordId {
    pub fn parse(s: &str) -> Option<Self> {
        if s.len() == 32 {
            return parse_hex(s).map(Self);
        }
        if s.len() != 36 || ![8, 13, 18, 23].iter().all(|&i| s.as_bytes()[i] == b'-') {
            return None;
        }
        parse_hex(&s.replace('-', "")).map(Self)
    }
}
impl fmt::Display for RecordId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (i, byte) in self.0.iter().enumerate() {
            if matches!(i, 4 | 6 | 8 | 10) {
                f.write_str("-")?;
            }
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Revision(pub [u8; 32]);
impl Revision {
    pub fn parse(s: &str) -> Option<Self> {
        parse_hex(s.strip_prefix("sha256:").unwrap_or(s)).map(Self)
    }
}
impl fmt::Display for Revision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("sha256:")?;
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

macro_rules! string_value {
    ($name:ident, $error:literal) => {
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                fmt::Display::fmt(self, f)
            }
        }
        impl FromStr for $name {
            type Err = &'static str;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::parse(s).ok_or($error)
            }
        }
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.collect_str(self)
            }
        }
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                String::deserialize(d)?
                    .parse()
                    .map_err(serde::de::Error::custom)
            }
        }
    };
}
string_value!(RecordId, "invalid record id");
string_value!(Revision, "invalid revision");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
}
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Issue {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub location: Option<String>,
    #[serde(rename = "type")]
    pub type_name: Option<String>,
    pub details: Option<Value>,
}
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Record {
    pub id: RecordId,
    pub path: String,
    pub revision: Revision,
    pub frontmatter: Map<String, Value>,
    pub effective: Option<Map<String, Value>>,
    pub body: Option<String>,
    pub document: Option<String>,
    pub types: Vec<String>,
    pub issues: Vec<Issue>,
}
impl Record {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.frontmatter.get(key)
    }
}
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Page {
    pub records: Vec<Record>,
    pub complete: bool,
    pub issues: Vec<Issue>,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Status {
    pub pending: u64,
    pub holds: u64,
    pub unresolved: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Links {
    pub outgoing: Vec<OutgoingLink>,
    pub backlinks: Vec<RecordId>,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OutgoingLink {
    pub target: String,
    pub resolved: Option<RecordId>,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Hold {
    pub id: RecordId,
    pub path: String,
    pub reason: String,
    pub since: i64,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    KeepMine,
    TakeTheirs,
    Use(String),
    Delete,
    KeepBoth,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Put,
    Remove,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Change {
    pub id: RecordId,
    pub path: String,
    pub kind: ChangeKind,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Changes {
    pub changes: Vec<Change>,
    pub cursor: String,
    pub reset: bool,
}

/// This is the hosted catalog summary. It contains no Rust schema engine.
#[derive(Debug, Clone, Deserialize)]
pub struct Catalog {
    valid: bool,
    spec_version: Option<String>,
    types: Vec<Type>,
    contracts: Vec<Contract>,
    issues: Vec<CatalogIssue>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct Type {
    pub name: String,
    #[serde(rename = "path")]
    pub source_path: String,
    pub version: Option<u64>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct Contract {
    pub id: String,
    pub version: String,
    pub contract_type: String,
    pub digest: String,
    #[serde(rename = "path")]
    pub source_path: String,
}
#[derive(Debug, Clone, Deserialize)]
pub struct CatalogIssue {
    pub code: String,
    pub message: String,
    pub location: Option<String>,
    #[serde(rename = "type")]
    pub type_name: Option<String>,
}
impl Catalog {
    pub fn is_valid(&self) -> bool {
        self.valid
    }
    pub fn spec_version(&self) -> Option<&str> {
        self.spec_version.as_deref()
    }
    pub fn types(&self) -> &[Type] {
        &self.types
    }
    pub fn contracts(&self) -> &[Contract] {
        &self.contracts
    }
    pub fn issues(&self) -> &[CatalogIssue] {
        &self.issues
    }
}
