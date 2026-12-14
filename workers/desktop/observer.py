"""观察录制浏览器页面，校准窗口，并通过 PyAutoGUI 执行声明式输入。"""
from collections import deque
import json
from math import isfinite
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
try:
    from _ctypes import COMError
except ImportError:
    COMError = ()

from capture import monotonic_ms
from native import DesktopUnavailable


def map_rect(rect, viewport, css_viewport, screen):
    left, top, width, height = viewport
    css_width, css_height = css_viewport
    x, y, w, h = (rect[key] for key in ("x", "y", "width", "height"))
    screen_left, screen_top, screen_width, screen_height = screen
    if (not all(isfinite(value) for value in (left, top, width, height, css_width, css_height, x, y, w, h))
            or min(width, height, css_width, css_height, w, h) <= 0
            or min(x, y) < 0 or x + w > css_width or y + h > css_height
            or left < screen_left or top < screen_top
            or left + width > screen_left + screen_width or top + height > screen_top + screen_height):
        raise ValueError("目标或浏览器视口超出录制屏幕")
    sx, sy = width / css_width, height / css_height
    if abs(sx / sy - 1) > 0.02:
        raise ValueError("浏览器视口无法校准到物理坐标")
    return {"x": left + x * sx, "y": top + y * sy, "width": w * sx, "height": h * sy}


def step_end_ms(start, verified, hold, start_audio, verified_audio):
    result_start = max(start + sum(start_audio), verified)
    return max(result_start + sum(verified_audio), verified + hold) + 500


class StepError(RuntimeError):
    def __init__(self, checks=None, *, diagnostic=None):
        super().__init__("步骤定位、输入或检查失败")
        self.checks = checks
        self.diagnostic = diagnostic


def _rectangle(control):
    rect = control.BoundingRectangle
    return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top


def _center(rect):
    return round(rect["x"] + rect["width"] / 2), round(rect["y"] + rect["height"] / 2)


def _controls(root):
    pending = deque([(root, 0)])
    for _ in range(600):
        if not pending:
            break
        control, depth = pending.popleft()
        yield control
        if depth < 15 and control.ControlTypeName != "DocumentControl":
            pending.extend((child, depth + 1) for child in control.GetChildren())


