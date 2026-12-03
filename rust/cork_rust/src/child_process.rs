//! Child process stdio parsing, signal mapping, IPC line framing, and
//! thread-local async child / process-IPC registries and drain queues for Cork.
//!
//! 100% `std` (zero external crates), x32 ABI safe (fixed-width integers only).

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;

// Stdio slot kinds matching binding_child_process.cpp:
// 0=pipe, 1=inherit, 2=ignore, 3=fd:<n>, 4=ipc
pub const STDIO_PIPE: i32 = 0;
pub const STDIO_INHERIT: i32 = 1;
pub const STDIO_IGNORE: i32 = 2;
pub const STDIO_FD: i32 = 3;
pub const STDIO_IPC: i32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StdioSlot {
    pub kind: i32,
    pub fd: i32,
}

/// Parses a Node.js stdio string token (`"inherit"`, `"ignore"`, `"ipc"`,
/// `"fd:<n>"`, or `"pipe"` / default).
pub fn parse_stdio_str(s: &str) -> StdioSlot {
    match s {
        "inherit" => StdioSlot { kind: STDIO_INHERIT, fd: -1 },
        "ignore" => StdioSlot { kind: STDIO_IGNORE, fd: -1 },
        "ipc" => StdioSlot { kind: STDIO_IPC, fd: -1 },
        _ if s.starts_with("fd:") => StdioSlot {
            kind: STDIO_FD,
            fd: atoi_like(&s[3..]),
        },
        _ => StdioSlot { kind: STDIO_PIPE, fd: -1 },
    }
}

/// Matches C `std::atoi` behavior on the suffix after `"fd:"`.
fn atoi_like(s: &str) -> i32 {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let mut sign: i64 = 1;
    if i < bytes.len() {
        if bytes[i] == b'-' {
            sign = -1;
            i += 1;
        } else if bytes[i] == b'+' {
            i += 1;
        }
    }
    let mut val: i64 = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        val = val.saturating_mul(10).saturating_add((bytes[i] - b'0') as i64);
        i += 1;
    }
    (sign * val).clamp(i32::MIN as i64, i32::MAX as i64) as i32
}

// Linux x86_64 / x32 signal numbers.
const SIGHUP: i32 = 1;
const SIGINT: i32 = 2;
const SIGQUIT: i32 = 3;
const SIGILL: i32 = 4;
const SIGABRT: i32 = 6;
const SIGFPE: i32 = 8;
const SIGKILL: i32 = 9;
const SIGUSR1: i32 = 10;
const SIGSEGV: i32 = 11;
const SIGUSR2: i32 = 12;
const SIGPIPE: i32 = 13;
const SIGALRM: i32 = 14;
const SIGTERM: i32 = 15;
const SIGCHLD: i32 = 17;
const SIGCONT: i32 = 18;
const SIGSTOP: i32 = 19;
const SIGTSTP: i32 = 20;
const SIGTTIN: i32 = 21;
const SIGTTOU: i32 = 22;
const SIGXCPU: i32 = 24;
const SIGXFSZ: i32 = 25;
const SIGVTALRM: i32 = 26;
const SIGPROF: i32 = 27;
const SIGWINCH: i32 = 28;
const SIGSYS: i32 = 31;

/// Maps a POSIX signal name (e.g. `"SIGTERM"`) to its Linux signal number.
/// Defaults to `SIGTERM` (15) for empty or unknown names.
pub fn signal_number(name: &str) -> i32 {
    match name {
        "SIGHUP" => SIGHUP,
        "SIGINT" => SIGINT,
        "SIGQUIT" => SIGQUIT,
        "SIGILL" => SIGILL,
        "SIGABRT" => SIGABRT,
        "SIGFPE" => SIGFPE,
        "SIGKILL" => SIGKILL,
        "SIGSEGV" => SIGSEGV,
        "SIGPIPE" => SIGPIPE,
        "SIGALRM" => SIGALRM,
        "SIGTERM" => SIGTERM,
        "SIGUSR1" => SIGUSR1,
        "SIGUSR2" => SIGUSR2,
        "SIGCHLD" => SIGCHLD,
        "SIGCONT" => SIGCONT,
        "SIGSTOP" => SIGSTOP,
        "SIGTSTP" => SIGTSTP,
        "SIGTTIN" => SIGTTIN,
        "SIGTTOU" => SIGTTOU,
        "SIGXCPU" => SIGXCPU,
        "SIGXFSZ" => SIGXFSZ,
        "SIGVTALRM" => SIGVTALRM,
        "SIGPROF" => SIGPROF,
        "SIGWINCH" => SIGWINCH,
        "SIGSYS" => SIGSYS,
        _ => SIGTERM,
    }
}

