// Cork — JS-visible timers binding state machine (src/bindings/binding_timers.cpp)
// in safe, thread-local Rust:
//   - Monotonic timer/immediate ID allocation
//   - Turn-gated due-timer partitioning (Node's setImmediate-before-setTimeout(0)
//     invariant & gate-skipped one-shot re-arming)
//   - Deterministic (deadline_ms, id) creation-order sorting
//   - Re-entrancy-safe RefCell scopes (no borrow ever spans JS or libuv calls)
//   - In-callback clearTimeout / refresh() lifecycle handling

use core::cell::RefCell;
use core::ffi::c_void;
use std::collections::HashMap;

struct TimerMeta {
    id: i64,
    handle_ptr: *mut c_void,
    repeat: bool,
    active: bool,
    due: bool,
    refreshed_in_cb: bool,
    deadline_ms: u64,
    created_turn: u64,
}

struct TimerRegistry {
    timers: HashMap<i64, TimerMeta>,
    immediate_loop_ids: HashMap<i64, u64>,
    next_id: i64,
    drain_turn: u64,
    draining: bool,
}

impl TimerRegistry {
    fn new() -> Self {
        Self {
            timers: HashMap::new(),
            immediate_loop_ids: HashMap::new(),
            next_id: 1,
            drain_turn: 1,
            draining: false,
        }
    }
}

thread_local! {
    static REG: RefCell<TimerRegistry> = RefCell::new(TimerRegistry::new());
}

pub fn alloc_id() -> i64 {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let id = g.next_id;
        g.next_id += 1;
        id
    })
}

pub fn register_timer(id: i64, handle_ptr: *mut c_void, repeat: bool) {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let turn = g.drain_turn;
        g.timers.insert(
            id,
            TimerMeta {
                id,
                handle_ptr,
                repeat,
                active: true,
                due: false,
                refreshed_in_cb: false,
                deadline_ms: 0,
                created_turn: turn,
            },
        );
    });
}

pub fn set_deadline(id: i64, deadline_ms: u64) {
    REG.with(|r| {
        if let Some(t) = r.borrow_mut().timers.get_mut(&id) {
            t.deadline_ms = deadline_ms;
        }
    });
}

/// Called from UvTimerCb. Returns true if the timer is active and one-shot
/// (so C++ should call uv_timer_stop).
pub fn mark_due(id: i64) -> bool {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let Some(t) = g.timers.get_mut(&id) else {
            return false;
        };
        if !t.active {
            return false;
        }
        t.due = true;
        !t.repeat
    })
}

/// Removes timer from registry. Returns `(handle_ptr, was_active)`.
pub fn stop_timer(id: i64) -> (*mut c_void, bool) {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let Some(mut t) = g.timers.remove(&id) else {
            return (core::ptr::null_mut(), false);
        };
        let was_active = t.active;
        t.active = false;
        (t.handle_ptr, was_active)
    })
}

pub fn lookup_handle(id: i64) -> *mut c_void {
    REG.with(|r| {
        r.borrow()
            .timers
            .get(&id)
            .map(|t| t.handle_ptr)
            .unwrap_or(core::ptr::null_mut())
    })
}

/// Refreshes a timer with a new delay (clamped to >= 1ms).
/// Returns `(handle_ptr, timeout_ms, repeat_ms)` or null handle if missing.
pub fn refresh_timer(id: i64, now_ms: u64, delay_ms: u64) -> (*mut c_void, u64, u64) {
    let clamped = delay_ms.max(1);
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let turn = g.drain_turn;
        let Some(t) = g.timers.get_mut(&id) else {
            return (core::ptr::null_mut(), 0, 0);
        };
        t.due = false;
        t.active = true;
        t.refreshed_in_cb = true;
        t.created_turn = turn;
        t.deadline_ms = now_ms.saturating_add(clamped);
        let repeat_ms = if t.repeat { clamped } else { 0 };
        (t.handle_ptr, clamped, repeat_ms)
    })
}

pub fn active_count() -> usize {
    REG.with(|r| r.borrow().timers.values().filter(|t| t.active).count())
}

pub fn register_immediate(id: i64, loop_id: u64) {
    REG.with(|r| {
        r.borrow_mut().immediate_loop_ids.insert(id, loop_id);
    });
}

pub fn take_immediate(id: i64) -> Option<u64> {
    REG.with(|r| r.borrow_mut().immediate_loop_ids.remove(&id))
}

pub fn lookup_immediate(id: i64) -> Option<u64> {
    REG.with(|r| r.borrow().immediate_loop_ids.get(&id).copied())
}

pub struct DrainPlan {
    pub entered: bool,
    pub ready_ids: Vec<i64>,
    pub rearm_handles: Vec<(*mut c_void, u64)>,
}

