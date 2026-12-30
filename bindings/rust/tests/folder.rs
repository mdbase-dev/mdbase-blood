#![cfg(all(feature = "folder", feature = "json"))]
use mdbase_blood::Engine;
use serde_json::{Value, json};
use std::{fs, io};

#[test]
fn folder_session_owns_lease_until_drop() -> io::Result<()> {
    let root = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("direct-λ");
    let _ = fs::remove_dir_all(&root);
    let request = json!({"root": root,"options":{"init":{"timezone":"UTC"}}}).to_string();
    let engine = Engine::new()?;
    let (mut db, greeting) = engine.open_folder(&request)?;
    assert_eq!(serde_json::from_str::<Value>(&greeting)?["ok"], json!(root));
    let (busy, err) = engine.open_folder(&request)?;
    assert_eq!(
        serde_json::from_str::<Value>(&err)?["error"]["code"],
        "already_hosted"
    );
    busy.close()?;
    drop(engine);
    let edit = json!({"name":"apply","input":{"ops":[{"op":"create","path":"x.md","body":"λ\n"}]}});
    let made = db.call(&edit)?["ok"][0].clone();
    assert_eq!(made["path"], "x.md");
    assert_eq!(fs::read_to_string(root.join("x.md"))?, "λ\n");
    drop(db);
    // Losing the initial reply to a caller size limit must drop the lock.
    assert!(
        Engine::new()?
            .with_reply_limit(1)
            .open_folder(&request)
            .is_err()
    );
    assert!(!root.join(".mdbase/host.json").exists());
    let (mut db, _) = Engine::new()?.open_folder(&request)?;
    let read = db.call(&json!({"name":"get","input":{"target":"x.md"}}))?;
    assert_eq!(read["ok"]["id"], made["id"]);
    db.close()?;
    fs::remove_dir_all(root)
}
