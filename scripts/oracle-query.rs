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

use mdbn_core::query::indexed::{
    self, FieldSource, IndexFieldSpec, IndexKeyError, SortAtom, TemporalHint,
};
use mdbn_core::query::profile::{self, Column, Predicate};
use mdbn_core::types::Catalog;

fn hex_key(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(s, "{b:02x}").unwrap();
    }
    s
}
fn atom(key: &SortAtom) -> Value {
    json!({"kind":key.kind() as u8,"key":hex_key(key.key())})
}

fn key(catalog: &Catalog, item: &Value, max: usize) -> Result<Value, IndexKeyError> {
    let bad = IndexKeyError::Invalid;
    if let Some(segments) = item.get("segments") {
        let spec = IndexFieldSpec {
            source: FieldSource::Effective,
            temporal: TemporalHint::None,
            path: serde_json::from_value(segments.clone()).map_err(|_| bad)?,
        };
        return Ok(json!({"path_key":hex_key(&spec.path_key(max)?)}));
    }
    if let Some(stamp) = item.get("mtime") {
        let key = SortAtom::from_mtime(if stamp.is_null() {
            None
        } else {
            Some(stamp.as_i64().ok_or(bad)?)
        });
        return Ok(atom(&SortAtom::from_parts(
            key.kind() as u8,
            key.key(),
            max,
        )?));
    }
    if item.get("key").is_some() || item.get("kind").is_some() {
        let kind = item["kind"]
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or(bad)?;
        let key = item["key"].as_str().ok_or(bad)?;
        if !key.is_ascii() || key.len() % 2 != 0 || key.chars().any(|c| !c.is_ascii_hexdigit()) {
            return Err(bad);
        }
        let bytes: Vec<u8> = (0..key.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&key[i..i + 2], 16).unwrap())
            .collect();
        return Ok(atom(&SortAtom::from_parts(kind, &bytes, max)?));
    }
    let hint = if let Some(path) = item.get("path") {
        let types: Vec<String> = serde_json::from_value(item["types"].clone()).map_err(|_| bad)?;
        let segments: Vec<String> = serde_json::from_value(path.clone()).map_err(|_| bad)?;
        indexed::temporal_hint(catalog, &types, &segments)
    } else {
        TemporalHint::None
    };
    // Keep the exact IEEE bits when the fixture intentionally supplies an
    // f64. The general JSON adapter need not use round-trip float parsing.
    let v = if let Some(raw) = item["oracle_f64"].as_str() {
        let f = f64::from_bits(u64::from_str_radix(raw, 16).map_err(|_| bad)?);
        Some(mdbn_core::value::Value::Float(f))
    } else {
        item.get("value").map(ops::to_core)
    };
    let a = SortAtom::from_value(v.as_ref(), hint, max)?;
    let mut out = atom(&a);
    if item.get("path").is_some() {
        out["temporal"] = json!(hint.code());
    }
    Ok(out)
}

pub fn index_keys(setup: &Value, op: &Value) -> Value {
    let state = collection::build(setup);
    let catalog = state.catalog();
    let max = op["max_bytes"].as_u64().unwrap_or(1 << 20) as usize;
    let keys:Vec<_>=op["entries"].as_array().unwrap().iter().map(|r|key(&catalog,r,max).unwrap_or_else(|e|{
        json!({"error":match e{IndexKeyError::TooWide=>"too_wide",IndexKeyError::Invalid=>"invalid",IndexKeyError::StaleCursor=>"stale_cursor"}})
    })).collect();
    json!({"valid":true,"version":indexed::KEY_VERSION,"keys":keys})
}

fn column(col: &Column) -> Value {
    match col {
        Column::Path => json!({"source":"path"}),
        Column::Mtime => json!({"source":"mtime"}),
        Column::Field(spec) => json!({"source":"effective","keys":spec.path}),
    }
}
fn predicate(p: &Predicate) -> Value {
    match p {
        Predicate::All => json!({"kind":"all"}),
        Predicate::None => json!({"kind":"none"}),
        Predicate::And(terms) | Predicate::Or(terms) => json!({
            "kind":if matches!(p,Predicate::And(_)){"and"}else{"or"},
            "terms":terms.iter().map(predicate).collect::<Vec<_>>()
        }),
        Predicate::Not(inner) => json!({"kind":"not","term":predicate(inner)}),
        Predicate::BodyContains(text) => json!({"kind":"body_contains","text":text}),
        Predicate::Compare {
            column: col,
            op,
            value,
        } => json!({
            "kind":"compare","column":column(col),"operator":format!("{op:?}").to_lowercase(),"value":atom(value)
        }),
    }
}
pub fn profile(setup: &Value, op: &Value) -> Value {
    let state = collection::build(setup);
    let mut input = op.clone();
    input.as_object_mut().unwrap().remove("op");
    let catalog = state.catalog();
    let plan =
        q::Query::from_value(&ops::to_core(&input)).and_then(|query| q::compile(&query, &catalog));
    match plan {
        Ok(p) => match profile::lower(&p, &catalog) {
            Ok(profile) => json!({"valid":true,"supported":true,"types":profile.types,
                "predicate":predicate(&profile.predicate),"diagnostics_exact":profile.diagnostics_exact,
                "order":profile.order.iter().map(|t|json!({"direction":format!("{:?}",t.direction).to_lowercase(),
                    "column":column(&t.column)})).collect::<Vec<_>>()
            }),
            Err(reason) => {
                json!({"valid":true,"supported":false,"reason":format!("{reason:?}").to_lowercase()})
            }
        },
        Err(e) => json!({"valid":false,"location":e.location}),
    }
}

