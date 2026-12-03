// Cork — Thread-safe worker_threads & MessagePort state machines in safe Rust:
//   - PortRegistry: global Mutex-backed MessageChannel / MessagePort registry
//     with per-port Mutex queues, peer pairing, start/ref/detach/close state
//     transitions, and lock-free wake-handle handoff back to C++ libuv.
//   - WorkerEvents: per-worker Mutex-backed event & stdio chunk queue
//     (online, stdout/stderr chunks, error, exit) drained on the parent thread.

use core::ffi::c_void;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

// ---------------------------------------------------------------------------
// 1. Thread-safe MessagePort / MessageChannel registry
// ---------------------------------------------------------------------------

struct PortInner {
    peer_id: i32,
    queue: VecDeque<usize>, // opaque C++ SerializedMsg* stored as usize for Send
    closed: bool,
    started: bool,
    refed: bool,
    wake: usize, // opaque uv_async_t*
}

struct PortEntry {
    inner: Mutex<PortInner>,
}

struct RegistryState {
    next_port_id: i32,
    ports: HashMap<i32, Arc<PortEntry>>,
}

fn registry() -> &'static Mutex<RegistryState> {
    static REG: OnceLock<Mutex<RegistryState>> = OnceLock::new();
    REG.get_or_init(|| {
        Mutex::new(RegistryState {
            next_port_id: 1,
            ports: HashMap::new(),
        })
    })
}

fn lookup_port(id: i32) -> Option<Arc<PortEntry>> {
    registry().lock().unwrap().ports.get(&id).cloned()
}

pub fn create_channel() -> (i32, i32) {
    let mut reg = registry().lock().unwrap();
    let id1 = reg.next_port_id;
    reg.next_port_id += 1;
    let id2 = reg.next_port_id;
    reg.next_port_id += 1;

    let p1 = Arc::new(PortEntry {
        inner: Mutex::new(PortInner {
            peer_id: id2,
            queue: VecDeque::new(),
            closed: false,
            started: false,
            refed: true,
            wake: 0,
        }),
    });
    let p2 = Arc::new(PortEntry {
        inner: Mutex::new(PortInner {
            peer_id: id1,
            queue: VecDeque::new(),
            closed: false,
            started: false,
            refed: true,
            wake: 0,
        }),
    });
    reg.ports.insert(id1, p1);
    reg.ports.insert(id2, p2);
    (id1, id2)
}

pub struct AttachResult {
    pub ok: bool,
    pub should_unref: bool,
    pub should_wake: bool,
}

/// Attaches a port to an owner thread. If the port has no wake handle yet and
/// `new_wake` is non-null, installs `new_wake`. Returns whether the port was
/// open and whether C++ should unref / send the wake handle.
pub fn attach_port(id: i32, new_wake: *mut c_void) -> (AttachResult, bool) {
    let Some(port) = lookup_port(id) else {
        return (
            AttachResult {
                ok: false,
                should_unref: false,
                should_wake: false,
            },
            false,
        );
    };
    let mut g = port.inner.lock().unwrap();
    if g.closed {
        return (
            AttachResult {
                ok: false,
                should_unref: false,
                should_wake: false,
            },
            false,
        );
    }
    let mut installed = false;
    if g.wake == 0 && !new_wake.is_null() {
        g.wake = new_wake as usize;
        installed = true;
    }
    let res = AttachResult {
        ok: true,
        should_unref: !g.started || !g.refed,
        should_wake: g.started && !g.queue.is_empty() && g.wake != 0,
    };
    (res, installed)
}

pub fn port_get_wake(id: i32) -> *mut c_void {
    let Some(port) = lookup_port(id) else {
        return core::ptr::null_mut();
    };
    let w = port.inner.lock().unwrap().wake as *mut c_void;
    w
}

pub struct StartResult {
    pub wake: *mut c_void,
    pub should_ref: bool,
    pub should_wake: bool,
}

pub fn start_port(id: i32) -> StartResult {
    let Some(port) = lookup_port(id) else {
        return StartResult {
            wake: core::ptr::null_mut(),
            should_ref: false,
            should_wake: false,
        };
    };
    let mut g = port.inner.lock().unwrap();
    g.started = true;
    StartResult {
        wake: g.wake as *mut c_void,
        should_ref: g.refed && g.wake != 0,
        should_wake: !g.queue.is_empty() && g.wake != 0,
    }
}

pub struct RefResult {
    pub wake: *mut c_void,
    pub should_ref: bool,
}

pub fn ref_port(id: i32, refed: bool) -> RefResult {
    let Some(port) = lookup_port(id) else {
        return RefResult {
            wake: core::ptr::null_mut(),
            should_ref: false,
        };
    };
    let mut g = port.inner.lock().unwrap();
    g.refed = refed;
    RefResult {
        wake: g.wake as *mut c_void,
        should_ref: refed && g.started,
    }
}

