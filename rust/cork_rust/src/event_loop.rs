// Cork — Event loop core data structures and Node.js turn-model state machines
// in safe Rust (re-entrancy-safe via RefCell so borrows never span FFI callbacks):
//   - MicrotaskQueue (interleaved nextTick + Promise microtask draining)
//   - TimerWheel (min-heap with Node 2^31-1 -> 1ms clamping & tombstone cancel)
//   - ImmediateQueue (per-turn swap, clearImmediate tombstoning, checkpoint deferral)

use core::cell::RefCell;
use core::cmp::Reverse;
use core::ffi::c_void;
use std::collections::{BinaryHeap, HashMap, VecDeque};

pub type CbInvokeFn = extern "C" fn(cb: *mut c_void);
pub type CbDropFn = extern "C" fn(cb: *mut c_void);
pub type CbCloneFn = extern "C" fn(cb: *mut c_void) -> *mut c_void;
pub type TickCheckFn = extern "C" fn(ctx: *mut c_void) -> u8;
pub type DrainHookFn = extern "C" fn(ctx: *mut c_void);

// ---------------------------------------------------------------------------
// 1. MicrotaskQueue (replaces src/loop/microtask_checkpoint.cpp)
// ---------------------------------------------------------------------------

struct MicrotaskInner {
    next_tick: VecDeque<*mut c_void>,
    microtasks: VecDeque<*mut c_void>,
}

pub struct MicrotaskQueue {
    inner: RefCell<MicrotaskInner>,
}

impl MicrotaskQueue {
    pub fn new() -> Self {
        Self {
            inner: RefCell::new(MicrotaskInner {
                next_tick: VecDeque::new(),
                microtasks: VecDeque::new(),
            }),
        }
    }

    pub fn enqueue_next_tick(&self, cb: *mut c_void) {
        self.inner.borrow_mut().next_tick.push_back(cb);
    }

    pub fn enqueue_microtask(&self, cb: *mut c_void) {
        self.inner.borrow_mut().microtasks.push_back(cb);
    }

    pub fn next_tick_size(&self) -> usize {
        self.inner.borrow().next_tick.len()
    }

    pub fn microtask_size(&self) -> usize {
        self.inner.borrow().microtasks.len()
    }

    pub fn drop_all(&self, drop_cb: CbDropFn) {
        loop {
            let cb = self.inner.borrow_mut().next_tick.pop_front();
            match cb {
                Some(p) if !p.is_null() => drop_cb(p),
                Some(_) => {}
                None => break,
            }
        }
        loop {
            let cb = self.inner.borrow_mut().microtasks.pop_front();
            match cb {
                Some(p) if !p.is_null() => drop_cb(p),
                Some(_) => {}
                None => break,
            }
        }
    }

    fn drain_ticks(
        &self,
        tick_cb: Option<TickCheckFn>,
        tick_ctx: *mut c_void,
        invoke_cb: CbInvokeFn,
        ran_any: &mut bool,
    ) {
        if let Some(tcb) = tick_cb {
            for _ in 0..10_000 {
                if tcb(tick_ctx) == 0 {
                    break;
                }
                *ran_any = true;
            }
        }
        loop {
            let next = self.inner.borrow_mut().next_tick.pop_front();
            let Some(cb) = next else { break };
            if !cb.is_null() {
                invoke_cb(cb);
            }
            *ran_any = true;
        }
    }

    pub fn drain(
        &self,
        tick_cb: Option<TickCheckFn>,
        tick_ctx: *mut c_void,
        drain_hook: Option<DrainHookFn>,
        drain_ctx: *mut c_void,
        invoke_cb: CbInvokeFn,
    ) -> bool {
        let mut ran_any = false;
        loop {
            self.drain_ticks(tick_cb, tick_ctx, invoke_cb, &mut ran_any);
            if let Some(hook) = drain_hook {
                hook(drain_ctx);
                ran_any = true;
                self.drain_ticks(tick_cb, tick_ctx, invoke_cb, &mut ran_any);
                break;
            }
            loop {
                let next = self.inner.borrow_mut().microtasks.pop_front();
                let Some(cb) = next else { break };
                if !cb.is_null() {
                    invoke_cb(cb);
                }
                ran_any = true;
                self.drain_ticks(tick_cb, tick_ctx, invoke_cb, &mut ran_any);
            }
            let done = {
                let g = self.inner.borrow();
                g.next_tick.is_empty() && g.microtasks.is_empty()
            };
            if done {
                break;
            }
        }
        ran_any
    }

