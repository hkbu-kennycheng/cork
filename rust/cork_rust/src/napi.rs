//! N-API threadsafe-function bounded queue and env cleanup-hook LIFO registry
//! for Cork (`src/napi/napi_jsc.cpp`).
//!
//! 100% `std` (zero external crates), x32 ABI safe (fixed-width integers only).

use std::collections::VecDeque;
use std::ffi::c_void;
use std::sync::Mutex;

// Status codes returned by `TsfnQueue` operations:
pub const TSFN_OK: i32 = 0;
pub const TSFN_CLOSING: i32 = 1;
pub const TSFN_QUEUE_FULL: i32 = 2;

struct TsfnInner {
    max_queue_size: usize,
    thread_count: usize,
    closing: bool,
    queue: VecDeque<usize>,
}

/// Thread-safe bounded FIFO queue and lifecycle state machine for
/// `napi_threadsafe_function`.
pub struct TsfnQueue {
    inner: Mutex<TsfnInner>,
}

impl TsfnQueue {
    pub fn new(max_queue_size: usize, initial_thread_count: usize) -> Self {
        Self {
            inner: Mutex::new(TsfnInner {
                max_queue_size,
                thread_count: initial_thread_count,
                closing: false,
                queue: VecDeque::new(),
            }),
        }
    }

    pub fn call(&self, data: *mut c_void) -> i32 {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.closing || st.thread_count == 0 {
            return TSFN_CLOSING;
        }
        if st.max_queue_size > 0 && st.queue.len() >= st.max_queue_size {
            return TSFN_QUEUE_FULL;
        }
        st.queue.push_back(data as usize);
        TSFN_OK
    }

    pub fn acquire(&self) -> i32 {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.closing {
            return TSFN_CLOSING;
        }
        st.thread_count += 1;
        TSFN_OK
    }

    /// Decrements `thread_count`; if `abort` is true or `thread_count` reaches 0,
    /// marks the TSFN closing and returns `(TSFN_OK, true)` so caller signals `uv_async`.
    pub fn release(&self, abort: bool) -> (i32, bool) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.thread_count == 0 {
            return (TSFN_CLOSING, false);
        }
        st.thread_count -= 1;
        let should_signal = abort || st.thread_count == 0;
        if should_signal {
            st.closing = true;
        }
        (TSFN_OK, should_signal)
    }

    /// Drains all queued items and returns `(items, should_finalize)`.
    pub fn drain(&self) -> (Vec<*mut c_void>, bool) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let items: Vec<*mut c_void> = st.queue.drain(..).map(|p| p as *mut c_void).collect();
        let should_finalize = st.closing && st.queue.is_empty();
        (items, should_finalize)
    }
}

/// LIFO deduplicating registry for `napi_add_env_cleanup_hook` /
/// `napi_remove_env_cleanup_hook`.
pub struct CleanupHooks {
    hooks: Vec<(usize, usize)>,
}

impl CleanupHooks {
    pub fn new() -> Self {
        Self { hooks: Vec::new() }
    }

    /// Adds `(fun, arg)` if not already present. Returns `false` on duplicate.
    pub fn add(&mut self, fun: *mut c_void, arg: *mut c_void) -> bool {
        let pair = (fun as usize, arg as usize);
        if self.hooks.contains(&pair) {
            return false;
        }
        self.hooks.push(pair);
        true
    }

    /// Removes `(fun, arg)`. Returns `false` if not found.
    pub fn remove(&mut self, fun: *mut c_void, arg: *mut c_void) -> bool {
        let pair = (fun as usize, arg as usize);
        if let Some(pos) = self.hooks.iter().position(|&x| x == pair) {
            self.hooks.remove(pos);
            true
        } else {
            false
        }
    }

    /// Pops the most recently added `(fun, arg)` in LIFO order.
    pub fn pop_lifo(&mut self) -> Option<(*mut c_void, *mut c_void)> {
        self.hooks.pop().map(|(f, a)| (f as *mut c_void, a as *mut c_void))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tsfn_queue_bounds_and_lifecycle() {
        let q = TsfnQueue::new(2, 1);
        let p1 = 0x10usize as *mut c_void;
        let p2 = 0x20usize as *mut c_void;
        let p3 = 0x30usize as *mut c_void;

        assert_eq!(q.call(p1), TSFN_OK);
        assert_eq!(q.call(p2), TSFN_OK);
        assert_eq!(q.call(p3), TSFN_QUEUE_FULL);

        assert_eq!(q.acquire(), TSFN_OK);
        assert_eq!(q.release(false), (TSFN_OK, false));
        let (items, fin) = q.drain();
        assert_eq!(items, vec![p1, p2]);
        assert!(!fin);

        assert_eq!(q.release(false), (TSFN_OK, true));
        assert_eq!(q.call(p3), TSFN_CLOSING);
        assert_eq!(q.acquire(), TSFN_CLOSING);
        let (items2, fin2) = q.drain();
        assert!(items2.is_empty());
        assert!(fin2);
    }

    #[test]
    fn cleanup_hooks_dedup_remove_and_lifo() {
        let mut ch = CleanupHooks::new();
        let f1 = 0x100usize as *mut c_void;
        let f2 = 0x200usize as *mut c_void;
        let a1 = 0x1usize as *mut c_void;
        let a2 = 0x2usize as *mut c_void;

        assert!(ch.add(f1, a1));
        assert!(!ch.add(f1, a1));
        assert!(ch.add(f2, a2));
        assert!(ch.add(f1, a2));
        assert!(ch.remove(f2, a2));
        assert!(!ch.remove(f2, a2));

        assert_eq!(ch.pop_lifo(), Some((f1, a2)));
        assert_eq!(ch.pop_lifo(), Some((f1, a1)));
        assert_eq!(ch.pop_lifo(), None);
    }
}
