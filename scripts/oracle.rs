//! Test-only executable. Entrypoints are the pinned Rust reference functions,
//! without linking any Rust code into the distributed library or CLI.
use serde_json::{Value, json};
use std::io::{self, BufRead, Read};

#[path = "../../crates/conformance/src/collection.rs"]
mod collection;
mod history;
#[path = "../../crates/conformance/src/ops.rs"]
mod ops;
#[path = "../../crates/conformance/src/ops_artifacts.rs"]
mod ops_artifacts;
#[path = "../../crates/conformance/src/ops_b.rs"]
mod ops_b;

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

fn independent(setup: &Value, operation: &Value) -> Value {
    let op = operation["op"].as_str().unwrap();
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
            | "create"
            | "update"
            | "rename"
            | "delete"
            | "batch"
            | "evaluate_cel"
            | "merge_records"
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
