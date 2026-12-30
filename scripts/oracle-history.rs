//! Test-only adapter from ordered edits to the pinned mutation
//! planner. No expected effects or conflicts are supplied by the caller.
use crate::{collection::fixture_id, ops::from_core};
use mdbn_core::{
    ids::{Hash, Uuid},
    intent::{ConflictMode, DocVersion, DocumentOp, FileContent, Mutation, Op, OpClock, Source},
    paths::path_key,
    plan::{ConflictValue, Effect, PlanOptions, Stage},
    state::{MemState, StateView, Tombstone},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

// The default memory view has no body store. Supply the caller's retained
// versions at the same boundary as a replica, without rewriting the edits.
struct BodyView<'a> {
    inner: &'a MemState,
    bodies: &'a Value,
}

use mdbn_core::{
    intent::FileInclusion,
    links::LinkKey,
    state::{PathHolder, StoredFile, StoredRecord},
    types::Catalog,
};
use std::sync::Arc;

impl StateView for BodyView<'_> {
    fn retained_body(&self, hash: &Hash) -> Option<String> {
        self.bodies[hash.to_string()].as_str().map(str::to_owned)
    }
    fn catalog(&self) -> Arc<Catalog> {
        self.inner.catalog()
    }
    fn record(&self, id: &Uuid) -> Option<StoredRecord> {
        self.inner.record(id)
    }
    fn file(&self, id: &Uuid) -> Option<StoredFile> {
        self.inner.file(id)
    }
    fn tombstone(&self, id: &Uuid) -> Option<Tombstone> {
        self.inner.tombstone(id)
    }
    fn at_path_key(&self, key: &str) -> Option<PathHolder> {
        self.inner.at_path_key(key)
    }
    fn records_at_path_key(&self, key: &str) -> Vec<Uuid> {
        self.inner.records_at_path_key(key)
    }
    fn alias(&self, key: &str) -> Option<Uuid> {
        self.inner.alias(key)
    }
    fn resource(&self, path: &str) -> Option<Arc<str>> {
        self.inner.resource(path)
    }
    fn resource_paths(&self) -> Vec<String> {
        self.inner.resource_paths()
    }
    fn settings(&self) -> FileInclusion {
        self.inner.settings()
    }
    fn referrers(&self, keys: &[LinkKey]) -> Vec<Uuid> {
        self.inner.referrers(keys)
    }
    fn link_targets(&self, keys: &[LinkKey]) -> Vec<Uuid> {
        self.inner.link_targets(keys)
    }
    fn with_value(&self, field: &str, v: &mdbn_core::value::Value) -> Vec<Uuid> {
        self.inner.with_value(field, v)
    }
    fn record_ids(&self) -> Vec<Uuid> {
        self.inner.record_ids()
    }
}

fn side(value: &ConflictValue) -> Value {
    match value {
        ConflictValue::Missing => json!({"missing":true}),
        ConflictValue::Value(v) => json!({"value":from_core(v)}),
        ConflictValue::Text(v) => json!({"text":v}),
        ConflictValue::Deleted => json!({"deleted":true}),
        ConflictValue::Blob(b) => json!({"file":crate::files::descriptor(FileContent::Blob(*b))}),
        ConflictValue::Attachment(a) => {
            json!({"file":crate::files::descriptor(FileContent::AttachmentV1(*a))})
        }
        ConflictValue::UnindexedMarkdown(c) => {
            json!({"unindexed_markdown":crate::files::descriptor(*c)})
        }
    }
}

fn version(x: &Value) -> Option<DocVersion> {
    if x.is_null() {
        return None;
    }
    Some(DocVersion {
        path: x["path"].as_str().unwrap().to_owned(),
        doc: x["document"].as_str().unwrap().to_owned(),
    })
}

pub fn history(input: &Value) -> Value {
    history_using(input, mdbn_core::plan)
}

