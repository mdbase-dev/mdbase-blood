//! Runtime fixture linking two independently compiled Wasm modules.
//! The host can read a request only while plan() is on the stack.
//! It must return the size of exactly one reply and consume it once.
use super::blood::{BloodPlanner, Decision};
use crate::{intent::Mutation, plan::PlanOptions, state::StateView};
use std::io;

#[allow(unsafe_code)]
mod ffi {
    use super::io;
    const MAX: usize = 128 * 1024 * 1024;

    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        fn host_blood_plan(request: *const u8, len: usize) -> usize;
        fn host_blood_reply(output: *mut u8, len: usize) -> usize;
    }

    pub(super) fn exchange(request: &[u8]) -> io::Result<Vec<u8>> {
        if request.is_empty() || request.len() > MAX {
            return Err(io::Error::other("invalid request size"));
        }
        // SAFETY: the host only reads this slice during this synchronous call.
        let count = unsafe { host_blood_plan(request.as_ptr(), request.len()) };
        if count == 0 || count > MAX {
            return Err(io::Error::other("invalid reply size"));
        }
        let mut bytes = vec![0; count];
        // SAFETY: the host sees a freshly allocated, exclusive output slice,
        // with no re-entry or retained pointer between calls.
        if unsafe { host_blood_reply(bytes.as_mut_ptr(), count) } != count {
            return Err(io::Error::other("incomplete reply"));
        }
        Ok(bytes)
    }
}
thread_local! {
    static PLANNER: BloodPlanner = BloodPlanner::with_transport(ffi::exchange, []);
}

pub(super) fn invoke(m: &Mutation, s: &dyn StateView, o: &PlanOptions) -> Option<Decision> {
    // A failed host aborts the fixture. It cannot become a second planner
    // decision, a successful write or an automatic fallback to Core.
    Some(PLANNER.with(|p| p.try_plan(m, s, o).expect("Blood host unavailable")))
}