/// Detaches port from current thread, clearing `started` and taking its `wake`
/// handle so C++ can close it outside the lock.
pub fn detach_port(id: i32) -> *mut c_void {
    let Some(port) = lookup_port(id) else {
        return core::ptr::null_mut();
    };
    let mut g = port.inner.lock().unwrap();
    g.started = false;
    core::mem::replace(&mut g.wake, 0) as *mut c_void
}

/// Closes port and marks its peer closed. Returns `(old_self_wake, peer_wake)`.
pub fn close_port(id: i32) -> (*mut c_void, *mut c_void) {
    let Some(port) = lookup_port(id) else {
        return (core::ptr::null_mut(), core::ptr::null_mut());
    };
    let (old_wake, peer_id) = {
        let mut g = port.inner.lock().unwrap();
        g.closed = true;
        (core::mem::replace(&mut g.wake, 0) as *mut c_void, g.peer_id)
    };
    let peer_wake = if let Some(peer) = lookup_port(peer_id) {
        let mut pg = peer.inner.lock().unwrap();
        pg.closed = true;
        pg.wake as *mut c_void
    } else {
        core::ptr::null_mut()
    };
    (old_wake, peer_wake)
}

/// Marks a single port closed (used on worker termination / exit) and returns
/// its old wake handle if `take_wake` is true.
pub fn force_close_port(id: i32, take_wake: bool) -> *mut c_void {
    let Some(port) = lookup_port(id) else {
        return core::ptr::null_mut();
    };
    let mut g = port.inner.lock().unwrap();
    g.closed = true;
    if take_wake {
        core::mem::replace(&mut g.wake, 0) as *mut c_void
    } else {
        g.wake = 0;
        core::ptr::null_mut()
    }
}

/// Checks if a port can post a message and returns its peer's id (0 if closed/missing).
pub fn post_check_peer(id: i32) -> i32 {
    let Some(port) = lookup_port(id) else {
        return 0;
    };
    let g = port.inner.lock().unwrap();
    if g.closed {
        0
    } else {
        g.peer_id
    }
}

/// Enqueues an opaque `SerializedMsg*` onto `peer_id`'s queue.
/// Returns `(ok, peer_wake)`. If `!ok`, caller retains ownership of `msg_ptr`.
pub fn enqueue_on_port(peer_id: i32, msg_ptr: *mut c_void) -> (bool, *mut c_void) {
    let Some(peer) = lookup_port(peer_id) else {
        return (false, core::ptr::null_mut());
    };
    let mut pg = peer.inner.lock().unwrap();
    if pg.closed {
        return (false, core::ptr::null_mut());
    }
    pg.queue.push_back(msg_ptr as usize);
    (true, pg.wake as *mut c_void)
}

/// Pops one message synchronously (`receiveMessageOnPort`).
pub fn receive_message(id: i32) -> *mut c_void {
    let Some(port) = lookup_port(id) else {
        return core::ptr::null_mut();
    };
    let mut g = port.inner.lock().unwrap();
    g.queue
        .pop_front()
        .map(|p| p as *mut c_void)
        .unwrap_or(core::ptr::null_mut())
}

/// Atomically drains all queued messages if `started`, returning `(msgs, is_closed)`.
pub fn drain_port(id: i32) -> (Vec<*mut c_void>, bool) {
    let Some(port) = lookup_port(id) else {
        return (Vec::new(), false);
    };
    let mut g = port.inner.lock().unwrap();
    let msgs = if g.started && !g.queue.is_empty() {
        g.queue.drain(..).map(|p| p as *mut c_void).collect()
    } else {
        Vec::new()
    };
    (msgs, g.closed)
}

/// Clears a port's wake handle after close callback runs, returning the old handle.
pub fn take_port_wake(id: i32) -> *mut c_void {
    let Some(port) = lookup_port(id) else {
        return core::ptr::null_mut();
    };
    let w = core::mem::replace(&mut port.inner.lock().unwrap().wake, 0) as *mut c_void;
    w
}

// ---------------------------------------------------------------------------
// 2. Per-worker thread-safe event & stdio queue
// ---------------------------------------------------------------------------

struct WorkerEventsInner {
    online_pending: bool,
    exit_pending: bool,
    exit_code: i32,
    error_message: String,
    stdio_chunks: VecDeque<(i32, Vec<u8>)>,
    parent_wake: usize,
}

pub struct WorkerEvents {
    inner: Mutex<WorkerEventsInner>,
}

pub struct WorkerEventBatch {
    pub online: bool,
    pub exited: bool,
    pub exit_code: i32,
    pub error_message: String,
    pub stdio_chunks: Vec<(i32, Vec<u8>)>,
}

