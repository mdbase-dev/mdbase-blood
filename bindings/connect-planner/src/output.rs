//! A malformed response fails the host call. The adapter never turns missing
//! fields into empty effects, and never converts an unknown conflict to null.
use super::{Decision, Json, PROTOCOL, invalid};
use mdbn_core::{
    ids::{Hash, Uuid},
    intent::{
        AttachmentContentV1, AttachmentRefV1, BlobRef, FileContent, FileInclusion, MediaClass,
    },
    plan::{
        Alias, BaseTextFill, BrokenLink, ConflictKind, ConflictValue, Effect, LinkRewrite, Planned,
        RecordIssue, RecordedConflict, RejectCode, Rejection, Status,
    },
    validate::{Issue, Severity, Tier},
    value::{Map, Value},
};
use serde::Deserialize;
use std::io;

#[derive(Deserialize)]
#[serde(try_from = "String")]
struct Id(Uuid);
impl TryFrom<String> for Id {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        Uuid::parse(&s).map(Id).ok_or("invalid id")
    }
}
#[derive(Deserialize)]
#[serde(try_from = "String")]
struct Digest(Hash);
impl TryFrom<String> for Digest {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        Hash::parse(&s).map(Digest).ok_or("invalid digest")
    }
}
pub(super) fn value(v: Json) -> io::Result<Value> {
    Ok(match v {
        Json::Null => Value::Null,
        Json::Bool(b) => Value::Bool(b),
        Json::Number(n) if n.is_f64() => Value::Float(n.as_f64().unwrap()),
        Json::Number(n) => Value::Int(
            n.as_i64()
                .ok_or_else(|| invalid("integer outside field domain"))?,
        ),
        Json::String(s) => Value::Text(s),
        Json::Array(a) => Value::List(a.into_iter().map(value).collect::<io::Result<_>>()?),
        Json::Object(entries) => {
            let mut m = Map::new();
            for (k, v) in entries {
                m.insert(k, value(v)?);
            }
            Value::Map(m)
        }
    })
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Descriptor {
    Blob {
        revision: Digest,
        size: u64,
        blob_id: Digest,
        id_epoch: u64,
        part_size: u64,
    },
    AttachmentV1 {
        revision: Digest,
        size: u64,
        collection: Id,
        key_epoch: u64,
        attachment_id: Digest,
        manifest_hash: Digest,
    },
}
impl Descriptor {
    fn content(self) -> FileContent {
        match self {
            Self::Blob {
                revision,
                size,
                blob_id,
                id_epoch,
                part_size,
            } => FileContent::Blob(BlobRef {
                plain_hash: revision.0,
                size,
                blob_id: blob_id.0.0,
                id_epoch,
                part_size,
            }),
            Self::AttachmentV1 {
                revision,
                size,
                collection,
                key_epoch,
                attachment_id,
                manifest_hash,
            } => FileContent::AttachmentV1(AttachmentContentV1 {
                reference: AttachmentRefV1 {
                    collection: collection.0,
                    key_epoch,
                    attachment_id: attachment_id.0.0,
                    manifest_cipher_hash: manifest_hash.0,
                },
                whole_plain_hash: revision.0,
                total_plain_bytes: size,
            }),
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    include: Vec<String>,
    exclude: Vec<String>,
    max_size: Option<u64>,
}
impl Settings {
    fn convert(self) -> io::Result<FileInclusion> {
        let include = self
            .include
            .iter()
            .map(|s| {
                Ok(match s.as_str() {
                    "image" => MediaClass::Image,
                    "audio" => MediaClass::Audio,
                    "video" => MediaClass::Video,
                    "pdf" => MediaClass::Pdf,
                    "other" => MediaClass::Other,
                    _ => return Err(invalid("unknown inclusion setting")),
                })
            })
            .collect::<io::Result<_>>()?;
        Ok(FileInclusion {
            include,
            exclude: self.exclude,
            max_size: self.max_size,
        })
    }
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    PutRecord {
        id: Id,
        path: String,
        document: String,
    },
    RemoveRecord {
        id: Id,
        path: String,
    },
    PutResource {
        path: String,
        document: String,
    },
    RemoveResource {
        path: String,
    },
    PutFile {
        id: Id,
        path: String,
        content: Descriptor,
    },
    PutAttachmentFile {
        id: Id,
        path: String,
        content: Descriptor,
        mtime: Option<i64>,
    },
    PutUnindexedMarkdown {
        id: Id,
        path: String,
        content: Descriptor,
    },
    ReindexUnindexedMarkdown {
        id: Id,
        path: String,
        document: String,
    },
    ReindexOrdinaryFile {
        id: Id,
        path: String,
        document: String,
    },
    RemoveFile {
        id: Id,
        path: String,
    },
    PutSettings {
        settings: Settings,
    },
}
impl Change {
    fn convert(self) -> io::Result<Effect> {
        Ok(match self {
            Self::PutRecord {
                id: Id(id),
                path,
                document: doc,
            } => Effect::PutRecord { id, path, doc },
            Self::RemoveRecord { id: Id(id), path } => Effect::RemoveRecord { id, path },
            Self::PutResource {
                path,
                document: doc,
            } => Effect::PutResource { path, doc },
            Self::RemoveResource { path } => Effect::RemoveResource { path },
            Self::PutFile {
                id: Id(id),
                path,
                content,
            } => {
                let FileContent::Blob(blob) = content.content() else {
                    return Err(invalid("blob expected"));
                };
                Effect::PutFile { id, path, blob }
            }
            Self::PutAttachmentFile {
                id: Id(id),
                path,
                content,
                mtime,
            } => {
                let FileContent::AttachmentV1(content) = content.content() else {
                    return Err(invalid("attachment expected"));
                };
                Effect::PutAttachmentFile {
                    id,
                    path,
                    content,
                    mtime,
                }
            }
            Self::PutUnindexedMarkdown {
                id: Id(id),
                path,
                content,
            } => Effect::PutUnindexedMarkdown {
                id,
                path,
                content: content.content(),
            },
            Self::ReindexUnindexedMarkdown {
                id: Id(id),
                path,
                document: doc,
            } => Effect::ReindexUnindexedMarkdown { id, path, doc },
            Self::ReindexOrdinaryFile {
                id: Id(id),
                path,
                document: doc,
            } => Effect::ReindexOrdinaryFile { id, path, doc },
            Self::RemoveFile { id: Id(id), path } => Effect::RemoveFile { id, path },
            Self::PutSettings { settings } => Effect::PutSettings(settings.convert()?),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Side {
    Missing(bool),
    Deleted(bool),
    Text(String),
    Value(Json),
    File(Descriptor),
    UnindexedMarkdown(Descriptor),
}
impl Side {
    fn convert(self) -> io::Result<ConflictValue> {
        Ok(match self {
            Self::Missing(true) => ConflictValue::Missing,
            Self::Deleted(true) => ConflictValue::Deleted,
            Self::Missing(false) | Self::Deleted(false) => {
                return Err(invalid("invalid absence marker"));
            }
            Self::Text(s) => ConflictValue::Text(s),
            Self::Value(v) => ConflictValue::Value(value(v)?),
            Self::File(file) => match file.content() {
                FileContent::Blob(blob) => ConflictValue::Blob(blob),
                FileContent::AttachmentV1(content) => ConflictValue::Attachment(content),
            },
            Self::UnindexedMarkdown(content) => ConflictValue::UnindexedMarkdown(content.content()),
        })
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Conflict {
    kind: String,
    id: Id,
    field: Option<String>,
    base: Option<Side>,
    kept: Side,
    lost: Side,
}
impl Conflict {
    fn convert(self) -> io::Result<RecordedConflict> {
        let kind = match self.kind.as_str() {
            "field" => ConflictKind::Field,
            "frontmatter" => ConflictKind::Frontmatter,
            "body" => ConflictKind::Body,
            "path" => ConflictKind::Path,
            "delete" => ConflictKind::Delete,
            "file" => ConflictKind::File,
            _ => return Err(invalid("unknown conflict kind")),
        };
        Ok(RecordedConflict {
            kind,
            id: self.id.0,
            field: self.field,
            base: self.base.map(Side::convert).transpose()?,
            kept: self.kept.convert()?,
            lost: self.lost.convert()?,
        })
    }
}
#[derive(Deserialize)]
struct Move {
    path: String,
    id: Id,
}
#[derive(Deserialize)]
struct Fill {
    op_index: u32,
    text: String,
}
#[derive(Deserialize)]
struct Rewrite {
    op_index: u32,
    id: Id,
    path: String,
    field: Option<String>,
    old_value: String,
    new_value: String,
}
#[derive(Deserialize)]
struct Broken {
    op_index: u32,
    target: Id,
    id: Id,
    path: String,
    field: Option<String>,
    value: String,
}
#[derive(Deserialize)]
struct Diagnostic {
    id: Option<Id>,
    code: String,
    message: Option<String>,
    path: Option<String>,
    location: Option<String>,
    field: Option<String>,
    severity: Option<String>,
    tier: Option<String>,
    reason: Option<String>,
    details: Option<Json>,
    #[serde(rename = "type")]
    type_name: Option<String>,
}
impl Diagnostic {
    fn issue(self, default: Severity) -> io::Result<Issue> {
        let severity = match self.severity.as_deref() {
            None => default,
            Some("error") => Severity::Error,
            Some("warning") => Severity::Warning,
            _ => return Err(invalid("unknown issue severity")),
        };
        let tier = match self.tier.as_deref() {
            Some("request") => Tier::Request,
            Some("cross_record") => Tier::CrossRecord,
            Some(_) => return Err(invalid("unknown issue tier")),
            None => match self.code.as_str() {
                "path_value_normalized" | "concurrent_modification" => Tier::Request,
                _ => Tier::SingleRecord,
            },
        };
        Ok(Issue {
            message: self.message.unwrap_or_else(|| self.code.clone()),
            code: self.code,
            severity,
            tier,
            location: self
                .location
                .or(self.path)
                .or_else(|| self.field.map(|k| format!("/{k}"))),
            details: self.details.map(value).transpose()?,
            type_name: self.type_name,
        })
    }
}
#[derive(Deserialize)]
struct Details {
    ends_batch: bool,
    touches: Vec<String>,
    issues: Vec<Diagnostic>,
    base_text_fills: Vec<Fill>,
    link_rewrites: Vec<Rewrite>,
    broken_links: Vec<Broken>,
}
#[derive(Deserialize)]
struct Plan {
    status: String,
    effects: Vec<Change>,
    aliases: Vec<Move>,
    conflicts: Vec<Conflict>,
    details: Details,
}
impl Plan {
    fn convert(self) -> io::Result<Planned> {
        let mut out = Planned::noop();
        if (out.sem.major, out.sem.minor) != (1, 3) {
            return Err(invalid("unexpected Connect semantics version"));
        }
        out.status = match self.status.as_str() {
            "applied" => Status::Applied,
            "merged" => Status::Merged,
            "conflicted" => Status::Conflicted,
            _ => return Err(invalid("unknown planner status")),
        };
        if (out.status == Status::Conflicted) == self.conflicts.is_empty() {
            return Err(invalid("status and conflict list disagree"));
        }
        out.effects = self
            .effects
            .into_iter()
            .map(Change::convert)
            .collect::<io::Result<_>>()?;
        out.conflicts = self
            .conflicts
            .into_iter()
            .map(Conflict::convert)
            .collect::<io::Result<_>>()?;
        out.aliases = self
            .aliases
            .into_iter()
            .map(|v| Alias {
                id: v.id.0,
                path: v.path,
            })
            .collect();
        let d = self.details;
        out.ends_batch = d.ends_batch;
        out.touches = d.touches;
        out.issues = d
            .issues
            .into_iter()
            .map(|x| {
                let id = x.id.as_ref().map_or(Uuid::NIL, |id| id.0);
                Ok(RecordIssue {
                    id,
                    issue: x.issue(Severity::Warning)?,
                })
            })
            .collect::<io::Result<_>>()?;
        out.base_text_fills = d
            .base_text_fills
            .into_iter()
            .map(|v| BaseTextFill {
                op_index: v.op_index,
                text: v.text,
            })
            .collect();
        out.link_rewrites = d
            .link_rewrites
            .into_iter()
            .map(|v| LinkRewrite {
                op_index: v.op_index,
                id: v.id.0,
                path: v.path,
                field: v.field,
                old_value: v.old_value,
                new_value: v.new_value,
            })
            .collect();
        out.broken_links = d
            .broken_links
            .into_iter()
            .map(|v| BrokenLink {
                op_index: v.op_index,
                target: v.target.0,
                id: v.id.0,
                path: v.path,
                field: v.field,
                value: v.value,
            })
            .collect();
        Ok(out)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    protocol: String,
    catalog_tag: Option<Digest>,
    #[serde(rename = "version")]
    _version: Option<u64>,
    valid: Option<bool>,
    need: Option<String>,
    coverage: Option<Json>,
    plan: Option<Plan>,
    error: Option<Diagnostic>,
    issues: Option<Vec<Diagnostic>>,
    op_index: Option<u32>,
}
pub(super) enum Response {
    CatalogMiss,
    Decision(Decision),
    Collection,
    Candidates(Json),
    Referrers(Json),
}
pub(super) fn decode(bytes: &[u8], catalog: &mut super::input::Catalog) -> io::Result<Response> {
    let r: Reply = serde_json::from_slice(bytes)
        .map_err(|e| invalid(format!("invalid planner reply: {e}")))?;
    if r.protocol != PROTOCOL {
        return Err(invalid("wrong planner protocol"));
    }
    catalog.acknowledge(
        r.catalog_tag.map(|x| x.0.to_string()),
        r.need.as_deref() == Some("catalog"),
    )?;
    if let Some(need) = r.need {
        if r.valid.is_some()
            || r.error.is_some()
            || r.plan.is_some()
            || r.issues.is_some()
            || r.op_index.is_some()
        {
            return Err(invalid("ambiguous planner request"));
        }
        return match (need.as_str(), r.coverage) {
            ("catalog", None) => Ok(Response::CatalogMiss),
            ("collection", None) => Ok(Response::Collection),
            ("candidates", Some(c)) => Ok(Response::Candidates(c)),
            ("referrers", Some(keys)) => Ok(Response::Referrers(keys)),
            _ => Err(invalid("unknown planner request")),
        };
    }
    if r.coverage.is_some() {
        return Err(invalid("unexpected coverage in decision"));
    }
    match (
        r.valid.ok_or_else(|| invalid("missing planner decision"))?,
        r.plan,
        r.error,
    ) {
        (true, Some(plan), None) if r.issues.is_none() && r.op_index.is_none() => {
            Ok(Response::Decision(Ok(plan.convert()?)))
        }
        (false, None, Some(e)) => {
            let code = match e.code.as_str() {
                "invalid_request" => RejectCode::InvalidRequest,
                "invalid_record" => RejectCode::InvalidRecord,
                "not_found" => RejectCode::NotFound,
                "conflict" => RejectCode::Conflict,
                "too_large" => RejectCode::TooLarge,
                "collection_invalid" => RejectCode::CollectionInvalid,
                _ => return Err(invalid(format!("unknown rejection code {}", e.code))),
            };
            let reason = e.reason;
            let issues = r
                .issues
                .ok_or_else(|| invalid("missing rejection issues"))?
                .into_iter()
                .map(|i| i.issue(Severity::Error))
                .collect::<io::Result<_>>()?;
            Ok(Response::Decision(Err(Rejection {
                code,
                reason,
                message: e.message.unwrap_or(e.code),
                op_index: r.op_index,
                issues,
                details: e.details.map(value).transpose()?,
            })))
        }
        _ => Err(invalid("ambiguous planner response")),
    }
}
