//! Convert a typed mutation and its exact local or confirmed view to Blood.
//! The sequence number, grant and checkpoint belong to the replica. None
//! of these fields participate in mutation planning.
use super::{Json, PROTOCOL, invalid};
use mdbn_core::{
    ids::{Hash, Uuid},
    intent::*,
    links::LinkKey,
    paths::path_key,
    plan::{Effect, PlanOptions, Planned, Stage},
    state::{Overlay, PathHolder, StateView, StoredFile, StoredRecord, Tombstone},
    types::{CONFIG_PATH, LOCK_PATH, PROVISION_LOCK_PATH},
    value::{Map, Value},
};
use serde_json::json;
use std::{collections::BTreeSet, io, sync::Arc};

fn map(m: &Map) -> Json {
    Json::Object(
        m.iter()
            .map(|(key, x)| (key.to_owned(), value(x)))
            .collect(),
    )
}
fn value(v: &Value) -> Json {
    match v {
        Value::Text(s) => json!(s),
        Value::Null => Json::Null,
        Value::Bool(b) => json!(b),
        Value::Int(i) => json!(i),
        Value::Float(f) => json!(f),
        Value::List(a) => Json::Array(a.iter().map(value).collect()),
        Value::Map(m) => map(m),
    }
}
fn lists(entries: &[(String, Vec<Value>)]) -> io::Result<Json> {
    let mut obj = serde_json::Map::new();
    for (k, vs) in entries {
        if obj
            .insert(k.clone(), Json::Array(vs.iter().map(value).collect()))
            .is_some()
        {
            return Err(invalid("list edit contains a repeated mapping key"));
        }
    }
    Ok(Json::Object(obj))
}
fn descriptor(x: FileContent) -> Json {
    match x {
        FileContent::Blob(b) => {
            json!({"kind":"blob","revision":b.plain_hash.to_string(),"size":b.size,
            "blob_id":Hash(b.blob_id).to_hex(),"id_epoch":b.id_epoch,"part_size":b.part_size})
        }
        FileContent::AttachmentV1(a) => {
            json!({"kind":"attachment_v1","revision":a.whole_plain_hash.to_string(),
            "size":a.total_plain_bytes, "collection":a.reference.collection.to_string(),
            "key_epoch":a.reference.key_epoch,"attachment_id":Hash(a.reference.attachment_id).to_hex(),
            "manifest_hash":a.reference.manifest_cipher_hash.to_string()})
        }
    }
}
fn settings(s: &FileInclusion) -> Json {
    let classes: Vec<_> = s
        .include
        .iter()
        .map(|v| match v {
            MediaClass::Image => "image",
            MediaClass::Audio => "audio",
            MediaClass::Video => "video",
            MediaClass::Pdf => "pdf",
            MediaClass::Other => "other",
        })
        .collect();
    json!({"include":classes,"exclude":s.exclude,"max_size":s.max_size})
}
fn object(path: String, kind: FileKind, c: FileContent) -> Json {
    let kind = match kind {
        FileKind::Ordinary => "ordinary",
        FileKind::UnindexedOversizedMarkdown => "unindexed_markdown",
    };
    json!({"path":path,"kind":kind,"content":descriptor(c)})
}
fn version(x: &DocVersion) -> Json {
    json!({"path":x.path,"document":x.doc})
}
fn hash(h: Option<Hash>) -> Option<String> {
    h.map(|h| h.to_string())
}

