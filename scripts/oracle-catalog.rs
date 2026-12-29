//! Export diagnostics and identities from the pinned Core catalog.
use crate::{collection, ops::from_core, ops_b::issue_json};
use mdbn_core::{plan, state::StateView};
use serde_json::{Value, json};

pub fn execute(setup: &Value, op: &Value) -> Value {
    let mut state = collection::build(setup);
    if let Some(map) = setup["resources"].as_object() {
        for (path, doc) in map {
            state.insert_resource(path, doc.as_str().unwrap());
        }
    }
    if op["op"] == "new_type_file" {
        return match plan::new_type_file(&state, op["doc"].as_str().unwrap()) {
            Ok(t) => json!({"valid":true,"name":t.name,"path":t.path}),
            Err(r) => {
                let issues: Vec<_> = r.issues.iter().map(issue_json).collect();
                let mut e = json!({"code":r.code.as_str(),"reason":r.reason});
                if let Some(details) = r.details {
                    e["details"] = from_core(&details);
                }
                json!({"valid":false,"error":e,"issues":issues})
            }
        };
    }
    let c = state.catalog();
    let types: Vec<_> = c.types().iter().map(|t| &t.name).collect();
    let contracts:Vec<_>=c.contracts().iter().map(|d|json!({"id":d.id,"version":d.version.to_string(),"path":d.source_path,"digest":d.digest.to_string()})).collect();
    let implementations:Vec<_>=c.implementations().iter().map(|i|json!({"contract":i.contract,"version":i.version.to_string(),"type":i.type_name,"digest":i.digest.to_string()})).collect();
    let diagnostics: Vec<_> = c.issues().iter().map(issue_json).collect();
    json!({"config_valid":c.is_valid(),"types":types,"contracts":contracts,"implementations":implementations,
          "types_folder":c.settings().types_folder,"contracts_folder":c.settings().contracts_folder,
          "diagnostics":diagnostics})
}
