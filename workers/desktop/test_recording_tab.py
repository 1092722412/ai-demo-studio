"""使用合成 Edge 窗口和标签检查录制输入归属。"""
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from native import DesktopUnavailable
from main import valid_recording_url
from observer import RecordingPage, RecordingTab


class RecordingTabTests(unittest.TestCase):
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
        self.tab.open(address)
        self.native.open_edge_tab.assert_called_once_with(17, 'http://ops-demo.test/#__studio_record=sample&entry=%23workspace')
        self.assertEqual(page.endpoint, 'http://127.0.0.1:5555/__studio_record/worker')
        self.assertTrue(valid_recording_url(url))
        self.assertTrue(valid_recording_url('http://127.0.0.1:5555/'))
        for invalid in ['http://192.0.2.10:5555/', 'http://ops-demo.test:5555/', 'https://ops-demo.test:5555/',
                        'http://user@ops-demo.test:5555/', 'http://ops-demo.test:5555/demo']:
            self.assertFalse(valid_recording_url(invalid))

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

    def test_no_edge_window_does_not_emit_input(self):
        self.native.foreground_edge.return_value = None
        with self.assertRaises(DesktopUnavailable):
            self.tab.open('http://127.0.0.1:5555/')
        self.automation.hotkey.assert_not_called()
        self.native.open_edge_tab.assert_not_called()
