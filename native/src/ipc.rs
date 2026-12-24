//! Everything SDK v1 Unicode 查询。只发送 COPYDATAQUERYW，不调用命令行接口。
//! https://www.voidtools.com/support/everything/sdk/ipc_c_example/
use serde::Deserialize;
use std::{
    cell::RefCell,
    io,
    mem::zeroed,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{DataExchange::COPYDATASTRUCT, LibraryLoader::GetModuleHandleW},
    UI::WindowsAndMessaging::*,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    #[serde(default)]
    pub offset: u32,
    pub text: String,
    pub instance: String,
    pub max_bytes: usize,
    pub timeout_ms: u32,
}

struct Reply {
    tag: usize,
    max: usize,
    bytes: Option<Vec<u8>>,
}

thread_local! {
    static REPLY: RefCell<Option<Reply>> = const { RefCell::new(None) };
}

unsafe extern "system" fn receive(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg != WM_COPYDATA || l == 0 {
        return unsafe { DefWindowProcW(hwnd, msg, w, l) };
    }
    // SAFETY: Windows 为同步 WM_COPYDATA 提供只在回调期间有效的结构与缓冲区。
    let data = unsafe { &*(l as *const COPYDATASTRUCT) };
    REPLY.with(|slot| {
        let mut state = slot.borrow_mut();
        let Some(r) = state.as_mut() else { return 0 };
        if r.tag != data.dwData || r.bytes.is_some() {
            return 0;
        }
        let len = data.cbData as usize;
        r.bytes = Some(if data.lpData.is_null() || len < 28 || len > r.max {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(data.lpData.cast::<u8>(), len) }.to_vec()
        });
        1
    })
}

