//! Adapter for history inputs using the native typed mutation vocabulary.
//! All validation, decisions, state changes and merge behavior are in Core.
use crate::ops::to_core;
use mdbn_core::{
    ids::{Hash, Uuid},
    intent::{
        BaseField, BodyEdit, Create, Delete, Op, Rename, ResourceDelete, ResourcePut, Update,
    },
    plan::{Effect, Planned},
    state::{MemState, StateView},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub fn op(v: &Value, id: Uuid) -> Op {
    let text = |k: &str| v[k].as_str().map(str::to_owned);
    let hash = |k: &str| v[k].as_str().map(|s| Hash::parse(s).unwrap());
    let map = |k: &str| {
        v[k].as_object()
            .map(|_| to_core(&v[k]).as_map().unwrap().clone())
    };
    let lists = |k: &str| {
        v[k].as_object()
            .into_iter()
            .flatten()
            .map(|(key, values)| {
                (
                    key.clone(),
                    values
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(to_core)
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>()
    };
    let if_revision = hash("if_revision");
    let base_revision = hash("base_revision");
    match v["op"].as_str().unwrap() {
        "create" => Op::Create(Create {
            id,
            path: text("path"),
            type_name: text("type"),
            frontmatter: map("frontmatter"),
            body: text("body"),
            document: text("document"),
        }),
        "update" => Op::Update(Update {
            id,
            patch: map("patch"),
            add: lists("add"),
            remove: lists("remove"),
            unset: v["unset"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|x| x.as_str().unwrap().to_owned())
                .collect(),
            require_live: v["require_live"].as_bool().unwrap_or_default(),
            update_refs: v["update_refs"].as_bool(),
            body: text("body"),
            body_base: hash("body_base"),
            body_base_text: text("body_base_text"),
            body_edits: v["body_edits"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|e| BodyEdit {
                    start: e["start"].as_u64().unwrap(),
                    end: e["end"].as_u64().unwrap(),
                    insert: e["insert"].as_str().unwrap().to_owned(),
                })
                .collect(),
            base: v["base"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|e| BaseField {
                    key: e["key"].as_str().unwrap().to_owned(),
                    observed: e.get("observed").map(to_core),
                })
                .collect(),
            if_revision,
        }),
        "delete" => Op::Delete(Delete {
            id,
            if_revision,
            base_revision,
        }),
        "rename" => Op::Rename(Rename {
            id,
            if_revision,
            from: text("from").unwrap(),
            to: text("to").unwrap(),
            update_refs: v["update_refs"].as_bool().unwrap_or(false),
        }),
        "resource_put" => Op::ResourcePut(ResourcePut {
            path: text("path").unwrap(),
            doc: text("document").unwrap(),
            base_revision,
            must_not_exist: v["must_not_exist"].as_bool().unwrap_or_default(),
        }),
        "resource_delete" => Op::ResourceDelete(ResourceDelete {
            path: text("path").unwrap(),
            base_revision,
        }),
        _ => crate::files::op(v, id),
    }
}

pub fn initialize(
    input: &Value,
    state: &mut MemState,
    names: &mut BTreeMap<Uuid, String>,
    aliases: &mut BTreeSet<String>,
) {
    use crate::collection::fixture_id;
    for (name, item) in input["tombstones"].as_object().into_iter().flatten() {
        let id = fixture_id(name);
        let path = item["path"].as_str().unwrap();
        names.insert(id, name.clone());
        state.insert_record(id, path, item["document"].as_str().unwrap());
        state.apply_effect(&Effect::RemoveRecord {
            id,
            path: path.into(),
        });
    }
    for (path, name) in input["aliases"].as_object().into_iter().flatten() {
        aliases.insert(path.clone());
        let mut planned = Planned::noop();
        planned.aliases.push(mdbn_core::plan::Alias {
            path: path.clone(),
            id: fixture_id(name.as_str().unwrap()),
        });
        state.apply(&planned);
    }
}

pub fn resources(files: &mut Value, state: &MemState) {
    *files = json!({});
    for p in state.resource_paths() {
        files[&p] = json!(state.resource(&p).unwrap().to_string());
    }
}

pub fn details(p: &Planned, names: &BTreeMap<Uuid, String>) -> Value {
    // Express i:<uuid> through the caller's opaque labels and re-sort.
    let mut touches = p
        .touches
        .iter()
        .map(|key| {
            if let Some(s) = key.strip_prefix("i:") {
                format!("i:{}", names[&Uuid::parse(s).unwrap()])
            } else {
                key.clone()
            }
        })
        .collect::<Vec<_>>();
    touches.sort();
    json!({
        "touches":touches,"ends_batch":p.ends_batch,
        "issues":p.issues.iter().map(|n|json!({"id":names.get(&n.id),"code":n.issue.code})).collect::<Vec<_>>(),
        "base_text_fills":p.base_text_fills.iter().map(|f|json!({"op_index":f.op_index,"text":f.text})).collect::<Vec<_>>(),
        "link_rewrites":p.link_rewrites.iter().map(|x|json!({"op_index":x.op_index,"id":names[&x.id],"path":x.path,"field":x.field,"old_value":x.old_value,"new_value":x.new_value})).collect::<Vec<_>>(),
        "broken_links":p.broken_links.iter().map(|x|json!({"op_index":x.op_index,"id":names[&x.id],"target":names[&x.target],"path":x.path,"field":x.field,"value":x.value})).collect::<Vec<_>>(),
    })
}
