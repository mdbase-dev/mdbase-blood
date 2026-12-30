use mdbase_blood::Collection;
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut tasks = Collection::open(json!({
        "Tasks/Map.md": "---\nstatus: open\n---\nPrint maps\n",
        "Tasks/Walk.md": "---\nstatus: open\n---\nWalk the route\n"
    }))?;
    let change = json!({"op":"update","path":"Tasks/Map.md","patch":{"status":"done"}});
    let preview = tasks.plan(vec![change.clone()])?;
    let committed = tasks.run_if(preview["version"].as_u64().unwrap(), vec![change])?;
    assert_eq!(preview["changes"], committed["changes"]);
    let open = tasks.execute(json!({"op":"query","where":r#"status == "open""#}))?;
    assert_eq!(open["paths"], json!(["Tasks/Walk.md"]));
    println!("Remaining tasks {}", open["paths"]);
    tasks.close()?;
    Ok(())
}
