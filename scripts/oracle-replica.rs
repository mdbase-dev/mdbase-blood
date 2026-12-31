// Reference-only adapter. The authority supplies both replicas, the planner,
// the in-memory stores and the fake log. All identifiers and clocks here are
// deterministic fixture values. No configured service or credentials.
#[cfg(feature = "blood-planner")]
mod bridge;

use mdbn_replica::{
    Clock, CorePlanner, DeviceSecrets, Host, Replica, ReplicaConfig, UtcOnly,
    api::{ClientApi, SessionAuth, SessionId, Target},
    crypto::TestEntropy,
    fake::{FakeLog, FakeLogService},
    log::{EndpointId, LogClient, LogError, LogRequest},
    mem::MemStore,
    seal::PlainSealer,
    testkit::{TEST_ROOT, TestControlPlane},
};
use mdbn_wire::{
    client::{HelloParams, Include, Receipt, RecordView, SubmitParams, SyncMode},
    common::{B16, B32, DataMap, Text, Value as Field, Version},
    intent::{ConflictMode, Create, Delete, DocVersion, Document, Op, Rename, Source, Update},
    policy::CState,
};
use serde_json::{Value as J, json};
use std::{
    cell::Cell,
    collections::BTreeMap,
    io::{self, BufRead},
    rc::Rc,
};