pub fn history_using(
    input: &Value,
    mut plan: impl FnMut(
        &Mutation,
        &dyn StateView,
        &PlanOptions,
    ) -> Result<mdbn_core::plan::Planned, mdbn_core::plan::Rejection>,
) -> Value {
    let mut state = MemState::new();
    let mut names = BTreeMap::new();
    let mut aliases = BTreeSet::new();
    let mut entries = vec![];
    let mut files = input["state"]["files"].clone();
    let mut inclusion = !input["state"]["inclusion"].is_null();
    let bodies = &input["state"]["retained_bodies"];
    if let Some(retained) = bodies.as_object() {
        for (hash, text) in retained {
            assert_eq!(
                Hash::of(text.as_str().unwrap().as_bytes()).to_string(),
                *hash
            );
        }
    }
    crate::planner::initialize(&input["state"], &mut state, &mut names, &mut aliases);
    crate::files::initialize(&input["state"], &mut state, &mut names);
    for (name, path) in input["state"]["ids"].as_object().unwrap() {
        let id = fixture_id(name);
        let path = path.as_str().unwrap();
        names.insert(id, name.clone());
        state.insert_record(id, path, files[path].as_str().unwrap());
        files.as_object_mut().unwrap().remove(path);
    }
    for (path, source) in files.as_object().unwrap() {
        state.insert_resource(path, source.as_str().unwrap());
    }
    for (index, change) in input["mutations"].as_array().unwrap().iter().enumerate() {
        let mut ops = vec![];
        for edit in change["ops"].as_array().unwrap() {
            if edit["op"] == "resource_put" || edit["op"] == "resource_delete" {
                ops.push(crate::planner::op(edit, Uuid::NIL));
                continue;
            }
            if edit["op"] == "sync_settings" {
                ops.push(crate::files::op(edit, Uuid::NIL));
                inclusion = true;
                continue;
            }
            let name = edit["id"].as_str().unwrap();
            let id = fixture_id(name);
            names.insert(id, name.into());
            if !edit["op"].is_null() && edit["op"] != "document" {
                ops.push(crate::planner::op(edit, id));
                continue;
            }
            ops.push(Op::Document(DocumentOp {
                id,
                base: version(&edit["base"]),
                new: version(&edit["new"]),
                if_revision: edit["if_revision"]
                    .as_str()
                    .map(|v| Hash::parse(v).unwrap()),
            }));
        }
        let mutation = Mutation {
            id: fixture_id(&format!("event-{index}")),
            origin: Uuid::NIL,
            base_seq: 0,
            clock: OpClock {
                instant_ms: change["clock_ms"].as_i64().unwrap_or(1_767_225_600_000),
                tz: change["timezone"].as_str().unwrap_or("UTC").into(),
                local_date: change["local_date"].as_str().unwrap_or("2026-01-01").into(),
            },
            seed: change["seed"]
                .as_str()
                .map(|s| Hash::parse(s).unwrap().0)
                .unwrap_or([0; 32]),
            source: if change["source"] == "api" {
                Source::Api
            } else {
                Source::External
            },
            ops,
            on_behalf: None,
            conflict_mode: if change["conflict_mode"] == "reject" {
                ConflictMode::Reject
            } else {
                ConflictMode::Record
            },
            validated_at: None,
            room: None,
        };
        let stage = if change["stage"] == "resurrect" {
            Stage::Resurrect
        } else if change["stage"] == "submit" {
            Stage::Submit {
                level: mdbn_core::intent::Level::parse(
                    change["validation"].as_str().unwrap_or("error"),
                )
                .unwrap(),
            }
        } else {
            Stage::Head
        };
        let view = BodyView {
            inner: &state,
            bodies,
        };
        let p = match plan(&mutation, &view, &PlanOptions { stage }) {
            Ok(v) => v,
            Err(e) => {
                return json!({"valid":false,"index":index,"error":{"code":e.code.as_str(),"reason":e.reason}});
            }
        };
        let effects: Vec<_> = p
            .effects
            .iter()
            .map(|effect| match effect {
                Effect::PutRecord { id, path, doc } => {
                    json!({"kind":"put_record","id":names[id],"path":path,"document":doc})
                }
                Effect::RemoveRecord { id, path } => {
                    json!({"kind":"remove_record","id":names[id],"path":path})
                }
                Effect::PutResource { path, doc } => {
                    json!({"kind":"put_resource","path":path,"document":doc})
                }
                Effect::RemoveResource { path } => json!({"kind":"remove_resource","path":path}),
                _ => crate::files::effect(effect, &names),
            })
            .collect();
        let conflicts: Vec<_> = p
            .conflicts
            .iter()
            .map(|c| {
                json!({
                    "kind":format!("{:?}",c.kind).to_lowercase(),"id":names[&c.id],"field":c.field,
                    "base":c.base.as_ref().map(side),"kept":side(&c.kept),"lost":side(&c.lost)
                })
            })
            .collect();
        let moved: Vec<_> = p
            .aliases
            .iter()
            .map(|a| {
                aliases.insert(path_key(&a.path));
                json!({"id":names[&a.id],"path":a.path})
            })
            .collect();
        let mut entry = json!({"status":format!("{:?}",p.status).to_lowercase(),"effects":effects,"conflicts":conflicts,"aliases":moved});
        if stage == Stage::Resurrect && !p.issues.is_empty() {
            entry["notes"] = json!(
                p.issues
                    .iter()
                    .map(|n| json!({"id":names.get(&n.id),"code":n.issue.code}))
                    .collect::<Vec<_>>()
            );
        }
        if change["details"] == true {
            entry["details"] = crate::planner::details(&p, &names);
        }
        entries.push(entry);
        state.apply(&p);
    }
    crate::planner::resources(&mut files, &state);
    // This checkpoint marker belongs to the host, not to a Rust receipt.
    // Derive it independently from the final role of every live holder.
    let catalog = state.catalog();
    let mut pinned = state
        .resource_paths()
        .iter()
        .any(|path| catalog.is_record_path(path));
    let mut ids = json!({});
    let mut deleted = json!({});
    let mut objects = json!({});
    let mut tombstones = json!({});
    for (id, name) in &names {
        if let Some(f) = state.file(id) {
            pinned |= catalog.is_resource_path(&f.path);
            objects[name] = crate::files::object(&f.path, f.kind, f.content);
        }
        if let Some(Tombstone::File {
            path,
            kind,
            content,
        }) = state.tombstone(id)
        {
            tombstones[name] = crate::files::object(&path, kind, content);
        }
        if let Some(r) = state.record(id) {
            pinned |= !catalog.is_record_path(&r.path);
            ids[name] = json!(r.path);
            files[&r.path] = json!(r.source.to_string());
        }
        if let Some(Tombstone::Record { path, doc }) = state.tombstone(id) {
            pinned |= !catalog.is_record_path(&path);
            deleted[name] = json!({"path":path,"document":doc.to_string()});
        }
    }
    let mut old = json!({});
    for key in aliases {
        old[&key] = json!(names[&state.alias(&key).unwrap()]);
    }
    let mut result = json!({"files":files,"ids":ids,"aliases":old,"tombstones":deleted});
    if let Some(m) = bodies.as_object()
        && !m.is_empty()
    {
        result["retained_bodies"] = bodies.clone();
    }
    if pinned {
        result["pinned_roles"] = json!(true);
    }
    if !objects.as_object().unwrap().is_empty() {
        result["objects"] = objects;
    }
    if !tombstones.as_object().unwrap().is_empty() {
        result["file_tombstones"] = tombstones;
    }
    if inclusion {
        result["inclusion"] = crate::files::policy(&state.settings());
    }
    json!({"valid":true,"state":result,"entries":entries})
}
