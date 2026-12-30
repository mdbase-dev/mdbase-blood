#![cfg(feature = "json")]
use mdbase_blood::{Collection, CollectionError, Engine, Session};
use serde_json::{Value, json};

#[test]
fn plans_rename_links_and_refuses_stale_edits() {
    let files = json!({"Camp.md":"---\nstatus: open\n---\n","Walk.md":"See [[Camp]]\n"});
    let mut db = Collection::open(files.clone()).unwrap();
    let first = db.version();
    let rename = json!({"op":"rename","from":"Camp.md","to":"Base.md","update_refs":true});
    let preview = db.plan(vec![rename.clone()]).unwrap();
    assert_eq!(db.snapshot().unwrap()["files"], files);
    let result = db.run_if(first, vec![rename]).unwrap();
    assert_eq!(result["changes"], preview["changes"]);
    assert_eq!(result["changes"]["Walk.md"], "See [[Base]]\n");
    assert_eq!(db.version(), first + 1);
    match db.sync(first, json!({"Walk.md":null}), None) {
        Err(CollectionError::Rejected(detail)) => {
            assert_eq!(detail["error"]["code"], "concurrent_modification")
        }
        _ => panic!("expected a version rejection"),
    };
    assert_eq!(
        db.execute(json!({"op":"query","where":r#"status == "open""#}))
            .unwrap()["paths"],
        json!(["Base.md"])
    );
}

#[test]
fn failed_batch_returns_the_diagnostics_and_preserves_the_snapshot() {
    let mut db = Collection::open(json!({"a.md":"one\n"})).unwrap();
    let original = db.snapshot().unwrap();
    let outcome = db.run(vec![
        json!({"op":"delete","path":"a.md"}),
        json!({"op":"read","path":"a.md"}),
    ]);
    let Err(CollectionError::Rejected(reply)) = outcome else {
        panic!("missing rejection")
    };
    assert_eq!(reply["valid"], false);
    assert!(reply["results"][1]["error"].is_object());
    assert_eq!(db.snapshot().unwrap(), original);
    db.close().unwrap();
}

#[test]
fn preserves_int64_and_host_timestamps_across_changes() {
    let engine = Engine::new().unwrap();
    let mut db = Collection::open_in(
        &engine,
        json!({"note.md":"---\nnumber: 9223372036854775807\n---\n"}),
        Some(json!({"note.md":553})),
    )
    .unwrap();
    assert_eq!(db.snapshot().unwrap()["mtimes"]["note.md"], 553);
    let note = db.execute(json!({"op":"read","path":"note.md"})).unwrap();
    assert_eq!(note["frontmatter"]["number"].as_i64(), Some(i64::MAX));
    db.sync(
        db.version(),
        json!({"note.md":null,"new.md":"new"}),
        Some(json!({"new.md":771})),
    )
    .unwrap();
    let newer = db.snapshot().unwrap();
    assert_eq!(newer["files"], json!({"new.md":"new"}));
    assert_eq!(newer["mtimes"]["new.md"], 771);
}

#[test]
fn distinguishes_invalid_names_and_failed_native_calls() {
    assert!(matches!(
        Collection::open(json!({"../x.md":"x"})),
        Err(CollectionError::Rejected(_))
    ));
    let engine = Engine::new().unwrap().with_reply_limit(1);
    assert!(matches!(
        Collection::open_in(&engine, json!({}), None),
        Err(CollectionError::Transport(_))
    ));
    let mut session = Session::new().unwrap();
    let reply: Value = session.call(&json!({"action":"snapshot"})).unwrap();
    assert_eq!(reply["valid"], false);
    assert_eq!(reply["error"]["code"], "collection_not_open");
}
