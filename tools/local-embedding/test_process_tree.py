import os
from pathlib import Path
import socket
import sys
import tempfile
import time
import unittest

from process_tree import OwnedProcess


class ProcessTreeTest(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "Windows uses kill-on-close Job objects")
    def test_early_launcher_exit_does_not_leave_a_descendant(self):
        worker = ("import pathlib,socket,sys,time; s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(1); "
                  "pathlib.Path(sys.argv[1]).write_text(str(s.getsockname()[1])); time.sleep(20)")
        launcher = ("import pathlib,subprocess,sys,time; p=pathlib.Path(sys.argv[2]); "
                    "subprocess.Popen([sys.executable,'-c',sys.argv[1],str(p)]); "
                    "\nwhile not p.exists() or not p.stat().st_size: time.sleep(.01)")
        with tempfile.TemporaryDirectory() as d:
            marker = Path(d) / 'port'
            tree = OwnedProcess([sys.executable, '-c', launcher, worker, str(marker)], os.environ.copy())
            try:
                self.assertEqual(tree.process.wait(timeout=5), 0)
                port = int(marker.read_text())
                tree.process.stdin.close()
                deadline = time.monotonic() + 2
                while True:
                    try:
                        with socket.socket() as probe:
                            probe.bind(('127.0.0.1', port))
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            self.fail('descendant still listening after launcher exit')
                        time.sleep(.025)
            finally:
                tree.close()

    @unittest.skipIf(os.name == "nt", "POSIX launcher supervisor")
    def test_launcher_failure_preserves_its_exit_status(self):
        tree = OwnedProcess([sys.executable, "-c", "raise SystemExit(17)"], os.environ.copy())
        try:
            self.assertEqual(tree.process.wait(timeout=5), 17)
        finally:
            tree.close()

    @unittest.skipIf(os.name == "nt", "Windows uses kill-on-close Job objects")
    def test_owner_eof_stops_the_whole_private_session(self):
        worker = (
            "import os,pathlib,signal,socket,sys,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); "
            "s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(1); p=pathlib.Path(sys.argv[1]); "
            "t=p.with_suffix('.tmp'); t.write_text(str(s.getsockname()[1])); t.replace(p); time.sleep(20)"
        )
        with tempfile.TemporaryDirectory() as d:
            marker = Path(d) / 'port'
            tree = OwnedProcess([sys.executable, '-c', worker, str(marker)], os.environ.copy())
            try:
                until = time.monotonic() + 5
                while not marker.exists() and time.monotonic() < until:
                    time.sleep(.025)
                port = int(marker.read_text())
                tree.process.stdin.close()  # Same EOF as an abrupt owner exit.
                tree.process.wait(timeout=3)
                until = time.monotonic() + 2
                while time.monotonic() < until:
                    with socket.socket() as test:
                        try:
                            test.bind(('127.0.0.1', port))
                        except OSError:
                            pass
                        else:
                            break
                    time.sleep(.025)
                else:
                    self.fail('private worker kept listening after owner EOF')
            finally:
                tree.close()

    def test_closing_server_also_stops_its_launcher_child(self):
        listener = (
            "import pathlib,socket,sys,time; s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(4); "
            "p=pathlib.Path(sys.argv[1]); t=p.with_suffix('.tmp'); t.write_text(str(s.getsockname()[1])); "
            "t.replace(p); conn,addr=s.accept(); time.sleep(12)"
        )
        launcher = (
            "import subprocess,sys,time; "
            "subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]]); time.sleep(12)"
        )
        with tempfile.TemporaryDirectory() as d:
            marker = Path(d) / "port"
            tree = OwnedProcess([sys.executable, "-c", launcher, listener, str(marker)], os.environ.copy())
            try:
                deadline = time.monotonic() + 6
                while not marker.exists() and time.monotonic() < deadline:
                    time.sleep(.025)
                self.assertTrue(marker.exists())
                port = int(marker.read_text())
                with socket.create_connection(('127.0.0.1', port), timeout=1) as client:
                    if tree.job is not None:
                        self.assertTrue(tree.job.owns_tcp_peer(client))
                        with socket.socket() as separate:
                            separate.bind(('127.0.0.1', 0))
                            separate.listen(1)
                            with socket.create_connection(separate.getsockname(), timeout=1) as unrelated:
                                accepted, _ = separate.accept()
                                with accepted:
                                    self.assertFalse(tree.job.owns_tcp_peer(unrelated))
                with socket.socket() as probe, self.assertRaises(OSError):
                    probe.bind(("127.0.0.1", port))
            finally:
                tree.close()
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                with socket.socket() as probe:
                    try:
                        probe.bind(("127.0.0.1", port))
                        return
                    except OSError:
                        pass
                time.sleep(.05)
            self.fail("launcher descendant still owns its listening socket")
