use mdbase::{
    ChangeKind, Collection, Create, Delete, Error, HostKind, InitOptions, Query, RecordId, Rename,
    Replace, Resolution, Revision, Update,
};
use serde_json::json;
use std::{fs, path::PathBuf};

struct Fixture(PathBuf);
impl Fixture {
    fn new(tag: &str) -> Self {
        let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("mdbase-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        Self(root)
    }
    fn init(&self) -> mdbase::Result<Collection> {
        Collection::init(
            &self.0,
            InitOptions {
                name: Some("Field notebook".into()),
                timezone: Some("UTC".into()),
            },
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn public_types_round_trip_binary_fields_and_reject_invalid_text() {
    let id = RecordId([0xd3; 16]);
    let rev = Revision([0x97; 32]);
    for text in [
        id.to_string(),
        id.to_string().replace('-', "").to_uppercase(),
    ] {
        assert_eq!(RecordId::parse(&text), Some(id));
    }
    assert_eq!(Revision::parse(&rev.to_string()[7..]), Some(rev));
    for invalid in [
        "+1".repeat(16),
        "∆".repeat(10) + "xx",
        "a".repeat(33),
        "g".repeat(32),
    ] {
        assert!(RecordId::parse(&invalid).is_none());
        assert!(Revision::parse(&invalid.repeat(2)).is_none());
    }
    assert_eq!(serde_json::from_value::<RecordId>(json!(id)).unwrap(), id);
}

#[test]
fn observations_and_rename_keep_identity() -> mdbase::Result<()> {
    let folder = Fixture::new("rename");
    let db = folder.init()?;
    assert!(matches!(
        Collection::builder(&folder.0).take_over(true).open(),
        Err(Error::AlreadyHosted {
            host: Some(HostKind::Library),
            ..
        })
    ));
    let a = db.create(
        Create::at("Stations/α.md")
            .field("title", "α")
            .field("a", 9007199254740993_i64)
            .body("Route\n"),
    )?;
    assert_eq!(a.get("a"), Some(&json!(9007199254740993_i64)));
    #[cfg(not(feature = "node-maps"))]
    assert!(db.document(&a)?.unwrap().starts_with("---\ntitle: α\na: "));
    let b = db.create(Create::at("Plans.md").body("See [[Stations/α]].\n"))?;
    let moved = db.rename(&a, "Stations/β.md")?;
    assert_eq!(moved.id, a.id);
    assert_eq!(db.links(&moved)?.backlinks, [b.id]);
    assert!(db.document(&b)?.unwrap().contains("β"));
    let start = db.changes(None)?;
    db.try_close()?;
    let db = Collection::open(&folder.0)?;
    assert_eq!(db.get("Stations/α.md")?.unwrap().id, a.id);
    let start = db.changes(Some(&start.cursor))?;
    assert!(start.reset && start.changes.is_empty());
    fs::write(folder.0.join("Stations/β.md"), "External\n")?;
    db.rescan()?;
    assert_eq!(db.get(a.id)?.unwrap().body.as_deref(), Some("External\n"));
    let change = db.changes(Some(&start.cursor))?;
    assert!(!change.reset);
    assert_eq!(change.changes.len(), 1);
    assert_eq!(change.changes[0].kind, ChangeKind::Put);
    assert_eq!(change.changes[0].id, a.id);
    Ok(())
}

#[test]
fn stale_guard_in_a_batch_rolls_back_the_other_file() -> mdbase::Result<()> {
    let folder = Fixture::new("batch");
    let db = folder.init()?;
    let a = db.create(Create::at("A.md").frontmatter(json!({"n":7,"tags":["one"]})))?;
    let changed = db.update(
        Update::at(&a)
            .remove("tags", [json!("one")])
            .add("tags", [json!("two")])
            .unset("n")
            .set("level", 3)
            .if_revision(a.revision),
    )?;
    assert_eq!(changed.get("tags"), Some(&json!(["two"])));
    assert_eq!(changed.get("n"), None);
    let problem = db
        .batch([
            Create::at("B.md").into(),
            Delete::at(a.id).if_revision(a.revision).into(),
        ])
        .unwrap_err();
    assert!(matches!(problem, Error::Conflict { .. }));
    assert_eq!(problem.code(), "conflict");
    assert!(!folder.0.join("B.md").exists());
    let page = db.query(Query::all().filter("level == 3").limit(1).with_body())?;
    assert_eq!(page.records[0].id, a.id);
    db.apply(
        Rename::new(&changed, "B.md")
            .keep_refs()
            .if_revision(changed.revision),
    )?;
    assert!(db.get(a.id)?.is_some());
    db.delete(a.id)?;
    assert!(db.get("B.md")?.is_none());
    Ok(())
}
#[test]
fn reconcile_a_held_write_after_reopening() -> mdbase::Result<()> {
    let folder = Fixture::new("held");
    let db = folder.init()?;
    let a = db.create(Create::at("Note.md").body("base\n"))?;
    fs::write(folder.0.join("Note.md"), "disk\n")?;
    let saved = db.replace(Replace::at(&a, "mine\n").if_revision(a.revision))?;
    assert_eq!(db.status()?.holds, 1);
    drop(db);
    let db = Collection::open(&folder.0)?;
    assert_eq!(db.holds()?[0].id, a.id);
    assert_eq!(db.get(&a)?.unwrap(), saved);
    assert_eq!(fs::read_to_string(folder.0.join("Note.md"))?, "disk\n");
    db.resolve_hold(a.id, Resolution::Use("combined\n".into()))?;
    assert_eq!(db.document(&a)?.as_deref(), Some("combined\n"));
    assert_eq!(fs::read_to_string(folder.0.join("Note.md"))?, "combined\n");
    assert!(db.holds()?.is_empty());
    Ok(())
}
#[test]
fn malformed_and_outside_paths_do_not_replace_the_open_host() -> mdbase::Result<()> {
    let folder = Fixture::new("errors");
    let db = folder.init()?;
    let missing = db.delete("missing.md").unwrap_err();
    assert!(matches!(missing, Error::NotFound { .. }));
    assert_eq!(
        db.create(Create::at("../outside.md")).unwrap_err().code(),
        "invalid_request"
    );
    let query = db.query(json!({"typo":true})).unwrap_err();
    assert!(matches!(query, Error::Query { .. }));
    assert_eq!(db.call("scan_report", json!({}))?["accepted"], true);
    drop(db);
    let err = Collection::builder(&folder.0)
        .state_dir("invalid\0dir")
        .open()
        .unwrap_err();
    assert!(matches!(err, Error::InvalidPath { .. }));
    Ok(())
}

#[test]
fn event_policy_catches_a_change_to_an_unrelated_record() -> mdbase::Result<()> {
    let folder = Fixture::new("notifications");
    let db = folder.init()?;
    let first = db.create(Create::at("A.md").body("initial\n"))?;
    db.create(Create::at("Notes/B.md").body("note\n"))?;
    db.try_close()?;
    let db = Collection::builder(&folder.0)
        .state_journal(mdbase::StateJournal::Wal)
        .commit_mode(mdbase::CommitMode::Sqlite)
        .check_with_events()
        .open()?;
    let saved = db.replace(Replace::at(&first, "saved\n"))?;
    fs::write(folder.0.join("Notes/B.md"), "edit\n")?;
    assert!(matches!(
        db.replace(Replace::at(&saved, "unsaved\n")),
        Err(Error::Conflict { .. })
    ));
    assert_eq!(fs::read_to_string(folder.0.join("Notes/B.md"))?, "edit\n");
    assert_eq!(fs::read_to_string(folder.0.join("A.md"))?, "saved\n");
    db.try_close()
}
