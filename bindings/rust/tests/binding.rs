use mdbase_blood::{Engine, Session};
use std::io::{self, ErrorKind};

const OPEN: &str = r#"{"action":"open","files":{"n.md":"Étang 🫎"}}"#;
const SNAPSHOT: &str = r#"{"action":"snapshot"}"#;

#[test]
fn keeps_the_registration_until_the_last_handle_closes() -> io::Result<()> {
    for _ in 0..20 {
        let engine = Engine::new()?;
        let mut a = engine.session()?;
        let mut b = Session::new()?;
        drop(engine);
        a.command(OPEN)?;
        b.command(&OPEN.replace("Étang", "Prairie"))?;
        assert!(a.command(SNAPSHOT)?.contains("Étang 🫎"));
        a.close()?;
        let view = b.command(SNAPSHOT)?;
        assert!(view.contains("Prairie 🫎") && !view.contains("Étang"));
        b.close()?;
    }
    Ok(())
}

#[test]
fn registration_survives_an_unwinding_neighbor() -> io::Result<()> {
    let mut mine = Session::new()?;
    mine.command(OPEN)?;
    let result = std::panic::catch_unwind(|| {
        let mut other = Session::new().unwrap();
        other.command(OPEN).unwrap();
        panic!("simulate caller cancellation");
    });
    assert!(result.is_err());
    assert!(mine.command(SNAPSHOT)?.contains("Étang"));
    Ok(())
}

#[test]
fn thread_ownership_and_state_are_independent() -> io::Result<()> {
    let mut one = Session::new()?;
    one.command(OPEN)?;
    let gate = std::sync::Arc::new(std::sync::Barrier::new(4));
    let workers: Vec<_> = (0..4)
        .map(|i| {
            let gate = gate.clone();
            std::thread::spawn(move || -> io::Result<()> {
                gate.wait();
                let marker = format!("sample-{i}");
                for _ in 0..10 {
                    let mut db = Session::new()?;
                    db.command(&OPEN.replace("Étang", &marker))?;
                    assert!(db.command(SNAPSHOT)?.contains(&marker));
                }
                Ok(())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap()?;
    }
    assert!(one.command(SNAPSHOT)?.contains("Étang"));
    Ok(())
}

#[test]
fn invalid_utf8_is_refused_before_dispatch_and_json_errors_are_recoverable() -> io::Result<()> {
    let mut db = Session::new()?;
    let mut out = vec![99; 8000];
    assert_eq!(
        db.exchange_into(&[0xff], &mut out).unwrap_err().kind(),
        ErrorKind::InvalidInput
    );
    assert!(out.is_empty());
    assert!(db.command("{")?.contains("invalid_request"));
    db.exchange_into(OPEN.as_bytes(), &mut out)?;
    assert!(
        std::str::from_utf8(&out)
            .unwrap()
            .contains(r#""version":1"#)
    );
    db.exchange_into(SNAPSHOT.as_bytes(), &mut out)?;
    assert!(std::str::from_utf8(&out).unwrap().contains("Étang 🫎"));
    db.close()
}

#[test]
fn large_committed_reply_is_copied_once() -> io::Result<()> {
    let mut db = Session::new()?;
    db.command(OPEN)?;
    let body = "ñ".repeat(150_000);
    let commit = r#"{"action":"run","if_version":1,"operations":[{"op":"update","path":"n.md","body":"BODY"}]}"#.replace("BODY", &body);
    let result = db.command(&commit)?;
    assert!(result.contains(r#""version":2"#) && result.contains(&body));
    let snapshot = db.command(SNAPSHOT)?;
    assert!(snapshot.contains(&body) && snapshot.contains(r#""version":2"#));
    Ok(())
}

#[test]
fn refuses_to_reissue_an_edit_if_output_could_not_be_collected() -> io::Result<()> {
    let engine = Engine::new()?.with_reply_limit(600);
    let mut db = engine.session()?;
    db.command(OPEN)?;
    let change = r#"{"action":"run","operations":[{"op":"update","path":"n.md","body":"BODY"}]}"#
        .replace("BODY", &"x".repeat(5000));
    assert_eq!(
        db.command(&change).unwrap_err().kind(),
        ErrorKind::InvalidData
    );
    assert_eq!(
        db.command(SNAPSHOT).unwrap_err().kind(),
        ErrorKind::BrokenPipe
    );
    db.close()?;
    assert!(engine.session()?.command(OPEN)?.contains(r#""version":1"#));
    Ok(())
}

#[test]
fn stateless_operations_resize_and_obey_the_output_limit() -> io::Result<()> {
    let engine = Engine::new()?;
    let check = "{\"op\":\"check_path\",\"path\":\"n.md\"}\n";
    let log = engine.replay(&check.repeat(2000))?;
    assert_eq!(log.matches(r#""ok""#).count(), 2000);
    let info = engine.helper("info", "{}")?;
    assert!(info.contains(r#""abi":1"#) && info.contains("load_catalog"));
    assert!(engine.helper("missing", "{}")?.contains("unknown_op"));
    assert!(engine.with_reply_limit(4).replay(check).is_err());
    Ok(())
}

#[test]
fn can_preview_append_and_reopen_a_typed_mutation() -> io::Result<()> {
    let mut history = Session::new()?;
    history.command(r#"{"action":"history_open","state":{"files":{}},"policy":"synced"}"#)?;
    let append = r#"{"action":"history_append","if_version":0,"mutations":[{"source":"api","stage":"submit","clock_ms":42,"ops":[{"op":"create","path":"New.md","id":"new","body":"new"}]}]}"#;
    assert!(
        history
            .command(&append.replace("append", "plan"))?
            .contains(r#""version":0"#)
    );
    assert!(history.command(append)?.contains(r#""version":1"#));
    assert!(history.command(append)?.contains("concurrent_modification"));
    let saved = history.command(r#"{"action":"history_checkpoint"}"#)?;
    assert!(saved.contains(r#""ids":{"new":"New.md"}"#));
    history.close()?;
    let mut other = Session::new()?;
    let open = saved.replacen(
        r#""valid":true"#,
        r#""action":"history_open","policy":"synced""#,
        1,
    );
    assert!(other.command(&open)?.contains(r#""valid":true"#));
    assert!(
        other
            .command(r#"{"action":"history_holder","id":"new"}"#)?
            .contains("New.md")
    );
    Ok(())
}
