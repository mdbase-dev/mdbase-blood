//! Runs at the two worker-thread boundaries in the staged Node addon.
//! After a transport failure, drop the whole handle. The usual recovery
//! path will settle pending work on the next open.
pub(super) fn run<T>(f: impl FnOnce() -> T) -> Result<T, serde_json::Value> {
    use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(value) => Ok(value),
        Err(cause) => {
            if cause.downcast_ref::<&'static str>() != Some(&"mdbase-blood/host-unavailable") {
                resume_unwind(cause);
            }
            Err(super::ops::error_value(
                "planner_unavailable",
                "The Blood planner failed. This collection is closed.",
                "Check the matching library. Reopen and inspect the saved state before retrying.",
            ))
        }
    }
}