fn operation(
    op: &Op,
    touched: &mut BTreeSet<Uuid>,
    inventory: &mut BTreeSet<Uuid>,
) -> io::Result<Json> {
    let (id, mut body) = match op {
        Op::Create(v) => (
            Some(v.id),
            json!({"path":v.path,"type":v.type_name,
            "frontmatter":v.frontmatter.as_ref().map(map),"body":v.body,"document":v.document}),
        ),
        Op::Update(v) => {
            let base: Vec<Json> = v
                .base
                .iter()
                .map(|item| {
                    let mut entry = json!({"key":item.key});
                    if let Some(x) = &item.observed {
                        entry["observed"] = value(x);
                    }
                    entry
                })
                .collect();
            let edits: Vec<Json> = v
                .body_edits
                .iter()
                .map(|e| json!({"start":e.start,"end":e.end,"insert":e.insert}))
                .collect();
            (
                Some(v.id),
                json!({"patch":v.patch.as_ref().map(map),"unset":v.unset,"add":lists(&v.add)?,
                "remove":lists(&v.remove)?,"body":v.body,"body_edits":edits,"body_base":hash(v.body_base),
                "body_base_text":v.body_base_text,"base":base,"require_live":v.require_live,
                "update_refs":v.update_refs,"if_revision":hash(v.if_revision)}),
            )
        }
        Op::Document(v) => (
            Some(v.id),
            json!({"base":v.base.as_ref().map(version),"new":v.new.as_ref().map(version),
            "if_revision":hash(v.if_revision)}),
        ),
        Op::Delete(v) => (
            Some(v.id),
            json!({"if_revision":hash(v.if_revision),"base_revision":hash(v.base_revision)}),
        ),
        Op::Rename(v) => (
            Some(v.id),
            json!({"from":v.from,"to":v.to,"if_revision":hash(v.if_revision),"update_refs":v.update_refs}),
        ),
        Op::ResourcePut(v) => (
            None,
            json!({"path":v.path,"document":v.doc,"base_revision":hash(v.base_revision),
            "must_not_exist":v.must_not_exist}),
        ),
        Op::ResourceDelete(v) => (
            None,
            json!({"path":v.path,"base_revision":hash(v.base_revision)}),
        ),
        Op::FilePut(v) => (
            Some(v.id),
            json!({"path":v.path,"content":descriptor(FileContent::Blob(v.blob)),
            "if_revision":hash(v.if_revision),"base":hash(v.base)}),
        ),
        Op::FileAttach(v) => (
            Some(v.id),
            json!({"path":v.path,"content":descriptor(FileContent::AttachmentV1(v.content)),
            "if_revision":hash(v.if_revision),"base":hash(v.base),"mtime":v.mtime}),
        ),
        Op::OrdinaryAttachmentContinuation(v) => (
            Some(v.id),
            json!({"path":v.path,
            "content":descriptor(FileContent::AttachmentV1(v.content)),"prior":descriptor(v.prior)}),
        ),
        Op::UnindexedMarkdownPut(v) => (
            Some(v.id),
            json!({"path":v.path,"content":descriptor(v.content),
            "expected":v.expected.map(descriptor)}),
        ),
        Op::RecordToUnindexedMarkdown(v) => (
            Some(v.id),
            json!({"path":v.path,"content":descriptor(v.content),
            "prior_revision":v.prior_revision.to_string()}),
        ),
        Op::UnindexedMarkdownToRecord(v) => (
            Some(v.id),
            json!({"path":v.path,"document":v.doc,"prior":descriptor(v.prior)}),
        ),
        Op::OrdinaryFileToRecord(v) => (
            Some(v.id),
            json!({"path":v.path,"document":v.doc,"prior":descriptor(v.prior)}),
        ),
        Op::FileDelete(v) => (
            Some(v.id),
            json!({"if_revision":hash(v.if_revision),"base":hash(v.base)}),
        ),
        Op::FileMove(v) => (
            Some(v.id),
            json!({"from":v.from,"to":v.to,"if_revision":hash(v.if_revision),"update_refs":v.update_refs}),
        ),
        Op::ConflictDismiss(v) => (Some(v.record), json!({"mutation":v.mutation.to_string()})),
        Op::SyncSettings(v) => (None, json!({"settings":settings(v)})),
    };
    // Omitted input fields differ from explicitly deleting a document.
    // Never prune a null inside frontmatter, patch, add, remove or base.
    body.as_object_mut()
        .unwrap()
        .retain(|k, v| !v.is_null() || k == "new");
    body["op"] = json!(op.kind());
    if let Some(id) = id {
        body["id"] = json!(id.to_string());
        touched.insert(id);
        if matches!(
            op,
            Op::FilePut(_)
                | Op::FileAttach(_)
                | Op::OrdinaryAttachmentContinuation(_)
                | Op::UnindexedMarkdownPut(_)
                | Op::RecordToUnindexedMarkdown(_)
                | Op::UnindexedMarkdownToRecord(_)
                | Op::OrdinaryFileToRecord(_)
                | Op::FileDelete(_)
                | Op::FileMove(_)
        ) {
            inventory.insert(id);
        }
    }
    Ok(body)
}

