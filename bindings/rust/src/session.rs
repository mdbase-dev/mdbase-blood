use super::{Engine, check, ffi, invalid, resize, text};
use std::io::{self, Error, ErrorKind};

/// A session bound to its creating thread. The native handle is private,
/// cannot be cloned or shared between threads, and closes on drop.
///
/// ```compile_fail
/// let db = mdbase_blood::Session::new().unwrap();
/// std::thread::spawn(move || drop(db));
/// ```
pub struct Session {
    engine: Engine,
    id: Option<u64>,
    poisoned: bool,
}

impl Session {
    pub(crate) fn bind(engine: Engine) -> io::Result<Self> {
        // SAFETY: engine keeps the thread registered. Only the resulting
        // Session can obtain or close this new nonzero handle.
        let id = check(unsafe { ffi::mdbase_session_new() })?;
        if id == 0 {
            return Err(Error::other("Blood refused a new session"));
        }
        Ok(Self {
            engine,
            id: Some(id),
            poisoned: false,
        })
    }

    pub fn new() -> io::Result<Self> {
        Engine::new()?.session()
    }

    /// Send one JSON command. A domain rejection is a normal JSON reply.
    /// A transport failure can follow a completed edit. Discard the session
    /// on such an error. Never retry an edit on an uncertain snapshot.
    pub fn command(&mut self, json: &str) -> io::Result<String> {
        text(self.exchange(json.as_bytes())?)
    }

    /// Exchange UTF-8 bytes without converting them to Rust JSON values.
    pub fn exchange(&mut self, json: &[u8]) -> io::Result<Vec<u8>> {
        let mut out = Vec::new();
        self.exchange_into(json, &mut out)?;
        Ok(out)
    }

    /// Reuse an output buffer. Invalid UTF-8 input is refused before
    /// dispatch. After dispatch, only a complete reply unlocks the handle.
    pub fn exchange_into(&mut self, json: &[u8], out: &mut Vec<u8>) -> io::Result<()> {
        out.clear();
        if self.poisoned {
            return Err(Error::new(
                ErrorKind::BrokenPipe,
                "session failed after dispatch",
            ));
        }
        std::str::from_utf8(json)
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "command must be UTF-8"))?;
        let id = self.id.ok_or_else(|| Error::other("session is closed"))?;
        self.poisoned = true;
        // SAFETY: Exclusive access to the registered handle. json is
        // immutable for the duration of the call. No pointers are retained.
        let size = check(unsafe { ffi::mdbase_session_command(id, json.as_ptr(), json.len()) })?;
        if size == 0 {
            return Err(invalid("session command refused"));
        }
        resize(out, size, self.engine.limit)?;
        // SAFETY: The buffer has exactly size initialized, writable bytes.
        // Only the result copy is performed. The command is never reissued.
        let copied = check(unsafe { ffi::mdbase_session_output(id, out.as_mut_ptr(), out.len()) });
        if copied.as_ref().ok() != Some(&size) {
            out.clear();
            return Err(copied
                .err()
                .unwrap_or_else(|| invalid("incomplete session reply")));
        }
        if std::str::from_utf8(out).is_err() {
            out.clear();
            return Err(invalid("invalid UTF-8 response"));
        }
        self.poisoned = false;
        Ok(())
    }

    /// Close explicitly to observe any error from the native runtime.
    pub fn close(mut self) -> io::Result<()> {
        self.release()
    }

    fn release(&mut self) -> io::Result<()> {
        if let Some(id) = self.id.take() {
            // SAFETY: id is removed before this unique close attempt, with
            // a live registration even for a poisoned session.
            if !check(unsafe { ffi::mdbase_session_close(id) })? {
                return Err(Error::other("Blood refused to close the session"));
            }
        }
        Ok(())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.release();
    }
}
