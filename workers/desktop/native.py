"""Windows 交互桌面互斥、进程归属与物理窗口检查。"""
import ctypes
import subprocess
from dataclasses import dataclass
from ctypes import wintypes as win
from ntpath import basename, normcase, realpath
from time import monotonic
from urllib.parse import quote
from uuid import uuid4


class DesktopBusy(RuntimeError):
    pass


class DesktopUnavailable(RuntimeError):
    def __init__(self, message, code="DESKTOP_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class RecordingScreen:
    monitor: int
    bounds: tuple[int, int, int, int]
    dpi: int
    layout: tuple


class _MonitorInfo(ctypes.Structure):
    _fields_ = [("size", win.DWORD), ("monitor", win.RECT), ("work", win.RECT), ("flags", win.DWORD)]


class _KeyboardInput(ctypes.Structure):
    _fields_ = [("key", win.WORD), ("scan", win.WORD), ("flags", win.DWORD), ("time", win.DWORD),
                ("extra", ctypes.c_size_t)]


class _MouseInput(ctypes.Structure):
    _fields_ = [("x", win.LONG), ("y", win.LONG), ("data", win.DWORD), ("flags", win.DWORD),
                ("time", win.DWORD), ("extra", ctypes.c_size_t)]


class _InputData(ctypes.Union):
    _fields_ = [("keyboard", _KeyboardInput), ("mouse", _MouseInput)]


class _Input(ctypes.Structure):
    _fields_ = [("type", win.DWORD), ("data", _InputData)]


class _BasicLimits(ctypes.Structure):
    _fields_ = [
        ("ProcessUserTime", ctypes.c_longlong), ("JobUserTime", ctypes.c_longlong),
        ("Flags", win.DWORD), ("MinWorkingSet", ctypes.c_size_t), ("MaxWorkingSet", ctypes.c_size_t),
        ("ActiveProcesses", win.DWORD), ("Affinity", ctypes.c_size_t),
        ("PriorityClass", win.DWORD), ("SchedulingClass", win.DWORD),
    ]


class _ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("Basic", _BasicLimits), ("IoCounters", ctypes.c_ulonglong * 6),
        ("ProcessMemory", ctypes.c_size_t), ("JobMemory", ctypes.c_size_t),
        ("PeakProcessMemory", ctypes.c_size_t), ("PeakJobMemory", ctypes.c_size_t),
    ]


def _function(library, name, result, *args):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = args
    return function


