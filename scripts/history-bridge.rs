//! Drive the same fixture conversion code with Blood behind a real
//! StateView. Compare each typed decision before installing its effects.
#![allow(dead_code)]
use mdbase_blood_planner::{BloodPlanner, Decision};
use serde_json::{Value as J, json};
use std::{
    collections::BTreeMap,
    io::{self, BufRead},
    process::Command,
};

#[path = "../../crates/conformance/src/collection.rs"]
mod collection;
mod cost;
mod files;
mod history;
#[path = "../../crates/conformance/src/ops.rs"]
mod ops;
#[path = "../../crates/conformance/src/ops_artifacts.rs"]
mod ops_artifacts;
#[path = "../../crates/conformance/src/ops_b.rs"]
mod ops_b;
mod planner;

fn repo_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

// The developer messages attached to diagnostics are not a stable part of
// the public API. Still report byte-for-byte agreement independently.
fn without_messages(d: &mut Decision) {
    match d {
        Ok(p) => {
            for x in &mut p.issues {
                x.issue.message.clear();
            }
        }
        Err(e) => {
            e.message.clear();
            for x in &mut e.issues {
                x.message.clear();
            }
        }
    }
}

fn difference(a: &Decision, b: &Decision) -> &'static str {
    match (a, b) {
        (Ok(x), Ok(y)) => {
            if x.effects != y.effects {
                return "effects";
            }
            if x.conflicts != y.conflicts {
                return "conflicts";
            }
            if x.aliases != y.aliases {
                return "aliases";
            }
            if x.touches != y.touches {
                return "touches";
            }
            if x.broken_links != y.broken_links {
                return "broken_links";
            }
            if x.link_rewrites != y.link_rewrites {
                return "rewrites";
            }
            if x.issues != y.issues {
                return "diagnostics";
            }
            "other plan field"
        }
        (Err(x), Err(y)) => {
            if (x.code, &x.reason) != (y.code, &y.reason) {
                return "rejection";
            }
            if x.op_index != y.op_index {
                return "op_index";
            }
            if x.issues != y.issues {
                return "issues";
            }
            "details"
        }
        _ => "decision",
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let target = args.next().expect("pass native or wasm");
    let measure = std::env::args().nth(2).as_deref() == Some("--measure");
    if measure {
        args.next();
    }
    let worker = match target.as_str() {
        "native" => BloodPlanner::spawn(
            Command::new(args.next().unwrap_or_else(|| "build/mdbase".into())).arg("--session"),
            [],
        ),
        "wasm" => BloodPlanner::spawn(
            Command::new("node")
                .arg("scripts/wasm-planner.mjs")
                .arg(args.next().unwrap_or_else(|| "build/mdbase.wasm".into())),
            [],
        ),
        _ => panic!("unexpected backend {target}"),
    }
    .expect("unable to start worker");
    if measure {
        let settings = serde_json::from_reader(io::stdin().lock()).unwrap();
        return cost::run(&worker, settings);
    }
    let mut counts = BTreeMap::new();
    let mut count = |k: &'static str, n: u64| *counts.entry(k).or_insert(0u64) += n;
    for (i, line) in io::stdin().lock().lines().enumerate() {
        let mut fixture: J = serde_json::from_str(&line.unwrap()).unwrap();
        fixture.sort_all_objects();
        let input = &fixture["request"];
        let expected = &fixture["expected"];
        let files = ["objects", "file_tombstones"]
            .into_iter()
            .flat_map(|k| {
                input["state"][k]
                    .as_object()
                    .into_iter()
                    .flat_map(|rows| rows.keys())
            })
            .map(|id| collection::fixture_id(id));
        let blood = worker.for_collection(files);
        let mut step = 0;
        let result = history::history_using(input, |m, view, opts| {
            let mut a = blood
                .try_plan(m, view, opts)
                .unwrap_or_else(|e| panic!("case {i} step {step}: {e}"));
            let full = blood
                .try_full_plan(m, view, opts)
                .unwrap_or_else(|e| panic!("full view case {i} step {step}: {e}"));
            assert_eq!(
                a, full,
                "targeted and complete views differ in case {i} step {step}"
            );
            let mut b = mdbn_core::plan(m, view, opts);
            let output = a.clone();
            if a == b {
                count("exact", 1);
            }
            without_messages(&mut a);
            without_messages(&mut b);
            if a != b {
                let field = difference(&a, &b);
                count(field, 1);
                println!(
                    "{}",
                    json!({"case":i,"step":step,"field":field,"actual":format!("{a:?}"),"reference":format!("{b:?}")})
                );
            } else {
                count("structured", 1);
            }
            step += 1;
            output
        });
        count("histories", 1);
        let stats = blood.stats();
        count("submit", stats.submits);
        count("head", stats.heads);
        count("recovery", stats.recoveries);
        count("targeted", stats.targeted);
        count("expanded", stats.expanded);
        count("indexed", stats.indexed);
        count("incoming", stats.incoming);
        count("sent_bytes", stats.request_bytes);
        count("retried", stats.retries);
        count("rejected", stats.rejections);
        if &result != expected {
            count("results", 1);
            println!(
                "{}",
                json!({"case":i,"field":"results","actual":result,"reference":expected})
            );
        }
    }
    eprintln!("{}", json!(counts));
    if counts.get("results").copied().unwrap_or_default() > 0
        || counts.get("structured").copied().unwrap_or_default()
            != counts["submit"] + counts["head"] + counts["recovery"]
    {
        std::process::exit(1)
    }
}