/// Maps a Linux signal number to a static NUL-terminated C string literal,
/// or `None` if unknown. Preserves the historical `"SYS"` mapping for `SIGSYS`.
pub fn signal_name_cstr(sig: i32) -> Option<&'static [u8]> {
    match sig {
        SIGHUP => Some(b"SIGHUP\0"),
        SIGINT => Some(b"SIGINT\0"),
        SIGQUIT => Some(b"SIGQUIT\0"),
        SIGILL => Some(b"SIGILL\0"),
        SIGABRT => Some(b"SIGABRT\0"),
        SIGFPE => Some(b"SIGFPE\0"),
        SIGKILL => Some(b"SIGKILL\0"),
        SIGSEGV => Some(b"SIGSEGV\0"),
        SIGPIPE => Some(b"SIGPIPE\0"),
        SIGALRM => Some(b"SIGALRM\0"),
        SIGTERM => Some(b"SIGTERM\0"),
        SIGUSR1 => Some(b"SIGUSR1\0"),
        SIGUSR2 => Some(b"SIGUSR2\0"),
        SIGCHLD => Some(b"SIGCHLD\0"),
        SIGCONT => Some(b"SIGCONT\0"),
        SIGSTOP => Some(b"SIGSTOP\0"),
        SIGTSTP => Some(b"SIGTSTP\0"),
        SIGTTIN => Some(b"SIGTTIN\0"),
        SIGTTOU => Some(b"SIGTTOU\0"),
        SIGXCPU => Some(b"SIGXCPU\0"),
        SIGXFSZ => Some(b"SIGXFSZ\0"),
        SIGVTALRM => Some(b"SIGVTALRM\0"),
        SIGPROF => Some(b"SIGPROF\0"),
        SIGWINCH => Some(b"SIGWINCH\0"),
        SIGSYS => Some(b"SYS\0"),
        _ => None,
    }
}

/// Newline-delimited byte buffer for child_process / process IPC framing.
pub struct LineBuffer {
    buf: Vec<u8>,
}

impl LineBuffer {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn append(&mut self, data: &[u8]) {
        if !data.is_empty() {
            self.buf.extend_from_slice(data);
        }
    }

    /// Pops the next `\n`-terminated line (excluding the `\n`), if present.
    pub fn pop_line(&mut self) -> Option<Vec<u8>> {
        let pos = self.buf.iter().position(|&b| b == b'\n')?;
        let line = self.buf[..pos].to_vec();
        self.buf.drain(..=pos);
        Some(line)
    }
}

// ---------------------------------------------------------------------------
// Thread-local registries and drain queues for AsyncChild & ProcessIpcChannel
// ---------------------------------------------------------------------------

struct ChildProcessTls {
    children: HashMap<i32, *mut c_void>,
    drain_list: Vec<*mut c_void>,
    proc_ipcs: HashMap<i32, *mut c_void>,
    proc_ipc_drain: Vec<*mut c_void>,
}

impl ChildProcessTls {
    fn new() -> Self {
        Self {
            children: HashMap::new(),
            drain_list: Vec::new(),
            proc_ipcs: HashMap::new(),
            proc_ipc_drain: Vec::new(),
        }
    }
}

thread_local! {
    static CP_TLS: RefCell<ChildProcessTls> = RefCell::new(ChildProcessTls::new());
}

pub fn child_register(pid: i32, ptr: *mut c_void) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().children.insert(pid, ptr);
    });
}

pub fn child_get(pid: i32) -> *mut c_void {
    CP_TLS.with(|tls| {
        tls.borrow()
            .children
            .get(&pid)
            .copied()
            .unwrap_or(core::ptr::null_mut())
    })
}

