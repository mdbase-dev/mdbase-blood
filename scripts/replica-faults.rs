// Additional regression in the scope of the upstream disk fixture. This
// file is appended to the disposable test module, never to a checkout.
#[test]
fn blood_precommit_read_failures_preserve_the_note() {
    // Identify the actual read boundary with the Store's injected failure
    // *at* pending publication. Changes in either planner can move it.
    let reads = {
        let svc = FakeLogService::new();
        let (mut n, _) = fenced_note(&svc, "A");
        let base = n.disk.borrow().row_reads.len();
        n.disk.borrow_mut().fail_pending_commits = true;
        let result = n.r.submit(n.s, delete_note_params());
        assert!(result.is_err(), "commit injection did not fire");
        let reads = n.disk.borrow().row_reads[base..].to_vec();
        assert!(!reads.is_empty());
        reads
    };
    eprintln!(
        "delete before pending commit: {} reads {reads:?}",
        reads.len()
    );
    for (index, method) in reads.iter().enumerate() {
        let svc = FakeLogService::new();
        let (mut n, _) = fenced_note(&svc, "A");
        let base = n.disk.borrow().row_reads.len();
        n.disk.borrow_mut().fail_row_read = Some(index as u64);
        let result = n.r.submit(n.s, delete_note_params());
        assert_eq!(n.disk.borrow().row_reads.get(base + index), Some(method));
        assert!(n.disk.borrow().fail_row_read.is_none());
        assert!(
            result.is_err(),
            "accepted deletion after read {index} ({method})"
        );
        assert_eq!(n.r.store().pending_count().unwrap(), 0);
        settle(&mut [&mut n]);
        assert_eq!(n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc, "A");
        assert_eq!(n.file("a.md").as_deref(), Some("A"));
        assert_eq!(n.r.store().pending_count().unwrap(), 0);
    }
}
