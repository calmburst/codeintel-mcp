"""Own a native server and any processes its binary launcher creates."""
import contextlib
import ctypes
import os
from pathlib import Path
import signal
import select
import socket
import struct
import subprocess
import sys
import threading


class WindowsJob:
    """Assign the gated bootstrap before it can create a descendant."""
    def __init__(self):
        from ctypes import wintypes as w
        size = ctypes.c_size_t

        class Basic(ctypes.Structure):
            _fields_ = [("processTime", ctypes.c_int64), ("jobTime", ctypes.c_int64), ("flags", w.DWORD),
                        ("minimumWS", size), ("maximumWS", size), ("activeLimit", w.DWORD),
                        ("affinity", size), ("priority", w.DWORD), ("scheduling", w.DWORD)]

        class Limits(ctypes.Structure):
            _fields_ = [("basic", Basic), ("ioCounters", ctypes.c_uint64 * 6), ("memoryLimits", size * 4)]

        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
        self.api.CreateJobObjectW.restype = w.HANDLE
        self.api.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
        self.api.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
        self.api.OpenProcess.restype = w.HANDLE
        self.api.IsProcessInJob.argtypes = [w.HANDLE, w.HANDLE, ctypes.POINTER(w.BOOL)]
        self._handle_lock = threading.Lock()
        self.api.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        self.api.CloseHandle.argtypes = [w.HANDLE]
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = Limits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise error

    def attach(self, pid):
        process = self.api.OpenProcess(0x0101, False, pid)  # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        if not process:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not self.api.AssignProcessToJobObject(self.handle, process):
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            self.api.CloseHandle(process)

    def owns_tcp_peer(self, sock):
        """Check the server side of this established IPv4 connection, not just its listening port."""
        from ctypes import wintypes as w
        query = ctypes.WinDLL("iphlpapi").GetExtendedTcpTable
        query.argtypes = [ctypes.c_void_p, ctypes.POINTER(w.DWORD), w.BOOL, w.ULONG, w.ULONG, w.ULONG]
        size = w.DWORD()
        table = None
        for _ in range(4):
            status = query(table, ctypes.byref(size), False, socket.AF_INET, 4, 0)  # TCP_TABLE_OWNER_PID_CONNECTIONS
            if status == 0 and table is not None:
                break
            if status != 122:  # ERROR_INSUFFICIENT_BUFFER
                return False
            table = ctypes.create_string_buffer(size.value)
        else:
            return False
        def endpoint(addr):
            return int.from_bytes(socket.inet_aton(addr[0]), sys.byteorder), socket.htons(addr[1])
        target = (*endpoint(sock.getpeername()), *endpoint(sock.getsockname()))
        count, = struct.unpack_from("=I", table)
        for i in range(count):
            state, local_ip, local_port, remote_ip, remote_port, pid = struct.unpack_from("=6I", table, 4 + 24*i)
            if state != 5 or (local_ip, local_port, remote_ip, remote_port) != target:
                continue
            with self._handle_lock:
                if not self.handle:
                    return False
                proc = self.api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
                if not proc:
                    return False
                try:
                    owned = w.BOOL()
                    return bool(self.api.IsProcessInJob(proc, self.handle, ctypes.byref(owned)) and owned.value)
                finally:
                    self.api.CloseHandle(proc)
        return False

    def close(self):
        with self._handle_lock:
            if self.handle:
                self.api.CloseHandle(self.handle)
                self.handle = None


class OwnedProcess:
    def __init__(self, args, env):
        self.job = WindowsJob() if os.name == "nt" else None
        self.process = None
        try:
            self.process = subprocess.Popen(
                [sys.executable, "-B", str(Path(__file__).resolve()), *args], env=env, stdin=subprocess.PIPE,
                stdout=sys.stderr, stderr=sys.stderr, start_new_session=self.job is None,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if self.job:
                self.job.attach(self.process.pid)
            self.process.stdin.write(b"1")
            self.process.stdin.flush()
        except BaseException:
            self.close()
            raise

    def poll(self):
        return self.process.poll()

    def close(self):
        if getattr(self, "_closed", False):
            return
        self._closed = True
        if self.process is not None:
            with contextlib.suppress(OSError):
                self.process.stdin.close()
        if self.job:
            self.job.close()
        if self.process is not None:
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=5)


def supervise_posix(argv):
    """Keep the supervisor outside the launcher's group so it can return its status."""
    stopped = False

    def request_stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, request_stop)
    launcher = subprocess.Popen(argv, stdin=subprocess.DEVNULL, start_new_session=True)
    try:
        while not stopped:
            if hasattr(os, 'waitid') and hasattr(os, 'WNOWAIT'):
                # Leave the group leader unreaped until after killpg, reserving its PID.
                if os.waitid(os.P_PID, launcher.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                    break
            elif launcher.poll() is not None:
                break
            readable, _, _ = select.select([sys.stdin.fileno()], [], [], .1)
            if readable and not os.read(sys.stdin.fileno(), 1):
                break
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(launcher.pid, signal.SIGKILL)
        code = launcher.wait()
    return code


if __name__ == "__main__":
    if os.read(sys.stdin.fileno(), 1) != b"1":
        sys.exit(1)
    if os.name != "nt":
        if os.getsid(0) != os.getpid():
            sys.exit("private worker bootstrap requires its own session")
        sys.exit(supervise_posix(sys.argv[1:]))
    sys.exit(subprocess.call(sys.argv[1:], stdin=subprocess.DEVNULL,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)))
