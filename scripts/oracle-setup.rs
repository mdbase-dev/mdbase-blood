//! Compare the standalone installer to Core's public setup APIs. The fixture
//! models a complete frozen snapshot, including files outside the record set.
use crate::collection;
use mdbn_core::{
    ids::{FileId, Hash, Uuid, revision},
    intent::{BlobRef, ConflictMode, Mutation, Op, OpClock, Source},
    packs::{AssessOptions, load_pack},
    plan::{Effect, PlanOptions, Stage},
    setup::{
        capture::{SetupSourceObservation, SetupStateView},
        envelope::*,
    },
    state::{MemState, StateView, StoredFile},
    validate::{Issue, Severity, Tier},
    value::{Map, Value as V},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

struct Capture {
    state: MemState,
    sources: BTreeMap<FileId, String>,
    head: Hash,
}
impl SetupStateView for Capture {
    fn state(&self) -> &dyn StateView {
        &self.state
    }
    fn collection_revision(&self) -> Hash {
        self.head
    }
    fn file_page(
        &self,
        after: Option<FileId>,
        limit: usize,
    ) -> Result<Vec<StoredFile>, Box<Issue>> {
        Ok(self
            .sources
            .keys()
            .filter(|id| after.is_none_or(|a| **id > a))
            .take(limit)
            .map(|id| self.state.file(id).unwrap())
            .collect())
    }
    fn source(&self, f: &StoredFile, limit: usize) -> Result<SetupSourceObservation, Box<Issue>> {
        let doc = &self.sources[&f.id];
        assert!(doc.len() <= limit);
        Ok(SetupSourceObservation::Utf8(doc.clone()))
    }
}
fn capture(fixture: &Value) -> Capture {
    let mut state = collection::build(fixture);
    for (k, v) in fixture["resources"].as_object().into_iter().flatten() {
        state.insert_resource(k, v.as_str().unwrap());
    }
    let mut sources = BTreeMap::new();
    for (path, v) in fixture["ordinary"].as_object().into_iter().flatten() {
        let doc = v.as_str().unwrap();
        let id = collection::fixture_id(path);
        let hash = revision(doc);
        let blob = BlobRef {
            plain_hash: hash,
            size: doc.len() as u64,
            blob_id: hash.0,
            id_epoch: 1,
            part_size: 8388608,
        };
        state.apply_effect(&Effect::PutFile {
            id,
            path: path.clone(),
            blob,
        });
        sources.insert(id, doc.into());
    }
    Capture {
        state,
        sources,
        head: fixture["head"]
            .as_str()
            .and_then(Hash::parse)
            .unwrap_or(Hash::of(b"head")),
    }
}
fn core(v: &Value) -> V {
    match v {
        Value::Null => V::Null,
        Value::Bool(b) => V::Bool(*b),
        Value::String(s) => V::string(s.clone()),
        Value::Number(n) => n
            .as_i64()
            .map_or_else(|| V::Float(n.as_f64().unwrap()), V::Int),
        Value::Array(a) => V::List(a.iter().map(core).collect()),
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, v) in m {
                out.insert(k.clone(), core(v));
            }
            V::Map(out)
        }
    }
}
fn invalid() -> Box<Issue> {
    Box::new(Issue::new(
        "invalid_collection_setup",
        Severity::Error,
        Tier::Request,
        "invalid installer data",
    ))
}
fn decode(input: &Value) -> Result<CollectionSetup, Box<Issue>> {
    let mut projection = input.clone();
    let app = input["application_id"].as_str().unwrap_or_default();
    // As in the native declaration bridge, raw provisions are wrapped by the
    // installer. No app-selected adoption, override or downgrade authority.
    if let Some(items) = projection
        .get_mut("provisions")
        .and_then(|p| p.get_mut("type_packs"))
        .and_then(Value::as_array_mut)
    {
        for v in items {
            if v.get("manifest").is_some() {
                *v = json!({"provision":v});
            }
        }
    }
    CollectionSetup::from_value(&core(&projection), &|entry| {
        if let Some(options) = entry.get("options") {
            let m = options.as_map().ok_or_else(invalid)?;
            if m.len() != 1 || m.get("installed_by").and_then(V::as_str) != Some(app) {
                return Err(invalid());
            }
        }
        let p = entry
            .get("provision")
            .and_then(V::as_map)
            .ok_or_else(invalid)?;
        let manifest = p.get("manifest").and_then(V::as_map).ok_or_else(invalid)?;
        let docs = p
            .get("resources")
            .and_then(V::as_list)
            .ok_or_else(invalid)?;
        let mut sources = BTreeMap::new();
        for r in docs {
            let m = r.as_map().ok_or_else(invalid)?;
            let name = m.get("source").and_then(V::as_str).ok_or_else(invalid)?;
            let doc = m.get("document").and_then(V::as_str).ok_or_else(invalid)?;
            if m.len() != 2 || sources.insert(name.to_owned(), doc.to_owned()).is_some() {
                return Err(invalid());
            }
        }
        let pack = load_pack(&V::Map(manifest.clone()).to_json(), &|p| {
            sources.get(p).cloned()
        })
        .map_err(Box::new)?;
        if sources.len() != pack.resources.len() {
            return Err(invalid());
        }
        Ok(CollectionSetupTypePack {
            pack,
            options: AssessOptions {
                installed_by: app.into(),
                ..Default::default()
            },
        })
    })
}
fn effects(state: &MemState, ops: Vec<Op>, clock: &OpClock, seed: [u8; 32]) -> Value {
    let mut changes = json!({});
    if ops.is_empty() {
        return changes;
    }
    let mutation = Mutation {
        id: Uuid([1; 16]),
        origin: Uuid([2; 16]),
        base_seq: 0,
        clock: clock.clone(),
        seed,
        source: Source::Api,
        ops,
        on_behalf: None,
        conflict_mode: ConflictMode::Record,
        validated_at: None,
        room: None,
    };
    let planned = mdbn_core::plan(&mutation, state, &PlanOptions { stage: Stage::Head }).unwrap();
    for effect in &planned.effects {
        match effect {
            Effect::PutResource { path, doc } | Effect::PutRecord { path, doc, .. } => {
                changes[path] = json!(doc)
            }
            Effect::RemoveResource { path } | Effect::RemoveFile { path, .. } => {
                changes[path] = Value::Null
            }
            _ => {}
        }
    }
    changes
}
fn drive(fixture: &Value, request: &Value) -> Result<Value, Box<Issue>> {
    let view = capture(fixture);
    let mut app = decode(&request["setup"])?;
    app.resolve_installer_targets(&view.state)?;
    let mut adopt = BTreeMap::new();
    for (path, v) in request["adopt"].as_object().into_iter().flatten() {
        adopt.insert(
            path.clone(),
            v.as_str().and_then(Hash::parse).ok_or_else(invalid)?,
        );
    }
    if request["op"] == "assess_collection_resources" {
        let a = reviewed_resource_adoptions(&view.state, &app, &adopt)?;
        let plan = assess_collection_resources(&view.state, &app, &a)?;
        let mut out: Value = serde_json::from_str(&plan.to_value().to_json()).unwrap();
        out["valid"] = json!(true);
        let mut changes = json!({});
        if plan.applicable {
            let (_, ops) =
                apply_collection_resources(&view.state, &app, plan.assessment_digest, &a)?;
            for op in ops {
                match op {
                    Op::ResourcePut(p) => changes[&p.path] = json!(p.doc),
                    Op::ResourceDelete(p) => changes[&p.path] = Value::Null,
                    _ => unreachable!(),
                }
            }
        }
        out["changes"] = changes;
        return Ok(out);
    }
    let mut records = vec![];
    for r in request["records"].as_array().into_iter().flatten() {
        records.push(SetupStarterRecord {
            id: r["id"].as_str().and_then(Uuid::parse).ok_or_else(invalid)?,
            path: r["path"].as_str().ok_or_else(invalid)?.into(),
            document: r["document"].as_str().ok_or_else(invalid)?.into(),
        });
    }
    let clock = OpClock {
        instant_ms: fixture["instant"].as_i64().unwrap_or(0),
        tz: fixture["zone"].as_str().unwrap_or("UTC").into(),
        local_date: fixture["date"].as_str().unwrap_or("1970-01-01").into(),
    };
    let plan = assess_reviewed_collection_setup(&view, &app, &clock, &adopt, &records)?;
    let files:Vec<_>=plan.files.iter().map(|f|json!({"path":f.file.path,"action":f.action,"diagnostic":f.diagnostic,"source":f.source_digest.map(|v|v.to_string())})).collect();
    let starters: Vec<_> = plan
        .records
        .iter()
        .map(|r| json!({"path":r.path,"action":r.action}))
        .collect();
    let review: Value = serde_json::from_str(&plan.review_value().to_json()).unwrap();
    let mut changes = json!({});
    if plan.applicable {
        let (_, ops) = apply_reviewed_collection_setup(
            &view,
            &app,
            &clock,
            &adopt,
            &records,
            view.head,
            plan.assessment_digest,
        )?;
        let seed = fixture["seed"]
            .as_str()
            .and_then(Hash::parse)
            .map_or([0; 32], |h| h.0);
        changes = effects(&view.state, ops, &clock, seed);
    }
    Ok(
        json!({"valid":true,"application_id":plan.application_id,"provision_digest":plan.provision_digest.to_string(),"assessment_digest":plan.assessment_digest.to_string(),"configuration_digest":plan.configuration.assessment_digest.to_string(),"applicable":plan.applicable,"files":files,"records":starters,"review":review,"changes":changes,"has_changes":plan.has_changes()}),
    )
}
pub fn execute(fixture: &Value, request: &Value) -> Value {
    drive(fixture, request).unwrap_or_else(|e| json!({"valid":false,"error":{"code":e.code}}))
}
