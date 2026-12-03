// Cork — Networking & DNS event queues and ID allocators in safe Rust
// (backing src/bindings/binding_net.cpp, src/bindings/binding_udp.cpp,
// and src/bindings/binding_cares.cpp when CORK_ENABLE_RUST=ON):
//   - NetEventQueue (per-socket TCP/IPC event buffer + socket/write IDs)
//   - DnsQueue (thread-local dns.lookup/lookupService completion queue)
//   - UdpEventQueue (per-socket UDP event buffer + udp/send token IDs)
//   - CaresQueue (thread-local c-ares completion queue + DNS_ORDER_* sorting)

use core::cell::RefCell;
use core::ffi::c_void;

pub type DropPtrFn = extern "C" fn(ptr: *mut c_void);

// ---------------------------------------------------------------------------
// 1. Thread-local ID allocators & opaque DNS queue (binding_net.cpp / udp)
// ---------------------------------------------------------------------------

struct NetThreadState {
    next_socket_id: i32,
    next_write_token: i32,
    next_udp_id: i32,
    next_send_token: i32,
    dns_queue: Vec<*mut c_void>,
    cares_queue: Vec<CaresCompletion>,
}

impl NetThreadState {
    fn new() -> Self {
        Self {
            next_socket_id: 1,
            next_write_token: 1,
            next_udp_id: 1,
            next_send_token: 1,
            dns_queue: Vec::new(),
            cares_queue: Vec::new(),
        }
    }
}

thread_local! {
    static STATE: RefCell<NetThreadState> = RefCell::new(NetThreadState::new());
}

pub fn next_socket_id() -> i32 {
    STATE.with(|s| {
        let mut g = s.borrow_mut();
        let id = g.next_socket_id;
        g.next_socket_id = g.next_socket_id.wrapping_add(1);
        id
    })
}

pub fn next_write_token() -> i32 {
    STATE.with(|s| {
        let mut g = s.borrow_mut();
        let tok = g.next_write_token;
        g.next_write_token = g.next_write_token.wrapping_add(1);
        tok
    })
}

pub fn next_udp_id() -> i32 {
    STATE.with(|s| {
        let mut g = s.borrow_mut();
        let id = g.next_udp_id;
        g.next_udp_id = g.next_udp_id.wrapping_add(1);
        id
    })
}

pub fn next_send_token() -> i32 {
    STATE.with(|s| {
        let mut g = s.borrow_mut();
        let tok = g.next_send_token;
        g.next_send_token = g.next_send_token.wrapping_add(1);
        tok
    })
}

pub fn dns_queue_push(ev_ptr: *mut c_void) {
    STATE.with(|s| s.borrow_mut().dns_queue.push(ev_ptr));
}

pub fn dns_queue_drain() -> Vec<*mut c_void> {
    STATE.with(|s| core::mem::take(&mut s.borrow_mut().dns_queue))
}

// ---------------------------------------------------------------------------
// 2. Per-socket TCP/IPC NetEventQueue (binding_net.cpp)
// ---------------------------------------------------------------------------

pub struct NetEvent {
    pub event_type: i16,
    pub code: i32,
    pub extra: i32,
    pub data: Vec<u8>,
}

pub struct NetEventQueue {
    events: RefCell<Vec<NetEvent>>,
}

impl NetEventQueue {
    pub fn new() -> Self {
        Self {
            events: RefCell::new(Vec::new()),
        }
    }

    pub fn push(&self, event_type: i16, code: i32, extra: i32, data: &[u8]) {
        self.events.borrow_mut().push(NetEvent {
            event_type,
            code,
            extra,
            data: data.to_vec(),
        });
    }

    pub fn is_empty(&self) -> bool {
        self.events.borrow().is_empty()
    }

    pub fn drain(&self) -> Vec<NetEvent> {
        core::mem::take(&mut *self.events.borrow_mut())
    }
}

// ---------------------------------------------------------------------------
// 3. Per-socket UDP UdpEventQueue (binding_udp.cpp)
// ---------------------------------------------------------------------------

pub struct UdpEvent {
    pub event_type: i16,
    pub code: i32,
    pub extra: i32,
    pub bytes: i32,
    pub address: String,
    pub data: Vec<u8>,
    pub req_ptr: *mut c_void,
}

