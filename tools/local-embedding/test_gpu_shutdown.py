import subprocess
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from gpu import CudaBackend, TelemetryProcess


class CudaShutdownTest(unittest.TestCase):
    def test_header_delivered_after_deadline_is_refused_even_before_timer_callback(self):
        backend = CudaBackend.__new__(CudaBackend)
        backend.stopping = threading.Event()
        backend.failed = None
        backend.deadline = time.monotonic() - 1
        backend.read = lambda size: bytes(size)
        backend.cancel = Mock()
        with patch("gpu.threading.Timer"), self.assertRaisesRegex(RuntimeError, "expired"):
            backend.read_header()
        backend.cancel.assert_called_once()

    def test_worker_cleanup_runs_when_sensor_stop_raises(self):
        backend = CudaBackend.__new__(CudaBackend)
        backend.quit = threading.Event()
        backend.sensor = Mock()
        backend.sensor.stop.side_effect = OSError("fixture sensor failure")
        backend.close_worker = Mock()
        with self.assertRaises(OSError):
            backend.close()
        backend.close_worker.assert_called_once()

    def test_unresponsive_native_sensor_has_bounded_sample_and_shutdown(self):
        sensor = TelemetryProcess([sys.executable, "-c", "import time; time.sleep(60)"])
        start = time.monotonic()
        try:
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                sensor.sample(.1)
        finally:
            sensor.stop()
            sensor.close()
        self.assertIsNotNone(sensor.child.poll())
        self.assertLess(time.monotonic() - start, 5)

    def test_header_timeout_is_independent_of_monitor(self):
        backend = CudaBackend.__new__(CudaBackend)
        backend.control = SimpleNamespace(duty=0, stop=0)
        backend.stopping = threading.Event()
        backend.failed = None
        backend.process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], stdout=subprocess.PIPE)
        try:
            backend.deadline = time.monotonic() + .2
            with self.assertRaisesRegex(RuntimeError, "worker exited"):
                backend.read_header()
            backend.process.wait(timeout=3)
            self.assertEqual(backend.control.stop, 1)
        finally:
            backend.process.kill()
            backend.process.wait(timeout=3)
            backend.process.stdout.close()
