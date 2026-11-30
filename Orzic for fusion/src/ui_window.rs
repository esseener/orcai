//! Native window + WebView2 host for the console.
//!
//! Edge app windows paint their own frame and turn the inactive caption gray.
//! This module owns a frameless window instead: the page's black top bar is the
//! only title bar (same approach as other custom-chrome desktop apps), and the
//! window buttons on the right call back into this host.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    CoTaskMemPWSTR, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler,
};
use windows::core::{w, Interface, PCWSTR};
use windows::Win32::Foundation::{E_POINTER, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, FillRect, GetMonitorInfoW, GetStockObject, InvalidateRect,
    MonitorFromRect, MonitorFromWindow, UpdateWindow, HBRUSH, HDC, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTONEAREST, PAINTSTRUCT, BLACK_BRUSH,
};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    GetDpiForSystem, GetDpiForWindow, SetProcessDpiAwarenessContext,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use super::UiLifecycle;

pub(super) const DEFAULT_WINDOW_CLASS: PCWSTR = w!("OrzicFusionWindow");
const APP_ICON_RESOURCE: usize = 1;
const ICON_BIG: usize = 1;
const WM_APP_DRAG: u32 = WM_APP + 1;
const WM_APP_MAXIMIZE: u32 = WM_APP + 2;
// The first window is sized in DIP so 100% and 150% displays get the same
// reading width; the work-area cap keeps the frame on screen on small panels.
pub(super) const TARGET_WIDTH_DIP: i32 = 920;
pub(super) const TARGET_HEIGHT_DIP: i32 = 640;
const MIN_WIDTH_DIP: i32 = 720;
const MIN_HEIGHT_DIP: i32 = 560;
const WORK_AREA_MAX_PERCENT: i32 = 90;
const RESIZE_EDGE: i32 = 6;

fn dip_to_px(dip: i32, dpi: u32) -> i32 {
    let dpi = dpi.max(96) as i64;
    ((dip as i64 * dpi + 48) / 96) as i32
}

fn work_area() -> (i32, i32, i32, i32) {
    let mut work = RECT::default();
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some(&mut work as *mut RECT as *mut _),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    }
    .is_ok();
    if ok && work.right > work.left && work.bottom > work.top {
        (work.left, work.top, work.right - work.left, work.bottom - work.top)
    } else {
        let screen = unsafe {
            (
                GetSystemMetrics(SM_CXSCREEN),
                GetSystemMetrics(SM_CYSCREEN),
            )
        };
        (0, 0, screen.0, screen.1)
    }
}

fn monitor_work_area(monitor: HMONITOR) -> (i32, i32, i32, i32) {
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor, &mut info).as_bool() } {
        let work = info.rcWork;
        (work.left, work.top, work.right - work.left, work.bottom - work.top)
    } else {
        work_area()
    }
}

fn capped_size(width: i32, height: i32, dpi: u32, work_w: i32, work_h: i32) -> (i32, i32) {
    let max_w = (work_w * WORK_AREA_MAX_PERCENT / 100).max(320);
    let max_h = (work_h * WORK_AREA_MAX_PERCENT / 100).max(240);
    let min_w = dip_to_px(MIN_WIDTH_DIP, dpi).min(max_w);
    let min_h = dip_to_px(MIN_HEIGHT_DIP, dpi).min(max_h);
    (width.clamp(min_w, max_w), height.clamp(min_h, max_h))
}

/// First visible frame: target size in DIP, capped to the work area and
/// centred there. Windows' default centring uses the full screen, which
/// pushes a tall window under the taskbar.
fn initial_bounds() -> (i32, i32, i32, i32) {
    let dpi = unsafe { GetDpiForSystem() };
    let (work_x, work_y, work_w, work_h) = work_area();
    let (width, height) = capped_size(
        dip_to_px(TARGET_WIDTH_DIP, dpi),
        dip_to_px(TARGET_HEIGHT_DIP, dpi),
        dpi,
        work_w,
        work_h,
    );
    let x = work_x + (work_w - width).max(0) / 2;
    let y = work_y + (work_h - height).max(0) / 2;
    (x, y, width, height)
}

static WINDOW: AtomicIsize = AtomicIsize::new(0);
static MAXIMIZED: AtomicBool = AtomicBool::new(false);
static RESTORE_RECT: Mutex<Option<RECT>> = Mutex::new(None);

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    static WEBVIEW: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn apply_icon(hwnd: HWND) {
    unsafe {
        let Ok(instance) = GetModuleHandleW(None) else {
            return;
        };
        let icon = LoadImageW(
            Some(HINSTANCE(instance.0)),
            PCWSTR(APP_ICON_RESOURCE as *const u16),
            IMAGE_ICON,
            32,
            32,
            LR_SHARED,
        );
        if let Ok(icon) = icon {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(0)), Some(LPARAM(0)));
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG)), Some(LPARAM(icon.0 as isize)));
        }
    }
}