const COL: B16 = B16([7; 16]);
const BOOT: u64 = 2;
struct Time(Rc<Cell<u64>>);
impl Clock for Time {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
}
struct Node {
    r: Replica<MemStore>,
    log: FakeLog,
    session: SessionId,
    time: Rc<Cell<u64>>,
}
fn field(x: &J) -> Field {
    match x {
        J::Null => Field::Null,
        J::Bool(v) => Field::Bool(*v),
        J::Number(n) => n
            .as_i64()
            .map(Field::Int)
            .unwrap_or_else(|| Field::Float(n.as_f64().unwrap())),
        J::String(s) => Field::Text(s.clone()),
        J::Array(a) => Field::List(a.iter().map(field).collect()),
        J::Object(m) => Field::Map(m.iter().map(|(k, v)| (k.clone(), field(v))).collect()),
    }
}
fn lists(x: &J) -> Option<DataMap<Vec<Field>>> {
    Some(DataMap(
        x.as_object()?
            .iter()
            .map(|(k, v)| (k.clone(), v.as_array().unwrap().iter().map(field).collect()))
            .collect(),
    ))
}
fn id(x: &J) -> B16 {
    B16([u8::try_from(x.as_u64().unwrap()).unwrap(); 16])
}
fn version(x: &J) -> Option<DocVersion> {
    x.as_object()?;
    Some(DocVersion {
        path: x["path"].as_str()?.into(),
        doc: Text::Inline(x["document"].as_str()?.into()),
    })
}
fn hash(x: &J) -> Option<B32> {
    Some(B32(mdbn_core::plan::body_digest(x.as_str()?).0))
}
fn op(x: &J) -> Op {
    let id = id(&x["id"]);
    let if_revision = hash(&x["guard"]);
    let inline = |k: &str| x[k].as_str().map(|s| Text::Inline(s.to_owned()));
    match x["op"].as_str().unwrap() {
        "create" => Op::Create(Create {
            id,
            path: x["path"].as_str().map(str::to_owned),
            document: inline("document"),
            body: inline("body"),
            frontmatter: None,
            type_name: None,
        }),
        "delete" => Op::Delete(Delete {
            id,
            base_revision: hash(&x["seen"]),
            if_revision,
        }),
        "rename" => Op::Rename(Rename {
            id,
            from: x["from"].as_str().unwrap().into(),
            to: x["to"].as_str().unwrap().into(),
            update_refs: x["update_refs"].as_bool().unwrap_or(true),
            if_revision,
        }),
        "document" => Op::Document(Document {
            id,
            base: version(&x["base"]),
            new: version(&x["new"]),
            if_revision,
        }),
        "update" | "update_live" => {
            let u = Update {
                id,
                if_revision,
                patch: x["patch"]
                    .as_object()
                    .map(|m| DataMap(m.iter().map(|(k, v)| (k.clone(), field(v))).collect())),
                unset: x["unset"]
                    .as_array()
                    .map(|a| a.iter().map(|v| v.as_str().unwrap().to_owned()).collect()),
                add: lists(&x["add"]),
                remove: lists(&x["remove"]),
                body: inline("body"),
                body_base: hash(&x["body_base"]),
                body_base_text: inline("body_base"),
                base: None,
                body_edits: None,
                update_refs: x["update_refs"].as_bool(),
            };
            if x["op"] == "update_live" {
                Op::UpdateLive(u)
            } else {
                Op::Update(u)
            }
        }
        o => panic!("unknown operation {o}"),
    }
}
fn receipt(x: Receipt) -> J {
    json!({"state":format!("{:?}",x.state).to_lowercase(),"seq":x.seq.map(|s|s-BOOT),
    "status":x.status.map(|v|format!("{v:?}").to_lowercase()),"conflicts":x.conflicts.unwrap_or_default().len(),
    "error":x.problem.map(|p|json!([p.code,p.reason]))})
}
fn record(x: RecordView) -> J {
    json!({"path":x.path,"document":x.document,"state":format!("{:?}",x.state.state).to_lowercase(),
   "at":x.state.confirmed_seq.saturating_sub(BOOT),"unresolved":x.state.unresolved.unwrap_or(0)})
}
fn include() -> Include {
    Include {
        body: Some(true),
        document: Some(true),
        diagnostics: None,
        effective: None,
    }
}
fn devices() -> Vec<B16> {
    (101..=109u8).map(|d| B16([d; 16])).collect()
}
impl Node {
    fn open(
        svc: &FakeLogService,
        n: u8,
        store: MemStore,
        time: Rc<Cell<u64>>,
        _planner_slot: u8,
    ) -> Node {
        let device = B16([100 + n; 16]);
        let cfg = ReplicaConfig {
            collection: COL,
            replica_id: B16([n; 16]),
            device_id: device,
            mode: SyncMode::Synced,
            log_endpoint: EndpointId(1),
            verify: true,
            runtime_version: "test".into(),
            trusted_roots: vec![TEST_ROOT],
            e2e: false,
            trusted_signers: devices(),
            user_enabled_cloud_copy: false,
            chosen_state: None,
            key_grants_only: false,
            expected_genesis: None,
            policy_pins: None,
        };
        let host = Host {
            clock: Box::new(Time(time.clone())),
            entropy: Box::new(TestEntropy::new(n)),
            zones: Box::new(UtcOnly),
        };
        let mut r = Replica::open(
            cfg,
            store,
            #[cfg(not(feature = "blood-planner"))]
            Box::new(CorePlanner),
            #[cfg(feature = "blood-planner")]
            bridge::planner(n, _planner_slot),
            Box::new(PlainSealer::for_device(device)),
            host,
            DeviceSecrets {
                sign_sk: [n; 32],
                kem_sk: [n; 32],
            },
        )
        .expect("open fixture");
        let (session, _) = r
            .hello(
                SessionAuth::Host,
                HelloParams {
                    versions: vec![Version { major: 1, minor: 0 }],
                    client_name: "fixture".into(),
                    client_version: "0".into(),
                    features: None,
                    timezone: None,
                },
            )
            .unwrap();
        Node {
            r,
            log: svc.client(device),
            session,
            time,
        }
    }
    fn pump(&mut self, turns: usize, loss: Option<&str>) {
        let mut lost = false;
        let session = self
            .r
            .bind_authenticated_log(self.r.log_endpoint(), COL)
            .unwrap();
        for _ in 0..turns {
            for _ in 0..100 {
                let pushes = self.log.poll_pushes();
                let pushed = !pushes.is_empty();
                for push in pushes {
                    let _ = self.r.on_authenticated_log_push(&session, |_| Ok(push));
                }
                let calls = self.r.take_authenticated_log_calls(&session).unwrap();
                if calls.is_empty() && !pushed {
                    break;
                }
                for (call, scope) in calls {
                    // Lose the append reply specifically. A still-connected
                    // client can learn the result via a push in this pump.
                    let lose =
                        loss.is_some() && !lost && matches!(&call.request, LogRequest::Append(_));
                    let before = self.log.service().head(&COL).0;
                    if lose {
                        self.log.faults.lose_replies = 1;
                    }
                    let reply = self.log.call(call.request);
                    if lose {
                        assert!(matches!(&reply, Err(LogError::NoResponse)));
                        assert_eq!(self.log.service().head(&COL).0, before + 1);
                        lost = true;
                    }
                    let _ = self.r.on_authenticated_log_reply(scope, move |_, _| reply);
                    if lose && loss == Some("disconnect") {
                        return;
                    }
                }
            }
            self.r.tick();
        }
        assert_eq!(loss.is_some(), lost);
    }
    fn submit(&mut self, x: &J) -> J {
        let request = SubmitParams {
            ops: x["ops"].as_array().unwrap().iter().map(op).collect(),
            mutation_id: Some(id(&x["key"])),
            conflict_mode: Some(if x["reject"] == true {
                ConflictMode::Reject
            } else {
                ConflictMode::Record
            }),
            timezone: Some("UTC".into()),
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: Some(include()),
            wait: None,
            validation: None,
            source: Some(if x["external"] == true {
                Source::External
            } else {
                Source::Api
            }),
            room: None,
        };
        match self.r.submit(self.session, request) {
            Ok(mut rs) => receipt(rs.remove(0)),
            Err(e) => json!({"failure":[e.0.code,e.0.reason]}),
        }
    }
    fn view(&mut self, ids: &[J], keys: &[J]) -> J {
        let mut visible = BTreeMap::new();
        for key in ids {
            match self.r.get(self.session, Target::Id(id(key)), include()) {
                Ok(v) => {
                    visible.insert(key.to_string(), record(v));
                }
                Err(e) => assert_eq!(e.0.code, "not_found", "read: {e:?}"),
            }
        }
        let mut receipts = BTreeMap::new();
        for key in keys {
            let v = self.r.receipt(self.session, id(key));
            receipts.insert(
                key.to_string(),
                match v {
                    Ok(rc) => receipt(rc),
                    Err(e) => json!({"failure":[e.0.code,e.0.reason]}),
                },
            );
        }
        let st = self.r.sync_status();
        let mut confirmed = BTreeMap::new();
        for row in self.r.confirmed_records().unwrap() {
            confirmed.insert(
                row.id.0[0].to_string(),
                json!({"path":row.path,"document":row.doc}),
            );
        }
        json!({"through":st.confirmed_through-BOOT,"pending":st.pending,"holds":st.holds,"unresolved":st.unresolved,"confirmed":confirmed,"visible":visible,"receipts":receipts})
    }
}
fn run(input: J) -> J {
    let svc = FakeLogService::new();
    TestControlPlane::new(COL).bootstrap(&svc, CState::E2e, &devices());
    let mut nodes = BTreeMap::new();
    for n in 1..=input["devices"].as_u64().unwrap_or(2) as u8 {
        let mut node = Node::open(
            &svc,
            n,
            MemStore::new(),
            Rc::new(Cell::new(1700000000000)),
            n,
        );
        node.pump(20, None);
        nodes.insert(n, node);
    }
    let mut out = Vec::new();
    for x in input["steps"].as_array().unwrap() {
        let d = x["device"].as_u64().unwrap_or(1) as u8;
        let node = nodes.get_mut(&d).unwrap();
        if x["restart"] == true {
            let old = nodes.remove(&d).unwrap();
            // Reuse this device's identity, memstore, queue and clock.
            // A test may change only which planner reopens the store.
            let slot = x["planner_slot"]
                .as_u64()
                .map(|n| u8::try_from(n).unwrap())
                .unwrap_or(d);
            assert!((1..=9).contains(&slot));
            nodes.insert(d, Node::open(&svc, d, old.r.into_store(), old.time, slot));
        } else if let Some(turns) = x["sync"].as_u64() {
            node.time
                .set(node.time.get() + x["advance"].as_u64().unwrap_or(0));
            node.pump(turns as usize, x["lose_append"].as_str());
        } else if x["ops"].is_array() {
            out.push(node.submit(x));
        } else if x["read"].is_array() {
            out.push(node.view(
                x["read"].as_array().unwrap(),
                x["keys"].as_array().map(Vec::as_slice).unwrap_or(&[]),
            ));
        } else {
            panic!("unknown input {x}")
        }
    }
    json!(out)
}
fn main() {
    for line in io::stdin().lock().lines() {
        let text = line.unwrap();
        if !text.trim().is_empty() {
            let input: J = serde_json::from_str(&text).unwrap();
            #[cfg(feature = "blood-planner")]
            let input = bridge::prepare(input);
            println!("{}", run(input));
        }
    }
    #[cfg(feature = "blood-planner")]
    bridge::report();
}