struct Window(HWND);
impl Drop for Window {
    fn drop(&mut self) {
        REPLY.set(None);
        unsafe {
            DestroyWindow(self.0);
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub fn search(q: Query, limit: u32) -> io::Result<Vec<u8>> {
    if q.text.contains('\0')
        || q.instance.contains('\0')
        || q.instance.len() > 256
        || limit > 20_000
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut class = String::from("EVERYTHING_TASKBAR_NOTIFICATION");
    if !q.instance.is_empty() {
        class.push_str(&format!("_({})", q.instance));
    }
    let timeout = q.timeout_ms.clamp(1, 120_000);
    let end = Instant::now() + Duration::from_millis(timeout.into());
    // SAFETY: 窗口属于当前线程。所有传入的 UTF-16 字符串及请求缓冲区在同步调用期间保持有效。
    unsafe {
        let server = FindWindowW(wide(&class).as_ptr(), null());
        if server.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Everything IPC instance unavailable",
            ));
        }
        let module = GetModuleHandleW(null());
        let name = wide("OpenCodeEverythingGlobReply");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(receive),
            hInstance: module,
            lpszClassName: name.as_ptr(),
            ..zeroed()
        };
        if RegisterClassW(&wc) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS {
            return Err(io::Error::last_os_error());
        }
        let hwnd = CreateWindowExW(
            0,
            name.as_ptr(),
            null(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            null_mut(),
            module,
            null(),
        );
        if hwnd.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _window = Window(hwnd);
        let handle = hwnd as u32;
        let tag = handle | 0x40000000;
        REPLY.set(Some(Reply {
            tag: tag as usize,
            max: q.max_bytes.min(64 * 1024 * 1024),
            bytes: None,
        }));
        let mut request = Vec::<u8>::new();
        for field in [handle, tag, 0, q.offset, limit] {
            request.extend(field.to_le_bytes());
        }
        for unit in wide(&q.text) {
            request.extend(unit.to_le_bytes());
        }
        let data = COPYDATASTRUCT {
            dwData: 2,
            cbData: request.len() as u32,
            lpData: request.as_mut_ptr().cast(),
        };
        let mut accepted = 0usize;
        if SendMessageTimeoutW(
            server,
            WM_COPYDATA,
            hwnd as usize,
            (&data as *const _) as isize,
            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
            timeout,
            &mut accepted,
        ) == 0
            || accepted == 0
        {
            return Err(io::Error::other("Everything rejected IPC query"));
        }
        loop {
            let mut msg = zeroed();
            if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                DispatchMessageW(&msg);
            }
            if let Some(bytes) = REPLY.with(|slot| slot.borrow_mut().as_mut()?.bytes.take()) {
                return if bytes.is_empty() {
                    Err(io::Error::other(
                        "Everything IPC reply invalid or too large",
                    ))
                } else {
                    Ok(bytes)
                };
            }
            let left = end.saturating_duration_since(Instant::now()).as_millis() as u32;
            if left == 0 {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if MsgWaitForMultipleObjectsEx(0, null(), left, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
                == WAIT_FAILED
            {
                return Err(io::Error::last_os_error());
            }
        }
    }
}

fn field(b: &[u8], i: usize) -> io::Result<usize> {
    let bytes = b.get(i..i + 4).ok_or(io::ErrorKind::InvalidData)?;
    Ok(u32::from_le_bytes(bytes.try_into().unwrap()) as usize)
}

fn string(b: &[u8], offset: usize, start: usize) -> io::Result<String> {
    if offset < start || offset % 2 != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut units = Vec::new();
    for pair in b
        .get(offset..)
        .ok_or(io::ErrorKind::InvalidData)?
        .chunks_exact(2)
        .take(32768)
    {
        let ch = u16::from_le_bytes([pair[0], pair[1]]);
        if ch == 0 {
            return String::from_utf16(&units).map_err(|_| io::ErrorKind::InvalidData.into());
        }
        units.push(ch);
    }
    Err(io::ErrorKind::InvalidData.into())
}

pub fn visit(
    b: &[u8],
    limit: usize,
    offset: usize,
    mut consume: impl FnMut(&str, &str, bool) -> io::Result<()>,
) -> io::Result<bool> {
    let total = field(b, 8)?;
    let count = field(b, 20)?;
    if count > limit
        || count > total.saturating_sub(offset)
        || field(b, 24)? != offset
        || (count == 0 && offset < total)
        || count > b.len().saturating_sub(28) / 12
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let start = 28 + count * 12;
    for i in (28..start).step_by(12) {
        let flags = field(b, i)?;
        if flags & 2 != 0 {
            continue;
        }
        let name = string(b, field(b, i + 4)?, start)?;
        let path = string(b, field(b, i + 8)?, start)?;
        if name.is_empty() || name.contains(['/', '\\', ':']) || name == "." || name == ".." {
            continue;
        }
        consume(&path, &name, flags & 1 != 0)?;
    }
    Ok(total.saturating_sub(offset) > count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_offsets_and_decodes_unicode() {
        let mut b = Vec::new();
        for n in [0u32, 2, 2, 0, 1, 1, 0, 0, 40, 44] {
            b.extend(n.to_le_bytes());
        }
        for c in wide("文").into_iter().chain(wide("C:\\src")) {
            b.extend(c.to_le_bytes());
        }
        let mut seen = false;
        assert!(visit(&b, 10, 0, |p, n, d| {
            assert_eq!((p, n, d), ("C:\\src", "文", false));
            seen = true;
            Ok(())
        })
        .unwrap());
        assert!(seen);
        for len in 0..b.len() {
            assert!(visit(&b[..len], 10, 0, |_, _, _| Ok(())).is_err());
        }
        b[24..28].copy_from_slice(&1u32.to_le_bytes());
        assert!(visit(&b, 10, 0, |_, _, _| Ok(())).is_err());
        assert!(!visit(&b, 10, 1, |_, _, _| Ok(())).unwrap());
        b[32..36].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(visit(&b, 10, 1, |_, _, _| Ok(())).is_err());
    }
}
