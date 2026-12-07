"""Own one guarded CUDA worker. All model calls are serialized by the HTTP service."""
import contextlib
import queue
import os
from pathlib import Path
from multiprocessing import shared_memory
import struct
import subprocess
import sys
import threading
import time

from governor import GpuPolicy, Nvml, SharedControl, system_tick_ms


def sample_nvml():
    # The control pipe also releases a sensor owned by a parent that exits abruptly.
    def watch_parent():
        os.read(sys.stdin.fileno(), 1)
        os._exit(0)
    threading.Thread(target=watch_parent, daemon=True).start()
    sensor = Nvml()
    try:
        while True:
            stamp = time.monotonic()
            temp, util = sensor.sample()
            sys.stdout.buffer.write(struct.pack("<dii", stamp, temp, util))
            sys.stdout.buffer.flush()
            time.sleep(.045)
    finally:
        sensor.close()


class TelemetryProcess:
    def __init__(self, command=None):
        self.child = subprocess.Popen(command or [sys.executable, "-B", str(Path(__file__).resolve()), "--telemetry"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.samples = queue.Queue(maxsize=1)
        self.receiver = threading.Thread(target=self.receive, daemon=True)
        self.receiver.start()

    def receive(self):
        while True:
            frame = self.child.stdout.read(16)
            value = struct.unpack("<dii", frame) if len(frame) == 16 else None
            # Keep only the newest observation; a backlog is not fresh telemetry.
            with contextlib.suppress(queue.Empty):
                self.samples.get_nowait()
            self.samples.put_nowait(value)
            if value is None:
                return

    def sample(self, timeout, stopping=None):
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0 or (stopping is not None and stopping.is_set()):
                raise RuntimeError("CUDA telemetry timed out or stopped")
            try:
                value = self.samples.get(timeout=min(.1, left))
                break
            except queue.Empty:
                continue
        if value is None:
            raise RuntimeError("CUDA telemetry process exited")
        stamp, temp, util = value
        if time.monotonic() - stamp > .6:
            raise RuntimeError("CUDA telemetry expired")
        return temp, util

    def stop(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait(timeout=3)
        self.receiver.join(timeout=3)

    def close(self):
        self.child.stdin.close()
        if not self.receiver.is_alive():
            self.child.stdout.close()


class CudaBackend:
    def __init__(self, cfg, stopping):
        self.cfg = cfg
        self.stopping = stopping
        self.policy = GpuPolicy(cfg["gpuPercent"], cfg["maxGpuTemperatureC"])
        self.sensor = TelemetryProcess()
        self.memory = shared_memory.SharedMemory(create=True, size=16)
        self.control = SharedControl.from_buffer(self.memory.buf)
        self.process = None
        self.failed = None
        self.busy = False
        self.deadline = 0.0
        self.last_sample = time.monotonic()
        self.metrics = {}
        self.quit = threading.Event()
        self.observer = threading.Thread(target=self.monitor, daemon=True)
        self.observer.start()
        try:
            self.start()
        except BaseException:
            self.close()
            raise

    def start(self):
        if not self.cfg["backendDir"]:
            raise ValueError("localEmbedding.backendDir must name the llama.cpp CUDA library directory")
        binary_dir = Path(self.cfg["backendDir"]).resolve(strict=True)
        if not binary_dir.is_dir():
            raise ValueError("localEmbedding.backendDir must be a directory")
        until = time.monotonic() + 90
        while not self.metrics.get("coldAdmission"):
            if self.stopping.is_set() or self.failed or time.monotonic() >= until:
                raise RuntimeError(self.failed or "GPU did not cool or become available for startup")
            time.sleep(.1)
        # Loading tensors uses the primary context. Compute streams are created
        # inside the partition and their ownership is checked on every forward.
        env = os.environ.copy()
        dll_var = "PATH" if os.name == "nt" else "LD_LIBRARY_PATH"
        env[dll_var] = os.pathsep.join([str(binary_dir), *(part for part in env.get(dll_var, "").split(os.pathsep) if part)])
        pool = {"mean": "1", "cls": "2", "last": "3"}[self.cfg["pooling"]]
        self.busy = True
        self.deadline = time.monotonic() + 120
        self.process = subprocess.Popen([
            self.cfg["worker"], str(binary_dir), self.cfg["modelPath"], pool, str(self.cfg["dim"]),
            self.memory.name, str(self.cfg["contextTokens"]), str(self.cfg["gpuPercent"]), str(self.cfg["threads"]),
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        dim, assigned, total = self.read_header()
        if dim != self.cfg["dim"] or not 0 < assigned <= total or assigned * 100 > total * self.cfg["gpuPercent"]:
            raise RuntimeError("CUDA worker reported incompatible dimensions or SM allocation")
        self.partition = {"assignedSM": assigned, "totalSM": total}
        self.proof = {}
        self.embed(self.cfg["queryPrefix"] + "find a function")
        self.embed(self.cfg["documentPrefix"] + "function ready() {}")

    def read_header(self):
        startup_watchdog = threading.Timer(max(0, self.deadline - time.monotonic()), self.cancel)
        startup_watchdog.daemon = True
        startup_watchdog.start()
        try:
            if self.failed or self.stopping.is_set():
                raise RuntimeError(self.failed or "embedding service is stopping")
            header = struct.unpack("<iII", self.read(12))
            if self.failed or self.stopping.is_set() or time.monotonic() >= self.deadline:
                self.cancel()
                raise RuntimeError(self.failed or "CUDA startup header expired or stopped")
            return header
        finally:
            startup_watchdog.cancel()
            startup_watchdog.join()

    def monitor(self):
        last = time.monotonic()
        last_active = last
        warm = 60.0
        try:
            while not self.quit.is_set():
                if self.stopping.is_set():
                    if self.busy:
                        raise RuntimeError("embedding service is stopping")
                    break
                temp, util = self.sensor.sample(.5 if self.metrics else 10, self.quit)
                now = time.monotonic()
                if self.busy:
                    if now - last > .6:
                        raise RuntimeError("lost continuous GPU telemetry")
                    if now >= self.deadline:
                        raise RuntimeError("CUDA work timed out suspended or executing")
                    last_active = now
                    warm = min(self.policy.ceiling, warm + (now - last) * 36)
                elif now - last_active > 3:
                    warm = 60.0
                # When idle there is no work on the native input pipe. Keep a fresh,
                # bounded permit so a newly arrived query needn't wait for another sample.
                duty = (0 if not self.busy and temp >= self.policy.stop_c else
                        self.policy.permit(now, temp, util, int(warm)))
                self.metrics = {"temperatureC": temp, "gpuUtilizationPercent": util,
                                "coldAdmission": temp <= self.policy.stop_c - 6 and util < self.cfg["gpuPercent"],
                                "pausedForTemperature": self.policy.heat_hold or temp >= self.policy.stop_c,
                                "pausedForUtilization": self.policy.util_hold, "stopTemperatureC": self.policy.stop_c}
                self.control.duty = duty
                self.control.heartbeat = system_tick_ms()
                self.last_sample = now
                last = now
        except Exception as exc:
            if self.quit.is_set():
                return
            self.failed = str(exc)
            print(f"CodeIntel CUDA supervisor: {exc}", file=sys.stderr, flush=True)
            self.control.duty = 0
            self.control.stop = 1
            self.cancel()

    def read(self, size):
        data = self.process.stdout.read(size)
        if len(data) != size:
            raise RuntimeError(self.failed or "CUDA worker exited (see its stderr)")
        return data

    def embed(self, text, *, deadline=None):
        if self.stopping.is_set() or self.quit.is_set() or self.failed or self.process.poll() is not None:
            raise RuntimeError(self.failed or "CUDA worker is not running")
        if self.metrics.get("temperatureC", self.policy.stop_c) >= self.policy.stop_c:
            raise RuntimeError("GPU is too hot to admit work")
        if time.monotonic() - self.last_sample > .6:
            raise RuntimeError("GPU telemetry is not current")
        data = text.encode("utf-8")
        if not 0 < len(data) <= 100_000:
            raise ValueError("invalid input byte length")
        self.deadline = min(time.monotonic() + 120, deadline) if deadline is not None else time.monotonic() + 120
        if self.deadline <= time.monotonic():
            raise RuntimeError("CUDA embedding deadline")
        self.busy = True
        watchdog = threading.Timer(max(0, self.deadline - time.monotonic()), self.cancel)
        watchdog.daemon = True
        watchdog.start()
        try:
            self.process.stdin.write(struct.pack("<i", -len(data)) + data)
            self.process.stdin.flush()
            tokens = struct.unpack("<i", self.read(4))[0]
            if tokens > self.cfg["contextTokens"]:
                raise ValueError(f"{tokens} tokens exceed localEmbedding.contextTokens")
            self.process.stdin.write(struct.pack("<i", len(data)) + data)
            self.process.stdin.flush()
            actual, groups, active, rest, _, launches, streams = struct.unpack("<iidddQI", self.read(44))
            if actual != tokens or groups == 0 or launches == 0 or streams == 0 or rest + 1e-6 < active * (1/.68 - 1):
                raise RuntimeError("invalid worker execution certificate")
            self.proof = {"verifiedLaunches": launches, "verifiedStreams": streams}
            vector = struct.unpack(f"<{self.cfg['dim']}f", self.read(self.cfg["dim"] * 4))
            now = time.monotonic()
            if self.stopping.is_set() or self.failed or now >= self.deadline or now - self.last_sample > .6:
                raise RuntimeError("CUDA result exceeded the deadline or telemetry window")
            return vector
        except (OSError, RuntimeError, struct.error) as exc:
            # A broken binary frame cannot safely be reused by the next request.
            self.failed = self.failed or str(exc)
            self.control.stop = 1
            if self.process.poll() is None:
                self.process.terminate()
            raise
        finally:
            watchdog.cancel()
            watchdog.join()
            self.busy = False

    def health(self):
        ready = (self.process.poll() is None and not self.failed and bool(self.proof) and not self.stopping.is_set()
                 and time.monotonic() - self.last_sample <= .6
                 and self.metrics.get("temperatureC", self.policy.stop_c) < self.policy.stop_c)
        return {"ready": ready,
                **self.partition, **self.proof, **self.metrics, "error": self.failed}

    def cancel(self):
        self.control.duty = 0
        self.control.stop = 1
        if self.process is not None and self.process.poll() is None:
            with contextlib.suppress(OSError):
                self.process.kill()

    def close(self):
        self.quit.set()
        try:
            self.sensor.stop()
        finally:
            self.close_worker()

    def close_worker(self):
        if self.process is not None:
            if self.process.poll() is None and not self.busy and not self.failed:
                try:
                    self.process.stdin.write(struct.pack("<i", 0))
                    self.process.stdin.flush()
                    self.process.wait(timeout=3)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            self.control.stop = 1
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=3)
            with contextlib.suppress(OSError):
                self.process.stdin.close()
            self.process.stdout.close()
        self.observer.join(timeout=3)
        if self.observer.is_alive():
            raise RuntimeError("CUDA supervisor did not stop")
        del self.control
        self.memory.close()
        self.memory.unlink()
        self.sensor.close()


if __name__ == "__main__" and sys.argv[1:] == ["--telemetry"]:
    sample_nvml()
