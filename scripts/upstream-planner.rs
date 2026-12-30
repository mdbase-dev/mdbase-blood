//! Harness in a disposable extraction of the pinned Core. The integration
//! tests and Replica sources are compiled as supplied by Connect. The only
//! dispatch change is at the public entry to core::plan.
use crate::{
    intent::Mutation,
    plan::{PlanOptions, Stage},
    state::StateView,
};
use std::{cell::RefCell, fs::OpenOptions, io::Write, process::Command};

use super::blood::{BloodPlanner, Decision};

struct Run {
    planner: Option<BloodPlanner>,
    calls: [usize; 3],
}
impl Run {
    fn new() -> Self {
        let target = std::env::var("MDBASE_PLANNER_TARGET").expect("planner target required");
        let worker = match target.as_str() {
            "rust" => None,
            "embedded" => {
                let mut session = mdbase_blood::Session::new().unwrap();
                Some(BloodPlanner::with_transport(
                    move |bytes| session.exchange(bytes),
                    [],
                ))
            }
            "native" => Some(
                BloodPlanner::spawn(Command::new("build/mdbase").arg("--session"), []).unwrap(),
            ),
            "wasm" => Some(
                BloodPlanner::spawn(Command::new("node").arg("scripts/wasm-planner.mjs"), [])
                    .unwrap(),
            ),
            _ => panic!("unknown test planner"),
        };
        Self {
            planner: worker,
            calls: [0; 3],
        }
    }
}
impl Drop for Run {
    fn drop(&mut self) {
        let path = std::env::var_os("MDBASE_PLANNER_LOG").unwrap();
        let mut f = OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .unwrap();
        let t = std::thread::current();
        let name = t.name().unwrap_or("unnamed");
        let [s, h, r] = self.calls;
        let line = format!("{name}\t{s}\t{h}\t{r}\n");
        f.write_all(line.as_bytes()).unwrap();
    }
}
thread_local! {static RUN:RefCell<Run>=RefCell::new(Run::new());}
pub(super) fn invoke(m: &Mutation, s: &dyn StateView, o: &PlanOptions) -> Option<Decision> {
    RUN.with_borrow_mut(|driver| {
        let slot = match o.stage {
            Stage::Submit { .. } => 0,
            Stage::Head => 1,
            Stage::Resurrect => 2,
        };
        driver.calls[slot] += 1;
        let planner = driver.planner.as_ref()?;
        let result = planner.try_plan(m, s, o).expect("Blood host call failed");
        Some(result)
    })
}
