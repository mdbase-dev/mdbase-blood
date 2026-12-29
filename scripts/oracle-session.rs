//! Test-only, immutable session. Keep a parsed Document, path and membership
//! per record for the same lifetime as its Blood counterpart. The code behind
//! QueryPlan::evaluate, ordering and reduction is the pinned Core implementation.
use crate::{collection, ops, ops_b};
use mdbn_core::{
    doc::Document,
    query::{self as q, QueryEnv, QueryRecord, Verdict},
    state::StateView,
    types::Catalog,
    value::Value as CoreValue,
};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    sync::Arc,
};

const MS: i64 = 1_767_225_600_000;

struct Row {
    path: String,
    doc: Document,
    types: Vec<String>,
}
struct Snapshot {
    catalog: Arc<Catalog>,
    records: Vec<Row>,
}
impl Snapshot {
    fn load(input: &Value) -> Self {
        let state = collection::build(input);
        let catalog = state.catalog();
        let clock = QueryEnv::capture(MS, Some("UTC"), &catalog, None, || "UTC".into())
            .unwrap()
            .op_clock();
        let mut records = Vec::new();
        for id in state.record_ids() {
            let record = state.record(&id).unwrap();
            let doc = Document::parse_at(&record.path, &*record.source);
            let types = catalog
                .membership_at(&record.path, doc.frontmatter(), Some(&clock))
                .types;
            records.push(Row {
                path: record.path,
                doc,
                types,
            });
        }
        records.sort_by(|a, b| a.path.cmp(&b.path));
        Self { catalog, records }
    }
    fn query(&self, mut op: Value) -> Value {
        let map = op.as_object_mut().unwrap();
        assert_eq!(map.remove("op").unwrap(), "query");
        assert_eq!(map.remove("clock").unwrap(), "2026-01-01T00:00:00Z");
        let parsed = q::Query::from_value(&ops::to_core(&op)).unwrap();
        let plan = q::compile(&parsed, &self.catalog).unwrap();
        // The benchmark deliberately supplies no authority, mtimes,
        // graph or invocation context. Don't silently stub those inputs.
        assert!(!plan.requirements.links && !plan.requirements.context && !plan.requirements.mtime);
        assert_eq!(parsed.timezone.as_deref().unwrap_or("UTC"), "UTC");
        let env = QueryEnv::capture(MS, parsed.timezone.as_deref(), &self.catalog, None, || {
            "UTC".into()
        })
        .unwrap();
        let mut matches = Vec::new();
        let mut warnings = Vec::new();
        let mut budget = q::groups::Budget::default();
        for row in &self.records {
            let rec = QueryRecord {
                path: &row.path,
                types: &row.types,
                frontmatter: row.doc.frontmatter(),
                body: Some(row.doc.body()),
                mtime: None,
            };
            let ev = plan.evaluate(&rec, &env, None);
            warnings.extend(ev.diagnostics.iter().map(ops_b::issue_json));
            match &ev.verdict {
                Verdict::NoMatch => {}
                Verdict::Error(err) => warnings.push(ops_b::issue_json(err)),
                Verdict::Match => {
                    assert!(ev.reduction_error.is_none());
                    if plan.requires_whole_metadata() {
                        budget.row(&ev.reduction).unwrap();
                    }
                    matches.push((row, ev));
                }
            }
        }
        matches.sort_by(|a, b| plan.compare_evaluated((&a.0.path, &a.1), (&b.0.path, &b.1)));
        let total = matches.len();
        let begin = usize::try_from(parsed.offset).unwrap().min(total);
        let end = parsed
            .limit
            .map(|n| begin.saturating_add(usize::try_from(n).unwrap()).min(total))
            .unwrap_or(total);
        let mut meta = json!({"total_count":total,"has_more":end<total});
        let group_inputs: Vec<_> = matches.iter().map(|row| &row.1.reduction).collect();
        let mut diagnostics = Vec::new();
        if let Some(groups) = q::groups::reduce(
            &parsed.group_by,
            &plan.summaries,
            &group_inputs,
            &env,
            &mut diagnostics,
        )
        .unwrap()
        {
            meta["groups"] = json!(
                groups
                    .into_iter()
                    .map(|g| json!({
                        "values":ops::from_core(&CoreValue::Map(g.values)),
                        "count":g.count,"summaries":ops::from_core(&CoreValue::Map(g.summaries))
                    }))
                    .collect::<Vec<_>>()
            );
        }
        warnings.extend(diagnostics.iter().map(ops_b::issue_json));
        let mut results = Vec::new();
        let mut paths = Vec::new();
        for (row, ev) in &matches[begin..end] {
            let mut result = json!({"path":row.path});
            if !plan.select.is_empty() {
                result["values"] = ops::from_core(&CoreValue::Map(ev.values.clone()));
            }
            if parsed.include_body {
                result["body"] = json!(row.doc.body());
            }
            paths.push(&row.path);
            results.push(result);
        }
        json!({"valid":true,"results":results,"paths":paths,"meta":meta,"diagnostics":warnings,"body_returned":parsed.include_body&&end>begin})
    }
}
pub fn run() {
    let mut db = None;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let mut request: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let result = match request["action"].as_str().unwrap() {
            "open" => {
                assert!(db.is_none());
                let snapshot = Snapshot::load(&request);
                let count = snapshot.records.len();
                db = Some(snapshot);
                json!({"version":1,"valid":true,"catalog":{"records":count}})
            }
            "run" => {
                let state = db.as_ref().unwrap();
                let operations = request["operations"].as_array_mut().unwrap();
                let results: Vec<_> = operations.drain(..).map(|op| state.query(op)).collect();
                json!({"version":1,"valid":true,"changes":{},"results":results})
            }
            _ => panic!("immutable benchmark session only"),
        };
        serde_json::to_writer(&mut out, &result).unwrap();
        writeln!(out).unwrap();
        out.flush().unwrap();
    }
}