// Each command sees an immutable StateView. Cache path lookups, including
// misses. Creating a note can assign a name only after lifecycle evaluation.
// A newly discovered owner invalidates the tentative plan before use.
#[derive(Default)]
pub(super) struct Paths {
    checked: BTreeSet<String>,
    holders: BTreeSet<Uuid>,
    coverage: Option<Json>,
    inbound: Option<Json>,
    definitions: Option<Definitions>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookups {
    links: Vec<String>,
    paths: Vec<String>,
    values: Vec<FieldQuery>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct FieldQuery {
    field: String,
    value: Json,
}
impl Paths {
    fn observe(&mut self, view: &dyn StateView, path: &str) -> bool {
        self.observe_key(view, path_key(path))
    }
    fn observe_key(&mut self, view: &dyn StateView, key: String) -> bool {
        if !self.checked.insert(key.clone()) {
            return false;
        }
        let id = match view.at_path_key(&key) {
            Some(PathHolder::File(id)) | Some(PathHolder::Record(id)) => id,
            None => return false,
        };
        self.holders.insert(id)
    }
    pub(super) fn referrers(&mut self, view: &dyn StateView, keys: Json) -> io::Result<bool> {
        if self.inbound.is_some() || self.coverage.is_some() {
            return Err(invalid("repeated referrer request"));
        }
        let names: Vec<String> =
            serde_json::from_value(keys.clone()).map_err(|_| invalid("invalid referrer keys"))?;
        if !(1..=2).contains(&names.len()) {
            return Err(invalid("incorrect number of referrer keys"));
        }
        let hits = view.referrers(&names.into_iter().map(LinkKey).collect::<Vec<_>>());
        if hits.len() > 4096 {
            return Ok(false);
        }
        self.holders.extend(&hits);
        self.inbound = Some(
            json!({"keys":keys,"ids":hits.iter().map(ToString::to_string).collect::<Vec<_>>()}),
        );
        Ok(true)
    }
    // Index results may contain false positives. The engine reruns the
    // same draft and inspects the returned documents. Only the host knows
    // that it has answered every request against the same frozen view.
    pub(super) fn candidates(&mut self, view: &dyn StateView, coverage: Json) -> io::Result<()> {
        if self.coverage.is_some() {
            return Err(invalid("repeated candidate request"));
        }
        let queries: Lookups = serde_json::from_value(coverage.clone())
            .map_err(|e| invalid(format!("invalid candidate request: {e}")))?;
        if queries.links.len() + queries.paths.len() > 1024
            || queries.values.len() > 128
            || queries.links.is_empty() && queries.paths.is_empty() && queries.values.is_empty()
        {
            return Err(invalid("invalid candidate count"));
        }
        for key in queries.paths {
            self.observe_key(view, key);
        }
        if !queries.links.is_empty() {
            let keys = queries.links.into_iter().map(LinkKey).collect::<Vec<_>>();
            self.holders.extend(view.link_targets(&keys));
        }
        for pair in queries.values {
            self.holders
                .extend(view.with_value(&pair.field, &super::output::value(pair.value)?));
        }
        self.coverage = Some(coverage);
        Ok(())
    }
    pub(super) fn discovered(&mut self, view: &dyn StateView, plan: &Planned) -> bool {
        let mut changed = false;
        for e in &plan.effects {
            match e {
                Effect::PutRecord { path, .. }
                | Effect::PutResource { path, .. }
                | Effect::PutFile { path, .. }
                | Effect::PutAttachmentFile { path, .. }
                | Effect::PutUnindexedMarkdown { path, .. }
                | Effect::ReindexOrdinaryFile { path, .. }
                | Effect::ReindexUnindexedMarkdown { path, .. } => {
                    changed |= self.observe(view, path);
                }
                _ => {}
            }
        }
        changed
    }
}

/// Check the two storage namespaces on a temporary overlay before a host
/// materializes effects. The Core planning API trusts preclassified input
/// to DocumentOp and FilePut. A host receiving edits from an untyped source
/// must check its own storage invariants separately from planner acceptance.
/// This is a role check only. It does not grant authority, admit sources
/// against byte limits or replace transaction and I/O error checks.
pub fn check_storage_roles(view: &dyn StateView, plan: &Planned) -> io::Result<()> {
    let mut ov = Overlay::new(view);
    for e in &plan.effects {
        match e {
            Effect::PutRecord { id, path, .. } => {
                if ov.file(id).is_some()
                    || ov.resource(path).is_some()
                    || !ov.catalog().is_record_path(path)
                {
                    return Err(invalid("document is not a record in this view"));
                }
            }
            Effect::PutFile { id, path, .. } | Effect::PutAttachmentFile { id, path, .. } => {
                if ov.record(id).is_some()
                    || ov.resource(path).is_some()
                    || ov.catalog().is_resource_path(path)
                {
                    return Err(invalid("file collides with a record or resource"));
                }
            }
            _ => {}
        }
        ov.apply_effect(e);
    }
    Ok(())
}

// Check the resulting ID/path associations in the same overlay a Connect
// caller would read after this mutation. Replay includes reads of the old
// side of a move, promotion or deletion. StoreView retains any I/O failure
// for the replica to check before it consumes this plan.
pub(super) fn check_effects(view: &dyn StateView, plan: &Planned) -> io::Result<()> {
    let mut ov = Overlay::new(view);
    for e in &plan.effects {
        ov.apply_effect(e);
        let (key, holder) = match e {
            Effect::PutRecord { id, path, .. }
            | Effect::ReindexOrdinaryFile { id, path, .. }
            | Effect::ReindexUnindexedMarkdown { id, path, .. } => {
                (path_key(path), PathHolder::Record(*id))
            }
            Effect::PutFile { id, path, .. }
            | Effect::PutAttachmentFile { id, path, .. }
            | Effect::PutUnindexedMarkdown { id, path, .. } => {
                (path_key(path), PathHolder::File(*id))
            }
            Effect::RemoveFile { id, .. } => {
                if ov.file(id).is_some() {
                    return Err(invalid("file still present after removal"));
                }
                continue;
            }
            Effect::RemoveRecord { id, .. } => {
                if ov.record(id).is_some() {
                    return Err(invalid("record still present after removal"));
                }
                continue;
            }
            Effect::RemoveResource { .. } | Effect::PutResource { .. } | Effect::PutSettings(_) => {
                continue;
            }
        };
        if ov.at_path_key(&key) != Some(holder) {
            return Err(invalid("wrong owner after effect"));
        }
    }
    Ok(())
}

// A single record edit may require secondary index lookups. For moves
// and removals, the worker first asks for possible incoming links.
pub(super) fn focused(m: &Mutation) -> bool {
    match &m.ops[..] {
        [Op::FileMove(_) | Op::FileDelete(_) | Op::RecordToUnindexedMarkdown(_)] => true,
        [Op::Document(d)] => m.source == Source::Api || d.new.is_none(),
        [Op::Update(_) | Op::Rename(_) | Op::Delete(_)] => m.source == Source::Api,
        [Op::Create(c)] => m.source == Source::Api && c.path.is_some(),
        _ => false,
    }
}

// Puts and configuration-only batches can be answered from direct
// participants. Mixed record batches need the complete collection.
pub(super) fn targeted(m: &Mutation, view: &dyn StateView, opts: &PlanOptions) -> bool {
    focused(m)
        || m.ops.iter().all(|op| match op {
            Op::FileAttach(_)
            | Op::FilePut(_)
            | Op::SyncSettings(_)
            | Op::ConflictDismiss(_)
            | Op::ResourcePut(_)
            | Op::ResourceDelete(_)
            | Op::OrdinaryAttachmentContinuation(_) => true,
            Op::Document(d) => m.source == Source::External && d.new.is_some(),
            Op::UnindexedMarkdownPut(_) => matches!(opts.stage, Stage::Head),
            Op::Create(_) | Op::OrdinaryFileToRecord(_) | Op::UnindexedMarkdownToRecord(_) => {
                matches!(opts.stage, Stage::Head) && view.catalog().types().is_empty()
            }
            _ => false,
        })
}

// A single decision can require multiple observations of one immutable
// StateView. Share only its definition sources across those attempts. A new
// submit or head gets a new Paths, even for the same collection and edit.
struct Definitions {
    targeted: bool,
    sources: Vec<(String, Arc<str>)>,
}
impl Definitions {
    fn read(state: &dyn StateView, targeted: bool) -> io::Result<Self> {
        let mut sources = Vec::new();
        let c = state.catalog();
        if targeted
            && c.types().is_empty()
            && c.contracts().is_empty()
            && c.implementations().is_empty()
            && c.issues().is_empty()
        {
            for path in [CONFIG_PATH, LOCK_PATH, PROVISION_LOCK_PATH] {
                if let Some(s) = state.resource(path) {
                    sources.push((path.to_owned(), s));
                }
            }
        } else {
            for path in state.resource_paths() {
                let s = state
                    .resource(&path)
                    .ok_or_else(|| invalid("resource missing in StateView"))?;
                sources.push((path, s));
            }
        }
        Ok(Self { targeted, sources })
    }
}

// One slot belongs to a worker, never to a folder or a request. Read
// every resource from the new view first. A tag alone is insufficient:
// the ordered names and the bytes must match the acknowledged snapshot.
#[derive(Default)]
pub(super) struct Catalog {
    files: Json,
    pub(super) tag: Option<String>,
}
impl Catalog {
    fn observe(&mut self, read: &Definitions, edits: bool) -> Json {
        let sources = &read.sources;
        let size = sources
            .iter()
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>();
        let eligible = !edits && sources.len() <= 2048 && (1024..=4 * 1024 * 1024).contains(&size);
        if eligible
            && self.tag.is_some()
            && self.files.as_object().is_some_and(|old| {
                old.len() == sources.len()
                    && old.iter().zip(sources).all(|((k, v), (name, body))| {
                        k == name && v.as_str() == Some(body.as_ref())
                    })
            })
        {
            return json!({});
        }
        let files = Json::Object(
            sources
                .iter()
                .map(|(k, v)| (k.clone(), Json::String(v.to_string())))
                .collect(),
        );
        self.tag = None;
        self.files = if eligible { files.clone() } else { Json::Null };
        files
    }

    pub(super) fn acknowledge(&mut self, response: Option<String>, miss: bool) -> io::Result<()> {
        if miss {
            if self.tag.is_none() || response.is_some() {
                return Err(invalid("unexpected catalog miss"));
            }
            *self = Self::default();
        } else if self.tag.is_some() && response != self.tag {
            return Err(invalid("wrong catalog in planner reply"));
        } else if response.is_some() && !self.files.is_object() {
            return Err(invalid("unexpected catalog in planner reply"));
        } else {
            self.tag = response;
        }
        Ok(())
    }
}

#[derive(Default)]
struct Held {
    record: Option<StoredRecord>,
    file: Option<StoredFile>,
    tombstone: Option<Tombstone>,
}
impl Held {
    fn any(view: &dyn StateView, id: Uuid, tombstone: bool) -> Self {
        if let Some(r) = view.record(&id) {
            return Self {
                record: Some(r),
                ..Self::default()
            };
        }
        let file = view.file(&id);
        let tombstone = if file.is_none() && tombstone {
            view.tombstone(&id)
        } else {
            None
        };
        Self {
            file,
            tombstone,
            ..Self::default()
        }
    }

    // Single creates, uploads and reindex operations have distinct sources.
    // Fetch just their prerequisites. Preserve the distinction between a
    // missing live file and an identity held by a retained deletion.
    fn initial(
        view: &dyn StateView,
        op: &Op,
        paths: &mut Paths,
    ) -> io::Result<Option<(Uuid, Self)>> {
        let mut row = Self::default();
        let id = match op {
            Op::Create(c) => {
                row.record = view.record(&c.id);
                if row.record.is_none() {
                    row.tombstone = view.tombstone(&c.id);
                }
                if row.record.is_none() && row.tombstone.is_none() {
                    row.file = view.file(&c.id);
                }
                c.id
            }
            Op::UnindexedMarkdownPut(p) => {
                row.record = view.record(&p.id);
                if row.record.is_none() {
                    row.file = view.file(&p.id);
                }
                if row.record.is_none() && row.file.is_none() {
                    paths.observe(view, &p.path);
                    row.tombstone = view.tombstone(&p.id);
                }
                p.id
            }
            Op::UnindexedMarkdownToRecord(p) => {
                row.file = view.file(&p.id);
                // Reindexing never assigns a new path. The exact file is the
                // source, and a missing one must reach Blood as not_found.
                paths.checked.insert(path_key(&p.path));
                p.id
            }
            Op::OrdinaryFileToRecord(p) => {
                row.file = view.file(&p.id);
                if row.file.is_none() {
                    paths.checked.insert(path_key(&p.path));
                } else if view.record(&p.id).is_some() || view.tombstone(&p.id).is_some() {
                    return Err(invalid("multiple holders for promoted file"));
                }
                p.id
            }
            _ => return Ok(None),
        };
        Ok(Some((id, row)))
    }
}

pub(super) fn encode(
    m: &Mutation,
    state: &dyn StateView,
    opts: &PlanOptions,
    inventory: &mut BTreeSet<Uuid>,
    paths: &mut Paths,
    targeted: bool,
    catalog: &mut Catalog,
) -> io::Result<Json> {
    let mut first = if targeted && m.ops.len() == 1 {
        Held::initial(state, &m.ops[0], paths)?
    } else {
        None
    };
    let mut touched = BTreeSet::new();
    let mut bodies = json!({});
    let mut ops = Vec::with_capacity(m.ops.len());
    for op in &m.ops {
        let edit = operation(op, &mut touched, inventory)?;
        for field in [
            &edit["path"],
            &edit["from"],
            &edit["to"],
            &edit["new"]["path"],
        ] {
            if let Some(path) = field.as_str() {
                paths.observe(state, path);
            }
        }
        ops.push(edit);
        if let Op::Update(v) = op
            && v.body_base_text.is_none()
            && let Some(key) = v.body_base
            && let Some(body) = state.retained_body(&key)
        {
            bodies[key.to_string()] = json!(body);
        }
    }
    // A new managed schema can be introduced while installing a type.
    // Configuration edits always carry every resource, including those
    // that are not used by the current catalog.
    let catalog_edits = m
        .ops
        .iter()
        .any(|op| matches!(op, Op::ResourcePut(_) | Op::ResourceDelete(_)));
    let narrow = targeted && !catalog_edits;
    if paths
        .definitions
        .as_ref()
        .is_none_or(|d| d.targeted != narrow)
    {
        paths.definitions = Some(Definitions::read(state, narrow)?);
    }
    let mut files = catalog.observe(paths.definitions.as_ref().unwrap(), catalog_edits);
    let mut ids = json!({});
    let mut holders = paths.holders.clone();
    holders.extend(&touched);
    if !targeted {
        holders.extend(inventory.iter().copied());
    }
    let mut deleted = json!({});
    let mut objects = json!({});
    let mut removed = json!({});
    // A full plan enumerates records exactly once. Keep a missing holder
    // distinguishable from a missing edit target, which can be a valid create.
    let listed = if targeted { vec![] } else { state.record_ids() };
    let mut records = Vec::with_capacity(listed.len());
    for id in listed {
        // A listed ID cannot be absent. Connect's StoreView represents
        // transient I/O failures as a missing row and remembers the first
        // error for the caller to check. Re-read the advertised record once
        // on this same view. Never send a partial snapshot to the worker.
        let r = state
            .record(&id)
            .or_else(|| state.record(&id))
            .ok_or_else(|| invalid("record missing in StateView"))?;
        // A destructive edit and its backlink scan must see a sole live
        // holder. Never drop a file side just because the record table
        // happened to be enumerated first.
        if touched.contains(&id) && state.file(&id).is_some() {
            return Err(invalid("record and file share an identity"));
        }
        holders.remove(&id);
        records.push((id, r));
    }
    for id in holders {
        let mut held = if first.as_ref().is_some_and(|(key, _)| *key == id) {
            first.take().unwrap().1
        } else {
            Held::any(state, id, touched.contains(&id))
        };
        // A path lookup or a previous round on this same immutable view
        // established a live owner. StoreView can return None on a failed
        // row read. Recheck just that ID, as for enumerated records above.
        // The enclosing replica checks its saved StoreError even if this
        // second read succeeds. A persistently inconsistent view is fatal.
        if held.record.is_none() && held.file.is_none() && paths.holders.contains(&id) {
            held = Held::any(state, id, false);
        }
        if let Some(r) = held.record {
            if touched.contains(&id) && focused(m) && state.file(&id).is_some() {
                return Err(invalid("record and file share an identity"));
            }
            records.push((id, r));
        } else if let Some(f) = held.file {
            if f.id != id {
                return Err(invalid("inconsistent file view"));
            }
            inventory.insert(id);
            paths.holders.insert(id);
            objects[id.to_string()] = object(f.path, f.kind, f.content);
        } else if paths.holders.contains(&id) {
            return Err(invalid("path points to a missing holder"));
        } else {
            match held.tombstone {
                Some(Tombstone::Record { path, doc }) => {
                    deleted[id.to_string()] = json!({"path":path,"document":&*doc})
                }
                Some(Tombstone::File {
                    path,
                    kind,
                    content,
                }) => removed[id.to_string()] = object(path, kind, content),
                None => {}
            }
        }
    }
    records.sort_unstable_by_key(|(id, _)| *id);
    for (id, r) in records {
        if id != r.id
            || !files[&r.path].is_null()
            || (catalog.tag.is_some() && !catalog.files[&r.path].is_null())
        {
            return Err(invalid("inconsistent record view"));
        }
        // Updates usually keep the old name. A post-plan path lookup that
        // returns a holder already encoded in this snapshot adds no input.
        // Only discovering a different occupant warrants another call.
        paths.holders.insert(id);
        files[&r.path] = json!(&*r.source);
        ids[id.to_string()] = json!(r.path);
    }
    let (stage, validation) = match opts.stage {
        Stage::Head => ("head", "error"),
        Stage::Submit { level } => ("submit", level.as_str()),
        Stage::Resurrect => ("resurrect", "error"),
    };
    let origin = match m.source {
        Source::Api => "api",
        Source::External => "external",
    };
    let mode = match m.conflict_mode {
        ConflictMode::Record => "record",
        ConflictMode::Reject => "reject",
    };
    Ok(
        json!({"action":"plan_mutation","protocol":PROTOCOL,"focused":targeted && focused(m),
        "remember_catalog":catalog.files.is_object(), "catalog_ref":catalog.tag,
        "coverage":if targeted {paths.coverage.as_ref()} else {None},
        "inbound":if targeted {paths.inbound.as_ref()} else {None},
        "state":{"files":files,"ids":ids,"pinned_roles":true,"tombstones":deleted,
            "objects":objects,"file_tombstones":removed,"inclusion":settings(&state.settings()),
            "retained_bodies":bodies},
        "mutation":{"ops":ops,"source":origin,"stage":stage,"validation":validation,
            "clock_ms":m.clock.instant_ms,"timezone":m.clock.tz,"local_date":m.clock.local_date,
            "seed":Hash(m.seed).to_hex(),"conflict_mode":mode}}),
    )
}