pub fn child_remove(pid: i32) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().children.remove(&pid);
    });
}

pub fn child_schedule_drain(ptr: *mut c_void) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().drain_list.push(ptr);
    });
}

pub fn child_drain() -> Vec<*mut c_void> {
    CP_TLS.with(|tls| std::mem::take(&mut tls.borrow_mut().drain_list))
}

pub fn proc_ipc_register(fd: i32, ptr: *mut c_void) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().proc_ipcs.insert(fd, ptr);
    });
}

pub fn proc_ipc_get(fd: i32) -> *mut c_void {
    CP_TLS.with(|tls| {
        tls.borrow()
            .proc_ipcs
            .get(&fd)
            .copied()
            .unwrap_or(core::ptr::null_mut())
    })
}

pub fn proc_ipc_remove(fd: i32) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().proc_ipcs.remove(&fd);
    });
}

pub fn proc_ipc_schedule_drain(ptr: *mut c_void) {
    CP_TLS.with(|tls| {
        tls.borrow_mut().proc_ipc_drain.push(ptr);
    });
}

pub fn proc_ipc_drain() -> Vec<*mut c_void> {
    CP_TLS.with(|tls| std::mem::take(&mut tls.borrow_mut().proc_ipc_drain))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdio_parsing_and_signals() {
        assert_eq!(parse_stdio_str("pipe"), StdioSlot { kind: STDIO_PIPE, fd: -1 });
        assert_eq!(parse_stdio_str("inherit"), StdioSlot { kind: STDIO_INHERIT, fd: -1 });
        assert_eq!(parse_stdio_str("ignore"), StdioSlot { kind: STDIO_IGNORE, fd: -1 });
        assert_eq!(parse_stdio_str("ipc"), StdioSlot { kind: STDIO_IPC, fd: -1 });
        assert_eq!(parse_stdio_str("fd:7"), StdioSlot { kind: STDIO_FD, fd: 7 });
        assert_eq!(parse_stdio_str("fd: 42abc"), StdioSlot { kind: STDIO_FD, fd: 42 });
        assert_eq!(parse_stdio_str("unknown"), StdioSlot { kind: STDIO_PIPE, fd: -1 });

        assert_eq!(signal_number("SIGKILL"), SIGKILL);
        assert_eq!(signal_number("SIGTERM"), SIGTERM);
        assert_eq!(signal_number(""), SIGTERM);
        assert_eq!(signal_number("NOPE"), SIGTERM);
        assert_eq!(signal_name_cstr(SIGKILL), Some(b"SIGKILL\0".as_slice()));
        assert_eq!(signal_name_cstr(SIGSYS), Some(b"SYS\0".as_slice()));
        assert_eq!(signal_name_cstr(999), None);
    }

    #[test]
    fn line_buffer_and_drain_queues() {
        let mut lb = LineBuffer::new();
        lb.append(b"{\"a\":1}");
        assert_eq!(lb.pop_line(), None);
        lb.append(b"\n{\"b\":2}\npartial");
        assert_eq!(lb.pop_line(), Some(b"{\"a\":1}".to_vec()));
        assert_eq!(lb.pop_line(), Some(b"{\"b\":2}".to_vec()));
        assert_eq!(lb.pop_line(), None);
        lb.append(b"\n");
        assert_eq!(lb.pop_line(), Some(b"partial".to_vec()));

        let p1 = 0x1000usize as *mut c_void;
        let p2 = 0x2000usize as *mut c_void;
        child_register(123, p1);
        assert_eq!(child_get(123), p1);
        child_schedule_drain(p1);
        child_schedule_drain(p2);
        assert_eq!(child_drain(), vec![p1, p2]);
        assert!(child_drain().is_empty());
        child_remove(123);
        assert!(child_get(123).is_null());

        proc_ipc_register(3, p2);
        assert_eq!(proc_ipc_get(3), p2);
        proc_ipc_schedule_drain(p2);
        assert_eq!(proc_ipc_drain(), vec![p2]);
        proc_ipc_remove(3);
        assert!(proc_ipc_get(3).is_null());
    }
}
