//! Signatures from the generated mdbase.h. No Rust pointers are retained.
unsafe extern "C" {
    pub fn blood_thread_enter() -> i32;
    pub fn blood_thread_leave();
    pub fn blood_last_trap_code() -> i32;
    #[cfg(feature = "folder")]
    pub fn mdbase_local_open(input: *const u8, len: usize) -> u64;
    #[cfg(feature = "folder")]
    pub fn mdbase_local_close(id: u64) -> bool;
    #[cfg(feature = "folder")]
    pub fn mdbase_local_command(id: u64, input: *const u8, len: usize) -> u64;
    #[cfg(feature = "folder")]
    pub fn mdbase_local_output(id: u64, dest: *mut u8, cap: usize) -> u64;
    pub fn mdbase_session_new() -> u64;
    pub fn mdbase_session_close(id: u64) -> bool;
    pub fn mdbase_session_command(id: u64, input: *const u8, len: usize) -> u64;
    pub fn mdbase_session_output(id: u64, dest: *mut u8, cap: usize) -> u64;
    pub fn mdbase_replay(input: *const u8, len: usize, dest: *mut u8, cap: usize) -> u64;
    pub fn mdbase_helper(
        op: *const u8,
        op_len: usize,
        input: *const u8,
        len: usize,
        dest: *mut u8,
        cap: usize,
    ) -> u64;
}
