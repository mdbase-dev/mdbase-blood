//! Compare the same pre-indexed, frozen StateView on every call. This
//! fixture deliberately returns a spurious hit from the secondary indexes.
//! Blood and Core must inspect actual values before accepting a candidate.
use super::{BloodPlanner, Decision, J, collection::fixture_id, json, planner, without_messages};
use mdbn_core::{
    ids::Uuid,
    intent::{ConflictMode, FileInclusion, Level, Mutation, OpClock, Source},
    links::{self, LinkKey},
    plan::{PlanOptions, Stage},
    state::{MemState, PathHolder, StateView, StoredFile, StoredRecord, Tombstone},
    types::Catalog,
    value::Value,
};
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Instant,
};

#[derive(Default)]
struct View {
    state: MemState,
    titles: BTreeMap<String, Uuid>,
    targets: BTreeMap<LinkKey, Vec<Uuid>>,
    incoming: BTreeMap<LinkKey, Vec<Uuid>>,
    reads: Cell<usize>,
    definitions: Cell<usize>,
    bytes: Cell<usize>,
    walks: Cell<usize>,
}
fn id(i: usize) -> Uuid {
    fixture_id(&format!("job-{i}"))
}
impl View {
    fn new(n: usize) -> Self {
        let mut out = Self::default();
        out.state.insert_resource(
            "mdbase.yaml",
            "spec_version: \"0.3.0\"\nsettings: {timezone: UTC}\n",
        );
        let ty = std::fs::read_to_string("examples/tasks/_types/task.md").unwrap();
        out.state.insert_resource("_types/task.md", &ty);
        let catalog = out.state.catalog();
        assert!(catalog.issues().is_empty());
        for i in 0..n {
            let key = id(i);
            let path = format!("Tasks/{i:06}.md");
            let title = format!("Task {i:06}");
            let next = if i == 0 {
                String::new()
            } else {
                format!(
                    "See [[{:06}]] and [notes]({:06}.md).\n",
                    (i + 1) % n,
                    (i + 2) % n
                )
            };
            let doc = format!(
                "---\ntype: task\ntitle: {title}\nstatus: open\npriority: 2\ntags: [task, area/{}]\n---\nTask {i}.\n{next}",
                i % 11
            );
            for target in links::target_keys(&catalog, &path, Some(&doc)) {
                out.targets.entry(target).or_default().push(key);
            }
            for target in links::index_keys(&catalog, &path, &doc) {
                out.incoming.entry(target).or_default().push(key);
            }
            out.titles.insert(title, key);
            out.state.insert_record(key, &path, &doc);
        }
        out
    }
}
impl StateView for View {
    fn catalog(&self) -> Arc<Catalog> {
        self.state.catalog()
    }
    fn record(&self, id: &Uuid) -> Option<StoredRecord> {
        self.reads.set(self.reads.get() + 1);
        let r = self.state.record(id)?;
        self.bytes.set(self.bytes.get() + r.source.len());
        Some(r)
    }
    fn file(&self, id: &Uuid) -> Option<StoredFile> {
        self.state.file(id)
    }
    fn tombstone(&self, id: &Uuid) -> Option<Tombstone> {
        self.state.tombstone(id)
    }
    fn at_path_key(&self, k: &str) -> Option<PathHolder> {
        self.state.at_path_key(k)
    }
    fn alias(&self, k: &str) -> Option<Uuid> {
        self.state.alias(k)
    }
    fn resource(&self, p: &str) -> Option<Arc<str>> {
        self.definitions.set(self.definitions.get() + 1);
        self.state.resource(p)
    }
    fn resource_paths(&self) -> Vec<String> {
        self.state.resource_paths()
    }
    fn settings(&self) -> FileInclusion {
        self.state.settings()
    }
    fn referrers(&self, keys: &[LinkKey]) -> Vec<Uuid> {
        let mut ids = BTreeSet::from([id(6)]);
        for key in keys {
            if let Some(matches) = self.incoming.get(key) {
                ids.extend(matches);
            }
        }
        ids.into_iter().collect()
    }
    fn link_targets(&self, keys: &[LinkKey]) -> Vec<Uuid> {
        let mut ids = BTreeSet::from([id(7)]);
        for key in keys {
            if let Some(matches) = self.targets.get(key) {
                ids.extend(matches);
            }
        }
        ids.into_iter().collect()
    }
    fn with_value(&self, field: &str, val: &Value) -> Vec<Uuid> {
        assert_eq!(field, "title");
        let Value::Text(title) = val else {
            panic!("non-string title")
        };
        let mut ids = BTreeSet::from([id(8)]);
        ids.extend(self.titles.get(title));
        ids.into_iter().collect()
    }
    fn record_ids(&self) -> Vec<Uuid> {
        self.walks.set(self.walks.get() + 1);
        self.state.record_ids()
    }
}

