"""include/vk_profile.py: the profile run's CPU helper and its inference-only TensorRT measurement.

The CPU helper is for Windows (GetProcessTimes); off Windows it reads /proc,
which is what runs here. The TensorRT measurement needs a GPU and an engine:
set VK_PROFILE_ENGINE to an engine file (and VK_PROFILE_SIZE to WxH) to run it.

    data/vapoursynth-portable/bin/python -m unittest scripts/tests/test_vk_profile.py -v
"""
import io
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))
import vk_profile  # noqa: E402


class InputShape(unittest.TestCase):
    def test_static_shape_is_the_engines(self):
        self.assertEqual(vk_profile.input_shape([1, 21, 360, 640], None, 1920, 1080), [1, 21, 360, 640])

    def test_dynamic_shape_takes_the_stage_resolution(self):
        profile = ([1, 27, 64, 64], [1, 27, 720, 1280], [1, 27, 2160, 3840])
        self.assertEqual(vk_profile.input_shape([1, 27, -1, -1], profile, 768, 448), [1, 27, 448, 768])

    def test_other_dynamic_dimensions_take_the_optimum(self):
        profile = ([1, 3, 64, 64], [2, 3, 720, 1280], [4, 3, 2160, 3840])
        self.assertEqual(vk_profile.input_shape([-1, 3, -1, -1], profile, 640, 360), [2, 3, 360, 640])

    def test_a_size_outside_the_profile_is_refused(self):
        profile = ([1, 3, 64, 64], [1, 3, 720, 1280], [1, 3, 1080, 1920])
        with self.assertRaisesRegex(ValueError, "does not take 3840x2160"):
            vk_profile.input_shape([1, 3, -1, -1], profile, 3840, 2160)

    def test_a_dynamic_shape_needs_a_profile(self):
        with self.assertRaises(ValueError):
            vk_profile.input_shape([1, 3, -1, -1], None, 640, 360)


@unittest.skipUnless(sys.platform.startswith("linux"), "reads /proc off Windows")
class WatchCpu(unittest.TestCase):
    def test_prints_cpu_seconds_per_pid_until_the_processes_exit(self):
        busy = subprocess.Popen([sys.executable, "-c", "import time\nend = time.time() + 0.8\nwhile time.time() < end: pass"])
        out = io.StringIO()

        class Open(io.StringIO):
            def read(self, *args):  # input never closes
                time.sleep(60)
                return ""

        started = time.time()
        vk_profile.watch_cpu(100, [busy.pid], out=out, stdin=Open())
        busy.wait()
        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertGreater(len(lines), 3)
        self.assertLess(time.time() - started, 5)
        seconds = [line[str(busy.pid)] for line in lines if str(busy.pid) in line]
        self.assertEqual(seconds, sorted(seconds))
        self.assertGreater(seconds[-1], 0.2)

    def test_stops_when_its_input_closes(self):
        out = io.StringIO()
        started = time.time()
        vk_profile.watch_cpu(10_000, [os.getpid()], out=out, stdin=io.StringIO(""))
        self.assertLess(time.time() - started, 5)
        self.assertIn(str(os.getpid()), json.loads(out.getvalue().splitlines()[-1]))

    def test_runs_as_the_app_starts_it(self):
        busy = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.5)"])
        helper = Path(vk_profile.__file__)
        result = subprocess.run([sys.executable, "-I", str(helper), "cpu", "100", str(busy.pid)], input="", capture_output=True, text=True, timeout=30)
        busy.wait()
        self.assertEqual(result.returncode, 0)
        self.assertIn(str(busy.pid), json.loads(result.stdout.splitlines()[0]))


@unittest.skipUnless(os.environ.get("VK_PROFILE_ENGINE"), "set VK_PROFILE_ENGINE to an engine to measure")
class BenchTrt(unittest.TestCase):
    def test_measures_inference_alone(self):
        width, height = (int(n) for n in os.environ.get("VK_PROFILE_SIZE", "640x360").split("x"))
        result = vk_profile.bench_trt(os.environ["VK_PROFILE_ENGINE"], width, height, 2, 0.5)
        self.assertGreater(result["fps"], 0)
        self.assertGreater(result["msPerInference"], 0)
        self.assertEqual(result["streams"], 2)


class Usage(unittest.TestCase):
    def test_an_unknown_command_is_refused(self):
        self.assertEqual(vk_profile.main(["what"]), 2)

    def test_a_failed_measurement_prints_its_error(self):
        result = subprocess.run([sys.executable, "-I", vk_profile.__file__, "trt", "/no/such.engine", "640", "360", "1"], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 1)
        self.assertIn("error", json.loads(result.stdout.splitlines()[-1]))


if __name__ == "__main__":
    unittest.main()
