//! Filesystem open-flag parsing, thread-safe async request tracker/completion
//! queue, stat timestamp helpers, watchFile stat-change detection, and
//! directory handle/dirent cursor registry for Cork.
//!
//! 100% `std` (zero external crates), x32 ABI safe (fixed-width integers only).

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};

// Portable open-flag bitmask returned by `parse_open_flags` and translated to
// platform `UV_FS_O_*` constants in C++.
pub const FS_O_RDONLY: u32 = 1 << 0;
pub const FS_O_WRONLY: u32 = 1 << 1;
pub const FS_O_RDWR: u32 = 1 << 2;
pub const FS_O_CREAT: u32 = 1 << 3;
pub const FS_O_TRUNC: u32 = 1 << 4;
pub const FS_O_EXCL: u32 = 1 << 5;
pub const FS_O_APPEND: u32 = 1 << 6;
pub const FS_O_SYNC: u32 = 1 << 7;

/// Parses a Node.js `fs.open` flag string into a portable bitmask.
pub fn parse_open_flags(flag: &str) -> u32 {
    match flag {
        "r" => FS_O_RDONLY,
        "rs" | "sr" => FS_O_RDONLY | FS_O_SYNC,
        "r+" => FS_O_RDWR,
        "rs+" | "sr+" => FS_O_RDWR | FS_O_SYNC,
        "w" => FS_O_TRUNC | FS_O_CREAT | FS_O_WRONLY,
        "wx" | "xw" => FS_O_TRUNC | FS_O_CREAT | FS_O_WRONLY | FS_O_EXCL,
        "w+" => FS_O_TRUNC | FS_O_CREAT | FS_O_RDWR,
        "wx+" | "xw+" => FS_O_TRUNC | FS_O_CREAT | FS_O_RDWR | FS_O_EXCL,
        "a" => FS_O_APPEND | FS_O_CREAT | FS_O_WRONLY,
        "ax" | "xa" => FS_O_APPEND | FS_O_CREAT | FS_O_WRONLY | FS_O_EXCL,
        "as" | "sa" => FS_O_APPEND | FS_O_CREAT | FS_O_WRONLY | FS_O_SYNC,
        "a+" => FS_O_APPEND | FS_O_CREAT | FS_O_RDWR,
        "ax+" | "xa+" => FS_O_APPEND | FS_O_CREAT | FS_O_RDWR | FS_O_EXCL,
        "as+" | "sa+" => FS_O_APPEND | FS_O_CREAT | FS_O_RDWR | FS_O_SYNC,
        _ => FS_O_RDONLY,
    }
}

