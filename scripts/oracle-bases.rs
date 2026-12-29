//! Read the public raw Bases planner and atom classifiers directly.
use crate::ops;
use mdbn_core::views::bases::{
    AdmittedBasesView, BaseFields, BaseView, BasesCandidate as Candidate,
    BasesCandidateAtom as Atom, BasesCandidateCompare as Compare, BasesProjectionRequirements,
    BasesTimezone, CapturedClock, EvaluationFailure, FileTimeAvailability, PropertySelector,
    SortDirection, WorkBudget,
};
use serde_json::{Value, json};

fn candidate(p: &Candidate) -> Value {
    match p {
        Candidate::Unknown => json!({"kind":"unknown"}),
        Candidate::Constant(b) => json!({"kind":"constant","value":b}),
        Candidate::HasTag(tag) => json!({"kind":"has_tag","tag":tag}),
        Candidate::Empty { field, date_typed } => {
            json!({"kind":"empty","field":field,"date_typed":date_typed})
        }
        Candidate::TextEqual { field, text } => {
            json!({"kind":"text_equal","field":field,"text":text})
        }
        Candidate::DateDay { field, op, day } => json!({"kind":"date_day","field":field,"day":day,
            "op":match op{Compare::Eq=>"==",Compare::Lt=>"<",Compare::Le=>"<=",Compare::Gt=>">",Compare::Ge=>">="}}),
        Candidate::Not(inner) => json!({"kind":"not","term":candidate(inner)}),
        Candidate::And(a, b) | Candidate::Or(a, b) => json!({
            "kind":if matches!(p,Candidate::And(..)) {"and"}else{"or"},
            "left":candidate(a),"right":candidate(b)
        }),
    }
}

fn failure(e: EvaluationFailure) -> Value {
    json!({"refusal":e.code(),"detail":e.detail()})
}
fn projection(p: Result<BasesProjectionRequirements, EvaluationFailure>) -> Value {
    match p {
        Ok(p) => json!({"fields":p.fields,"tags":p.tags}),
        Err(e) => failure(e),
    }
}
fn direction(d: SortDirection) -> &'static str {
    match d {
        SortDirection::Asc => "ASC",
        SortDirection::Desc => "DESC",
    }
}
pub fn atoms(input: &Value) -> Value {
    let values = ops::to_core(&input["values"]);
    let out: Vec<_> = values
        .as_list()
        .unwrap()
        .iter()
        .map(|v| match Atom::capture(v) {
            Atom::Null => "null",
            Atom::Scalar => "scalar",
            Atom::Text(_) => "text",
            Atom::DateOnly(_) => "date_only",
            Atom::EmptyContainer => "empty_container",
            Atom::Unknown => "unknown",
        })
        .collect();
    json!({"atoms":out})
}
pub fn plan(input: &Value) -> Value {
    let fields = ops::to_core(&input["fields"]);
    let fields = fields.as_map().unwrap();
    let view = ops::to_core(&input["view"]);
    let raw = view.as_map().unwrap();
    let caps = &input["available"];
    let zone =
        match BasesTimezone::capture(input["timezone"].as_str().unwrap(), &mut WorkBudget::new()) {
            Ok(z) => z,
            Err(e) => return failure(e),
        };
    let clock = match CapturedClock::new(
        input["now_ms"].as_i64().unwrap(),
        zone,
        &mut WorkBudget::new(),
    ) {
        Ok(c) => c,
        Err(e) => return failure(e),
    };
    let hints = input["property_types"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.to_owned(), v.as_str().unwrap().to_owned()))
        .collect();
    let plan = match AdmittedBasesView::compile(
        &BaseFields {
            filters: fields.get("filters"),
            formulas: fields.get("formulas"),
            properties: fields.get("properties"),
            views: &mdbn_core::value::Value::Null,
        },
        &BaseView {
            index: 0,
            view_type: raw.get("type").unwrap().as_str().unwrap(),
            name: raw.get("name").and_then(|n| n.as_str()),
            raw,
        },
        FileTimeAvailability {
            created: caps["created"].as_bool().unwrap_or(false),
            modified: caps["modified"].as_bool().unwrap_or(false),
            tags: caps["tags"].as_bool().unwrap_or(true),
        },
        &mut WorkBudget::new(),
    ) {
        Ok(p) => p,
        Err(e) => return json!({"refusal":e.code(),"detail":e.detail()}),
    };
    let filter = match plan.candidate(&hints, clock, &mut WorkBudget::new()) {
        Ok(p) => candidate(&p),
        Err(e) => return failure(e),
    };
    json!({
        "candidate":filter,
        "projection":projection(plan.projection_requirements(&mut WorkBudget::new())),
        "semantic":projection(plan.semantic_projection_requirements(&mut WorkBudget::new())),
        "columns":plan.columns().iter().map(|selector|{
           let (space,key)=match selector {
                PropertySelector::Note(name)=>("note",name),
                PropertySelector::File(name)=>("file",name),
                PropertySelector::Formula(name)=>("formula",name),
           };
           json!({"namespace":space,"key":key})
        }).collect::<Vec<_>>(),
        "sort_directions":plan.sort_directions().into_iter().map(direction).collect::<Vec<_>>(),
        "group_direction":plan.group_direction().map(direction),
        "limit":plan.limit(),
        "has_summaries":plan.has_summaries(),
        "unavailable":plan.unavailable_columns().map(|(index,detail)|json!({"index":index,"detail":detail})).collect::<Vec<_>>()
    })
}
