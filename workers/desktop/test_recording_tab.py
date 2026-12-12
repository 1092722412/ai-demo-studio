"""使用合成 Edge 窗口和标签检查录制输入归属。"""
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

from native import DesktopUnavailable, WindowsDesktop
from main import valid_recording_url
from observer import EdgeObserver, RecordingPage, RecordingTab


class RecordingTabTests(unittest.TestCase):
    def test_configured_browser_rejects_window_process_change_before_input(self):
        self.tab = RecordingTab(self.native, self.automation, Mock(), Mock(), r'C:\Chrome\chrome.exe')
        self.tab.hwnd = 17
        self.native.matches_browser.return_value = False
        with self.assertRaises(DesktopUnavailable) as error:
            self.tab.require_window()
        self.assertEqual(error.exception.code, 'BROWSER_FOCUS_UNAVAILABLE')
        self.automation.hotkey.assert_not_called()

    def test_browser_launch_waits_for_a_new_matching_foreground_window(self):
        native = WindowsDesktop.__new__(WindowsDesktop)
        native.get_foreground = Mock(side_effect=[11, 11, 23])
        native.browser_windows = Mock(return_value=[17, 19])
        native.matches_browser = Mock(side_effect=lambda hwnd, _path: hwnd == 23)
        native.window_title = Mock(return_value='AI Demo Studio marker')
        control = Mock()
        executable = r'C:\Chrome\chrome.exe'
        with patch('native.subprocess.Popen') as launch, patch('native.uuid4', return_value=SimpleNamespace(hex='marker')):
            self.assertEqual(native.prepare_browser(executable, control), 23)
        self.assertEqual(launch.call_args.args[0][:2], [executable, '--new-window'])
        self.assertTrue(launch.call_args.args[0][-1].startswith('data:text/html,'))
        control.pause.assert_called_once()

    def test_browser_launch_times_out_without_redirecting_input(self):
        native = WindowsDesktop.__new__(WindowsDesktop)
        native.get_foreground = Mock(return_value=11)
        native.browser_windows = Mock(return_value=[])
        native.matches_browser = Mock(return_value=False)
        with patch('native.subprocess.Popen'), patch('native.monotonic', side_effect=[0, 99]):
            with self.assertRaises(DesktopUnavailable) as error:
                native.prepare_browser(r'C:\Chrome\chrome.exe', Mock())
        self.assertEqual(error.exception.code, 'BROWSER_WINDOW_UNAVAILABLE')

    def test_reuses_only_a_window_from_the_selected_installation(self):
        native = WindowsDesktop.__new__(WindowsDesktop)
        native.get_foreground = Mock(side_effect=[11, 17])
        native.browser_windows = Mock(return_value=[17])
        native.browser_path = Mock(side_effect=[r'D:\Another\chrome.exe', r'C:\Chrome\CHROME.EXE'])
        native.set_foreground = Mock()
        native.is_minimized = Mock(side_effect=[True, False])
        native.show_window = Mock()
        with patch('native.subprocess.Popen') as launch:
            self.assertEqual(native.prepare_browser(r'C:\Chrome\chrome.exe', Mock()), 17)
        native.set_foreground.assert_called_once_with(17)
        native.show_window.assert_called_once_with(17, 9)
        launch.assert_not_called()

    def test_only_the_marked_new_window_is_activated(self):
        native = WindowsDesktop.__new__(WindowsDesktop)
        native.get_foreground = Mock(side_effect=[11, 11, 23])
        native.browser_windows = Mock(side_effect=[[17, 19], [19, 20, 23]])
        native.matches_browser = Mock(side_effect=lambda hwnd, _path: hwnd == 23)
        native.window_title = Mock(side_effect=lambda hwnd: 'AI Demo Studio 录制准备 marker' if hwnd == 23 else '已打开的其他标签')
        native.activate_browser_window = Mock()
        with patch('native.subprocess.Popen'), patch('native.uuid4', return_value=SimpleNamespace(hex='marker')):
            self.assertEqual(native.prepare_browser(r'C:\Chrome\chrome.exe', Mock()), 23)
        native.activate_browser_window.assert_called_once_with(23)

    def setUp(self):
        self.native = Mock()
        self.native.foreground_edge.return_value = 17
        self.native.get_foreground.return_value = 17
        self.automation = Mock()
        self.tab = RecordingTab(self.native, self.automation, Mock(), Mock())
        self.old = self.item(1)
        self.fresh = self.item(2)
        self.tab._tabs = Mock(side_effect=[[self.old], [self.old, self.fresh]])
        self.native.open_edge_tab.side_effect = self.on_open
        self.automation.hotkey.side_effect = lambda *keys: self.on_open(17, None) if keys == ('ctrl', 't') else None

    @staticmethod
    def item(identifier):
        item = Mock()
        item.GetRuntimeId.return_value = [identifier]
        item.GetSelectionItemPattern.return_value = SimpleNamespace(IsSelected=identifier == 1)
        return item

    def on_open(self, _hwnd, _url):
        self.old.GetSelectionItemPattern().IsSelected = False
        self.fresh.GetSelectionItemPattern().IsSelected = True

    def test_creates_and_closes_only_the_new_selected_tab(self):
        self.tab.open('http://127.0.0.1:5555/')
        self.tab.confirm()
        self.tab.close()
        self.automation.hotkey.assert_called_once_with('ctrl', 'w')
        self.automation.press.assert_not_called()
        self.native.write_ascii_text.assert_not_called()
        self.native.open_edge_tab.assert_called_once_with(17, 'http://127.0.0.1:5555/')

    def test_custom_domain_opens_without_port_but_worker_calls_local_preview(self):
        url = 'http://ops-demo.test/'
        page = RecordingPage({'url': url, 'workerPort': 5555, 'observer': {'worker': 'internal', 'browser': 'sample'}})
        address = page.address('#workspace')
        edit = Mock(ControlTypeName='EditControl', AutomationId='view_1017', HasKeyboardFocus=True)
        value = edit.GetValuePattern()
        value.Value = ''
        value.SetValue.side_effect = lambda text: setattr(value, 'Value', text)
        self.tab.uia.GetFocusedControl.return_value = edit
        self.tab.open(address)
        self.native.open_edge_tab.assert_not_called()
        self.native.write_ascii_text.assert_not_called()
        value.SetValue.assert_called_once_with('http://ops-demo.test/#__studio_record=sample&entry=%23workspace')
        self.assertEqual(self.automation.mock_calls, [call.hotkey('ctrl', 't'), call.hotkey('ctrl', 'l'), call.press('enter')])
        self.assertEqual(page.endpoint, 'http://127.0.0.1:5555/__studio_record/worker')
        self.assertTrue(valid_recording_url(url))
        self.assertTrue(valid_recording_url('http://127.0.0.1:5555/'))
        for invalid in ['http://192.0.2.10:5555/', 'http://ops-demo.test:5555/', 'https://ops-demo.test:5555/',
                        'http://user@ops-demo.test:5555/', 'http://ops-demo.test:5555/demo']:
            self.assertFalse(valid_recording_url(invalid))

    def test_custom_domain_does_not_submit_when_address_bar_focus_is_lost(self):
        edit = Mock(ControlTypeName='EditControl', AutomationId='view_1017', HasKeyboardFocus=True)
        self.tab.uia.GetFocusedControl.side_effect = [edit, Mock(HasKeyboardFocus=False)]
        with patch('observer.monotonic_ms', side_effect=[0, 0, 0, 0, 3000]):
            with self.assertRaises(DesktopUnavailable) as error:
                self.tab.open('http://ops-demo.test/')
        self.assertEqual(error.exception.code, 'PAGE_UNAVAILABLE')
        edit.GetValuePattern().SetValue.assert_called_once_with('http://ops-demo.test/')
        self.native.write_ascii_text.assert_not_called()
        self.automation.press.assert_not_called()

    def test_chrome_address_bar_accepts_its_own_ui_automation_control(self):
        self.tab.executable = r'C:\Chrome\chrome.exe'
        self.native.prepare_browser.return_value = 17
        self.native.matches_browser.return_value = True
        wrong = Mock(ControlTypeName='EditControl', AutomationId='view_1012', ClassName='TextField', HasKeyboardFocus=True)
        edit = Mock(ControlTypeName='EditControl', AutomationId='view_1012', ClassName='OmniboxViewViews', HasKeyboardFocus=True)
        value = edit.GetValuePattern.return_value
        value.SetValue.side_effect = lambda address: setattr(value, 'Value', address)
        self.tab.uia.GetFocusedControl.side_effect = [wrong, edit, edit]
        self.tab.open('http://ops-demo.test/')
        wrong.GetValuePattern.assert_not_called()
        value.SetValue.assert_called_once_with('http://ops-demo.test/')
        self.automation.press.assert_called_once_with('enter')

    def test_cold_browser_waits_for_ui_automation_tree_before_sending_input(self):
        class UnavailableTree(Exception):
            pass

        self.tab.executable = r'C:\Chrome\chrome.exe'
        self.native.prepare_browser.return_value = 17
        self.native.matches_browser.return_value = True
        self.tab._tabs.side_effect = [UnavailableTree(), [self.old], UnavailableTree(), [self.old, self.fresh]]
        edit = Mock(ControlTypeName='EditControl', AutomationId='view_1012', ClassName='OmniboxViewViews', HasKeyboardFocus=True)
        value = edit.GetValuePattern.return_value
        value.SetValue.side_effect = lambda address: setattr(value, 'Value', address)
        self.tab.uia.GetFocusedControl.return_value = edit
        with patch('observer.COMError', UnavailableTree):
            self.tab.open('http://127.0.0.1:5555/')
        self.assertEqual(self.tab.identity, (2,))
        self.automation.hotkey.assert_has_calls([call('ctrl', 't'), call('ctrl', 'l')])

    def test_tab_switch_stops_input_and_does_not_close_the_users_tab(self):
        self.tab.open('http://127.0.0.1:5555/')
        self.tab.confirm()
        self.fresh.GetSelectionItemPattern().IsSelected = False
        with self.assertRaises(DesktopUnavailable) as error:
            self.tab.require_selected()
        self.assertEqual(error.exception.code, 'RECORDING_TAB_INACTIVE')
        self.tab.close()
        self.automation.hotkey.assert_not_called()

    def test_unconfirmed_tab_is_not_closed(self):
        self.tab.open('http://127.0.0.1:5555/')
        self.tab.close()
        self.automation.hotkey.assert_not_called()

    def test_rehearsal_confirms_the_owned_tab_disappeared(self):
        self.tab.open('http://127.0.0.1:5555/')
        self.tab.confirm()
        self.tab._tabs = Mock(side_effect=[[self.old, self.fresh], [self.old]])
        self.assertTrue(self.tab.close(verify=True))
        self.automation.hotkey.assert_called_once_with('ctrl', 'w')

    def test_rehearsal_reports_unidentified_tab_instead_of_closing_user_tab(self):
        self.tab.open_requested = True
        self.assertFalse(self.tab.close(verify=True))
        self.automation.hotkey.assert_not_called()

    def test_rehearsal_invokes_only_the_owned_tabs_close_button(self):
        self.tab.open('http://127.0.0.1:5555/')
        self.tab.confirm()
        self.fresh.GetSelectionItemPattern().IsSelected = False
        button = Mock(ControlTypeName='ButtonControl', Name='关闭标签页')
        button.GetChildren.return_value = []
        self.fresh.GetChildren.return_value = [button]
        self.tab._tabs = Mock(side_effect=[[self.old, self.fresh], RuntimeError('临时读取失败'), [self.old]])
        self.assertTrue(self.tab.close(verify=True))
        button.GetInvokePattern.return_value.Invoke.assert_called_once_with()
        self.automation.hotkey.assert_not_called()

    def test_no_edge_window_does_not_emit_input(self):
        self.native.foreground_edge.return_value = None
        with self.assertRaises(DesktopUnavailable):
            self.tab.open('http://127.0.0.1:5555/')
        self.automation.hotkey.assert_not_called()
        self.native.open_edge_tab.assert_not_called()

    def test_desktop_observation_retries_null_and_preserves_focus_guard(self):
        page = Mock()
        page.read.side_effect = [None, None, {"focused": True}]
        observer = EdgeObserver(self.tab, page, self.native, self.automation, Mock(), Mock(),
                                {"profile": {}, "elements": [], "layers": []})
        observer.guard = Mock()
        self.assertEqual(observer._read(), {"focused": True})
        self.assertEqual(page.read.call_count, 3)
        self.assertGreaterEqual(observer.guard.call_count, 6)
        self.automation.click.assert_not_called()

        page.read = Mock(return_value=None)
        with patch('observer.monotonic_ms', side_effect=[0, 3000]):
            with self.assertRaises(DesktopUnavailable) as error:
                observer._read()
        self.assertEqual(error.exception.code, 'PAGE_OBSERVATION_TIMEOUT')
