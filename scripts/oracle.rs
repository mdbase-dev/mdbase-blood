//! Test-only executable. Entrypoints are the pinned Rust reference functions,
//! without linking any Rust code into the distributed library or CLI.
use serde_json::{Value, json};
use std::io::{self, BufRead, Read};

mod bases;
mod catalog;
#[path = "../../crates/conformance/src/collection.rs"]
mod collection;
mod contracts;
mod files;
mod history;
mod planner;
mod query;
mod session;
#[path = "../../crates/conformance/src/ops.rs"]
mod ops;
#[path = "../../crates/conformance/src/ops_artifacts.rs"]
mod ops_artifacts;
#[path = "../../crates/conformance/src/ops_b.rs"]
mod ops_b;
mod packs;
mod setup;

fn repo_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

// Fixture "update" sets the base to the current document. For stale
// editor saves construct the actual document intent with an independent base.
fn save(setup: &Value, input: &Value) -> Value {
    use mdbn_core::ids::{Hash, Uuid};
    use mdbn_core::intent::{ConflictMode, DocVersion, DocumentOp, Mutation, Op, OpClock, Source};
    use mdbn_core::plan::{PlanOptions, Stage};
    use mdbn_core::state::StateView;

    let mut state = collection::build(setup);
    let Some(id) = collection::id_at(&state, input["path"].as_str().unwrap()) else {
        return json!({"valid":false, "error":{"code":"not_found"}});
    };
    let base = &input["base"];
    let original = base["path"].as_str().unwrap();
    let edit = DocumentOp {
        id,
        base: Some(DocVersion {
            path: original.into(),
            doc: base["document"].as_str().unwrap().into(),
        }),
        new: Some(DocVersion {
            path: input["to"].as_str().unwrap_or(original).into(),
            doc: input["document"].as_str().unwrap().into(),
        }),
        if_revision: input["if_revision"]
            .as_str()
            .map(|s| Hash::parse(s).unwrap()),
    };
    let change = Mutation {
        id: Uuid::NIL,
        origin: Uuid::NIL,
        base_seq: 0,
        clock: OpClock {
            instant_ms: 1_767_225_600_000,
            tz: "UTC".into(),
            local_date: "2026-01-01".into(),
        },
        seed: [0; 32],
        source: Source::Api,
        ops: vec![Op::Document(edit)],
        on_behalf: None,
        conflict_mode: ConflictMode::Reject,
        validated_at: None,
        room: None,
    };
    let options = PlanOptions {
        stage: Stage::Submit {
            level: state.catalog().settings().validation,
        },
    };
    match mdbn_core::plan(&change, &state, &options) {
        Ok(p) => {
            state.apply(&p);
            let record = state.record(&id).unwrap();
            json!({"valid":true,"path":record.path,"document":record.source.to_string()})
        }
        Err(e) => json!({"valid":false,"error":{"code":e.code.as_str(),"reason":e.reason}}),
    }
}

// Use Core's public schema engine directly so loading and validation failures
// stay distinct. Compare stable codes and JSON Pointers, not prose.
fn schema_check(input: &Value) -> Value {
    // Use the actual frontmatter parser for the schema and instance.
    // serde_json's default parser can round 1e-30 to a different f64 and
    // reorders object keys before the compiler can see the declarations.
    let read = |key: &str| {
        mdbn_core::yaml::parse_value(input[key].as_str().unwrap())
            .unwrap()
            .unwrap()
    };
    let document = read("schema_source");
    let entry = input["entry"].as_str().unwrap_or("");
    match mdbn_core::jsonschema::compile(&document, entry) {
        Err(errors) => {
            let problems: Vec<_> = errors
                .into_iter()
                .map(|e| json!({"code":e.code,"schema_path":e.location,"message":e.message}))
                .collect();
            json!({"valid":false,"compiled":false,"issues":problems})
        }
        Ok(schema) => {
            let value = read("instance_source");
            let issues: Vec<_> = schema.validate(&value).into_iter().map(|e|
                json!({"code":e.code, "instance_path":e.instance_path,"schema_path":e.schema_path,"message":e.message})
            ).collect();
            json!({"valid":issues.is_empty(),"compiled":true,"issues":issues})
        }
    }
}