fn resize_edge(hwnd: HWND) -> i32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) } as i32;
    (RESIZE_EDGE * dpi / 96).max(1)
}

/// Paint the whole client area black. The 6px resize gutter lives here; if the
/// host never fills it, the desktop compositor shows its themed window frame
/// (pale grey when the window is inactive) until something forces a repaint.
fn fill_client(hwnd: HWND, hdc: HDC) {
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) }.is_err() {
        return;
    }
    let brush = unsafe { GetStockObject(BLACK_BRUSH) };
    unsafe {
        FillRect(hdc, &rect, HBRUSH(brush.0));
    }
}

fn resize_webview(hwnd: HWND) {
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) }.is_err() {
        return;
    }
    // WebView2 owns a child window that receives mouse input before the host.
    // Leave the resize strip uncovered so the host can hit-test it.
    if !MAXIMIZED.load(Ordering::SeqCst) {
        let edge = resize_edge(hwnd);
        rect.left += edge;
        rect.top += edge;
        rect.right = (rect.right - edge).max(rect.left);
        rect.bottom = (rect.bottom - edge).max(rect.top);
    }
    CONTROLLER.with(|cell| {
        if let Some(controller) = cell.borrow().as_ref() {
            let _ = unsafe { controller.SetBounds(rect) };
        }
    });
}

