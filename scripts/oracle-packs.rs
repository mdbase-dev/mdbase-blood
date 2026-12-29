//! Drive the public Rust pack loader, assessment and guarded apply functions.
//! Only the conversion to and from the test protocol lives here.
use crate::collection;
use mdbn_core::ids::Hash;
use mdbn_core::intent::Op;
use mdbn_core::packs::{self, AssessOptions, Mode};
use mdbn_core::validate::Issue;
use serde_json::{Value, json};

fn drive(setup: &Value, row: &Value) -> Result<Value, Issue> {
    let mut state = collection::build(setup);
    if let Some(resources) = setup["resources"].as_object() {
        for (path, source) in resources {
            state.insert_resource(path, source.as_str().unwrap());
        }
    }
    let assets = &row["assets"];
    let name = row["pack"].as_str().unwrap();
    let root = name
        .rsplit_once('/')
        .map_or(String::new(), |(folder, _)| format!("{folder}/"));
    let pack = packs::load_pack(assets[name].as_str().unwrap_or(""), &|p| {
        assets[format!("{root}{p}")].as_str().map(str::to_owned)
    })?;
    let mut opts = AssessOptions {
        installed_by: row["installed_by"]
            .as_str()
            .unwrap_or("dev.mdbase.blood")
            .into(),
        allow_downgrade: row["allow_downgrade"].as_bool().unwrap_or(false),
        ..Default::default()
    };
    for (k, v) in row["adopt"].as_object().into_iter().flatten() {
        opts.adopt
            .insert(k.clone(), Hash::parse(v.as_str().unwrap()).unwrap());
    }
    // The client planner supplies Core's default when the entire option is absent.
    if row.get("target_overrides").is_none() {
        opts.target_overrides = packs::default_target_overrides(&state, &pack)?;
    }
    for (k, v) in row["target_overrides"].as_object().into_iter().flatten() {
        opts.target_overrides
            .insert(k.clone(), v.as_str().unwrap().into());
    }
    for v in row["preserve_seed_targets"]
        .as_array()
        .into_iter()
        .flatten()
    {
        opts.preserve_seed_targets
            .insert(v.as_str().unwrap().into());
    }
    let a = packs::assess_type_pack(&state, &pack, &opts)?;
    let mut resources = vec![];
    for p in &a.resources {
        let mut r = json!({
            "kind":p.kind,"mode":match p.mode{Mode::Seed=>"seed",Mode::Managed=>"managed"},
            "source":p.source,"target":p.target,"action":p.action.as_str(),"reason":p.reason.is_some(),
            "live":p.live.map(|h|h.to_string()),"result":p.result.map(|h|h.to_string()),
            "in_use":p.in_use,"reviewed_merge":p.reviewed_merge,
            "requires_manual_resolution":p.requires_manual_resolution,"replaceable":p.replaceable()
        });
        if let Some(h) = p.origin {
            r["origin_digest"] = json!(h.to_string());
        }
        if let Some((h, v)) = p.upgrade_baseline {
            r["upgrade_baseline_digest"] = json!(h.to_string());
            r["upgrade_baseline_version"] = json!(v);
        }
        resources.push(r);
    }
    let mut changes = json!({});
    if row["op"] == "apply_type_pack" {
        let digest = Hash::parse(row["assessment_digest"].as_str().unwrap()).unwrap();
        let (_, ops) = packs::apply_type_pack(&state, &pack, &opts, &digest)?;
        for op in ops {
            match op {
                Op::ResourcePut(r) => changes[&r.path] = json!(r.doc),
                Op::ResourceDelete(r) => changes[&r.path] = Value::Null,
                _ => panic!("unexpected pack operation"),
            }
        }
    }
    let issues: Vec<_> = a.issues.iter().map(|issue| &issue.code).collect();
    Ok(
        json!({"valid":true,"pack":{"id":a.pack.0,"version":a.pack.1,"digest":a.pack.2.to_string()},
        "target_overrides":opts.target_overrides,"assessment_digest":a.assessment_digest.to_string(),"applicable":a.applicable(),
        "status":a.status.as_str(),"resources":resources,"lock_action":a.lock_action.as_str(),
        "lock_digest":a.lock_digest.to_string(),"issues":issues,"changes":changes}),
    )
}

pub fn execute(setup: &Value, row: &Value) -> Value {
    drive(setup, row).unwrap_or_else(
        |issue| json!({"valid":false,"error":{"code":issue.code,"message":issue.message}}),
    )
}
