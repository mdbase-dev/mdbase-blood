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
    let target = args.next().expect("pass embedded, native or wasm");
    let measure = std::env::args().nth(2).as_deref() == Some("--measure");
    let probe = std::env::args().nth(2).as_deref() == Some("--probe");
    if measure || probe {
        args.next();
    }
    let worker = match target.as_str() {
        "embedded" => mdbase_blood::Session::new().map(|mut session| {
            BloodPlanner::with_transport(move |bytes| session.exchange(bytes), [])
        }),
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
    // Optional diagnostics for synthetic replay only. This is never
    // enabled by the public API. It can include fixture contents.
    let mut wording =
        std::env::var_os("MDBASE_PLAN_MESSAGES").map(|file| std::fs::File::create(file).unwrap());
    let mut counts = BTreeMap::new();
    let mut count = |k: &'static str, n: u64| *counts.entry(k).or_insert(0u64) += n;
    for (i, line) in io::stdin().lock().lines().enumerate() {
        let mut fixture: J = serde_json::from_str(&line.unwrap()).unwrap();
        if !probe {
            fixture.sort_all_objects();
            assert!(fixture.get("expected").is_some());
        } else {
            // Preserve map insertion order as supplied by the caller.
            // Each generated request is independent. Only the pinned
            // planner supplies an expectation for it.
            assert_eq!(fixture["request"]["mutations"].as_array().unwrap().len(), 1);
        }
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
            if a != full {
                count("incomplete", 1);
                println!(
                    "{}",
                    json!({"case":i,"step":step,"field":"incomplete","actual":format!("{a:?}"),"reference":format!("{full:?}")})
                );
            }
            if probe && let Ok(p) = &a {
                let valid = mdbase_blood_planner::check_storage_roles(view, p).is_ok();
                count(if valid { "role_ok" } else { "role_blocked" }, 1);
                if let Some(expected) = fixture["roles"].as_bool() {
                    assert_eq!(valid, expected, "role check in case {i}");
                }
            } else if probe && fixture.get("roles").is_some() {
                panic!("no accepted plan to inspect in case {i}");
            }
            let mut b = mdbn_core::plan(m, view, opts);
            let output = a.clone();
            if a == b {
                count("exact", 1);
            } else if let Some(f) = &mut wording {
                use std::io::Write;
                fn messages(d: &Decision) -> Vec<(String, String)> {
                    let mut out = vec![];
                    match d {
                        Ok(plan) => {
                            for item in &plan.issues {
                                out.push((item.issue.code.clone(), item.issue.message.to_string()))
                            }
                        }
                        Err(err) => {
                            out.push((err.code.as_str().to_owned(), err.message.to_string()));
                            for item in &err.issues {
                                out.push((item.code.clone(), item.message.to_string()))
                            }
                        }
                    }
                    out
                }
                writeln!(
                    f,
                    "{}",
                    json!({"case":i,"step":step,"actual":messages(&a),"reference":messages(&b)})
                )
                .unwrap();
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
        count("catalog_refs", stats.catalog_refs);
        count("catalog_misses", stats.catalog_misses);
        count("retried", stats.retries);
        count("rejected", stats.rejections);
        if probe {
            assert_eq!(step, 1);
        } else if &result != expected {
            count("results", 1);
            println!(
                "{}",
                json!({"case":i,"field":"results","actual":result,"reference":expected})
            );
        }
    }
    eprintln!("{}", json!(counts));
    if counts.get("incomplete").copied().unwrap_or_default() > 0
        || counts.get("results").copied().unwrap_or_default() > 0
        || counts.get("structured").copied().unwrap_or_default()
            != counts["submit"] + counts["head"] + counts["recovery"]
    {
        std::process::exit(1)
    }
}