/// Enters a DrainTimers pass, partitioning active & due timers into:
/// - `ready_ids`: sorted by `(deadline_ms, id)` for Node creation-order firing
/// - `rearm_handles`: gate-skipped one-shots to re-arm with remaining ms
pub fn begin_drain(iter_start_ms: u64, now_ms: u64) -> DrainPlan {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        if g.draining {
            return DrainPlan {
                entered: false,
                ready_ids: Vec::new(),
                rearm_handles: Vec::new(),
            };
        }
        g.draining = true;
        let cur_turn = g.drain_turn;
        let mut ready: Vec<(u64, i64)> = Vec::new();
        let mut rearm: Vec<(*mut c_void, u64)> = Vec::new();
        for t in g.timers.values_mut() {
            if !t.active || !t.due {
                continue;
            }
            let past_create_turn =
                iter_start_ms == u64::MAX || t.repeat || t.created_turn < cur_turn;
            if past_create_turn && t.deadline_ms <= iter_start_ms {
                ready.push((t.deadline_ms, t.id));
            } else if !t.repeat {
                let remaining = t.deadline_ms.saturating_sub(now_ms);
                t.due = false;
                rearm.push((t.handle_ptr, remaining));
            }
        }
        ready.sort_unstable();
        DrainPlan {
            entered: true,
            ready_ids: ready.into_iter().map(|(_, id)| id).collect(),
            rearm_handles: rearm,
        }
    })
}

/// Prepares a timer for callback execution. Returns its `handle_ptr` if still
/// present and active, clearing `due` and `refreshed_in_cb`.
pub fn prepare_fire(id: i64) -> *mut c_void {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let Some(t) = g.timers.get_mut(&id) else {
            return core::ptr::null_mut();
        };
        if !t.active {
            return core::ptr::null_mut();
        }
        t.due = false;
        t.refreshed_in_cb = false;
        t.handle_ptr
    })
}

/// Finalizes a timer after its callback ran. If it is still in the registry,
/// one-shot, active, and was NOT refreshed inside the callback, removes it and
/// returns its `handle_ptr` so C++ can close & delete it.
pub fn finish_fire(id: i64) -> *mut c_void {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        let should_close = match g.timers.get(&id) {
            Some(t) => !t.repeat && !t.refreshed_in_cb && t.active,
            None => false,
        };
        if should_close {
            let mut t = g.timers.remove(&id).unwrap();
            t.active = false;
            t.handle_ptr
        } else {
            core::ptr::null_mut()
        }
    })
}

pub fn end_drain(advance_turn: bool) {
    REG.with(|r| {
        let mut g = r.borrow_mut();
        g.draining = false;
        if advance_turn {
            g.drain_turn += 1;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_gating_creation_order_and_refresh() {
        let id1 = alloc_id();
        let id2 = alloc_id();
        register_timer(id1, 0x100usize as *mut c_void, false);
        set_deadline(id1, 10);
        register_timer(id2, 0x200usize as *mut c_void, false);
        set_deadline(id2, 10);
        assert_eq!(active_count(), 2);

        // Both fire in uv_run during creation turn (turn 1)
        assert!(mark_due(id1));
        assert!(mark_due(id2));

        // Drain on turn 1 with iter_start_ms=10: gated because created_turn == drain_turn
        let p1 = begin_drain(10, 10);
        assert!(p1.entered);
        assert!(p1.ready_ids.is_empty());
        assert_eq!(p1.rearm_handles.len(), 2);
        // Nested drain is rejected
        assert!(!begin_drain(10, 10).entered);
        end_drain(true); // advances to turn 2

        // Re-mark due on turn 2: now both are ready in creation order [id1, id2]
        assert!(mark_due(id1));
        assert!(mark_due(id2));
        let p2 = begin_drain(15, 15);
        assert!(p2.entered);
        assert_eq!(p2.ready_ids, vec![id1, id2]);
        assert!(p2.rearm_handles.is_empty());

        // Fire id1 normally -> finish_fire returns handle to close
        assert_eq!(prepare_fire(id1) as usize, 0x100);
        assert_eq!(finish_fire(id1) as usize, 0x100);

        // Fire id2 and refresh it inside callback -> finish_fire returns null (kept alive)
        assert_eq!(prepare_fire(id2) as usize, 0x200);
        let (h, timeout, rep) = refresh_timer(id2, 15, 0);
        assert_eq!((h as usize, timeout, rep), (0x200, 1, 0));
        assert!(finish_fire(id2).is_null());
        end_drain(true);

        // Clean up id2
        let (stopped_h, was_active) = stop_timer(id2);
        assert_eq!(stopped_h as usize, 0x200);
        assert!(was_active);
        assert_eq!(active_count(), 0);
    }
}