class WindowsDesktop:
    def __init__(self):
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        user = ctypes.WinDLL("user32", use_last_error=True)
        self.close_handle = _function(kernel, "CloseHandle", win.BOOL, win.HANDLE)
        self.release_mutex = _function(kernel, "ReleaseMutex", win.BOOL, win.HANDLE)
        self.create_mutex = _function(kernel, "CreateMutexW", win.HANDLE, win.LPVOID, win.BOOL, win.LPCWSTR)
        self.wait_for_mutex = _function(kernel, "WaitForSingleObject", win.DWORD, win.HANDLE, win.DWORD)
        self.create_job = _function(kernel, "CreateJobObjectW", win.HANDLE, win.LPVOID, win.LPCWSTR)
        self.set_job = _function(kernel, "SetInformationJobObject", win.BOOL, win.HANDLE, ctypes.c_int, win.LPVOID, win.DWORD)
        self.assign_job = _function(kernel, "AssignProcessToJobObject", win.BOOL, win.HANDLE, win.HANDLE)
        self.current_process = _function(kernel, "GetCurrentProcess", win.HANDLE)
        self.current_thread = _function(kernel, "GetCurrentThreadId", win.DWORD)
        self.open_process = _function(kernel, "OpenProcess", win.HANDLE, win.DWORD, win.BOOL, win.DWORD)
        self.process_image = _function(kernel, "QueryFullProcessImageNameW", win.BOOL, win.HANDLE,
                                       win.DWORD, win.LPWSTR, ctypes.POINTER(win.DWORD))
        self.monitor_from_window = _function(user, "MonitorFromWindow", win.HANDLE, win.HWND, win.DWORD)
        self.monitor_info = _function(user, "GetMonitorInfoW", win.BOOL, win.HANDLE, ctypes.POINTER(_MonitorInfo))
        self.window_dpi = _function(user, "GetDpiForWindow", win.UINT, win.HWND)
        self.monitor_callback = ctypes.WINFUNCTYPE(win.BOOL, win.HANDLE, win.HDC, ctypes.POINTER(win.RECT), win.LPARAM)
        self.enum_monitors = _function(user, "EnumDisplayMonitors", win.BOOL, win.HDC, ctypes.POINTER(win.RECT), self.monitor_callback, win.LPARAM)
        self.get_foreground = _function(user, "GetForegroundWindow", win.HWND)
        self.window_pid = _function(user, "GetWindowThreadProcessId", win.DWORD, win.HWND, ctypes.POINTER(win.DWORD))
        self.window_class = _function(user, "GetClassNameW", ctypes.c_int, win.HWND, win.LPWSTR, ctypes.c_int)
        self.get_title = _function(user, "GetWindowTextW", ctypes.c_int, win.HWND, win.LPWSTR, ctypes.c_int)
        self.window_at = _function(user, "WindowFromPoint", win.HWND, win.POINT)
        self.ancestor = _function(user, "GetAncestor", win.HWND, win.HWND, win.UINT)
        self.find_window = _function(user, "FindWindowW", win.HWND, win.LPCWSTR, win.LPCWSTR)
        self.find_window_ex = _function(user, "FindWindowExW", win.HWND, win.HWND, win.HWND, win.LPCWSTR, win.LPCWSTR)
        self.get_rect = _function(user, "GetWindowRect", win.BOOL, win.HWND, ctypes.POINTER(win.RECT))
        self.visible = _function(user, "IsWindowVisible", win.BOOL, win.HWND)
        self.key_state = _function(user, "GetAsyncKeyState", ctypes.c_short, ctypes.c_int)
        self.send_input = _function(user, "SendInput", win.UINT, win.UINT, ctypes.POINTER(_Input), ctypes.c_int)
        self.set_dpi = _function(user, "SetProcessDpiAwarenessContext", win.BOOL, win.HANDLE)
        self.get_dpi = _function(user, "GetThreadDpiAwarenessContext", win.HANDLE)
        self.same_dpi = _function(user, "AreDpiAwarenessContextsEqual", win.BOOL, win.HANDLE, win.HANDLE)
        self.enum_callback = ctypes.WINFUNCTYPE(win.BOOL, win.HWND, win.LPARAM)
        self.enum_windows = _function(user, "EnumWindows", win.BOOL, self.enum_callback, win.LPARAM)
        self.set_foreground = _function(user, "SetForegroundWindow", win.BOOL, win.HWND)
        self.bring_to_top = _function(user, "BringWindowToTop", win.BOOL, win.HWND)
        self.attach_input = _function(user, "AttachThreadInput", win.BOOL, win.DWORD, win.DWORD, win.BOOL)
        self.peek_message = _function(user, "PeekMessageW", win.BOOL, ctypes.POINTER(win.MSG), win.HWND, win.UINT, win.UINT, win.UINT)
        self.is_minimized = _function(user, "IsIconic", win.BOOL, win.HWND)
        self.show_window = _function(user, "ShowWindowAsync", win.BOOL, win.HWND, ctypes.c_int)
        self.job = None
        self.mutex = None

    def __enter__(self):
        mutex = self.create_mutex(None, False, r"Local\AIDemoStudio.DesktopRecording")
        if not mutex:
            raise DesktopUnavailable("无法创建桌面互斥量")
        status = self.wait_for_mutex(mutex, 0)
        if status not in (0, 0x80):
            self.close_handle(mutex)
            if status == 0x102:
                raise DesktopBusy()
            raise DesktopUnavailable("无法获取桌面互斥量")
        self.mutex = mutex
        try:
            per_monitor_v2 = win.HANDLE(-4)
            if not self.set_dpi(per_monitor_v2) and not self.same_dpi(self.get_dpi(), per_monitor_v2):
                raise DesktopUnavailable("无法启用物理像素坐标")
            self._contain_children()
            return self
        except Exception:
            self.__exit__()
            raise

    def _contain_children(self):
        job = self.create_job(None, None)
        limits = _ExtendedLimits()
        # 采集子进程受 Job 约束。只有显式启动的常用浏览器跳出 Job，保留其会话和标签。
        limits.Basic.Flags = 0x2000 | 0x0800  # KILL_ON_JOB_CLOSE | BREAKAWAY_OK
        if not job or not self.set_job(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not self.assign_job(job, self.current_process()):
            if job:
                self.close_handle(job)
            raise DesktopUnavailable("无法约束录制子进程生命周期")
        # 当前 Worker 也在 Job 内，进程退出时由内核关闭这个句柄并清理遗留子进程。
        self.job = job

    def __exit__(self, *_):
        # 已加入 Job 后与 Job 一同留到进程退出，覆盖子进程异常收尾。
        if self.mutex and not self.job:
            self.release_mutex(self.mutex)
            self.close_handle(self.mutex)
            self.mutex = None

    def screen(self, hwnd):
        monitor = self.monitor_from_window(hwnd, 0)
        info = _MonitorInfo()
        info.size = ctypes.sizeof(info)
        dpi = self.window_dpi(hwnd)
        if not monitor or not dpi or not self.monitor_info(monitor, ctypes.byref(info)):
            raise DesktopUnavailable("无法确定录制浏览器窗口所在的屏幕", "DISPLAY_CHANGED")
        rect = info.monitor
        bounds = (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)
        layout = []

        @self.monitor_callback
        def visit(handle, _dc, rectangle, _data):
            area = rectangle.contents
            layout.append((handle, area.left, area.top, area.right, area.bottom))
            return True

        if min(bounds[2:]) <= 0 or not self.enum_monitors(None, None, visit, 0) or monitor not in {item[0] for item in layout}:
            raise DesktopUnavailable("无法确认显示布局", "DISPLAY_CHANGED")
        return RecordingScreen(monitor, bounds, dpi, tuple(sorted(layout)))

    def require_taskbar(self, screen):
        left, top, width, height = screen.bounds
        rect = win.RECT()

        def on_screen(window):
            return (window and self.visible(window) and self.get_rect(window, ctypes.byref(rect))
                    and min(rect.right, left + width) - max(rect.left, left) >= 3
                    and min(rect.bottom, top + height) - max(rect.top, top) >= 3)

        if on_screen(self.find_window("Shell_TrayWnd", None)):
            return
        taskbar = self.find_window_ex(None, None, "Shell_SecondaryTrayWnd", None)
        while taskbar:
            if on_screen(taskbar):
                return
            taskbar = self.find_window_ex(None, taskbar, "Shell_SecondaryTrayWnd", None)
        raise DesktopUnavailable("目标屏幕上的 Windows 任务栏不可见", "TASKBAR_NOT_VISIBLE")

    def browser_path(self, hwnd):
        if not hwnd or not self.visible(hwnd):
            return None
        name = ctypes.create_unicode_buffer(64)
        self.window_class(hwnd, name, len(name))
        if name.value != "Chrome_WidgetWin_1":
            return None
        pid = win.DWORD()
        self.window_pid(hwnd, ctypes.byref(pid))
        process = self.open_process(0x1000, False, pid.value)
        if not process:
            return None
        try:
            path = ctypes.create_unicode_buffer(32768)
            size = win.DWORD(len(path))
            if self.process_image(process, 0, path, ctypes.byref(size)):
                return path.value
            return None
        finally:
            self.close_handle(process)

    def edge_path(self, hwnd):
        path = self.browser_path(hwnd)
        return path if path and basename(path).lower() == "msedge.exe" else None

    def matches_browser(self, hwnd, executable):
        path = self.browser_path(hwnd)
        return bool(path and normcase(realpath(path)) == normcase(realpath(executable)))

    def browser_windows(self, executable):
        windows = []

        @self.enum_callback
        def visit(hwnd, _):
            if self.matches_browser(hwnd, executable):
                windows.append(hwnd)
            return True

        self.enum_windows(visit, 0)
        return windows

    def window_title(self, hwnd):
        title = ctypes.create_unicode_buffer(512)
        self.get_title(hwnd, title, len(title))
        return title.value

    def activate_browser_window(self, hwnd):
        if self.is_minimized(hwnd):
            self.show_window(hwnd, 9)  # SW_RESTORE
        if self.set_foreground(hwnd):
            return
        # Windows 可拒绝后台 Worker 的直接切换。短暂关联前台输入队列，不发送输入事件。
        foreground = self.get_foreground()
        foreground_thread = self.window_pid(foreground, None) if foreground else 0
        target_thread = self.window_pid(hwnd, None)
        current = self.current_thread()
        self.peek_message(ctypes.byref(win.MSG()), None, 0, 0, 0)
        attached = []
        try:
            for thread in dict.fromkeys((foreground_thread, target_thread)):
                if thread and thread != current and self.attach_input(current, thread, True):
                    attached.append(thread)
            self.bring_to_top(hwnd)
            self.set_foreground(hwnd)
        finally:
            for thread in reversed(attached):
                self.attach_input(current, thread, False)

    def prepare_browser(self, executable, control):
        control.guard()
        foreground = self.get_foreground()
        if self.matches_browser(foreground, executable):
            return foreground
        existing = self.browser_windows(executable)
        if len(existing) == 1:
            hwnd = existing[0]
            self.activate_browser_window(hwnd)
            deadline = monotonic() + 2
            while monotonic() < deadline:
                control.guard()
                if self.get_foreground() == hwnd and self.matches_browser(hwnd, executable) and not self.is_minimized(hwnd):
                    return hwnd
                control.pause(65)
        control.guard()
        # 兼容层及启动页可能同时产生多个同进程窗口，用临时标题定位本次窗口。
        marker = uuid4().hex
        html = (f'<meta charset="utf-8"><title>AI Demo Studio {marker}</title>'
                '<script>document.addEventListener("visibilitychange",()=>{if(document.hidden)document.title="AI Demo Studio"})</script>')
        flags = ["--no-first-run", "--no-default-browser-check"]
        if basename(executable).lower() == "msedge.exe":
            flags.append("--edge-skip-compat-layer-relaunch")
        try:
            subprocess.Popen([executable, "--new-window", *flags, "data:text/html," + quote(html)], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_BREAKAWAY_FROM_JOB)
        except OSError as error:
            raise DesktopUnavailable("无法启动所选浏览器", "BROWSER_LAUNCH_FAILED") from error
        deadline = monotonic() + 12
        activation_attempted = None
        while monotonic() < deadline:
            control.guard()
            hwnd = self.get_foreground()
            if hwnd not in existing and self.matches_browser(hwnd, executable) and marker in self.window_title(hwnd):
                return hwnd
            new_windows = [handle for handle in self.browser_windows(executable)
                           if handle not in existing and marker in self.window_title(handle)]
            if len(new_windows) == 1 and new_windows[0] != activation_attempted:
                activation_attempted = new_windows[0]
                self.activate_browser_window(activation_attempted)
            control.pause(65)
        raise DesktopUnavailable("等待所选浏览器窗口就绪超时", "BROWSER_WINDOW_UNAVAILABLE")

    def open_edge_tab(self, hwnd, url):
        executable = self.edge_path(hwnd)
        if not executable or self.get_foreground() != hwnd:
            raise DesktopUnavailable("录制窗口失焦", "EDGE_FOCUS_UNAVAILABLE")
        try:
            subprocess.Popen([executable, url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as error:
            raise DesktopUnavailable("无法在 Edge 打开录制地址", "PAGE_UNAVAILABLE") from error

    def foreground_edge(self):
        foreground = self.get_foreground()
        if self.edge_path(foreground):
            return foreground
        windows = []

        @self.enum_callback
        def visit(hwnd, _):
            if self.edge_path(hwnd):
                windows.append(hwnd)
            return True

        self.enum_windows(visit, 0)
        if len(windows) != 1:
            return None
        hwnd = windows[0]
        if self.get_foreground() != hwnd:
            self.set_foreground(hwnd)
        return hwnd if self.get_foreground() == hwnd else None

    def unobstructed(self, hwnd, x, y):
        window = self.window_at(win.POINT(x, y))
        return bool(window and self.ancestor(window, 2) == hwnd)

    def stop_pressed(self):
        return all(self.key_state(key) & 0x8000 for key in (0x11, 0x12, 0x10, 0x79))

    def write_ascii(self, char):
        if len(char) != 1 or not " " <= char <= "~":
            raise ValueError("仅支持可打印 ASCII 字符")
        self.write_ascii_text(char)

    def write_ascii_text(self, text):
        if not text or any(not " " <= char <= "~" for char in text):
            raise ValueError("仅支持可打印 ASCII 字符")
        # KEYEVENTF_UNICODE 生成 VK_PACKET，避免按键被活动输入法重新解释。
        events = (_Input * (len(text) * 2))(*(
            _Input(1, _InputData(keyboard=_KeyboardInput(0, ord(char), flags, 0, 0)))
            for char in text for flags in (0x0004, 0x0006)))
        if self.send_input(len(events), events, ctypes.sizeof(_Input)) != len(events):
            raise OSError("无法发送 Windows 文本输入事件")