    pub fn drain_host_only(&self, invoke_cb: CbInvokeFn) {
        loop {
            loop {
                let next = self.inner.borrow_mut().next_tick.pop_front();
                let Some(cb) = next else { break };
                if !cb.is_null() {
                    invoke_cb(cb);
                }
            }
            loop {
                loop {
                    let next = self.inner.borrow_mut().next_tick.pop_front();
                    let Some(cb) = next else { break };
                    if !cb.is_null() {
                        invoke_cb(cb);
                    }
                }
                let next = self.inner.borrow_mut().microtasks.pop_front();
                let Some(cb) = next else { break };
                if !cb.is_null() {
                    invoke_cb(cb);
                }
            }
            if self.inner.borrow().next_tick.is_empty() {
                break;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2. TimerWheel (replaces src/loop/timers.cpp heap/map logic)
// ---------------------------------------------------------------------------

const MAX_TIMEOUT_MS: u64 = 0x7fff_ffff; // 2^31 - 1

pub fn clamp_delay_ms(delay: u64) -> u64 {
    if delay > MAX_TIMEOUT_MS { 1 } else { delay }
}

struct TimerRecord {
    id: u64,
    deadline_ms: u64,
    interval_ms: u64,
    interval: bool,
    cb: *mut c_void,
    order: u64,
}

struct TimerWheelInner {
    next_id: u64,
    next_order: u64,
    timers: HashMap<u64, TimerRecord>,
    heap: BinaryHeap<Reverse<(u64, u64, u64)>>,
}

pub struct TimerWheel {
    inner: RefCell<TimerWheelInner>,
}

impl TimerWheel {
    pub fn new() -> Self {
        Self {
            inner: RefCell::new(TimerWheelInner {
                next_id: 1,
                next_order: 0,
                timers: HashMap::new(),
                heap: BinaryHeap::new(),
            }),
        }
    }

    pub fn schedule(
        &self,
        now_ms: u64,
        delay_ms: u64,
        interval: bool,
        cb: *mut c_void,
    ) -> (u64, u64) {
        let mut g = self.inner.borrow_mut();
        let clamped = clamp_delay_ms(delay_ms);
        let deadline = now_ms.saturating_add(clamped);
        let id = g.next_id;
        g.next_id += 1;
        let order = g.next_order;
        g.next_order += 1;
        let rec = TimerRecord {
            id,
            deadline_ms: deadline,
            interval_ms: if interval { clamped } else { 0 },
            interval,
            cb,
            order,
        };
        g.timers.insert(id, rec);
        g.heap.push(Reverse((deadline, order, id)));
        (id, clamped)
    }

    pub fn clear(&self, id: u64, drop_cb: CbDropFn) -> bool {
        let removed = self.inner.borrow_mut().timers.remove(&id);
        if let Some(rec) = removed {
            if !rec.cb.is_null() {
                drop_cb(rec.cb);
            }
            true
        } else {
            false
        }
    }

    pub fn clear_all(&self, drop_cb: CbDropFn) {
        let to_drop: Vec<*mut c_void> = {
            let mut g = self.inner.borrow_mut();
            g.heap.clear();
            g.timers.drain().map(|(_, r)| r.cb).collect()
        };
        for cb in to_drop {
            if !cb.is_null() {
                drop_cb(cb);
            }
        }
    }

    pub fn size(&self) -> usize {
        self.inner.borrow().timers.len()
    }

    pub fn next_deadline_ms(&self) -> u64 {
        self.inner
            .borrow()
            .heap
            .peek()
            .map(|r| r.0 .0)
            .unwrap_or(0)
    }

    pub fn fire_due(
        &self,
        now_ms: u64,
        invoke_cb: CbInvokeFn,
        clone_cb: CbCloneFn,
    ) -> Option<u64> {
        loop {
            let cb_to_run: Option<*mut c_void> = {
                let mut g = self.inner.borrow_mut();
                let mut found = None;
                while let Some(&Reverse((deadline, _order, id))) = g.heap.peek() {
                    if deadline > now_ms {
                        break;
                    }
                    g.heap.pop();
                    let Some(mut entry) = g.timers.remove(&id) else {
                        continue; // cancelled tombstone
                    };
                    let cb = entry.cb;
                    if entry.interval && entry.interval_ms > 0 {
                        let cloned = if !cb.is_null() {
                            clone_cb(cb)
                        } else {
                            core::ptr::null_mut()
                        };
                        let next_deadline = now_ms.saturating_add(entry.interval_ms);
                        entry.deadline_ms = next_deadline;
                        entry.cb = cloned;
                        let ord = entry.order;
                        g.timers.insert(entry.id, entry);
                        g.heap.push(Reverse((next_deadline, ord, id)));
                    }
                    found = Some(cb);
                    break;
                }
                found
            };
            match cb_to_run {
                Some(cb) => {
                    if !cb.is_null() {
                        invoke_cb(cb);
                    }
                }
                None => break,
            }
        }
        self.inner
            .borrow()
            .heap
            .peek()
            .map(|&Reverse((next, _, _))| next.saturating_sub(now_ms))
    }
}

// ---------------------------------------------------------------------------
// 3. ImmediateQueue (replaces src/loop/event_loop.cpp immediate turn logic)
// ---------------------------------------------------------------------------

struct ImmediateEntry {
    id: u64,
    cb: *mut c_void,
    refed: bool,
}

struct ImmediateInner {
    immediates: Vec<ImmediateEntry>,
    current_turn: Vec<ImmediateEntry>,
    next_id: u64,
    defer_checkpoint_once: bool,
}

pub struct ImmediateQueue {
    inner: RefCell<ImmediateInner>,
}

impl ImmediateQueue {
    pub fn new() -> Self {
        Self {
            inner: RefCell::new(ImmediateInner {
                immediates: Vec::new(),
                current_turn: Vec::new(),
                next_id: 1,
                defer_checkpoint_once: false,
            }),
        }
    }

    pub fn enqueue(&self, cb: *mut c_void) -> u64 {
        let mut g = self.inner.borrow_mut();
        let id = g.next_id;
        g.next_id += 1;
        g.immediates.push(ImmediateEntry { id, cb, refed: true });
        id
    }

    pub fn clear(&self, id: u64, drop_cb: CbDropFn) {
        let to_drop: Vec<*mut c_void> = {
            let mut g = self.inner.borrow_mut();
            let mut dropped = Vec::new();
            let mut i = 0;
            while i < g.immediates.len() {
                if g.immediates[i].id == id {
                    let removed = g.immediates.remove(i);
                    if !removed.cb.is_null() {
                        dropped.push(removed.cb);
                    }
                } else {
                    i += 1;
                }
            }
            for entry in &mut g.current_turn {
                if entry.id == id && !entry.cb.is_null() {
                    dropped.push(core::mem::replace(&mut entry.cb, core::ptr::null_mut()));
                }
            }
            dropped
        };
        for cb in to_drop {
            drop_cb(cb);
        }
    }

    pub fn size(&self) -> usize {
        self.inner.borrow().immediates.len()
    }

    pub fn refed_size(&self) -> usize {
        self.inner
            .borrow()
            .immediates
            .iter()
            .filter(|e| e.refed && !e.cb.is_null())
            .count()
    }

    pub fn set_ref(&self, id: u64, refed: bool) {
        let mut g = self.inner.borrow_mut();
        for entry in &mut g.immediates {
            if entry.id == id {
                entry.refed = refed;
                return;
            }
        }
    }

    pub fn defer_checkpoint_once(&self) {
        self.inner.borrow_mut().defer_checkpoint_once = true;
    }

    pub fn drop_all(&self, drop_cb: CbDropFn) {
        let to_drop: Vec<*mut c_void> = {
            let mut g = self.inner.borrow_mut();
            let mut dropped = Vec::new();
            for e in g.immediates.drain(..) {
                if !e.cb.is_null() {
                    dropped.push(e.cb);
                }
            }
            for e in g.current_turn.drain(..) {
                if !e.cb.is_null() {
                    dropped.push(e.cb);
                }
            }
            dropped
        };
        for cb in to_drop {
            drop_cb(cb);
        }
    }

    pub fn drain_turn(
        &self,
        invoke_cb: CbInvokeFn,
        checkpoint_cb: DrainHookFn,
        checkpoint_ctx: *mut c_void,
    ) {
        let turn_len = {
            let mut g = self.inner.borrow_mut();
            if g.immediates.is_empty() {
                return;
            }
            g.current_turn.clear();
            let mut tmp = Vec::new();
            core::mem::swap(&mut tmp, &mut g.immediates);
            g.current_turn = tmp;
            g.defer_checkpoint_once = false;
            g.current_turn.len()
        };
        let mut deferred = false;
        for idx in 0..turn_len {
            let cb = {
                let mut g = self.inner.borrow_mut();
                if idx >= g.current_turn.len() {
                    break;
                }
                core::mem::replace(&mut g.current_turn[idx].cb, core::ptr::null_mut())
            };
            if cb.is_null() {
                continue;
            }
            invoke_cb(cb);
            let did_defer = {
                let mut g = self.inner.borrow_mut();
                if g.defer_checkpoint_once {
                    g.defer_checkpoint_once = false;
                    true
                } else {
                    false
                }
            };
            if did_defer {
                deferred = true;
            } else if !deferred {
                checkpoint_cb(checkpoint_ctx);
            }
        }
        self.inner.borrow_mut().current_turn.clear();
        if deferred {
            checkpoint_cb(checkpoint_ctx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        static LOG: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    }

    extern "C" fn test_invoke(cb: *mut c_void) {
        let v = cb as usize as u32;
        LOG.with(|l| l.borrow_mut().push(v));
    }

    extern "C" fn test_drop(_cb: *mut c_void) {}

    extern "C" fn test_clone(cb: *mut c_void) -> *mut c_void {
        cb
    }

    #[test]
    fn timer_wheel_clamps_and_orders_fifo() {
        assert_eq!(clamp_delay_ms(0), 0);
        assert_eq!(clamp_delay_ms(50), 50);
        assert_eq!(clamp_delay_ms(0x8000_0000), 1);

        LOG.with(|l| l.borrow_mut().clear());
        let tw = TimerWheel::new();
        let id1 = tw.schedule(100, 10, false, 1usize as *mut c_void).0;
        let id2 = tw.schedule(100, 10, false, 2usize as *mut c_void).0;
        let id3 = tw.schedule(100, 5, false, 3usize as *mut c_void).0;
        assert!(tw.clear(id1, test_drop));
        assert_eq!(tw.size(), 2);
        let next = tw.fire_due(110, test_invoke, test_clone);
        assert_eq!(next, None);
        LOG.with(|l| assert_eq!(*l.borrow(), vec![3, 2]));
        assert!(!tw.clear(id2, test_drop));
        assert!(!tw.clear(id3, test_drop));
    }

    #[test]
    fn microtask_interleaves_next_tick_and_microtasks() {
        LOG.with(|l| l.borrow_mut().clear());
        let mq = MicrotaskQueue::new();
        mq.enqueue_microtask(20usize as *mut c_void);
        mq.enqueue_next_tick(10usize as *mut c_void);
        mq.enqueue_next_tick(11usize as *mut c_void);
        mq.drain_host_only(test_invoke);
        LOG.with(|l| assert_eq!(*l.borrow(), vec![10, 11, 20]));
    }
}
