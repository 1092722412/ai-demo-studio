"""使用合成值检查坐标、旁白保留时间和 FFmpeg 时间基准。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from capture import desktop_input_args, sync_samples
from main import prepare_data, run_steps, StopRequested
from native import DesktopUnavailable, RecordingScreen
from observer import EdgeObserver, map_rect, step_end_ms, StepError


class DesktopMathTests(unittest.TestCase):
    def test_maps_physical_viewport_with_offset_and_scale(self):
        rect = {"x": 24, "y": 40, "width": 80, "height": 32}
        self.assertEqual(map_rect(rect, (120, 150, 1200, 800), (960, 640), (0, 0, 1920, 1080)),
                         {"x": 150, "y": 200, "width": 100, "height": 40})

    def test_rejects_clipped_targets_and_unreliable_scale(self):
        rect = {"x": 941, "y": 10, "width": 20, "height": 10}
        with self.assertRaises(ValueError):
            map_rect(rect, (120, 150, 1200, 800), (960, 640), (0, 0, 1920, 1080))
        with self.assertRaises(ValueError):
            map_rect({**rect, "x": 4}, (120, 150, 1200, 700), (960, 640), (0, 0, 1920, 1080))

    def test_maps_negative_monitor_coordinates_and_captures_its_bounds(self):
        bounds = (-1080, -412, 1080, 2560)
        css = {"x": 24, "y": 40, "width": 80, "height": 32}
        self.assertEqual(map_rect(css, (-1000, -300, 1000, 800), (800, 640), bounds),
                         {"x": -970, "y": -250, "width": 100, "height": 40})
        self.assertEqual(desktop_input_args(bounds, 30), [
            "-f", "gdigrab", "-draw_mouse", "1", "-framerate", "30", "-offset_x", "-1080",
            "-offset_y", "-412", "-video_size", "1080x2560", "-i", "desktop"])
        with self.assertRaises(ValueError):
            map_rect(css, (-999, -300, 1000, 800), (800, 640), bounds)

    def test_hold_covers_narration_at_its_own_anchor(self):
        self.assertEqual(step_end_ms(1000, 1200, 100, [300, 500], [250]), 2550)
        self.assertEqual(step_end_ms(250, 1500, 500, [600, 500], [700, 200]), 2900)
        self.assertEqual(step_end_ms(250, 900, 1600, [1100], [700]), 3000)
        self.assertEqual(step_end_ms(1000, 1200, 800, [], [250]), 2500)

    def test_uses_frame_pts_for_zero_point_and_elapsed_video(self):
        self.assertEqual(sync_samples(1_700_000_000_500_000, 1_700_000_001_700_000,
                                      (1_700_000_000_000, 10000), (1_700_000_002_000, 12000)),
                         [{"monotonicMs": 10500, "videoMs": 0}, {"monotonicMs": 11700, "videoMs": 1200}])

    def test_rejects_wall_clock_jump_or_session_relative_pts(self):
        with self.assertRaises(ValueError):
            sync_samples(1_700_000_000_500_000, 1_700_000_001_700_000,
                         (1_700_000_000_000, 10000), (1_700_000_003_000, 12000))
        with self.assertRaises(ValueError):
            sync_samples(0, 1_200_000, (1_700_000_000_000, 10000), (1_700_000_002_000, 12000))


class InputBoundaryTests(unittest.TestCase):
    def test_fast_verification_does_not_shorten_or_move_narration_anchors(self):
        control, observer = Mock(), Mock()
        step = {"id": "read", "actions": [], "checks": [{}], "timeoutMs": 1000, "holdMs": 500}
        plan = {"steps": [step], "narration": [{"id": "intro", "stepId": "read", "anchor": "start"},
                                              {"id": "line", "stepId": "read", "anchor": "verified"}]}
        audio = [{"narrationId": "intro", "durationMs": 1100}, {"narrationId": "line", "durationMs": 700}]
        with patch("main.monotonic_ms", return_value=250) as clock:
            def check(_):
                clock.return_value = 900
                return {"passed": True}

            def pause(duration, guard):
                clock.return_value += duration

            observer.check.side_effect = check
            control.pause.side_effect = pause
            run_steps(control, observer, plan, audio, [])
        self.assertEqual([call.kwargs["monotonicMs"] for call in control.emit.call_args_list], [250, 900, 2550])

    def observer(self):
        observer = EdgeObserver.__new__(EdgeObserver)
        observer.profile = {"moveMs": 100, "preClickMs": 50}
        observer.input = Mock()
        observer.input.position.return_value = (30, 30)
        observer.guard = Mock()
        observer.control = Mock()
        observer.tab = Mock()
        observer._move = Mock()
        return observer

    def test_rehearsal_runs_checks_and_annotation_anchors_without_media_hold(self):
        control = Mock()
        observer = Mock()
        observer.check.return_value = {"passed": True}
        step = {"id": "read", "actions": [{"op": "observe", "target": "value"}],
                "checks": [{"op": "value", "target": "value", "expected": "示例"}],
                "timeoutMs": 1234, "holdMs": 9000}
        plan = {"steps": [step], "narration": [{"id": "speech", "stepId": "read", "anchor": "verified"}]}
        run_steps(control, observer, plan, [], [], rehearsal=True)
        observer.action.assert_called_once_with(step["actions"][0], 1234)
        observer.check.assert_called_once_with(step["checks"][0])
        self.assertEqual([call.args for call in observer.rects.call_args_list], [("read", "start"), ("read", "verified")])
        self.assertEqual([call.args[0] for call in control.emit.call_args_list], ["step.started", "step.verified", "step.finished"])
        control.pause.assert_not_called()

    def test_click_never_dispatches_after_cancel_during_pause(self):
        observer = self.observer()
        observer._position = Mock(return_value=({"x": 20, "y": 20, "width": 20, "height": 20}, {"disabled": False}))
        observer.control.pause.side_effect = StopRequested()
        with self.assertRaises(StopRequested):
            observer.action({"op": "click", "target": "save"})
        observer.input.click.assert_not_called()

    def test_click_never_dispatches_when_layout_moves(self):
        observer = self.observer()
        box = {"x": 20, "y": 20, "width": 20, "height": 20}
        state = {"disabled": False}
        observer.input.position.side_effect = [(30, 30), (35, 30), (40, 30)]
        observer._position = Mock(side_effect=[({**box, "x": x}, state) for x in (20, 25, 30, 35)])
        with self.assertRaises(StepError):
            observer.action({"op": "click", "target": "save"})
        observer.input.click.assert_not_called()

    def test_click_reaims_at_a_control_after_one_layout_shift(self):
        observer = self.observer()
        box = {"x": 20, "y": 20, "width": 20, "height": 20}
        moved = {**box, "x": 27}
        state = {"disabled": False}
        observer._position = Mock(side_effect=[(box, state), (moved, state), (moved, state)])
        observer.input.position.side_effect = [(30, 30), (37, 30)]
        observer.action({"op": "click", "target": "save"})
        self.assertEqual([call.args[0] for call in observer._move.call_args_list], [(30, 30), (37, 30)])
        observer.input.click.assert_called_once_with()

    def test_pointer_moved_by_user_stops_without_reaiming_or_clicking(self):
        observer = self.observer()
        observer._position = Mock(return_value=({"x": 20, "y": 20, "width": 20, "height": 20}, {"disabled": False}))
        observer.input.position.return_value = (100, 100)
        with self.assertRaises(DesktopUnavailable) as error:
            observer.action({"op": "click", "target": "save"})
        self.assertEqual(error.exception.code, "POINTER_MOVED")
        observer._move.assert_called_once()
        observer.input.click.assert_not_called()

    def test_replace_ascii_dispatches_exact_text_and_checks_it_before_continuing(self):
        observer = self.observer()
        observer.native = Mock()
        observer._position = Mock(return_value=({"x": 20, "y": 20, "width": 20, "height": 20},
                                               {"disabled": False, "editable": True, "focused": True}))
        observer._assert_edit_focus = Mock(return_value="203.0.113.0/24")
        observer.action({"op": "replaceAscii", "target": "prefix", "text": "203.0.113.0/24"})
        self.assertEqual([call.args[0] for call in observer.native.write_ascii.call_args_list], list("203.0.113.0/24"))
        observer.input.write.assert_not_called()
        observer._assert_edit_focus.return_value = "错误值"
        with self.assertRaises(StepError) as error:
            observer.action({"op": "replaceAscii", "target": "prefix", "text": "203.0.113.0/24"})
        self.assertEqual(error.exception.checks[0]["actual"], "错误值")

    def test_markers_are_relative_to_the_recorded_screen(self):
        observer = self.observer()
        observer.screen = RecordingScreen(1, (-1080, -412, 1080, 2560), 120, ())
        observer.layers = [{"type": "box", "stepId": "s", "anchor": "start", "target": "save"}]
        observer._position = Mock(return_value=({"x": -970, "y": -250, "width": 100, "height": 40}, {}))
        self.assertEqual(observer.rects("s", "start"), [{"target": "save", "rectPx": {
            "x": 110, "y": 162, "width": 100, "height": 40}}])

    def test_guard_stops_when_window_moves_to_another_screen_or_dpi_changes(self):
        observer = self.observer()
        observer.hwnd = 17
        observer.screen = RecordingScreen(1, (-1080, -412, 1080, 2560), 120, ())
        observer.capture = None
        observer.native = Mock()
        observer.native.get_foreground.return_value = observer.hwnd
        for changed in (RecordingScreen(2, (0, 0, 3840, 2160), 120, ()),
                        RecordingScreen(1, observer.screen.bounds, 144, ())):
            observer.native.screen.return_value = changed
            with self.assertRaises(DesktopUnavailable) as error:
                EdgeObserver.guard(observer)
            self.assertEqual(error.exception.code, "DISPLAY_CHANGED")

    def test_refresh_waits_for_a_new_document_before_returning(self):
        observer = self.observer()
        observer._position = Mock(return_value=({}, {}))
        observer._read = Mock(side_effect=[{"document": 1}, StepError(), {"document": 1, "focused": True},
                                           {"document": 2, "focused": True}])
        observer.action({"op": "refresh", "target": "workspace"})
        observer.input.press.assert_called_once_with("f5")
        self.assertEqual(observer._read.call_count, 4)

    def test_prepare_calibrates_without_operating_devtools(self):
        observer = self.observer()
        observer.page = Mock()
        observer.native = Mock()
        observer.hwnd = 17
        observer._read = Mock()
        observer._viewport = Mock()
        observer.prepare()
        observer.native.screen.assert_called_once_with(17)
        observer._read.assert_called_once_with()
        observer._viewport.assert_called_once_with(observer._read.return_value)
        self.assertEqual(observer.input.mock_calls, [])

    def test_preparation_retries_transient_frame_and_viewport_checks(self):
        observer = self.observer()
        observer.page = Mock()
        observer.native = Mock()
        observer.native.foreground_edge.return_value = 17
        observer.hwnd = 17
        observer._read = Mock(side_effect=[StepError(), object(), object()])
        observer._viewport = Mock(side_effect=[DesktopUnavailable("视口未就绪", "VIEWPORT_UNAVAILABLE"), None])
        observer.prepare()
        self.assertEqual(observer._read.call_count, 3)
        self.assertEqual(observer._viewport.call_count, 2)

    def test_select_check_compares_value_instead_of_visible_text(self):
        observer = self.observer()
        observer._read = Mock(return_value={"count": 1, "state": {"value": "one", "text": "第一项"}})
        self.assertTrue(observer.check({"target": "device", "op": "value", "expected": "one"})["passed"])
        self.assertFalse(observer.check({"target": "device", "op": "value", "expected": "第一项"})["passed"])

    def test_explicit_data_strategies_only_write_project_state(self):
        with TemporaryDirectory() as directory:
            state = Path(directory, "state.json")
            seed = Path(directory, "seed.json")
            state.write_text('{"current":true}', encoding="utf-8")
            seed.write_text('{"seed":true}', encoding="utf-8")
            target = {"data": {"statePath": str(state), "seedPath": str(seed)}}
            control = Mock()
            prepare_data({"strategy": "keep"}, target, control)
            self.assertEqual(json.loads(state.read_bytes()), {"current": True})
            prepare_data({"strategy": "seed"}, target, control)
            self.assertEqual(json.loads(state.read_bytes()), {"seed": True})
            prepare_data({"strategy": "custom", "state": [{"value": "合成"}]}, target, control)
            self.assertEqual(json.loads(state.read_bytes()), [{"value": "合成"}])
            self.assertEqual(json.loads(seed.read_bytes()), {"seed": True})


if __name__ == "__main__":
    unittest.main()