impl WorkerEvents {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(WorkerEventsInner {
                online_pending: false,
                exit_pending: false,
                exit_code: 0,
                error_message: String::new(),
                stdio_chunks: VecDeque::new(),
                parent_wake: 0,
            }),
        }
    }

    pub fn set_parent_wake(&self, wake: *mut c_void) {
        self.inner.lock().unwrap().parent_wake = wake as usize;
    }

    pub fn get_parent_wake(&self) -> *mut c_void {
        self.inner.lock().unwrap().parent_wake as *mut c_void
    }

    pub fn take_parent_wake(&self) -> *mut c_void {
        core::mem::replace(&mut self.inner.lock().unwrap().parent_wake, 0) as *mut c_void
    }

    pub fn push_stdio(&self, fd: i32, data: &[u8]) -> *mut c_void {
        let mut g = self.inner.lock().unwrap();
        if !data.is_empty() {
            g.stdio_chunks.push_back((fd, data.to_vec()));
        }
        g.parent_wake as *mut c_void
    }

    pub fn mark_online(&self) -> *mut c_void {
        let mut g = self.inner.lock().unwrap();
        g.online_pending = true;
        g.parent_wake as *mut c_void
    }

    pub fn set_error_if_empty(&self, msg: &str) {
        let mut g = self.inner.lock().unwrap();
        if g.error_message.is_empty() {
            g.error_message.push_str(msg);
        }
    }

    pub fn mark_exit(&self, code: i32, err_msg: Option<&str>) -> *mut c_void {
        let mut g = self.inner.lock().unwrap();
        if let Some(m) = err_msg {
            if !m.is_empty() {
                g.error_message = m.to_string();
            }
        }
        g.exit_code = code;
        g.exit_pending = true;
        g.parent_wake as *mut c_void
    }

    pub fn drain(&self) -> WorkerEventBatch {
        let mut g = self.inner.lock().unwrap();
        let online = g.online_pending;
        g.online_pending = false;
        let exited = g.exit_pending;
        g.exit_pending = false;
        let exit_code = g.exit_code;
        let error_message = core::mem::take(&mut g.error_message);
        let stdio_chunks = g.stdio_chunks.drain(..).collect();
        WorkerEventBatch {
            online,
            exited,
            exit_code,
            error_message,
            stdio_chunks,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn port_channel_cross_thread_post_and_drain() {
        let (p1, p2) = create_channel();
        assert_ne!(p1, p2);
        let (att, installed) = attach_port(p2, 0x1234usize as *mut c_void);
        assert!(att.ok && installed && att.should_unref && !att.should_wake);

        let sender = thread::spawn(move || {
            let peer = post_check_peer(p1);
            assert_eq!(peer, p2);
            let (ok, wake) = enqueue_on_port(peer, 42usize as *mut c_void);
            assert!(ok);
            assert_eq!(wake as usize, 0x1234);
        });
        sender.join().unwrap();

        // Not started yet: drain returns empty, receiveMessageOnPort still sees it
        let (msgs_before, closed_before) = drain_port(p2);
        assert!(msgs_before.is_empty() && !closed_before);

        let st = start_port(p2);
        assert!(st.should_ref && st.should_wake);
        let (msgs, closed) = drain_port(p2);
        assert_eq!(msgs, vec![42usize as *mut c_void]);
        assert!(!closed);

        let (old_w, peer_w) = close_port(p1);
        assert!(old_w.is_null());
        assert_eq!(peer_w as usize, 0x1234);
        assert_eq!(post_check_peer(p1), 0);
        let (_, closed_after) = drain_port(p2);
        assert!(closed_after);
    }

    #[test]
    fn worker_events_coalesce_and_drain() {
        let ev = WorkerEvents::new();
        ev.set_parent_wake(0x9999usize as *mut c_void);
        assert_eq!(ev.mark_online() as usize, 0x9999);
        assert_eq!(ev.push_stdio(1, b"hello") as usize, 0x9999);
        assert_eq!(ev.push_stdio(2, b"warn") as usize, 0x9999);
        assert_eq!(ev.mark_exit(0, None) as usize, 0x9999);

        let batch = ev.drain();
        assert!(batch.online && batch.exited && batch.exit_code == 0);
        assert!(batch.error_message.is_empty());
        assert_eq!(batch.stdio_chunks.len(), 2);
        assert_eq!(batch.stdio_chunks[0], (1, b"hello".to_vec()));
        assert_eq!(batch.stdio_chunks[1], (2, b"warn".to_vec()));
        assert_eq!(ev.take_parent_wake() as usize, 0x9999);
        assert!(ev.get_parent_wake().is_null());
    }
}
