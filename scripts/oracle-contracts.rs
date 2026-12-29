//! Read the public contract API's own views and patches. Transport only.
use crate::{
    collection,
    ops::{from_core, to_core},
    ops_b,
};
use mdbn_core::{
    ids::Hash,
    plan::{
        Rejection,
        contract_records::{
            ContractSelector, RecordSource, contract_record, contract_write_promoting,
        },
    },
    state::StateView,
    value::Value as Core,
};
use serde_json::{Value, json};

fn rejected(e: Rejection) -> Value {
    let mut error = json!({"code":e.code.as_str()});
    if let Some(reason) = e.reason {
        error["reason"] = json!(reason);
    }
    if let Some(details) = e.details {
        error["details"] = from_core(&details);
    }
    let issues = e.issues.iter().map(ops_b::issue_json).collect::<Vec<_>>();
    json!({"valid":false,"error":error,"issues":issues})
}

pub fn execute(setup: &Value, op: &Value) -> Value {
    let mut state = collection::build(setup);
    if let Some(map) = setup["resources"].as_object() {
        for (path, doc) in map {
            state.insert_resource(path, doc.as_str().unwrap());
        }
    }
    let selector = ContractSelector {
        id: op["contract"].as_str().unwrap().into(),
        version: op["version"].as_str().unwrap_or("").into(),
        type_name: op["type"].as_str().map(str::to_owned),
    };
    let record = if let Some(path) = op["path"].as_str() {
        let Some(source) = setup["files"][path].as_str() else {
            return json!({"valid":false,"error":{"code":"not_found"},"issues":[]});
        };
        Some(RecordSource { path, source })
    } else {
        None
    };
    let catalog = state.catalog();
    if op["op"] == "get_contract" {
        let r = record.unwrap();
        return match contract_record(&catalog, &selector, r) {
            Ok(view) => {
                json!({"valid":true,"type":view.type_name,"fields":from_core(&Core::Map(view.fields)),
              "contract_digest":view.contract_digest.to_string(),"implementation_digest":view.implementation_digest.to_string(),
              "path":r.path,"revision":Hash::of(r.source.as_bytes()).to_string()})
            }
            Err(e) => rejected(e),
        };
    }
    // serde_json's default map sorts keys. Core preserves insertion order,
    // including which unmapped field is reported first. Parse the original
    // mapping in the same way as core's contract_records tests.
    let raw = match op["fields_source"].as_str() {
        Some(text) => mdbn_core::yaml::parse_value(text).unwrap().unwrap(),
        None => to_core(&op["fields"]),
    };
    let Core::Map(fields) = raw else {
        panic!("require fields")
    };
    let unset = op["unset"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| s.as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    let promote = op["promote"].as_bool().unwrap_or(false);
    match contract_write_promoting(&catalog, &selector, record, &fields, &unset, promote) {
        Ok(w) => {
            let base = w
                .base
                .into_iter()
                .map(|(key, o)| match o {
                    Some(v) => json!({"key":key,"observed":from_core(&v)}),
                    None => json!({"key":key}),
                })
                .collect::<Vec<_>>();
            let mut out = json!({"valid":true,"type":w.type_name,"patch":from_core(&Core::Map(w.patch)),"unset":w.unset,
                "base":base,"contract_digest":w.contract_digest.to_string(),"implementation_digest":w.implementation_digest.to_string()});
            if let Some(r) = record {
                out["path"] = json!(r.path);
                out["revision"] = json!(Hash::of(r.source.as_bytes()).to_string());
            }
            out
        }
        Err(e) => rejected(e),
    }
}