fn toggle_maximize(hwnd: HWND) {
    unsafe {
        if MAXIMIZED.load(Ordering::SeqCst) {
            MAXIMIZED.store(false, Ordering::SeqCst);
            if let Some(rect) = *RESTORE_RECT.lock().unwrap() {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        } else {
            MAXIMIZED.store(true, Ordering::SeqCst);
            let mut current = RECT::default();
            if GetWindowRect(hwnd, &mut current).is_ok() {
                *RESTORE_RECT.lock().unwrap() = Some(current);
            }
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let (x, y, width, height) = monitor_work_area(monitor);
            let _ = SetWindowPos(
                hwnd, None, x, y, width, height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        resize_webview(hwnd);
    }
}

/// Actions requested by the page title bar. The page owns the caption, so it
/// also owns minimize/maximize/close and drag.
pub fn window_action(action: &str) -> Result<(), String> {
    let hwnd = HWND(WINDOW.load(Ordering::SeqCst) as *mut _);
    if hwnd.0.is_null() {
        return Err("窗口尚未创建".into());
    }
    let message = match action {
        "drag" => WM_APP_DRAG,
        "minimize" => WM_SYSCOMMAND,
        "maximize" => WM_APP_MAXIMIZE,
        "close" => WM_CLOSE,
        other => return Err(format!("未知窗口动作：{other}")),
    };
    let wparam = if action == "minimize" {
        WPARAM(SC_MINIMIZE as usize)
    } else {
        WPARAM(0)
    };
    unsafe {
        PostMessageW(Some(hwnd), message, wparam, LPARAM(0))
            .map_err(|error| format!("窗口动作失败：{error}"))
    }
}

extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        // Keep the whole window client-drawn while WS_THICKFRAME enables resizing.
        WM_NCCALCSIZE => LRESULT(0),
        // Everything is drawn by the page and the host brush. Letting the
        // default handler repaint the frame is what leaves a pale ring around
        // the resize gutter whenever the window becomes inactive (and until
        // the window is minimized and restored, which forces a full redraw).
        WM_NCPAINT => LRESULT(0),
        WM_NCACTIVATE => LRESULT(1),
        WM_ERASEBKGND => {
            fill_client(hwnd, HDC(wparam.0 as *mut _));
            LRESULT(1)
        }
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let hdc = unsafe { BeginPaint(hwnd, &mut paint) };
            fill_client(hwnd, hdc);
            unsafe {
                let _ = EndPaint(hwnd, &paint);
            }
            LRESULT(0)
        }
        WM_NCHITTEST => {
            if MAXIMIZED.load(Ordering::SeqCst) {
                return LRESULT(HTCLIENT as isize);
            }
            let raw = lparam.0;
            let mut point = POINT {
                x: (raw & 0xffff) as u16 as i16 as i32,
                y: ((raw >> 16) & 0xffff) as u16 as i16 as i32,
            };
            unsafe {
                let _ = windows::Win32::Graphics::Gdi::ScreenToClient(hwnd, &mut point);
            }
            let mut rect = RECT::default();
            if unsafe { GetClientRect(hwnd, &mut rect) }.is_ok() {
                let edge = resize_edge(hwnd);
                let left = point.x < edge;
                let right = point.x >= rect.right - edge;
                let top = point.y < edge;
                let bottom = point.y >= rect.bottom - edge;
                let hit = match (left, right, top, bottom) {
                    (true, _, true, _) => HTTOPLEFT,
                    (_, true, true, _) => HTTOPRIGHT,
                    (true, _, _, true) => HTBOTTOMLEFT,
                    (_, true, _, true) => HTBOTTOMRIGHT,
                    (true, _, _, _) => HTLEFT,
                    (_, true, _, _) => HTRIGHT,
                    (_, _, true, _) => HTTOP,
                    (_, _, _, true) => HTBOTTOM,
                    _ => return LRESULT(HTCLIENT as isize),
                };
                return LRESULT(hit as isize);
            }
            LRESULT(HTCLIENT as isize)
        }
        WM_SIZE => {
            resize_webview(hwnd);
            LRESULT(0)
        }
        WM_GETMINMAXINFO => {
            unsafe {
                let info = &mut *(lparam.0 as *mut MINMAXINFO);
                let dpi = GetDpiForWindow(hwnd);
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let (_, _, work_w, work_h) = monitor_work_area(monitor);
                let (min_w, min_h) = capped_size(
                    dip_to_px(MIN_WIDTH_DIP, dpi),
                    dip_to_px(MIN_HEIGHT_DIP, dpi),
                    dpi,
                    work_w,
                    work_h,
                );
                info.ptMinTrackSize.x = min_w;
                info.ptMinTrackSize.y = min_h;
            }
            LRESULT(0)
        }
        WM_DPICHANGED => {
            unsafe {
                let suggested = &*(lparam.0 as *const RECT);
                let monitor = MonitorFromRect(suggested, MONITOR_DEFAULTTONEAREST);
                let (x, y, work_w, work_h) = monitor_work_area(monitor);
                let (left, top, width, height) = if MAXIMIZED.load(Ordering::SeqCst) {
                    (x, y, work_w, work_h)
                } else {
                    let width = (suggested.right - suggested.left).min(work_w);
                    let height = (suggested.bottom - suggested.top).min(work_h);
                    (
                        suggested.left.clamp(x, x + work_w - width),
                        suggested.top.clamp(y, y + work_h - height),
                        width,
                        height,
                    )
                };
                let _ = SetWindowPos(
                    hwnd, None, left, top, width, height,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            resize_webview(hwnd);
            LRESULT(0)
        }
        WM_APP_DRAG => {
            unsafe {
                let _ = windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture();
                SendMessageW(
                    hwnd,
                    WM_NCLBUTTONDOWN,
                    Some(WPARAM(HTCAPTION as usize)),
                    Some(LPARAM(0)),
                );
            }
            LRESULT(0)
        }
        WM_APP_MAXIMIZE => {
            toggle_maximize(hwnd);
            LRESULT(0)
        }
        WM_CLOSE => {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            WINDOW.store(0, Ordering::SeqCst);
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn create_environment() -> Result<ICoreWebView2Environment, String> {
    let folder = crate::config::omp_agent_dir().join("webview2-data");
    let folder_wide = wide(&folder.to_string_lossy());
    let (tx, rx) = mpsc::channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                None,
                PCWSTR(folder_wide.as_ptr()),
                None,
                &handler,
            )
            .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |code, environment| {
            code?;
            tx.send(environment.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                .map_err(|_| windows::core::Error::from(E_POINTER))?;
            Ok(())
        }),
    )
    .map_err(|error| format!("WebView2 环境创建失败：{error:?}"))?;
    rx.recv()
        .map_err(|_| "WebView2 环境回调丢失".to_string())?
        .map_err(|error| format!("WebView2 环境不可用：{error}"))
}

fn create_controller(
    environment: &ICoreWebView2Environment,
    hwnd: HWND,
) -> Result<ICoreWebView2Controller, String> {
    let (tx, rx) = mpsc::channel();
    let environment = environment.clone();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            environment
                .CreateCoreWebView2Controller(hwnd, &handler)
                .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |code, controller| {
            code?;
            tx.send(controller.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                .map_err(|_| windows::core::Error::from(E_POINTER))?;
            Ok(())
        }),
    )
    .map_err(|error| format!("WebView2 控制器创建失败：{error:?}"))?;
    rx.recv()
        .map_err(|_| "WebView2 控制器回调丢失".to_string())?
        .map_err(|error| format!("WebView2 控制器不可用：{error}"))
}

/// Run the native console window until the user closes it or the server asks
/// to exit. Returns an error when WebView2 is unavailable so the caller can
/// fall back to an Edge app window.
pub fn run(url: &str, life: Arc<UiLifecycle>, default_window: bool) -> Result<(), String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    let instance = unsafe { GetModuleHandleW(None) }.map_err(|e| format!("GetModuleHandle: {e}"))?;
    let class = if default_window { DEFAULT_WINDOW_CLASS } else { w!("OrzicFusionPortWindow") };
    let wc = WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        hInstance: HINSTANCE(instance.0),
        lpszClassName: class,
        hbrBackground: windows::Win32::Graphics::Gdi::HBRUSH(unsafe {
            GetStockObject(BLACK_BRUSH).0
        }),
        ..Default::default()
    };
    unsafe { RegisterClassW(&wc) };

    let (x, y, width, height) = initial_bounds();

    let hwnd = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("\u{200B}"),
            WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU,
            x,
            y,
            width,
            height,
            None,
            None,
            Some(HINSTANCE(instance.0)),
            None,
        )
    }
    .map_err(|e| format!("创建窗口失败：{e}"))?;
    WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
    // Apply the same dark DWM frame used by the Edge fallback to our native host.
    super::win_icon::paint_frame(hwnd.0 as isize);

    apply_icon(hwnd);

    let environment = create_environment()?;
    let controller = create_controller(&environment, hwnd)?;
    let webview = unsafe { controller.CoreWebView2() }.map_err(|e| format!("WebView2 不可用：{e}"))?;
    unsafe {
        let _ = controller.SetIsVisible(true);
        // The controller paints its own surface before the page does; the
        // default is opaque white and shows as a flash on first display.
        if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
            let _ = controller2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
                A: 255,
                R: 0,
                G: 0,
                B: 0,
            });
        }
        if let Ok(settings) = webview.Settings() {
            let _ = settings.SetAreDefaultContextMenusEnabled(false);
            let _ = settings.SetAreDevToolsEnabled(false);
        }
    }
    // Store the controller before the first bounds request: `resize_webview`
    // only touches an already-stored controller, so sizing it earlier is
    // dropped and the page would load at 0×0 behind the black host brush
    // until something else triggers WM_SIZE.
    CONTROLLER.with(|cell| *cell.borrow_mut() = Some(controller));
    resize_webview(hwnd);
    unsafe {
        let url_wide = CoTaskMemPWSTR::from(url);
        webview
            .Navigate(*url_wide.as_ref().as_pcwstr())
            .map_err(|e| format!("导航失败：{e}"))?;
    }
    WEBVIEW.with(|cell| *cell.borrow_mut() = Some(webview));

    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = SetForegroundWindow(hwnd);
        let _ = windows::Win32::UI::Input::KeyboardAndMouse::SetFocus(Some(hwnd));
        // Paint the resize gutter before the first composited frame, and set
        // the DWM frame colours again now that the window is on screen.
        let _ = InvalidateRect(Some(hwnd), None, true);
        let _ = UpdateWindow(hwnd);
    }
    super::win_icon::paint_frame(hwnd.0 as isize);
    // ShowWindow does not always raise WM_SIZE for a popup that already has
    // its final size; re-assert the bounds once the window is visible.
    resize_webview(hwnd);

    // The server exits on its own when the page closes or the user presses
    // 退出服务; close the window at the same point.
    {
        let life = Arc::clone(&life);
        let hwnd_bits = hwnd.0 as isize;
        std::thread::spawn(move || loop {
            if life.should_exit() {
                unsafe {
                    let _ = PostMessageW(Some(HWND(hwnd_bits as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        });
    }

    let mut msg = MSG::default();
    loop {
        let result = unsafe { GetMessageW(&mut msg, None, 0, 0) };
        match result.0 {
            -1 => break Err("窗口消息循环失败".to_string()),
            0 => break Ok(()),
            _ => {
                unsafe {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
    }?;

    life.shutdown.store(true, Ordering::SeqCst);
    CONTROLLER.with(|cell| {
        if let Some(controller) = cell.borrow_mut().take() {
            let _ = unsafe { controller.Close() };
        }
    });
    WEBVIEW.with(|cell| {
        let _ = cell.borrow_mut().take();
    });
    Ok(())
}