// Submit resource intents whole. The planner decides whether each path belongs
// to the staged registry and whether the final catalog still loads.
fn resources(setup: &Value, request: &Value) -> Value {
    use mdbn_core::ids::{Hash, Uuid};
    use mdbn_core::intent::{
        ConflictMode, Mutation, Op, OpClock, ResourceDelete, ResourcePut, Source,
    };
    use mdbn_core::plan::{Effect, PlanOptions, Stage};
    use mdbn_core::state::StateView;
    let mut state = collection::build(setup);
    if let Some(map) = setup["resources"].as_object() {
        for (path, doc) in map {
            state.insert_resource(path, doc.as_str().unwrap());
        }
    }
    let mut ops = vec![];
    for row in request["operations"].as_array().unwrap() {
        let path = row["path"].as_str().unwrap().to_owned();
        let base_revision = row["base_revision"]
            .as_str()
            .map(|s| Hash::parse(s).unwrap());
        ops.push(match row["op"].as_str().unwrap() {
            "resource_put" => Op::ResourcePut(ResourcePut {
                path,
                doc: row["doc"].as_str().unwrap().to_owned(),
                base_revision,
                must_not_exist: row["must_not_exist"].as_bool().unwrap_or(false),
            }),
            "resource_delete" => Op::ResourceDelete(ResourceDelete {
                path,
                base_revision,
            }),
            other => panic!("unknown resource operation {other}"),
        });
    }
    let change = Mutation {
        id: Uuid::NIL,
        origin: Uuid::NIL,
        base_seq: 0,
        clock: OpClock {
            instant_ms: 1_767_225_600_000,
            tz: "UTC".into(),
            local_date: "2026-01-01".into(),
        },
        seed: [0; 32],
        source: Source::Api,
        ops,
        on_behalf: None,
        conflict_mode: ConflictMode::Reject,
        validated_at: None,
        room: None,
    };
    let options = PlanOptions {
        stage: Stage::Submit {
            level: state.catalog().settings().validation,
        },
    };
    match mdbn_core::plan(&change, &state, &options) {
        Ok(p) => {
            let mut changes = json!({});
            for effect in &p.effects {
                match effect {
                    Effect::PutResource { path, doc } => changes[path] = json!(doc),
                    Effect::RemoveResource { path } => changes[path] = Value::Null,
                    other => panic!("unexpected resource effect {other:?}"),
                }
            }
            state.apply(&p);
            let catalog = state.catalog();
            let types: Vec<_> = catalog.types().iter().map(|t| t.name.clone()).collect();
            json!({"valid":true,"changes":changes,"types":types})
        }
        Err(e) => {
            json!({"valid":false,"error":{"code":e.code.as_str(),"reason":e.reason,"op_index":e.op_index}})
        }
    }
}

// The fixture adapter projects conflicts to just kind and field. Expose
// the three full sides as well, including the distinction between absent
// fields, present nulls and empty text.
fn merge_details(setup: &Value, input: &Value) -> Value {
    use mdbn_core::{
        merge::{ConflictValue, Version, merge_records},
        state::StateView,
    };
    let state = collection::build(setup);
    let version = |side: &str| Version {
        path: input["paths"][side]
            .as_str()
            .or_else(|| input["path"].as_str())
            .unwrap_or(""),
        source: input[side].as_str().unwrap_or(""),
    };
    let value = |side: &ConflictValue| match side {
        ConflictValue::Missing => json!({"missing":true}),
        ConflictValue::Text(t) => json!({"text":t}),
        ConflictValue::Value(v) => json!({"value":ops::from_core(v)}),
    };
    let m = merge_records(
        version("base"),
        version("first"),
        version("second"),
        &*state.catalog(),
    );
    let conflicts:Vec<_>=m.conflicts.iter().map(|c|json!({"kind":c.kind.as_str(),"field":c.field,"base":value(&c.base),"first":value(&c.first),"second":value(&c.second)})).collect();
    json!({"path":m.path,"document":m.document,"conflicts":conflicts})
}

fn write_admission(input: &Value) -> Value {
    use mdbn_core::plan::{admission::RecordWriteAdmission, frontmatter_admission};
    let path = input["path"].as_str().unwrap();
    let text = input["document"].as_str().unwrap();
    let policy = if input["policy"] == "local" {
        RecordWriteAdmission::LocalOnly
    } else {
        RecordWriteAdmission::Synced
    };
    if let Err(error) = policy.check_source(text) {
        return json!({"valid":false,"error":{"code":"too_large","details":{
            "reason":"record_too_large","path":path,"limit":"source_bytes",
            "max":error.max_bytes,"actual":error.actual_bytes
        }}});
    }
    match frontmatter_admission::check_source(path, text) {
        Ok(f) => {
            json!({"valid":true,"bytes":text.len(),"values":f.values,"depth":f.depth,"estimated_heap_bytes":f.estimated_heap_bytes})
        }
        Err(error) => json!({"valid":false,"error":{"code":"too_large","details":{
          "reason":error.reason(),"path":path,"limit":format!("{:?}",error.limit.kind),
          "max":error.limit.max,"actual":error.limit.actual
        }}}),
    }
}