class RecordingTab:
    def __init__(self, native, automation, uia, control, executable=None):
        self.native = native
        self.input = automation
        self.uia = uia
        self.control = control
        self.executable = executable
        self.hwnd = None
        self.item = None
        self.identity = None
        self.confirmed = False
        self.open_requested = False

    def _tabs(self):
        root = self.uia.ControlFromHandle(self.hwnd)
        return [item for item in _controls(root) if item.ControlTypeName == "TabItemControl"]

    @staticmethod
    def _selected(item):
        pattern = item.GetSelectionItemPattern()
        return pattern is not None and pattern.IsSelected

    def _tab_selection(self):
        try:
            tabs = self._tabs()
            return tabs, [item for item in tabs if self._selected(item)]
        except COMError:
            # 浏览器刚打开窗口或新标签时，UI Automation 元素可能在枚举过程中重建。
            return [], []

    def open(self, url):
        self.control.guard()
        self.hwnd = (self.native.prepare_browser(self.executable, self.control)
                     if self.executable else self.native.foreground_edge())
        if not self.hwnd:
            raise DesktopUnavailable("请打开常用 Edge 并将目标窗口留在前台", "EDGE_FOCUS_UNAVAILABLE")
        deadline = monotonic_ms() + 3000 if self.executable else 0
        while True:
            self.control.guard()
            self.require_window()
            existing, selected = self._tab_selection()
            if len(selected) == 1:
                break
            if not deadline or monotonic_ms() >= deadline:
                raise DesktopUnavailable("无法确认录制浏览器的当前标签", "RECORDING_TAB_INACTIVE")
            self.control.pause(65)
        previous = {tuple(item.GetRuntimeId()) for item in existing}
        self.control.guard()
        self.require_window()
        use_address_bar = self.executable or urlsplit(url).hostname != "127.0.0.1"
        if use_address_bar:
            self.input.hotkey("ctrl", "t")
        else:
            self.native.open_edge_tab(self.hwnd, url)
        self.open_requested = True
        deadline = monotonic_ms() + 3000
        while monotonic_ms() < deadline:
            self.control.guard()
            self.require_window()
            _, selected = self._tab_selection()
            try:
                candidates = [(item, identity) for item in selected if (identity := tuple(item.GetRuntimeId())) not in previous]
            except COMError:
                candidates = []
            if len(candidates) == 1:
                self.item, self.identity = candidates[0]
                break
            self.control.pause(65)
        self.require_selected()
        if use_address_bar:
            # 在已识别的标签中写入完整 HTTP 地址，避免串窗或被升级到 HTTPS。
            self.input.hotkey("ctrl", "l")
            self._wait_for_address_bar().SetValue(url)
            self._wait_for_address_bar(url)
            self.input.press("enter")

    def _wait_for_address_bar(self, url=None):
        deadline = monotonic_ms() + 2000
        while True:
            self.control.guard()
            self.require_selected()
            edit = self.uia.GetFocusedControl()
            if (edit and edit.ControlTypeName == "EditControl" and edit.HasKeyboardFocus
                    and (edit.AutomationId == "view_1017"
                         or (edit.AutomationId == "view_1012" and edit.ClassName == "OmniboxViewViews"))):
                value = edit.GetValuePattern()
                if value and (url is None or value.Value == url):
                    self.require_selected()
                    return value
            if monotonic_ms() >= deadline:
                raise DesktopUnavailable("无法在录制标签的地址栏确认完整 HTTP 地址", "PAGE_UNAVAILABLE")
            self.control.pause(35)

    def confirm(self):
        self.require_selected()
        self.confirmed = True

    def require_window(self):
        if self.native.get_foreground() != self.hwnd or (self.executable and not self.native.matches_browser(self.hwnd, self.executable)):
            raise DesktopUnavailable("录制窗口失焦或进程已变化",
                                     "BROWSER_FOCUS_UNAVAILABLE" if self.executable else "EDGE_FOCUS_UNAVAILABLE")

    def require_selected(self):
        self.require_window()
        try:
            if self.item and tuple(self.item.GetRuntimeId()) == self.identity and self._selected(self.item):
                return
        except Exception as error:
            raise DesktopUnavailable("无法确认录制标签", "RECORDING_TAB_INACTIVE") from error
        raise DesktopUnavailable("录制标签已切换或关闭", "RECORDING_TAB_INACTIVE")

    def close(self, verify=False):
        if self.confirmed:
            invoked = verify and self._invoke_owned_close()
            if not invoked:
                try:
                    self.require_selected()
                    self.input.hotkey("ctrl", "w")
                except DesktopUnavailable:
                    # 快捷键只能发给已确认且仍选中的自测标签。
                    pass
        if not verify or not self.open_requested:
            return True
        if self.identity is None:
            return False
        deadline = monotonic_ms() + 1500
        while True:
            try:
                tabs = self._tabs()
                if tabs and all(tuple(item.GetRuntimeId()) != self.identity for item in tabs):
                    return True
            except Exception:
                pass
            if monotonic_ms() >= deadline:
                return False
            sleep(0.05)

    def _invoke_owned_close(self):
        try:
            tabs = self._tabs()
            owned = next((tab for tab in tabs if tuple(tab.GetRuntimeId()) == self.identity), None)
            if owned is None:
                return bool(tabs)
            names = {"close tab", "关闭标签页", "關閉索引標籤", "關閉分頁"}
            buttons = [item for item in _controls(owned)
                       if item.ControlTypeName == "ButtonControl" and item.Name.strip().lower() in names]
            pattern = buttons[0].GetInvokePattern() if len(buttons) == 1 else None
        except Exception:
            return False
        if pattern is None:
            return False
        try:
            pattern.Invoke()
        except Exception:
            # 调用可能已送达，避免再用快捷键误关随后选中的标签。
            pass
        return True


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class RecordingPage:
    def __init__(self, target):
        port = target["workerPort"]
        self.endpoint = f"http://127.0.0.1:{port}/__studio_record/worker"
        self.opener = build_opener(ProxyHandler({}), _NoRedirect())
        self.keys = target["observer"]
        self.marker = "录制 · "
        self.url = target["url"] + "#__studio_record=" + self.keys["browser"]

    def address(self, fragment):
        return self.url + "&entry=" + quote(fragment, safe="")

    def read(self, locator=None):
        body = {"op": "status"} if locator is None else {"op": "read", "locator": locator}
        request = Request(self.endpoint, json.dumps(body).encode(),
                          {"Content-Type": "application/json", "X-Studio-Observer": self.keys["worker"]})
        try:
            with self.opener.open(request, timeout=0.8) as response:
                result = json.loads(response.read(128 * 1024))
        except HTTPError as error:
            if error.code in (403, 404):
                raise DesktopUnavailable("录制观察会话已关闭", "PAGE_UNAVAILABLE") from error
            if error.code == 409:
                return None
            raise StepError() from error
        except (OSError, URLError, ValueError) as error:
            raise StepError() from error
        if result is None:
            return None
        if not isinstance(result, dict):
            raise StepError()
        if not isinstance(result.get("title"), str) or not result["title"].startswith(self.marker):
            raise DesktopUnavailable("录制标签没有打开当前演示项目", "PAGE_UNAVAILABLE")
        return result


