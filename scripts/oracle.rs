//! Test-only executable. Entrypoints are the pinned Rust reference functions,
//! without linking any Rust code into the distributed library or CLI.
use serde_json::{Value, json};
use std::io::{self, BufRead, Read};

#[path = "../../crates/conformance/src/collection.rs"]
mod collection;
#[path = "../../crates/conformance/src/ops.rs"]
mod ops;
#[path = "../../crates/conformance/src/ops_artifacts.rs"]
mod ops_artifacts;
#[path = "../../crates/conformance/src/ops_b.rs"]
mod ops_b;

fn repo_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn independent(setup: &Value, operation: &Value) -> Value {
    let op = operation["op"].as_str().unwrap();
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
