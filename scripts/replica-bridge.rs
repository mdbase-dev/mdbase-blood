//! Driver selection for the real Connect replica fixture. An optional second
//! pass compares typed plans and always returns the Blood decision to Connect.
use super::{CorePlanner, J, json};
use mdbase_blood_planner::{BloodPlanner, Decision};
use mdbn_core::{intent::Mutation, plan::PlanOptions, state::StateView};
use mdbn_replica::Planner;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    process::Command,
};

struct Drivers {
    layout: Vec<String>,
    workers: BTreeMap<String, BloodPlanner>,
    audit: bool,
}
impl Drivers {
    fn new() -> Self {
        let layout: Vec<String> = std::env::args()
            .nth(1)
            .expect("pass a comma-separated device layout")
            .split(',')
            .map(str::to_owned)
            .collect();
        let mut workers = BTreeMap::new();
        for name in &layout {
            if workers.contains_key(name) {
                continue;
            }
            let command = match name.as_str() {
                "rust" => continue,
                "embedded" => {
                    let mut session = mdbase_blood::Session::new().unwrap();
                    let local =
                        BloodPlanner::with_transport(move |bytes| session.exchange(bytes), []);
                    workers.insert(name.clone(), local);
                    continue;
                }
                "native" => &mut command("build/mdbase", "--session"),
                "wasm" => &mut command("node", "scripts/wasm-planner.mjs"),
                _ => panic!("unexpected planner {name}"),
            };
            workers.insert(name.clone(), BloodPlanner::spawn(command, []).unwrap());
        }
        Self {
            layout,
            workers,
            audit: std::env::args().nth(2).as_deref() == Some("--audit"),
        }
    }
}
fn command(exe: &str, arg: &str) -> Command {
    let mut c = Command::new(exe);
    c.arg(arg);
    c
}
thread_local! {
    static HOST:Drivers=Drivers::new();
    static CASE:RefCell<String>=RefCell::new(String::new());
    static REASSIGNED:Cell<u64>=const{Cell::new(0)};
    static RUST:Cell<u64>=const{Cell::new(0)};
    static VERIFIED:Cell<u64>=const{Cell::new(0)};
    static DENIED:Cell<u64>=const{Cell::new(0)};
}
pub fn prepare(mut input: J) -> J {
    // The reference fixture uses BTreeMap order on input. The adapter
    // activates preserve_order to keep actual wire fields in captured order.
    input.sort_all_objects();
    CASE.set(input["name"].as_str().unwrap_or("unlabelled").to_owned());
    input
}

struct Device {
    number: u8,
    blood: Option<BloodPlanner>,
    audit: bool,
}
impl Planner for Device {
    fn plan(&self, edit: &Mutation, view: &dyn StateView, opts: &PlanOptions) -> Decision {
        let Some(worker) = &self.blood else {
            RUST.set(RUST.get() + 1);
            return CorePlanner.plan(edit, view, opts);
        };
        let decision = worker.try_plan(edit, view, opts).unwrap_or_else(|e| {
            CASE.with_borrow(|name| panic!("case {name} device {} {opts:?}: {e}", self.number))
        });
        if self.audit {
            let full = worker
                .try_full_plan(edit, view, opts)
                .expect("full view failed");
            CASE.with_borrow(|name| {
                assert_eq!(
                    decision, full,
                    "{name} device {} targeted and full view differ",
                    self.number
                )
            });
            let other = CorePlanner.plan(edit, view, opts);
            CASE.with_borrow(|name| match (&decision, &other) {
                (Ok(b), Ok(r)) => {
                    assert_eq!(b, r, "{name} device {} {opts:?}", self.number);
                    VERIFIED.set(VERIFIED.get() + 1);
                }
                (Err(b), Err(r)) => {
                    // Every typed field, excluding human-readable messages.
                    let comparable = |mut e: mdbn_core::plan::Rejection| {
                        e.message.clear();
                        for x in &mut e.issues {
                            x.message.clear();
                        }
                        e
                    };
                    assert_eq!(
                        comparable(b.clone()),
                        comparable(r.clone()),
                        "{name} device {} {opts:?}",
                        self.number
                    );
                    DENIED.set(DENIED.get() + 1);
                }
                _ => panic!(
                    "case {name} device {} {opts:?}: decisions differ\n{decision:?}\n{other:?}",
                    self.number
                ),
            });
        }
        decision
    }
}

pub fn planner(number: u8, slot: u8) -> Box<dyn Planner> {
    HOST.with(|h| {
        let name = &h.layout[(slot as usize - 1) % h.layout.len()];
        if name != &h.layout[(number as usize - 1) % h.layout.len()] {
            REASSIGNED.set(REASSIGNED.get() + 1);
        }
        Box::new(Device {
            number,
            blood: h.workers.get(name).cloned(),
            audit: h.audit,
        })
    })
}
pub fn report() {
    HOST.with(|h| {
        let mut counts = json!({"rust":RUST.get(),"reassigned":REASSIGNED.get(),"audited":VERIFIED.get(),"refused":DENIED.get()});
        for (name, worker) in &h.workers {
            let s = worker.stats();
            counts[name] = json!({"submit":s.submits,"head":s.heads,"recovery":s.recoveries,
                "rejections":s.rejections,"conflicts":s.conflicts,"effects":s.effects,"targeted":s.targeted,"expanded":s.expanded,"indexed":s.indexed,"incoming":s.incoming,"sent_bytes":s.request_bytes,"retries":s.retries});
        }
        eprintln!("{counts}");
    });
}
