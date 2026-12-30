//! Single-instance guard for Origami.
//!
//! The first process owns a per-user endpoint and the second process forwards
//! its arguments and working directory before exiting. On Unix this is a Unix
//! domain socket; on Windows a named mutex plus a hidden message window, so a
//! second launch restores the existing window instead of starting another
//! copy.

use tauri::{AppHandle, Manager, Runtime};

#[cfg(desktop)]
type Callback<R> = dyn FnMut(&AppHandle<R>, Vec<String>, String) + Send + Sync + 'static;

#[cfg(desktop)]
pub fn init<R: Runtime>(
    app: &mut tauri::App<R>,
    callback: impl FnMut(&AppHandle<R>, Vec<String>, String) + Send + Sync + 'static,
) {
    imp::init(app, Box::new(callback));
}

#[cfg(desktop)]
pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
    imp::destroy(manager);
}

#[cfg(all(desktop, unix))]
mod imp {
    use super::*;
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};

    fn socket_path(identifier: &str) -> PathBuf {
        let id: String = identifier
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|dir| !dir.is_empty()) {
            return PathBuf::from(dir).join(format!("{id}_si.sock"));
        }
        let uid = unsafe { libc::getuid() };
        std::env::temp_dir().join(format!("{id}-{uid}_si.sock"))
    }

    fn notify_singleton(socket: &Path) -> std::io::Result<()> {
        let mut stream = UnixStream::connect(socket)?;
        let cwd = std::env::current_dir()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let args = std::env::args().collect::<Vec<_>>().join("\0");
        stream.write_all(cwd.as_bytes())?;
        stream.write_all(b"\0\0")?;
        stream.write_all(args.as_bytes())?;
        stream.flush()
    }

    pub fn init<R: Runtime>(app: &mut tauri::App<R>, callback: Box<Callback<R>>) {
        let socket = socket_path(&app.config().identifier);
        match notify_singleton(&socket) {
            Ok(()) => {
                app.cleanup_before_exit();
                std::process::exit(0);
            }
            Err(error) => match error.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
                    let _ = std::fs::remove_file(&socket);
                }
                _ => {
                    tracing::debug!(
                        "single-instance: failed to notify running instance, launching normally: {error}"
                    );
                    return;
                }
            },
        }

        let listener = match UnixListener::bind(&socket) {
            Ok(listener) => listener,
            Err(error) => {
                // Another process may have claimed the socket between our
                // failed connect and bind.
                if notify_singleton(&socket).is_ok() {
                    app.cleanup_before_exit();
                    std::process::exit(0);
                }
                tracing::error!(
                    "single-instance: failed to listen on {}, launching normally: {error}",
                    socket.display()
                );
                return;
            }
        };

        let app = app.handle().clone();
        let mut callback = callback;
        let spawn = std::thread::Builder::new()
            .name("origami-single-instance".into())
            .spawn(move || {
                for stream in listener.incoming() {
                    let mut stream = match stream {
                        Ok(stream) => stream,
                        Err(error) => {
                            tracing::debug!("single-instance: accept failed: {error}");
                            continue;
                        }
                    };
                    let mut payload = String::new();
                    if let Err(error) = stream.read_to_string(&mut payload) {
                        tracing::debug!("single-instance: failed to read activation: {error}");
                        continue;
                    }
                    let (cwd, args) = payload.split_once("\0\0").unwrap_or_default();
                    let args = if args.is_empty() {
                        Vec::new()
                    } else {
                        args.split('\0').map(String::from).collect()
                    };
                    callback(&app, args, cwd.to_string());
                }
            });
        if let Err(error) = spawn {
            tracing::error!("single-instance: failed to start listener thread: {error}");
        }
    }

    pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
        let socket = socket_path(&manager.config().identifier);
        let _ = std::fs::remove_file(socket);
    }
}