fn measure(view: &View, rounds: usize, expected: &Decision, mut f: impl FnMut() -> Decision) -> J {
    let mut stats = None;
    let mut times = vec![];
    for i in 0..=rounds {
        view.reads.set(0);
        view.definitions.set(0);
        view.bytes.set(0);
        view.walks.set(0);
        let began = Instant::now();
        let mut actual = f();
        let elapsed = began.elapsed().as_nanos() as u64;
        without_messages(&mut actual);
        assert_eq!(&actual, expected);
        let now = (
            view.reads.get(),
            view.bytes.get(),
            view.walks.get(),
            view.definitions.get(),
        );
        if i == 0 {
            stats = Some(now);
            continue;
        }
        assert_eq!(stats, Some(now));
        times.push(elapsed);
    }
    times.sort();
    let (reads, bytes, walks, definitions) = stats.unwrap();
    json!({"us":times[rounds/2]/1000,"record_calls":reads,"source_bytes":bytes,"enumerations":walks,"resource_calls":definitions})
}

pub fn run(worker: &BloodPlanner, settings: J) {
    let n = settings["size"].as_u64().unwrap() as usize;
    let rounds = settings["rounds"].as_u64().unwrap() as usize;
    assert!((10..=50000).contains(&n) && (1..=100).contains(&rounds));
    let view = View::new(n);
    for (name, i, patch) in [
        ("status", 0, json!({"status":"done"})),
        ("links", 1, json!({"status":"done"})),
        ("unique", 1, json!({"title":"Edited"})),
        ("duplicate", 1, json!({"title":"Task 000005"})),
        ("delete", 5, J::Null),
        ("move", 5, J::Null),
        ("rewrite", 5, J::Null),
    ] {
        let op = match name {
            "delete" => json!({"op":"delete"}),
            "move" | "rewrite" => {
                json!({"op":"rename","from":"Tasks/000005.md","to":"Jobs/Finished.md","update_refs":name=="rewrite"})
            }
            _ => json!({"op":"update","patch":patch}),
        };
        let edit = Mutation {
            id: fixture_id("event"),
            origin: Uuid::NIL,
            base_seq: 0,
            clock: OpClock {
                instant_ms: 1767225600000,
                tz: "UTC".into(),
                local_date: "2026-01-01".into(),
            },
            seed: [0; 32],
            source: Source::Api,
            ops: vec![planner::op(&op, id(i))],
            on_behalf: None,
            conflict_mode: ConflictMode::Record,
            validated_at: None,
            room: None,
        };
        let opts = PlanOptions {
            stage: Stage::Submit {
                level: Level::Error,
            },
        };
        let mut expected = mdbn_core::plan(&edit, &view, &opts);
        without_messages(&mut expected);
        if name == "duplicate" {
            assert_eq!(
                expected.as_ref().unwrap_err().reason.as_deref(),
                Some("duplicate_value")
            )
        } else {
            let p = expected.as_ref().unwrap();
            assert!(p.issues.is_empty());
            assert_eq!(p.effects.len(), if name == "rewrite" { 3 } else { 1 });
            if matches!(name, "delete" | "move") {
                assert_eq!(p.broken_links.len(), 2)
            }
        }
        let core = measure(&view, rounds, &expected, || {
            mdbn_core::plan(&edit, &view, &opts)
        });
        let focused = measure(&view, rounds, &expected, || {
            worker.try_plan(&edit, &view, &opts).unwrap()
        });
        let full = measure(&view, rounds, &expected, || {
            worker.try_full_plan(&edit, &view, &opts).unwrap()
        });
        // A candidate/referrer retry shares this decision's immutable view.
        // Each successive independent decision must reread both definitions.
        assert_eq!(focused["resource_calls"], 2, "{name} {focused}");
        assert_eq!(focused["enumerations"], 0);
        let limit = if patch.is_null() { 22 } else { 10 };
        assert!(
            focused["record_calls"].as_u64().unwrap() <= limit,
            "{name} {focused}"
        );
        assert_eq!(full["enumerations"], 1);
        assert!(full["record_calls"].as_u64().unwrap() >= n as u64);
        println!(
            "{}",
            json!({"name":name,"notes":n,"rounds":rounds,"core":core,"focused":focused,"full":full})
        );
    }
}