class EdgeObserver:
    def __init__(self, tab, page, native, automation, uia, control, plan):
        self.tab = tab
        self.page = page
        self.native = native
        self.input = automation
        self.uia = uia
        self.control = control
        self.profile = plan["profile"]
        self.elements = {element["id"]: element for element in plan["elements"]}
        self.layers = plan["layers"]
        self.hwnd = tab.hwnd
        self.screen = None
        self.capture = None

    def prepare(self):
        self.screen = self.native.screen(self.hwnd)
        deadline = monotonic_ms() + 5000
        while True:
            try:
                page = self._read()
                self.tab.confirm()
                self._viewport(page)
                break
            except StepError:
                failure = DesktopUnavailable("业务界面未通过录前检查", "FRAME_UNAVAILABLE")
            except DesktopUnavailable as error:
                if error.code not in ("VIEWPORT_UNAVAILABLE", "PAGE_OBSERVATION_TIMEOUT"):
                    raise
                failure = error
            if monotonic_ms() >= deadline:
                raise failure
            self.control.pause(100, self.guard)

    def guard(self):
        self.control.guard()
        self.tab.require_selected()
        if self.native.screen(self.hwnd) != self.screen:
            raise DesktopUnavailable("录制窗口换屏或显示布局发生变化", "DISPLAY_CHANGED")
        self.native.require_taskbar(self.screen)
        if self.capture is not None:
            self.capture.guard()

    def _read(self, target=None, require_focus=True):
        locator = self.elements[target] if target is not None else None
        deadline = monotonic_ms() + 2200
        while True:
            self.guard()
            page = self.page.read(locator)
            self.guard()
            if page is not None:
                break
            if monotonic_ms() >= deadline:
                raise DesktopUnavailable("未收到录制页面观察响应", "PAGE_OBSERVATION_TIMEOUT")
            self.control.pause(65, self.guard)
        if require_focus and page.get("focused") is not True:
            raise DesktopUnavailable("录制网页没有键盘焦点", "RECORDING_TAB_INACTIVE")
        return page

    def _viewport(self, page):
        self.guard()
        size = page.get("viewport")
        title = page.get("title")
        if not isinstance(size, list) or len(size) != 2 or any(type(value) is not int or value <= 0 for value in size):
            raise DesktopUnavailable("无法读取录制浏览器页面视口", "VIEWPORT_UNAVAILABLE")
        root = self.uia.ControlFromHandle(self.hwnd)
        candidates = []
        for item in _controls(root):
            if item.ControlTypeName != "DocumentControl" or item.Name != title or item.IsOffscreen:
                continue
            viewport = _rectangle(item)
            try:
                map_rect({"x": 0, "y": 0, "width": size[0], "height": size[1]}, viewport, size, self.screen.bounds)
            except ValueError:
                continue
            candidates.append(viewport)
        if len(candidates) != 1:
            raise DesktopUnavailable("无法用浏览器文档视口校准物理坐标", "VIEWPORT_UNAVAILABLE")
        return candidates[0], size

    def _position(self, target):
        result = self._read(target)
        if result.get("count") != 1:
            count = result.get("count")
            raise StepError(diagnostic=f"定位匹配 {count} 个目标" if count else "找不到目标")
        if not result.get("visible"):
            raise StepError(diagnostic="目标不可见")
        state = result.get("state")
        box = result.get("box")
        if not isinstance(box, dict) or not isinstance(state, dict) or state.get("hit") is not True:
            raise StepError(diagnostic="目标被遮挡或超出视口")
        viewport, size = self._viewport(result)
        try:
            rect = map_rect(box, viewport, size, self.screen.bounds)
        except (ValueError, TypeError, KeyError) as error:
            raise StepError(diagnostic="无法将目标映射到桌面坐标") from error
        if not self.native.unobstructed(self.hwnd, *_center(rect)):
            raise StepError(diagnostic="目标位置被其他桌面窗口遮挡")
        return rect, state

    def _move(self, point, duration):
        origin = self.input.position()
        start = monotonic_ms()
        while True:
            self.guard()
            ratio = min(1, (monotonic_ms() - start) / duration)
            smooth = ratio * ratio * (3 - 2 * ratio)
            self.input.moveTo(*(round(a + (b - a) * smooth) for a, b in zip(origin, point)))
            if ratio >= 1:
                return
            self.control.pause(16)

    def rects(self, step_id, anchor):
        targets = dict.fromkeys(layer["target"] for layer in self.layers if layer["type"] == "box"
                                and layer["stepId"] == step_id and layer["anchor"] == anchor)
        if not targets:
            return []
        left, top, _, _ = self.screen.bounds
        result = []
        for target in targets:
            try:
                box, _ = self._position(target)
            except StepError as error:
                raise StepError([{"target": target, "op": "annotation", "expected": "可定位", "actual": None,
                                  "passed": False}]) from error
            result.append({"target": target, "rectPx": {**box, "x": box["x"] - left, "y": box["y"] - top}})
        return result

    def preflight(self, target):
        self._position(target)

    def action(self, action, timeout_ms=8000):
        op, target = action["op"], action["target"]
        if op == "observe":
            self._read(target)
            return
        rect, state = self._position(target)
        if op == "refresh":
            started = monotonic_ms()
            before = self._read()["document"]
            self.guard()
            self.input.press("f5")
            while monotonic_ms() - started < timeout_ms:
                try:
                    page = self._read(require_focus=False)
                    if page["document"] != before and page.get("focused") is True:
                        return
                except StepError:
                    pass
                self.control.pause(50, self.guard)
            raise StepError()
        if op == "press":
            if not state["focused"]:
                raise StepError(diagnostic="目标未获得键盘焦点")
            self.guard()
            self.input.press(action["key"])
            return
        if state["disabled"] or (op == "replaceAscii" and not state["editable"]):
            raise StepError(diagnostic="目标已禁用" if state["disabled"] else "目标不可编辑")
        point = _center(rect)
        for attempt in range(3):
            move_ms = self.profile["moveMs"] if attempt == 0 else min(self.profile["moveMs"], 120)
            pause_ms = self.profile["preClickMs"] if attempt == 0 else min(self.profile["preClickMs"], 50)
            self._move(point, move_ms)
            self.control.pause(pause_ms, self.guard)
            current, state = self._position(target)
            if tuple(self.input.position()) != point:
                raise DesktopUnavailable("点击前鼠标位置发生变化", "POINTER_MOVED")
            if state["disabled"]:
                raise StepError(diagnostic="目标在点击前变为禁用")
            updated = _center(current)
            if updated == point:
                break
            point = updated
        else:
            raise StepError(diagnostic="控件位置持续变化，无法稳定点击")
        self.guard()
        if op == "scroll":
            self.input.scroll(action["notches"])
            return
        if op != "replaceAscii" or not state["focused"]:
            self.input.click()
        if op != "replaceAscii":
            return
        self._assert_edit_focus(target)
        self.input.hotkey("ctrl", "a")
        for char in action["text"]:
            self._assert_edit_focus(target)
            self.native.write_ascii(char)
        expected = action["text"]
        deadline = monotonic_ms() + 300
        while True:
            actual = self._assert_edit_focus(target)
            if actual == expected:
                break
            if monotonic_ms() >= deadline:
                raise StepError([{"target": target, "op": "value", "expected": expected, "actual": actual, "passed": False}])
            self.control.pause(20, self.guard)

    def _assert_edit_focus(self, target):
        result = self._read(target)
        if result.get("count") != 1 or not isinstance(result.get("state"), dict):
            raise StepError()
        state = result["state"]
        if not state["focused"] or not state["editable"] or state["disabled"] or not state["hit"]:
            raise StepError()
        self.guard()
        return state["value"]

    def check(self, check):
        op, expected = check["op"], check["expected"]
        result = self._read(check["target"])
        count = result.get("count")
        if type(count) is not int or count < 0:
            raise StepError()
        actual = None
        if op == "count":
            actual = count
        elif op == "visible" and count <= 1:
            actual = bool(count and result.get("visible"))
        elif count == 1:
            actual = result.get("state", {}).get({"checked": "checked", "value": "value", "contains": "text"}[op])
        passed = (isinstance(actual, str) and expected in actual if op == "contains"
                  else type(actual) is type(expected) and actual == expected)
        return {**check, "actual": actual, "passed": passed}