#[cfg(all(desktop, windows))]
mod imp {
    use super::*;
    use std::ffi::CStr;
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, WPARAM,
        },
        System::{
            DataExchange::COPYDATASTRUCT,
            LibraryLoader::GetModuleHandleW,
            Threading::{CreateMutexW, ReleaseMutex},
        },
        UI::WindowsAndMessaging::{
            self as w32wm, CreateWindowExW, DefWindowProcW, DestroyWindow, FindWindowW,
            RegisterClassExW, SendMessageW, CREATESTRUCTW, GWLP_USERDATA, GWL_STYLE,
            WINDOW_LONG_PTR_INDEX, WM_COPYDATA, WM_CREATE, WM_DESTROY, WNDCLASSEXW, WS_EX_LAYERED,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_OVERLAPPED, WS_POPUP,
            WS_VISIBLE,
        },
    };

    const WMCOPYDATA_SINGLE_INSTANCE_DATA: usize = 1542;

    struct MutexHandle(isize);
    struct TargetWindowHandle(isize);

    struct UserData<R: Runtime> {
        app: AppHandle<R>,
        callback: Box<Callback<R>>,
    }

    impl<R: Runtime> UserData<R> {
        unsafe fn from_hwnd_raw(hwnd: HWND) -> *mut Self {
            GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Self
        }

        unsafe fn from_hwnd<'a>(hwnd: HWND) -> &'a mut Self {
            &mut *Self::from_hwnd_raw(hwnd)
        }

        fn run_callback(&mut self, args: Vec<String>, cwd: String) {
            (self.callback)(&self.app, args, cwd)
        }
    }

    pub fn init<R: Runtime>(app: &mut tauri::App<R>, callback: Box<Callback<R>>) {
        let app_handle = app.handle().clone();
        let id = app_handle.config().identifier.clone();

        let class_name = encode_wide(format!("{id}-sic"));
        let window_name = encode_wide(format!("{id}-siw"));
        let mutex_name = encode_wide(format!("{id}-sim"));

        let hmutex = unsafe { CreateMutexW(std::ptr::null(), true.into(), mutex_name.as_ptr()) };

        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe {
                let hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());

                if !hwnd.is_null() {
                    let cwd = std::env::current_dir().unwrap_or_default();
                    let cwd = cwd.to_str().unwrap_or_default();
                    let args = std::env::args().collect::<Vec<String>>().join("|");
                    let data = format!("{cwd}|{args}\0");
                    let bytes = data.as_bytes();
                    let cds = COPYDATASTRUCT {
                        dwData: WMCOPYDATA_SINGLE_INSTANCE_DATA,
                        cbData: bytes.len() as _,
                        lpData: bytes.as_ptr() as _,
                    };

                    SendMessageW(hwnd, WM_COPYDATA, 0, &cds as *const _ as _);

                    app_handle.cleanup_before_exit();
                    std::process::exit(0);
                }
            }
        } else {
            app.manage(MutexHandle(hmutex as _));

            let userdata = UserData {
                app: app_handle.clone(),
                callback,
            };
            let userdata = Box::into_raw(Box::new(userdata));
            let hwnd = create_event_target_window::<R>(&class_name, &window_name, userdata);
            app.manage(TargetWindowHandle(hwnd as _));
        }
    }

    pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
        if let Some(hmutex) = manager.try_state::<MutexHandle>() {
            unsafe {
                ReleaseMutex(hmutex.0 as _);
                CloseHandle(hmutex.0 as _);
            }
        }
        if let Some(hwnd) = manager.try_state::<TargetWindowHandle>() {
            unsafe { DestroyWindow(hwnd.0 as _) };
        }
    }

    unsafe extern "system" fn single_instance_window_proc<R: Runtime>(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CREATE => {
                let create_struct = &*(lparam as *const CREATESTRUCTW);
                let userdata = create_struct.lpCreateParams as *const UserData<R>;
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, userdata as _);
                0
            }
            WM_COPYDATA => {
                let cds_ptr = lparam as *const COPYDATASTRUCT;
                if (*cds_ptr).dwData == WMCOPYDATA_SINGLE_INSTANCE_DATA {
                    let userdata = UserData::<R>::from_hwnd(hwnd);
                    let data = CStr::from_ptr((*cds_ptr).lpData as _).to_string_lossy();
                    let mut parts = data.split('|');
                    let cwd = parts.next().unwrap_or_default();
                    let args = parts.map(|part| part.to_string()).collect();
                    userdata.run_callback(args, cwd.to_string());
                }
                1
            }
            WM_DESTROY => {
                let userdata = UserData::<R>::from_hwnd_raw(hwnd);
                drop(Box::from_raw(userdata));
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn create_event_target_window<R: Runtime>(
        class_name: &[u16],
        window_name: &[u16],
        userdata: *const UserData<R>,
    ) -> HWND {
        unsafe {
            let class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(single_instance_window_proc::<R>),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: GetModuleHandleW(std::ptr::null()),
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
                hIconSm: std::ptr::null_mut(),
            };

            RegisterClassExW(&class);

            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW,
                class_name.as_ptr(),
                window_name.as_ptr(),
                WS_OVERLAPPED,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                GetModuleHandleW(std::ptr::null()),
                userdata as _,
            );
            SetWindowLongPtrW(hwnd, GWL_STYLE, (WS_VISIBLE | WS_POPUP) as isize);
            hwnd
        }
    }

    fn encode_wide(string: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
        std::os::windows::prelude::OsStrExt::encode_wide(string.as_ref())
            .chain(std::iter::once(0))
            .collect()
    }

    #[cfg(target_pointer_width = "32")]
    #[allow(non_snake_case)]
    unsafe fn SetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
        w32wm::SetWindowLongW(hwnd, index, value as _) as _
    }

    #[cfg(target_pointer_width = "64")]
    #[allow(non_snake_case)]
    unsafe fn SetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
        w32wm::SetWindowLongPtrW(hwnd, index, value)
    }

    #[cfg(target_pointer_width = "32")]
    #[allow(non_snake_case)]
    unsafe fn GetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
        w32wm::GetWindowLongW(hwnd, index) as _
    }

    #[cfg(target_pointer_width = "64")]
    #[allow(non_snake_case)]
    unsafe fn GetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
        w32wm::GetWindowLongPtrW(hwnd, index)
    }
}
