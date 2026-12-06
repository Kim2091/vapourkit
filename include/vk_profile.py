"""Helpers for a profile run, run with the bundled Python.

    python -I vk_profile.py cpu <interval-ms> <pid>...
        Prints one JSON line per interval, {"<pid>": cpu-seconds, ...}, until
        its input closes or every process has exited. Windows reads
        GetProcessTimes through ctypes; elsewhere /proc, which only the tests
        use (the app reads /proc itself on Linux).

    python -I vk_profile.py trt <engine> <width> <height> <streams> [seconds]
        How fast a TensorRT engine runs on its own: inference only, on device
        buffers, no copies to or from the host. Prints one JSON line. The
        engine runs on the first CUDA device the process sees, which the app
        pins to the chosen GPU with CUDA_VISIBLE_DEVICES.
"""
import ctypes
import json
import os
import sys
import threading
import time


# ---- cpu --------------------------------------------------------------------

class _FileTime(ctypes.Structure):
    _fields_ = [("low", ctypes.c_uint32), ("high", ctypes.c_uint32)]

    def seconds(self):
        return ((self.high << 32) | self.low) / 1e7


class _WindowsProcess:
    QUERY_LIMITED_INFORMATION = 0x1000
    SYNCHRONIZE = 0x00100000

    def __init__(self, pid):
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel32.OpenProcess.restype = ctypes.c_void_p
        self.kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
        self.kernel32.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(_FileTime)] * 4
        self.kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        self.kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        # The handle is kept, so the times can still be read once the process has exited.
        self.handle = self.kernel32.OpenProcess(self.QUERY_LIMITED_INFORMATION | self.SYNCHRONIZE, 0, pid)

    def seconds(self):
        if not self.handle:
            return None
        created, exited, kernel, user = _FileTime(), _FileTime(), _FileTime(), _FileTime()
        if not self.kernel32.GetProcessTimes(self.handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
            return None
        return kernel.seconds() + user.seconds()

    def running(self):
        return bool(self.handle) and self.kernel32.WaitForSingleObject(self.handle, 0) == 0x102  # WAIT_TIMEOUT

    def close(self):
        if self.handle:
            self.kernel32.CloseHandle(self.handle)
            self.handle = None


class _ProcProcess:
    """The same readings from /proc, so the loop can be tested off Windows."""

    def __init__(self, pid):
        self.pid = pid
        self.last = None

    def seconds(self):
        try:
            with open("/proc/%d/stat" % self.pid) as stat:
                text = stat.read()
        except OSError:
            return self.last
        fields = text[text.rindex(")") + 2:].split()
        self.last = (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
        return self.last

    def running(self):
        try:
            with open("/proc/%d/stat" % self.pid) as stat:
                text = stat.read()
        except OSError:
            return False
        return text[text.rindex(")") + 2:][:1] not in ("Z", "X")

    def close(self):
        pass


def watch_cpu(interval_ms, pids, out=sys.stdout, stdin=sys.stdin):
    opener = _WindowsProcess if os.name == "nt" else _ProcProcess
    processes = {pid: opener(pid) for pid in pids}
    closed = threading.Event()

    def wait_for_input_end():
        try:
            stdin.read()
        except (OSError, ValueError):
            pass
        closed.set()

    threading.Thread(target=wait_for_input_end, daemon=True).start()
    try:
        while True:
            line = {}
            for pid, process in processes.items():
                seconds = process.seconds()
                if seconds is not None:
                    line[str(pid)] = seconds
            out.write(json.dumps(line) + "\n")
            out.flush()
            if closed.is_set() or not any(process.running() for process in processes.values()):
                return
            closed.wait(interval_ms / 1000)
    finally:
        for process in processes.values():
            process.close()


# ---- trt --------------------------------------------------------------------

# The CUDA driver API, which every NVIDIA driver installs, so nothing beyond
# the tensorrt wheel is needed.
class _Cuda:
    def __init__(self):
        self.lib = ctypes.CDLL("nvcuda.dll" if os.name == "nt" else "libcuda.so.1")

    def __call__(self, name, *args):
        code = getattr(self.lib, name)(*args)
        if code:
            raise RuntimeError("%s failed with CUDA error %d" % (name, code))


def _itemsize(trt, dtype):
    size = getattr(dtype, "itemsize", None)
    if size:
        return size
    sizes = {"FLOAT": 4, "HALF": 2, "BF16": 2, "INT8": 1, "INT32": 4, "INT64": 8, "BOOL": 1, "UINT8": 1, "FP8": 1}
    return sizes.get(str(dtype).split(".")[-1], 4)


def input_shape(shape, profile, width, height):
    """The shape to run an input at.

    A static shape is the engine's own. A dynamic one takes the profile's
    optimum and the stage's resolution for its last two dimensions (NCHW),
    and must fall inside the profile.
    """
    shape = list(shape)
    if all(n >= 0 for n in shape):
        return shape
    if not profile:
        raise ValueError("The engine has a dynamic input and no optimisation profile.")
    low, best, high = (list(p) for p in profile)
    chosen = [n if n >= 0 else best[i] for i, n in enumerate(shape)]
    if len(chosen) >= 2:
        if shape[-2] < 0:
            chosen[-2] = height
        if shape[-1] < 0:
            chosen[-1] = width
    for i, value in enumerate(chosen):
        if not low[i] <= value <= high[i]:
            raise ValueError("The engine does not take %dx%d: its profile covers %s to %s." % (width, height, low, high))
    return chosen


def bench_trt(engine_path, width, height, streams, seconds=1.0):
    import tensorrt as trt

    logger = trt.Logger(trt.Logger.ERROR)
    trt.init_libnvinfer_plugins(logger, "")
    cuda = _Cuda()
    cuda("cuInit", 0)
    device = ctypes.c_int()
    cuda("cuDeviceGet", ctypes.byref(device), 0)
    context = ctypes.c_void_p()
    cuda("cuDevicePrimaryCtxRetain", ctypes.byref(context), device)
    cuda("cuCtxPushCurrent_v2", context)
    allocations, handles, events, contexts = [], [], [], []
    engine = None
    try:
        with open(engine_path, "rb") as stream:
            engine = trt.Runtime(logger).deserialize_cuda_engine(stream.read())
        if engine is None:
            raise RuntimeError("TensorRT could not load the engine.")
        names = [engine.get_tensor_name(i) for i in range(engine.num_io_tensors)]
        inputs = [name for name in names if engine.get_tensor_mode(name) == trt.TensorIOMode.INPUT]
        shapes = {}
        for name in inputs:
            shape = list(engine.get_tensor_shape(name))
            profile = engine.get_tensor_profile_shape(name, 0) if any(n < 0 for n in shape) else None
            shapes[name] = input_shape(shape, profile, width, height)

        for _ in range(streams):
            execution = engine.create_execution_context()
            if execution is None:
                raise RuntimeError("TensorRT could not make an execution context (out of GPU memory?).")
            for name in inputs:
                execution.set_input_shape(name, shapes[name])
            for name in names:
                size = _itemsize(trt, engine.get_tensor_dtype(name))
                for n in execution.get_tensor_shape(name):
                    size *= max(1, n)
                pointer = ctypes.c_uint64()
                cuda("cuMemAlloc_v2", ctypes.byref(pointer), ctypes.c_size_t(size))
                allocations.append(pointer)
                execution.set_tensor_address(name, pointer.value)
            handle = ctypes.c_void_p()
            cuda("cuStreamCreate", ctypes.byref(handle), 1)  # CU_STREAM_NON_BLOCKING
            handles.append(handle)
            contexts.append(execution)

        def event():
            made = ctypes.c_void_p()
            cuda("cuEventCreate", ctypes.byref(made), 0)
            events.append(made)
            return made

        def run(execution, handle, count):
            for _ in range(count):
                if not execution.execute_async_v3(handle.value or 0):
                    raise RuntimeError("TensorRT failed to run the engine.")

        for execution, handle in zip(contexts, handles):
            run(execution, handle, 3)
        for handle in handles:
            cuda("cuStreamSynchronize", handle)

        # One stream back to back: the GPU time of one inference.
        start, end = event(), event()
        cuda("cuEventRecord", start, handles[0])
        run(contexts[0], handles[0], 10)
        cuda("cuEventRecord", end, handles[0])
        cuda("cuEventSynchronize", end)
        elapsed = ctypes.c_float()
        cuda("cuEventElapsedTime", ctypes.byref(elapsed), start, end)
        single_ms = elapsed.value / 10

        # Every stream at once, as vstrt runs them, for about `seconds`.
        count = max(5, min(2000, int(seconds * 1000 / max(single_ms, 0.01) / streams)))
        began = time.perf_counter()
        for _ in range(count):
            for execution, handle in zip(contexts, handles):
                run(execution, handle, 1)
        for handle in handles:
            cuda("cuStreamSynchronize", handle)
        wall = time.perf_counter() - began
        inferences = count * streams
        return {
            "engine": engine_path,
            "inputs": {name: shapes[name] for name in inputs},
            "streams": streams,
            "inferences": inferences,
            "seconds": wall,
            "fps": inferences / wall,
            "msPerInference": single_ms,
        }
    finally:
        # TensorRT's objects go before the memory and the context they use.
        contexts.clear()
        engine = None
        for made in events:
            cuda.lib.cuEventDestroy_v2(made)
        for handle in handles:
            cuda.lib.cuStreamDestroy_v2(handle)
        for pointer in allocations:
            cuda.lib.cuMemFree_v2(pointer)
        cuda.lib.cuCtxPopCurrent_v2(ctypes.byref(ctypes.c_void_p()))
        cuda.lib.cuDevicePrimaryCtxRelease_v2(device)


def main(argv):
    if len(argv) >= 2 and argv[0] == "cpu":
        watch_cpu(int(argv[1]), [int(pid) for pid in argv[2:]])
        return 0
    if len(argv) >= 5 and argv[0] == "trt":
        try:
            result = bench_trt(argv[1], int(argv[2]), int(argv[3]), int(argv[4]), float(argv[5]) if len(argv) > 5 else 1.0)
        except Exception as error:  # noqa: BLE001 - the app shows the message
            result = {"error": str(error)}
        print(json.dumps(result), flush=True)
        return 0 if "error" not in result else 1
    sys.stderr.write(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