// The fixture convenience executor always uses mtime=None. Exercise the
// provider-facing entry points directly with the record's capture time.
pub fn timed(setup: &Value, op: &Value) -> Value {
    let state = collection::build(setup);
    let catalog = state.catalog();
    let mut input = op.clone();
    input.as_object_mut().unwrap().remove("op");
    let parsed = q::Query::from_value(&ops::to_core(&input)).unwrap();
    let plan = q::compile(&parsed, &catalog).unwrap();
    let env = q::QueryEnv::capture(
        1_767_225_600_000,
        parsed.timezone.as_deref(),
        &catalog,
        None,
        || "UTC".into(),
    )
    .unwrap();
    let mut rows = Vec::new();
    let mut warnings = Vec::new();
    for id in state.record_ids() {
        let record = state.record(&id).unwrap();
        let doc = mdbn_core::doc::Document::parse_at(&record.path, &*record.source);
        let types = catalog
            .membership_at(&record.path, doc.frontmatter(), Some(&env.op_clock()))
            .types;
        let ev = plan.evaluate(
            &q::QueryRecord {
                path: &record.path,
                types: &types,
                frontmatter: doc.frontmatter(),
                body: Some(doc.body()),
                mtime: setup["mtimes"][&record.path].as_i64(),
            },
            &env,
            None,
        );
        warnings.extend(ev.diagnostics.iter().map(crate::ops_b::issue_json));
        match &ev.verdict {
            q::Verdict::Match => rows.push((record.path, ev)),
            q::Verdict::NoMatch => {}
            q::Verdict::Error(err) => warnings.push(crate::ops_b::issue_json(err)),
        }
    }
    rows.sort_by(|a, b| plan.compare_evaluated((&a.0, &a.1), (&b.0, &b.1)));
    let group_rows: Vec<_> = rows.iter().map(|r| &r.1.reduction).collect();
    let mut diagnostics = Vec::new();
    let groups = q::groups::reduce(
        &plan.query.group_by,
        &plan.summaries,
        &group_rows,
        &env,
        &mut diagnostics,
    )
    .unwrap();
    warnings.extend(diagnostics.iter().map(crate::ops_b::issue_json));
    let mut result = json!({"valid":true,"diagnostics":warnings,
        "results":rows.iter().map(|(path,ev)|json!({"path":path,"values":ops::from_core(&mdbn_core::value::Value::Map(ev.values.clone()))})).collect::<Vec<_>>()});
    if let Some(groups) = groups {
        result["groups"]=json!(groups.iter().map(|g|json!({"values":ops::from_core(&mdbn_core::value::Value::Map(g.values.clone())),"count":g.count,"summaries":ops::from_core(&mdbn_core::value::Value::Map(g.summaries.clone()))})).collect::<Vec<_>>());
    }
    result
}

// Exercise the same projection API that Connect uses for its materialized
// record metadata. Pass paths in a separate column, never as dotted text.
pub fn project(setup: &Value, op: &Value) -> Value {
    let state = collection::build(setup);
    let catalog = state.catalog();
    let max = op["max_bytes"].as_u64().unwrap_or(8192) as usize;
    let project_body = op["body"].as_bool().unwrap_or(true);
    let auto = op.get("fields").is_none();
    let mut names: Vec<String> = if auto {
        op["preferred"]
            .as_array()
            .map(|xs| xs.iter().map(|x| x.as_str().unwrap().to_owned()).collect())
            .unwrap_or_else(|| vec!["priority".to_owned(), "points".to_owned()])
    } else {
        op["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    };
    if auto {
        let cap = op["max_fields"].as_u64().unwrap_or(16) as usize;
        for ty in catalog.types() {
            for name in ty.schema.0.top_level_properties() {
                if names.len() >= cap {
                    break;
                }
                if !names.contains(&name) {
                    names.push(name);
                }
            }
        }
        names.sort_by_key(|name| (name.len(), name.clone()));
    }
    let fields: Vec<_> = names
        .iter()
        .map(|name| FieldRef::Effective(vec![name.to_owned()]))
        .collect();
    let columns:Vec<_>=fields.iter().map(|field|{
        let spec=IndexFieldSpec::effective_top_level(field).unwrap();
        json!({"source":spec.source as u8,"name":spec.path[0],"path_key":hex_key(&spec.path_key(max).unwrap())})
    }).collect();
    let mut rows = Vec::new();
    for id in state.record_ids() {
        let record = state.record(&id).unwrap();
        let doc = mdbn_core::doc::Document::parse_at(&record.path, &*record.source);
        let types = catalog.membership(&record.path, doc.frontmatter()).types;
        let input = q::QueryRecord {
            path: &record.path,
            types: &types,
            frontmatter: doc.frontmatter(),
            body: None,
            mtime: setup["mtimes"][&record.path].as_i64(),
        };
        let values: Vec<_> = fields
            .iter()
            .map(|field| {
                match indexed::project_index_fields(
                    &catalog,
                    &input,
                    std::slice::from_ref(field),
                    max,
                ) {
                    Ok(mut pair) => {
                        let (spec, cell) = pair.pop().unwrap();
                        let mut out = atom(&cell);
                        out["temporal"] = json!(spec.temporal.code());
                        out
                    }
                    Err(IndexKeyError::TooWide) => json!({"error":"too_wide"}),
                    Err(error) => panic!("{error:?}"),
                }
            })
            .collect();
        let mut row = json!({"path":record.path,"types":types,"fields":values,"mtime":atom(&SortAtom::from_mtime(input.mtime))});
        if project_body {
            let body = q::body_index_text(doc.body());
            row["body"] = if body.len() > 1048576 {
                json!({"error":"too_wide"})
            } else {
                json!(body)
            };
        }
        rows.push(row);
    }
    rows.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    json!({"columns":columns,"rows":rows})
}