/// Converts floating-point seconds to normalized `(tv_sec, tv_nsec)` with
/// `0 <= tv_nsec < 1_000_000_000`.
pub fn seconds_to_timespec(sec: f64) -> (i64, i64) {
    let ipart = sec.trunc();
    let fpart = sec - ipart;
    let mut s = ipart as i64;
    let mut ns = (fpart * 1e9).round() as i64;
    if ns < 0 {
        s -= 1;
        ns += 1_000_000_000;
    }
    if ns >= 1_000_000_000 {
        s += 1;
        ns -= 1_000_000_000;
    }
    (s, ns)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StatTimes {
    pub atime_ms: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub birthtime_ms: f64,
    pub atime_ns: i64,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
    pub birthtime_ns: i64,
}

/// Reconciles `uv_stat_t` and optional POSIX `struct stat` timestamps into
/// Node.js `*Ms` and `*Ns` fields.
#[allow(clippy::too_many_arguments)]
pub fn compute_stat_times(
    uv_atime_s: i64,
    uv_atime_ns: i64,
    uv_mtime_s: i64,
    uv_mtime_ns: i64,
    uv_ctime_s: i64,
    uv_ctime_ns: i64,
    uv_btime_s: i64,
    uv_btime_ns: i64,
    has_posix: bool,
    posix_atime_s: i64,
    posix_atime_ns: i64,
    posix_mtime_s: i64,
    posix_mtime_ns: i64,
    posix_ctime_s: i64,
    posix_ctime_ns: i64,
) -> StatTimes {
    let (atime_s, atime_n) = if has_posix {
        (posix_atime_s, posix_atime_ns)
    } else {
        (uv_atime_s, uv_atime_ns)
    };
    let (mtime_s, mtime_n) = if has_posix {
        (posix_mtime_s, posix_mtime_ns)
    } else {
        (uv_mtime_s, uv_mtime_ns)
    };
    let (ctime_s, ctime_n) = if has_posix {
        (posix_ctime_s, posix_ctime_ns)
    } else {
        (uv_ctime_s, uv_ctime_ns)
    };
    let birth_is_ctime = has_posix && uv_btime_s == uv_ctime_s && uv_btime_ns == uv_ctime_ns;
    let (btime_s, btime_n) = if birth_is_ctime {
        (ctime_s, ctime_n)
    } else {
        (uv_btime_s, uv_btime_ns)
    };
    StatTimes {
        atime_ms: (atime_s as f64) * 1e3 + (atime_n as f64) / 1e6,
        mtime_ms: (mtime_s as f64) * 1e3 + (mtime_n as f64) / 1e6,
        ctime_ms: (ctime_s as f64) * 1e3 + (ctime_n as f64) / 1e6,
        birthtime_ms: (btime_s as f64) * 1e3 + (btime_n as f64) / 1e6,
        atime_ns: atime_s.wrapping_mul(1_000_000_000).wrapping_add(atime_n),
        mtime_ns: mtime_s.wrapping_mul(1_000_000_000).wrapping_add(mtime_n),
        ctime_ns: ctime_s.wrapping_mul(1_000_000_000).wrapping_add(ctime_n),
        birthtime_ns: btime_s.wrapping_mul(1_000_000_000).wrapping_add(btime_n),
    }
}

/// Returns `true` when `fs.watchFile` should emit a change event for a stat'd
/// existing file.
#[allow(clippy::too_many_arguments)]
pub fn watch_stat_changed(
    has_prev: bool,
    prev_existed: bool,
    prev_mtime_s: i64,
    prev_mtime_ns: i64,
    prev_size: u64,
    prev_ino: u64,
    curr_mtime_s: i64,
    curr_mtime_ns: i64,
    curr_size: u64,
    curr_ino: u64,
) -> bool {
    !has_prev
        || !prev_existed
        || curr_mtime_s != prev_mtime_s
        || curr_mtime_ns != prev_mtime_ns
        || curr_size != prev_size
        || curr_ino != prev_ino
}

// ---------------------------------------------------------------------------
// Thread-safe async request tracker and completion queue
// ---------------------------------------------------------------------------

struct FsQueueState {
    /// Maps `uv_fs_t*` (as usize) -> owning `FsRequest*` (as usize).
    in_flight: HashMap<usize, usize>,
    /// FIFO queue of completed `FsRequest*` (as usize) awaiting `DrainFs`.
    completed: Vec<usize>,
}

impl FsQueueState {
    fn new() -> Self {
        Self {
            in_flight: HashMap::new(),
            completed: Vec::new(),
        }
    }
}

fn global_fs_queue() -> &'static Mutex<FsQueueState> {
    static QUEUE: OnceLock<Mutex<FsQueueState>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(FsQueueState::new()))
}

pub fn req_track(uv_req_key: *mut c_void, fs_req_ptr: *mut c_void) {
    let mut state = global_fs_queue().lock().unwrap_or_else(|e| e.into_inner());
    state.in_flight.insert(uv_req_key as usize, fs_req_ptr as usize);
}

pub fn req_take(uv_req_key: *mut c_void) -> *mut c_void {
    let mut state = global_fs_queue().lock().unwrap_or_else(|e| e.into_inner());
    state
        .in_flight
        .remove(&(uv_req_key as usize))
        .map(|p| p as *mut c_void)
        .unwrap_or(core::ptr::null_mut())
}

pub fn completed_push(fs_req_ptr: *mut c_void) {
    let mut state = global_fs_queue().lock().unwrap_or_else(|e| e.into_inner());
    state.completed.push(fs_req_ptr as usize);
}

pub fn completed_drain() -> Vec<*mut c_void> {
    let mut state = global_fs_queue().lock().unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut state.completed)
        .into_iter()
        .map(|p| p as *mut c_void)
        .collect()
}

// ---------------------------------------------------------------------------
// Main-thread Dir handle registry & Dirent cursor
// ---------------------------------------------------------------------------

struct DirHandle {
    path: String,
    encoding: String,
    entries: Vec<(String, i32)>,
    index: usize,
}

pub struct DirReadEntry {
    pub name: String,
    pub parent_path: String,
    pub encoding: String,
    pub entry_type: i32,
}

struct DirRegistry {
    next_id: i32,
    dirs: HashMap<i32, DirHandle>,
}

impl DirRegistry {
    fn new() -> Self {
        Self {
            next_id: 1,
            dirs: HashMap::new(),
        }
    }
}

thread_local! {
    static DIR_REG: RefCell<DirRegistry> = RefCell::new(DirRegistry::new());
}

