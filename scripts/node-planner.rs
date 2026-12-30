//! Staged into Core only for the Node hybrid. Each collection has a
//! dedicated thread and one embedded Blood session for that thread.
//! Disable the diagnostics by leaving MDBASE_PLANNER_LOG unset.
use super::blood::{BloodPlanner, Decision};
use crate::{
    intent::{Mutation, Op, Source},
    plan::{PlanOptions, Stage},
    state::StateView,
};
use std::{cell::RefCell, fs::OpenOptions, io::Write, path::PathBuf, time::Instant};

#[cfg(not(panic = "unwind"))]
compile_error!("the hybrid Node worker needs unwinding to close a failed collection");

// Core has no I/O error channel. Unwind only the current job, discarding
// the collection. The matching boundary in the Node worker returns a
// transport error. Never commit a host failure as a domain rejection.
fn unavailable(_: std::io::Error) -> ! {
    std::panic::resume_unwind(Box::new("mdbase-blood/host-unavailable"))
}

#[derive(Default)]
struct Trace {
    path: PathBuf,
    calls: [u64; 3],
    nanos: [u128; 3],
    updates: [u64; 3],
    elapsed: [u128; 3],
    transfer: [u64; 3],
}
impl Drop for Trace {
    fn drop(&mut self) {
        let t = std::thread::current();
        let name = t.name().unwrap_or("unnamed");
        let [s, h, r] = self.calls;
        let [a, b, c] = self.nanos;
        let [d, e, u] = self.updates;
        let [g, i, j] = self.elapsed;
        let [bytes, refs, misses] = self.transfer;
        let line = format!(
            "{name}\t{s}\t{h}\t{r}\t{a}\t{b}\t{c}\t{d}\t{e}\t{u}\t{g}\t{i}\t{j}\t{bytes}\t{refs}\t{misses}\n"
        );
        if let Ok(mut f) = OpenOptions::new()
            .append(true)
            .create(true)
            .open(&self.path)
        {
            let _ = f.write_all(line.as_bytes());
        }
    }
}

struct Run {
    planner: Option<BloodPlanner>,
    trace: Option<Trace>,
}
impl Run {
    fn new() -> Self {
        let trace = std::env::var_os("MDBASE_PLANNER_LOG")
            .filter(|p| !p.is_empty())
            .map(|p| Trace::new(p.into()));
        let control =
            trace.is_some() && std::env::var("MDBASE_PLANNER_TARGET").as_deref() == Ok("rust");
        let planner = if control {
            None
        } else {
            let mut session = mdbase_blood::Session::new().unwrap_or_else(|e| unavailable(e));
            Some(BloodPlanner::with_transport(
                move |bytes| session.exchange(bytes),
                [],
            ))
        };
        Self { planner, trace }
    }
}
impl Trace {
    fn new(path: PathBuf) -> Self {
        let mut trace = Self::default();
        trace.path = path;
        trace
    }
}

thread_local! {static RUN: RefCell<Run> = RefCell::new(Run::new());}
pub(super) fn invoke(m: &Mutation, s: &dyn StateView, o: &PlanOptions) -> Option<Decision> {
    RUN.with_borrow_mut(|driver| {
        let Run { planner, trace } = driver;
        let Some(trace) = trace else {
            let planner = planner.as_ref().expect("embedded planner");
            return Some(planner.try_plan(m, s, o).unwrap_or_else(|e| unavailable(e)));
        };
        let slot = match o.stage {
            Stage::Submit { .. } => 0,
            Stage::Head => 1,
            Stage::Resurrect => 2,
        };
        trace.calls[slot] += 1;
        let edit = m.source == Source::Api && matches!(&m.ops[..], [Op::Update(_)]);
        if edit {
            trace.updates[slot] += 1;
        }
        let planner = planner.as_ref()?;
        let before = planner.stats();
        let began = Instant::now();
        let result = planner.try_plan(m, s, o).unwrap_or_else(|e| unavailable(e));
        let ns = began.elapsed().as_nanos();
        trace.nanos[slot] += ns;
        if edit {
            trace.elapsed[slot] += ns;
            let after = planner.stats();
            trace.transfer[0] += after.request_bytes - before.request_bytes;
            trace.transfer[1] += after.catalog_refs - before.catalog_refs;
            trace.transfer[2] += after.catalog_misses - before.catalog_misses;
        }
        Some(result)
    })
}