fn independent(setup: &Value, operation: &Value) -> Value {
    let op = operation["op"].as_str().unwrap();
    if matches!(
        op,
        "assess_collection_setup" | "assess_collection_resources"
    ) {
        return setup::execute(setup, operation);
    }
    if matches!(op, "assess_type_pack" | "apply_type_pack") {
        return packs::execute(setup, operation);
    }
    if matches!(op, "get_contract" | "map_contract_write") {
        return contracts::execute(setup, operation);
    }
    if op == "index_keys" {
        return query::index_keys(setup, operation);
    }
    if op == "bases_plan" {
        return bases::plan(operation);
    }
    if op == "bases_atoms" {
        return bases::atoms(operation);
    }
    if op == "bases_source_tags" {
        use mdbn_core::views::bases::{WorkBudget, capture_source_tags};
        let source = operation["source"].as_str().unwrap();
        if source.len() > 1_048_576 {
            return json!({"refusal": "query_budget_exceeded", "detail":"raw_record_bytes"});
        }
        let document = mdbn_core::doc::Document::parse_at("note.md", source);
        return match capture_source_tags(&document, &mut WorkBudget::new()) {
            Ok(Some(tags)) => json!({"tags": tags.spellings(), "exact": tags.is_exact()}),
            Ok(None) => json!({"refusal": "view_metadata_unavailable", "detail":"raw_frontmatter_unavailable"}),
            Err(failure) => json!({"refusal":failure.code(), "detail":failure.detail()}),
        };
    }
    if op == "index_rows" {
        return query::project(setup, operation);
    }
    if op == "timed_query" {
        return query::timed(setup, operation);
    }
    if op == "query_profile" {
        return query::profile(setup, operation);
    }
    if op == "explain_query" {
        return query::execute(setup, operation);
    }
    if op == "resource_batch" {
        return resources(setup, operation);
    }
    if matches!(op, "catalog" | "new_type_file") {
        return catalog::execute(setup, operation);
    }
    if op == "merge_details" {
        return merge_details(setup, operation);
    }
    if op == "catalog_issues" {
        use mdbn_core::state::StateView;
        let state = collection::build(setup);
        let issues: Vec<_> = state
            .catalog()
            .issues()
            .iter()
            .map(ops_b::issue_json)
            .collect();
        return json!({"diagnostics":issues});
    }
    if op == "schema_check" {
        return schema_check(operation);
    }
    if op == "write_admission" {
        return write_admission(operation);
    }
    if op == "record_history" {
        return history::history(operation);
    }
    if op == "save" {
        return save(setup, operation);
    }
    assert!(matches!(
        op,
        "query"
            | "read"
            | "validate"
            | "resolve_link"
            | "get_type"
            | "get_types"
            | "create"
            | "update"
            | "rename"
            | "delete"
            | "batch"
            | "evaluate_cel"
            | "merge_records"
            | "merge_strategies"
    ));
    let mut input = operation.clone();
    input.as_object_mut().unwrap().remove("op");
    // The conformance adapters otherwise have optional comparison helpers.
    // No expected result is passed here.
    let group = ops::Group {
        setup,
        expect: &Value::Null,
    };
    ops::run(op, group, &input).unwrap()
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--session") {
        return session::run();
    }
    if std::env::args().nth(1).as_deref() == Some("--collection") {
        for line in io::stdin().lock().lines() {
            let line = line.unwrap();
            if line.trim().is_empty() {
                continue;
            }
            let mut request: Value = serde_json::from_str(&line).unwrap();
            if let Some(config) = request["files"]["mdbase.yaml"].as_str() {
                request["config"] = Value::String(config.to_owned());
            }
            // Each operation starts from the same immutable input state.
            let results: Vec<_> = request["operations"]
                .as_array()
                .unwrap()
                .iter()
                .map(|op| independent(&request, op))
                .collect();
            println!("{}", json!({"results":results}));
        }
    } else {
        let mut log = String::new();
        io::stdin().read_to_string(&mut log).unwrap();
        println!("{}", mdbn_core::replay::replay(&log).to_json());
    }
}
