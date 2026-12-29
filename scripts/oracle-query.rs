//! Expose the provider-independent query plan without executing it.
use crate::{collection, ops};
use mdbn_core::query::{self as q, Candidate, FieldRef, Haystack};
use mdbn_core::state::StateView;
use serde_json::{Value, json};

fn candidate(node: &Candidate) -> Value {
    match node {
        Candidate::All => json!({"kind":"all"}),
        Candidate::None => json!({"kind":"none"}),
        Candidate::And(terms) | Candidate::Or(terms) => json!({
            "kind":if matches!(node,Candidate::And(_)) {"and"}else{"or"},
            "terms":terms.iter().map(candidate).collect::<Vec<_>>()
        }),
        Candidate::Not(inner) => json!({"kind":"not","term":candidate(inner)}),
        Candidate::HasType(name) => json!({"kind":"type","name":name}),
        Candidate::InFolder(folder) => json!({"kind":"folder","folder":folder}),
        Candidate::Compare {
            field,
            op,
            value,
            pruning,
        } => {
            let source = match field {
                FieldRef::Path => json!({"source":"path"}),
                FieldRef::Persisted(keys) => json!({"source":"persisted","keys":keys}),
                _ => panic!("unexpected lowered field: {field:?}"),
            };
            json!({"kind":"compare","field":source,"operator":format!("{op:?}").to_lowercase(),
            "value":ops::from_core(value),"pruning":match pruning{
                q::Pruning::Exact=>"exact",q::Pruning::IsoDate=>"iso_date",q::Pruning::Conservative=>"conservative"
            }})
        }
        Candidate::LinksTo(keys) => {
            json!({"kind":"links_to","keys":keys.iter().map(|k|&k.0).collect::<Vec<_>>()})
        }
        Candidate::FoldedContains { text, needle } => {
            let field = match text {
                Haystack::Path => json!({"source":"path"}),
                Haystack::Field(name) => json!({"source":"persisted","keys":[name]}),
            };
            json!({"kind":"folded_contains","field":field,"needle":needle})
        }
        Candidate::BodyContains {
            text,
            case_insensitive,
        } => json!({
            "kind":"body_contains","text":text,"case_insensitive":case_insensitive}),
    }
}

pub fn execute(setup: &Value, op: &Value) -> Value {
    let state = collection::build(setup);
    let mut input = op.clone();
    input.as_object_mut().unwrap().remove("op");
    let plan = q::Query::from_value(&ops::to_core(&input))
        .and_then(|query| q::compile(&query, &state.catalog()));
    match plan {
        Ok(plan) => {
            let r = plan.requirements;
            json!({"valid":true,"exact":plan.exact,"candidate":candidate(&plan.candidate),
                "requirements":{"body":r.body,"links":r.links,"effective":r.effective,
                    "context":r.context,"time_dependent":r.time_dependent,"mtime":r.mtime}})
        }
        Err(e) => json!({"valid":false,"location":e.location}),
    }
}