pub fn dir_open(path: String, encoding: String) -> i32 {
    DIR_REG.with(|reg| {
        let mut reg = reg.borrow_mut();
        let id = reg.next_id;
        reg.next_id = reg.next_id.wrapping_add(1);
        if reg.next_id <= 0 {
            reg.next_id = 1;
        }
        reg.dirs.insert(
            id,
            DirHandle {
                path,
                encoding,
                entries: Vec::new(),
                index: 0,
            },
        );
        id
    })
}

pub fn dir_push_entry(id: i32, name: String, entry_type: i32) {
    DIR_REG.with(|reg| {
        if let Some(dir) = reg.borrow_mut().dirs.get_mut(&id) {
            dir.entries.push((name, entry_type));
        }
    });
}

/// Returns:
/// - `Ok(Some(entry))` when the next entry is read
/// - `Ok(None)` on EOF
/// - `Err(())` when `id` is closed / unknown
pub fn dir_read_next(id: i32) -> Result<Option<DirReadEntry>, ()> {
    DIR_REG.with(|reg| {
        let mut reg = reg.borrow_mut();
        let dir = reg.dirs.get_mut(&id).ok_or(())?;
        if dir.index >= dir.entries.len() {
            return Ok(None);
        }
        let (ref name, entry_type) = dir.entries[dir.index];
        dir.index += 1;
        Ok(Some(DirReadEntry {
            name: name.clone(),
            parent_path: dir.path.clone(),
            encoding: dir.encoding.clone(),
            entry_type,
        }))
    })
}

/// Returns `true` if the directory existed and was closed, `false` otherwise.
pub fn dir_close(id: i32) -> bool {
    DIR_REG.with(|reg| reg.borrow_mut().dirs.remove(&id).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_flags_and_timespec() {
        assert_eq!(parse_open_flags("r"), FS_O_RDONLY);
        assert_eq!(parse_open_flags("rs"), FS_O_RDONLY | FS_O_SYNC);
        assert_eq!(parse_open_flags("wx+"), FS_O_TRUNC | FS_O_CREAT | FS_O_RDWR | FS_O_EXCL);
        assert_eq!(parse_open_flags("as+"), FS_O_APPEND | FS_O_CREAT | FS_O_RDWR | FS_O_SYNC);
        assert_eq!(parse_open_flags("unknown"), FS_O_RDONLY);

        assert_eq!(seconds_to_timespec(10.5), (10, 500_000_000));
        assert_eq!(seconds_to_timespec(-0.25), (-1, 750_000_000));
        assert_eq!(seconds_to_timespec(0.0), (0, 0));
    }

    #[test]
    fn stat_times_and_watch_diff() {
        let st = compute_stat_times(
            100, 500_000_000,
            200, 0,
            300, 123_000_000,
            300, 123_000_000, // matches uv_ctime -> birth_is_ctime
            true,
            101, 0,
            201, 250_000_000,
            301, 456_000_000,
        );
        assert_eq!(st.atime_ns, 101_000_000_000);
        assert_eq!(st.mtime_ns, 201_250_000_000);
        assert_eq!(st.ctime_ns, 301_456_000_000);
        assert_eq!(st.birthtime_ns, 301_456_000_000);
        assert!((st.mtime_ms - 201_250.0).abs() < 1e-6);

        assert!(watch_stat_changed(false, false, 0, 0, 0, 0, 1, 0, 10, 5));
        assert!(!watch_stat_changed(true, true, 1, 2, 10, 5, 1, 2, 10, 5));
        assert!(watch_stat_changed(true, true, 1, 2, 10, 5, 1, 3, 10, 5));
        assert!(watch_stat_changed(true, true, 1, 2, 10, 5, 1, 2, 11, 5));
    }

    #[test]
    fn async_request_queue_and_dir_cursor() {
        let k1 = 0x100usize as *mut c_void;
        let v1 = 0x200usize as *mut c_void;
        req_track(k1, v1);
        assert_eq!(req_take(k1), v1);
        assert!(req_take(k1).is_null());
        completed_push(v1);
        assert_eq!(completed_drain(), vec![v1]);
        assert!(completed_drain().is_empty());

        let id = dir_open("/tmp/test".to_string(), "utf8".to_string());
        dir_push_entry(id, "a.txt".to_string(), 1);
        dir_push_entry(id, "sub".to_string(), 2);
        let e1 = dir_read_next(id).unwrap().unwrap();
        assert_eq!(e1.name, "a.txt");
        assert_eq!(e1.entry_type, 1);
        let e2 = dir_read_next(id).unwrap().unwrap();
        assert_eq!(e2.name, "sub");
        assert_eq!(e2.entry_type, 2);
        assert!(dir_read_next(id).unwrap().is_none());
        assert!(dir_close(id));
        assert!(!dir_close(id));
        assert!(dir_read_next(id).is_err());
    }
}
