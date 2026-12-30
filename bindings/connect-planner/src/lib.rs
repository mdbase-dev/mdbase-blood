//! Experimental adapter for Connect's Planner trait. A resident process
//! or a host callback exchanges one JSON request and response per call.
//!
//! Every request includes the effective view, including pending edits. Simple
//! puts only fetch participating IDs and path holders. StateView enumerates
//! records and resources but has no file iterator.
//! A caller must supply the complete inventory of possible binary file IDs.
//! Stale IDs are harmless. See docs/connect-planner.md for scope and limits.
use mdbn_core::{
    ids::Uuid,
    intent::Mutation,
    plan::{PlanOptions, Planned, Rejection, Stage},
    state::StateView,
};
use mdbn_replica::Planner;
use serde_json::Value as Json;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeSet,
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    rc::Rc,
};

mod input;
mod output;
pub use input::check_storage_roles;

const LIMIT: usize = 128 * 1024 * 1024;
const PROTOCOL: &str = "mdbase-blood/plan/1";
pub type Decision = Result<Planned, Rejection>;

fn invalid(reason: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason.into())
}

type Exchange = dyn FnMut(&[u8]) -> io::Result<Vec<u8>>;
enum Transport {
    Process {
        child: Child,
        input: Option<ChildStdin>,
        output: BufReader<ChildStdout>,
    },
    Local(Box<Exchange>),
}
struct Worker {
    transport: Transport,
    broken: bool,
    catalog: input::Catalog,
}
impl Worker {
    fn exchange(&mut self, request: &[u8]) -> io::Result<output::Response> {
        if self.broken {
            return Err(invalid("planner unavailable after transport failure"));
        }
        if request.len() > LIMIT {
            return Err(invalid("planner input exceeds 128 MiB"));
        }
        self.broken = true;
        let reply = match &mut self.transport {
            Transport::Process { input, output, .. } => {
                let pipe = input.as_mut().ok_or_else(|| invalid("closed planner"))?;
                pipe.write_all(request)?;
                pipe.write_all(b"\n")?;
                pipe.flush()?;
                let mut line = Vec::new();
                output
                    .take((LIMIT + 1) as u64)
                    .read_until(b'\n', &mut line)?;
                if line.pop() != Some(b'\n') {
                    return Err(invalid("missing, incomplete or oversized planner reply"));
                }
                line
            }
            Transport::Local(exchange) => exchange(request)?,
        };
        if reply.len() > LIMIT {
            return Err(invalid("planner reply exceeds 128 MiB"));
        }
        let plan = output::decode(&reply, &mut self.catalog)?;
        self.broken = false;
        Ok(plan)
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Transport::Process { child, input, .. } = &mut self.transport {
            input.take();
            if self.broken {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Stats {
    pub submits: u64,
    pub heads: u64,
    pub recoveries: u64,
    pub rejections: u64,
    pub conflicts: u64,
    pub effects: u64,
    pub targeted: u64,
    pub retries: u64,
    pub expanded: u64,
    pub indexed: u64,
    pub incoming: u64,
    pub request_bytes: u64,
    pub catalog_refs: u64,
    pub catalog_misses: u64,
}

#[derive(Clone)]
pub struct BloodPlanner {
    worker: Rc<RefCell<Worker>>,
    files: Rc<RefCell<BTreeSet<Uuid>>>,
    stats: Rc<Cell<Stats>>,
}

impl BloodPlanner {
    /// The worker is shared by clones on one thread. Every request is stateless.
    /// Pass an empty inventory only for an initially empty or record-only host.
    pub fn spawn(
        command: &mut Command,
        file_ids: impl IntoIterator<Item = Uuid>,
    ) -> io::Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        Ok(Self::new(
            Transport::Process {
                child,
                input,
                output,
            },
            file_ids,
        ))
    }

    /// Supply an in-process session (or another local host). Accepts one
    /// JSON command and returns a single JSON reply, without line framing.
    /// A transport or protocol failure permanently disables every clone.
    pub fn with_transport(
        exchange: impl FnMut(&[u8]) -> io::Result<Vec<u8>> + 'static,
        file_ids: impl IntoIterator<Item = Uuid>,
    ) -> Self {
        Self::new(Transport::Local(Box::new(exchange)), file_ids)
    }

    fn new(transport: Transport, file_ids: impl IntoIterator<Item = Uuid>) -> Self {
        Self {
            worker: Rc::new(RefCell::new(Worker {
                transport,
                broken: false,
                catalog: input::Catalog::default(),
            })),
            files: Rc::new(RefCell::new(file_ids.into_iter().collect())),
            stats: Rc::new(Cell::new(Stats::default())),
        }
    }

    /// Reuse a worker across independent histories. Neither the file
    /// inventory nor the call counters carry over to the next view.
    pub fn for_collection(&self, ids: impl IntoIterator<Item = Uuid>) -> Self {
        Self {
            worker: self.worker.clone(),
            files: Rc::new(RefCell::new(ids.into_iter().collect())),
            stats: Rc::new(Cell::new(Stats::default())),
        }
    }

    /// Add possible file IDs when a snapshot comes from outside this planner.
    pub fn register_files(&self, ids: impl IntoIterator<Item = Uuid>) {
        self.files.borrow_mut().extend(ids);
    }
    pub fn stats(&self) -> Stats {
        self.stats.get()
    }

    /// Keep transport and conversion failures separate from domain rejections.
    pub fn try_plan(
        &self,
        m: &Mutation,
        state: &dyn StateView,
        opts: &PlanOptions,
    ) -> io::Result<Decision> {
        self.plan_view(m, state, opts, input::targeted(m, state, opts))
    }

    /// Diagnostic control for comparing targeted puts with the full view.
    pub fn try_full_plan(
        &self,
        m: &Mutation,
        state: &dyn StateView,
        opts: &PlanOptions,
    ) -> io::Result<Decision> {
        self.for_collection(self.files.borrow().iter().copied())
            .plan_view(m, state, opts, false)
    }

    fn plan_view(
        &self,
        m: &Mutation,
        state: &dyn StateView,
        opts: &PlanOptions,
        targeted: bool,
    ) -> io::Result<Decision> {
        let mut inventory = self.files.borrow_mut();
        let mut known = input::Paths::default();
        let mut retries = 0;
        let mut expanded = false;
        let mut indexed = false;
        let mut incoming = false;
        let mut request_bytes = 0;
        let mut catalog_refs = 0;
        let mut catalog_misses = 0;
        let mut narrow = targeted;
        let plan = loop {
            let mut worker = self.worker.borrow_mut();
            let request = input::encode(
                m,
                state,
                opts,
                &mut inventory,
                &mut known,
                narrow,
                &mut worker.catalog,
            )?;
            catalog_refs += u64::from(worker.catalog.tag.is_some());
            let bytes = serde_json::to_vec(&request)?;
            request_bytes += bytes.len() as u64;
            let reply = worker.exchange(&bytes)?;
            drop(worker);
            let plan = match reply {
                output::Response::CatalogMiss => {
                    // A new worker need not have the previous worker's slot.
                    // The next attempt must send the complete definitions.
                    catalog_misses += 1;
                    continue;
                }
                output::Response::Decision(d) => d,
                output::Response::Referrers(keys) if narrow && input::focused(m) => {
                    incoming = true;
                    if !known.referrers(state, keys)? {
                        narrow = false;
                        expanded = true;
                    }
                    continue;
                }
                output::Response::Referrers(_) => {
                    return Err(invalid("unexpected request for incoming links"));
                }
                output::Response::Candidates(c) if narrow && input::focused(m) => {
                    known.candidates(state, c)?;
                    indexed = true;
                    continue;
                }
                output::Response::Candidates(_) => {
                    return Err(invalid("unexpected candidate request"));
                }
                output::Response::Collection if narrow && input::focused(m) => {
                    narrow = false;
                    expanded = true;
                    continue;
                }
                output::Response::Collection => {
                    return Err(invalid("unexpected request for collection"));
                }
            };
            if let Ok(out) = &plan {
                if known.discovered(state, out) {
                    retries += 1;
                    continue;
                }
                input::check_effects(state, out)?;
            }
            break plan;
        };
        let mut stats = self.stats.get();
        stats.targeted += u64::from(narrow);
        stats.expanded += u64::from(expanded);
        stats.indexed += u64::from(indexed);
        stats.incoming += u64::from(incoming);
        stats.request_bytes += request_bytes;
        stats.catalog_refs += catalog_refs;
        stats.catalog_misses += catalog_misses;
        stats.retries += retries;
        match opts.stage {
            Stage::Submit { .. } => stats.submits += 1,
            Stage::Head => stats.heads += 1,
            Stage::Resurrect => stats.recoveries += 1,
        }
        match &plan {
            Ok(p) => {
                stats.conflicts += p.conflicts.len() as u64;
                stats.effects += p.effects.len() as u64;
            }
            Err(_) => stats.rejections += 1,
        }
        self.stats.set(stats);
        Ok(plan)
    }
}

impl Planner for BloodPlanner {
    fn plan(&self, m: &Mutation, state: &dyn StateView, opts: &PlanOptions) -> Decision {
        // Planner cannot express an infrastructure failure. Stop the isolated
        // experiment. Never persist a fictional rejection or fall back to Core.
        self.try_plan(m, state, opts)
            .expect("Blood planner unavailable")
    }
}
