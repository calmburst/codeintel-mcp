"""Device-wide feedback for an SM-partitioned CUDA embedding worker."""
import ctypes
import os
import time


class SharedControl(ctypes.Structure):
    _fields_ = [("duty", ctypes.c_int32), ("stop", ctypes.c_int32), ("heartbeat", ctypes.c_uint64)]


def system_tick_ms():
    if os.name == "nt":
        tick = ctypes.windll.kernel32.GetTickCount64
        tick.restype = ctypes.c_uint64
        return tick()
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC) // 1_000_000


class Nvml:
    class Util(ctypes.Structure):
        _fields_ = [("gpu", ctypes.c_uint), ("memory", ctypes.c_uint)]

    def __init__(self):
        self.api = ctypes.WinDLL("nvml.dll") if os.name == "nt" else ctypes.CDLL("libnvidia-ml.so.1")
        self.api.nvmlErrorString.restype = ctypes.c_char_p
        self.check(self.api.nvmlInit_v2())
        self.handle = ctypes.c_void_p()
        try:
            # Match the CUDA device by PCI bus ID when visibility or enumeration differs.
            self.select_cuda_device()
        except BaseException:
            self.close()
            raise

    def select_cuda_device(self):
        driver = ctypes.WinDLL("nvcuda.dll") if os.name == "nt" else ctypes.CDLL("libcuda.so.1")
        device = ctypes.c_int()
        bus_id = ctypes.create_string_buffer(32)
        if (driver.cuInit(0) or driver.cuDeviceGet(ctypes.byref(device), 0)
                or driver.cuDeviceGetPCIBusId(bus_id, len(bus_id), device)):
            raise RuntimeError("Cannot identify CUDA device 0")
        self.check(self.api.nvmlDeviceGetHandleByPciBusId_v2(bus_id, ctypes.byref(self.handle)))

    def check(self, code):
        if code:
            raise RuntimeError(self.api.nvmlErrorString(code).decode())

    def sample(self):
        temp, util = ctypes.c_uint(), self.Util()
        ref = ctypes.byref
        self.check(self.api.nvmlDeviceGetTemperature(self.handle, 0, ref(temp)))
        self.check(self.api.nvmlDeviceGetUtilizationRates(self.handle, ref(util)))
        return temp.value, util.gpu

    def close(self):
        self.check(self.api.nvmlShutdown())


class GpuPolicy:
    """Returns the permitted host dispatch duty in thousandths; zero pauses new work.

    The CUDA partition is the hardware capacity bound. NVML utilization is a
    delayed whole-device observation. The feedback loop also accounts for other apps.
    """
    def __init__(self, percent, max_temperature):
        if type(percent) is not int or not 1 <= percent <= 100:
            raise ValueError("gpuPercent must be an integer from 1 to 100")
        if type(max_temperature) is not int or not 45 <= max_temperature <= 90:
            raise ValueError("maxGpuTemperatureC must be an integer from 45 to 90")
        self.percent = percent
        self.stop_c = max_temperature - 8
        # Telemetry can move several degrees in a single driver update.
        self.pause_c = self.stop_c - 4
        self.feedback = 60
        self.heat_hold = False
        self.util_hold = False
        self.cool_since = None
        self.last_adjust = 0.0
        self.previous_temperature = None
        self.ceiling = min(680, percent * 14)

    def permit(self, now, temp, util, ceiling=None):
        if temp >= self.stop_c:
            raise RuntimeError(f"GPU temperature cutoff at {temp} C (stop threshold {self.stop_c} C)")
        rise = 0 if self.previous_temperature is None else temp - self.previous_temperature
        self.previous_temperature = temp
        if temp >= self.pause_c or (temp >= self.pause_c - 2 and rise >= 3):
            self.heat_hold = True
            self.cool_since = None
            self.feedback = min(120, self.feedback)
        if self.heat_hold:
            if temp <= self.pause_c - 3:
                if self.cool_since is None:
                    self.cool_since = now
                if now - self.cool_since >= 1.0:
                    self.heat_hold = False
            else:
                self.cool_since = None
        if util >= max(1, self.percent - 1):
            self.util_hold = True
        if self.util_hold and util <= max(0, self.percent - 6):
            self.util_hold = False
        cap = min(self.ceiling, self.ceiling if ceiling is None else ceiling)
        if now - self.last_adjust >= .35:
            change = 0
            if util < self.percent - 5:
                change = 18
            elif util >= self.percent - 2:
                change = -max(12, (util - self.percent + 5) * 9)
            if self.heat_hold:
                change = 0
            elif temp >= self.pause_c - 2 and rise > 0:
                change = min(change, -28)
            self.feedback = min(cap, max(min(35, cap), self.feedback + change))
            self.last_adjust = now
        if self.heat_hold or self.util_hold:
            return 0
        thermal_cap = 380 if temp >= self.pause_c - 1 else 520 if temp >= self.pause_c - 2 else self.ceiling
        return min(cap, self.feedback, thermal_cap)