pub struct UdpEventQueue {
    events: RefCell<Vec<UdpEvent>>,
}

impl UdpEventQueue {
    pub fn new() -> Self {
        Self {
            events: RefCell::new(Vec::new()),
        }
    }

    pub fn push(
        &self,
        event_type: i16,
        code: i32,
        extra: i32,
        bytes: i32,
        address: String,
        data: &[u8],
        req_ptr: *mut c_void,
    ) {
        self.events.borrow_mut().push(UdpEvent {
            event_type,
            code,
            extra,
            bytes,
            address,
            data: data.to_vec(),
            req_ptr,
        });
    }

    pub fn is_empty(&self) -> bool {
        self.events.borrow().is_empty()
    }

    pub fn drain(&self) -> Vec<UdpEvent> {
        core::mem::take(&mut *self.events.borrow_mut())
    }

    pub fn drop_all(&self, drop_req: DropPtrFn) {
        let drained = core::mem::take(&mut *self.events.borrow_mut());
        for ev in drained {
            if !ev.req_ptr.is_null() {
                drop_req(ev.req_ptr);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 4. c-ares DNS completion queue & DNS_ORDER_* sorting (binding_cares.cpp)
// ---------------------------------------------------------------------------

pub struct CaresCompletion {
    pub req_ptr: *mut c_void,
    pub status: i32,
    pub addresses: Vec<String>,
    pub hostname: String,
    pub service: String,
}

/// Applies Node.js DNS_ORDER_* sorting:
///   0 = verbatim (unchanged)
///   1 = ipv4first (addresses without ':' before addresses with ':')
///   2 = ipv6first (addresses with ':' before addresses without ':')
pub fn sort_dns_addresses(addrs: &mut [String], order: i32) {
    match order {
        1 => addrs.sort_by_key(|a| u8::from(a.contains(':'))),
        2 => addrs.sort_by_key(|a| u8::from(!a.contains(':'))),
        _ => {}
    }
}

pub fn cares_push(
    req_ptr: *mut c_void,
    status: i32,
    order: i32,
    mut addresses: Vec<String>,
    hostname: String,
    service: String,
) {
    sort_dns_addresses(&mut addresses, order);
    STATE.with(|s| {
        s.borrow_mut().cares_queue.push(CaresCompletion {
            req_ptr,
            status,
            addresses,
            hostname,
            service,
        });
    });
}

pub fn cares_drain() -> Vec<CaresCompletion> {
    STATE.with(|s| core::mem::take(&mut s.borrow_mut().cares_queue))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn net_and_udp_event_queues_preserve_fifo() {
        let nq = NetEventQueue::new();
        assert!(nq.is_empty());
        nq.push(0, 0, 0, b"abc");
        nq.push(3, 0, 0, &[]);
        assert!(!nq.is_empty());
        let evs = nq.drain();
        assert!(nq.is_empty());
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].data, b"abc");
        assert_eq!(evs[1].event_type, 3);

        let uq = UdpEventQueue::new();
        uq.push(0, 8080, 4, 2, "127.0.0.1".to_string(), b"hi", core::ptr::null_mut());
        let uevs = uq.drain();
        assert_eq!(uevs.len(), 1);
        assert_eq!(uevs[0].address, "127.0.0.1");
        assert_eq!(uevs[0].data, b"hi");
    }

    #[test]
    fn cares_dns_order_stable_sorts_ipv4_and_ipv6() {
        let mut a1 = vec![
            "::1".to_string(),
            "127.0.0.1".to_string(),
            "fe80::1".to_string(),
            "10.0.0.1".to_string(),
        ];
        sort_dns_addresses(&mut a1, 1); // ipv4first
        assert_eq!(a1, vec!["127.0.0.1", "10.0.0.1", "::1", "fe80::1"]);

        let mut a2 = vec![
            "127.0.0.1".to_string(),
            "::1".to_string(),
            "10.0.0.1".to_string(),
            "fe80::1".to_string(),
        ];
        sort_dns_addresses(&mut a2, 2); // ipv6first
        assert_eq!(a2, vec!["::1", "fe80::1", "127.0.0.1", "10.0.0.1"]);
    }
}
