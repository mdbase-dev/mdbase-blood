//! Embed mdbase with the library built by `make shared`.
//!
//! Each thread owns its engines and sessions. The dependency-free API
//! exchanges JSON directly, keeping numbers and object keys intact.
//! Enable `json` for an optional `Collection` API.
//!
//! ```
//! # fn main() -> std::io::Result<()> {
//! let mut db = mdbase_blood::Session::new()?;
//! let reply = db.command(r#"{"action":"open","files":{"hello.md":"Hi"}}"#)?;
//! assert!(reply.contains(r#""valid":true"#));
//! assert!(db.command(r#"{"action":"snapshot"}"#)?.contains("hello.md"));
//! db.close()?;
//! # Ok(()) }
//! ```
//!
//! This crate owns registration with the Blood runtime. Use one copy per
//! native library. Avoid independent calls to registration functions on
//! a thread that owns handles. Create a fresh engine on each worker thread.
use std::{
    cell::RefCell,
    io::{self, Error, ErrorKind},
    rc::{Rc, Weak},
};

mod ffi;
mod session;
pub use session::Session;
#[cfg(feature = "json")]
mod collection;
#[cfg(feature = "json")]
pub use collection::{Collection, CollectionError};

fn check<T>(result: T) -> io::Result<T> {
    // SAFETY: Each caller holds a registration for this thread and checks
    // the code immediately after one exported call.
    let trap = unsafe { ffi::blood_last_trap_code() };
    if trap != 0 {
        Err(Error::other(format!("Blood runtime trap {trap}")))
    } else {
        Ok(result)
    }
}

fn invalid(message: &'static str) -> Error {
    Error::new(ErrorKind::InvalidData, message)
}

fn text(bytes: Vec<u8>) -> io::Result<String> {
    String::from_utf8(bytes).map_err(|_| invalid("invalid UTF-8 from Blood"))
}

fn resize(out: &mut Vec<u8>, size: u64, limit: usize) -> io::Result<()> {
    let length = usize::try_from(size).map_err(|_| invalid("response size overflow"))?;
    if length > limit {
        return Err(invalid("response exceeds configured size limit"));
    }
    out.clear();
    out.try_reserve_exact(length).map_err(Error::other)?;
    out.resize(length, 0);
    Ok(())
}

struct Registration;
thread_local! {
    // Drop the runtime registration as soon as the final client is gone.
    // Weak avoids keeping an idle arena around until thread exit.
    static LOCAL: RefCell<Weak<Registration>> = const { RefCell::new(Weak::new()) };
}

impl Registration {
    fn acquire() -> io::Result<Rc<Self>> {
        LOCAL
            .try_with(|slot| {
                let mut local = slot.borrow_mut();
                if let Some(active) = local.upgrade() {
                    return Ok(active);
                }
                // SAFETY: This is the first registered client on this thread.
                if unsafe { ffi::blood_thread_enter() } != 0 {
                    return Err(Error::other("Blood thread registration failed"));
                }
                let active = Rc::new(Self);
                *local = Rc::downgrade(&active);
                Ok(active)
            })
            .map_err(|_| Error::other("thread is exiting"))?
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        // SAFETY: Every handle has an Rc on this thread until after close.
        unsafe { ffi::blood_thread_leave() }
    }
}

/// Default maximum size of a copied Blood response. The library can use
/// more memory internally. This limit applies only to output.
pub const DEFAULT_REPLY_LIMIT: usize = 128 * 1024 * 1024;

/// Host for stateless operations and independent, persistent sessions.
#[derive(Clone)]
pub struct Engine {
    _registration: Rc<Registration>,
    limit: usize,
}

impl Engine {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            _registration: Registration::acquire()?,
            limit: DEFAULT_REPLY_LIMIT,
        })
    }

    /// Set a byte limit for this engine and subsequent sessions.
    pub fn with_reply_limit(mut self, bytes: usize) -> Self {
        self.limit = bytes;
        self
    }

    pub fn session(&self) -> io::Result<Session> {
        Session::bind(self.clone())
    }

    /// Start a durable folder using a JSON request with `root` and
    /// `options`. The opening reply contains `ok` or `error`. Drop the
    /// returned handle on a rejected open. Later commands use `name` and
    /// `input`. This interface allows writes.
    #[cfg(feature = "folder")]
    pub fn open_folder(&self, request: &str) -> io::Result<(Session, String)> {
        Session::folder(self.clone(), request)
    }

    fn stateless(&self, mut call: impl FnMut(&mut [u8]) -> u64) -> io::Result<String> {
        let mut out = vec![0; self.limit.min(4096)];
        let size = check(call(&mut out))?;
        if size > out.len() as u64 {
            resize(&mut out, size, self.limit)?;
            // Only pure functions are evaluated a second time.
            if check(call(&mut out))? != size {
                return Err(invalid("unstable stateless response size"));
            }
        }
        out.truncate(size as usize);
        text(out)
    }

    /// Run a sequence of newline-delimited engine operations.
    pub fn replay(&self, operations: &str) -> io::Result<String> {
        self.stateless(|dest| {
            // SAFETY: Live read-only input, distinct caller-owned output.
            unsafe {
                ffi::mdbase_replay(
                    operations.as_ptr(),
                    operations.len(),
                    dest.as_mut_ptr(),
                    dest.len(),
                )
            }
        })
    }

    /// Call one of the catalog, digest, schema, query or package helpers.
    pub fn helper(&self, name: &str, input: &str) -> io::Result<String> {
        self.stateless(|dest| {
            // SAFETY: The immutable inputs stay valid throughout this call.
            // The writable destination does not alias them.
            unsafe {
                ffi::mdbase_helper(
                    name.as_ptr(),
                    name.len(),
                    input.as_ptr(),
                    input.len(),
                    dest.as_mut_ptr(),
                    dest.len(),
                )
            }
        })
    }
}
