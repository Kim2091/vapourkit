"""
vk_runtime.py - the fixed Python every generated Vapourkit script imports.

VapourSynthScriptGenerator writes only what depends on the workflow: the
source, the steps and their settings. Everything that is the same in every
script lives here, and the generated script calls configure() once, before
its filter chain, with the values the app chose for this run. The app copies
this file into data/config/ beside preview_server.py, and
scripts/verify_filters.py imports the same file, so a filter is checked
against the helpers the app actually runs.

Helpers take what they work on as arguments. The script's own globals
(original_clip, vk_source, the template's colour settings) are passed in at
the call site, so a call sees exactly the values bound at that point of the
script.
"""

import os
import shutil
import sys
from fractions import Fraction

import vapoursynth as vs

_backend = "tensorrt"
_backend_attrs = {}
_build_env = {}
_gpu = None
_device_ids = {}

# The backends whose GPU is a device_id in an API the app cannot pin through
# the environment (see vk_gpus.py), and that API.
_DEVICE_ID_APIS = {"directml": "dxgi", "ncnn": "vulkan"}


def configure(backend, backend_attrs, build_env, models_path, trtexec_path, migraphx_driver_path=None, gpu=None):
    """
    Records the app's choices for vk_backend() and points vsmlrt at the files
    the app provides.

    backend         the app-selected backend id, which "auto" resolves to
    backend_attrs   backend id -> vsmlrt Backend attribute, from the app's registry
    build_env       environment seeded into a backend's custom_env; vsmlrt
                    builds TensorRT engines by spawning trtexec with a nearly
                    empty environment, and these are what the app's trtexec
                    shim needs to start
    models_path     the vsmlrt model zoo the app downloads (the pip wheels
                    ship no models folder)
    trtexec_path    the app's trtexec shim (pip TensorRT ships no trtexec)
    migraphx_driver_path
                    the migraphx-driver to run; when None it is
                    $VK_MIGRAPHX_DRIVER, then migraphx-driver on PATH, then
                    $ROCM_PATH/bin (the ROCm chosen in Settings names its own
                    driver, so one from another ROCm cannot pair with its
                    libraries)
    gpu             the GPU chosen in Settings, as vk_gpus.find_index() takes
                    it, or None for each backend's default
    """
    global _backend, _backend_attrs, _build_env, _gpu
    _backend = backend
    _backend_attrs = dict(backend_attrs)
    _build_env = dict(build_env)
    _gpu = gpu
    _device_ids.clear()
    try:
        import vsmlrt
        vsmlrt.models_path = models_path
        vsmlrt.trtexec_path = trtexec_path
        # vsmlrt looks for migraphx-driver in a vsmlrt-hip folder beside the
        # first vs-mlrt plugin it finds, which a pip install doesn't have.
        vsmlrt.migraphx_driver_path = migraphx_driver_path or (
            os.environ.get("VK_MIGRAPHX_DRIVER")
            or shutil.which("migraphx-driver")
            or os.path.join(os.environ.get("ROCM_PATH", "/opt/rocm"), "bin", "migraphx-driver"))
    except Exception:
        pass


def vk_device_id(backend):
    """
    The device_id that runs `backend` on the GPU chosen in Settings. TensorRT
    and MIGraphX see only that GPU (the app sets CUDA_VISIBLE_DEVICES and
    HIP_VISIBLE_DEVICES), so theirs is 0; DirectML and NCNN get the GPU's DXGI
    or Vulkan number, looked up once in this process.
    """
    api = _DEVICE_ID_APIS.get(backend)
    if _gpu is None or api is None:
        return 0
    if backend not in _device_ids:
        import vk_gpus
        index = vk_gpus.find_index(api, _gpu)
        if index is None:
            print(f"Vapourkit: {_gpu.get('name', 'The chosen GPU')} was not found for {backend}; "
                  "using the default GPU.", file=sys.stderr, flush=True)
            index = 0
        _device_ids[backend] = index
    return _device_ids[backend]


def vk_backend(backend="auto", **kwargs):
    """
    A vsmlrt Backend for the app-selected backend, or for the one named, on
    the GPU chosen in Settings. Custom filters call this so they follow the
    backend dropdown; kwargs pass through (e.g. fp16=True).
    """
    from vsmlrt import Backend
    backend = _backend if backend == "auto" else backend.lower()
    if backend in _DEVICE_ID_APIS:
        kwargs.setdefault("device_id", vk_device_id(backend))
    if backend == "coreml":
        kwargs.setdefault("ml_program", 1)  # the CoreML format that runs FP16
    backend = {key: getattr(Backend, attr) for key, attr in _backend_attrs.items()}[backend](**kwargs)
    if hasattr(backend, "custom_env"):
        for key, value in _build_env.items():
            backend.custom_env.setdefault(key, value)
    # vsmlrt runs migraphx-driver with custom_env as its WHOLE environment,
    # so an empty one leaves HIP without PATH, HOME or its cache folders.
    if type(backend).__name__ == "MIGX":
        for key, value in os.environ.items():
            backend.custom_env.setdefault(key, value)
    return backend


def vk_migx_model(clips, network_path, input_name="input", fp16=True, num_streams=1):
    """
    Runs an ONNX model through vsmigx, which the MIGraphX provider's model step
    calls. vsmigx runs programs compiled for one input size, so one is compiled
    at the clip's resolution on first use - through vsmlrt's own
    migraphx_driver(), which caches it beside the ONNX keyed by size,
    precision, MIGraphX version, GPU and model checksum - and the compile is
    announced with the [vk-build] protocol so the app shows a banner.

    The clip is prepared in the float format of the model's import precision,
    but vsmigx demands the program's I/O type, so on a mismatch the call is
    retried once in the other float format.
    """
    import vsmlrt
    core = vs.core
    clips = clips if isinstance(clips, list) else [clips]
    width, height = clips[0].width, clips[0].height
    program = dict(network_path=network_path, opt_shapes=(width, height), fp16=fp16,
                   fast_math=True, exhaustive_tune=False, device_id=0, short_path=None)
    compiled = os.access(vsmlrt.get_mxr_path(**program), os.R_OK)
    label = f"Compiling MIGraphX program: {os.path.basename(network_path)} at {width}x{height}"
    if not compiled:
        print(f"[vk-build] begin {label}", file=sys.stderr, flush=True)
    try:
        mxr = vsmlrt.migraphx_driver(channels=sum(c.format.num_planes for c in clips), input_name=input_name,
                                     custom_env=dict(os.environ), **program)
    finally:
        if not compiled:
            print(f"[vk-build] end {label}", file=sys.stderr, flush=True)
    try:
        return core.migx.Model(clips, mxr, num_streams=num_streams)
    except vs.Error as error:
        # "sample type mismatch" / "bytes per sample mismatch"
        if "sample" not in str(error) or "mismatch" not in str(error):
            raise
        bits = 32 if clips[0].format.bits_per_sample == 16 else 16
        clips = [core.resize.Point(c, format=c.format.replace(bits_per_sample=bits)) for c in clips]
        return core.migx.Model(clips, mxr, num_streams=num_streams)


def vk_paired_by_time(ref, like, first=0, offset=0, *, source):
    """
    `ref`, a picture from another timeline, lined up by time with `like`, the
    clip at the step reading it.

    Another video is another release of the same footage, and two releases
    rarely share a frame rate, so frames are paired by time, not by number.
    Each frame of `like` gets the frame of `ref` nearest its timestamp,
    counted from `first` - where the reading chain's segment starts, in the
    frames of `source`, the script's original_clip - then moved by `offset`
    frames of `ref`. Past either end the nearest frame is held. A clip with
    no constant frame rate is paired by number.
    """
    core = vs.core
    if offset >= ref.num_frames:
        raise ValueError("The reference offset %d is past its end; it has %d frames." % (offset, ref.num_frames))
    last = ref.num_frames - 1
    if source.fps_num and like.fps_num and ref.fps_num:
        start = Fraction(first) / source.fps

        def _at(n):
            return offset + int((start + Fraction(n) / like.fps) * ref.fps + Fraction(1, 2))
    else:
        def _at(n):
            return offset + first + n
    timing = {"fpsnum": like.fps_num, "fpsden": like.fps_den} if like.fps_num else {}
    base = core.std.BlankClip(ref, length=like.num_frames, **timing)
    # clip_src names the clip the function reads, so the graph has the branch
    # behind it: without it a profile of the run cannot see that branch at all.
    return core.std.FrameEval(base, lambda n: ref[min(max(_at(n), 0), last)], clip_src=[ref])


def vk_reference_video(path, offset, like, first=0, *, source):
    """A video file named as a step's picture, paired by time with `like`."""
    if not os.path.isfile(path):
        raise ValueError("The reference video " + path + " is not there any more. Pick it again.")
    return vk_paired_by_time(vs.core.bs.VideoSource(source=path, cachemode=3), like, first, offset, source=source)


def vk_open_video(path, settings):
    """
    A side chain's source, prepared the way the template prepares the main
    one: the same colour tagging when the app overwrites it, then the same
    16-bit YUV working format, so every filter meets the same kind of picture
    in either chain. `settings` is the script's globals(); the template's own
    settings are read from it, with its defaults when a customised template
    does not define one.
    """
    if not os.path.isfile(path):
        raise ValueError("The side chain video " + path + " is not there any more. Choose it again on its Load Video step.")
    return _prepared(vs.core.bs.VideoSource(source=path, cachemode=3), settings)


def _prepared(v, settings):
    """A source as loaded, given the template's colour tagging and working format."""
    core = vs.core
    matrix = settings.get("default_matrix", "709")
    primaries = settings.get("default_primaries", "709")
    transfer = settings.get("default_transfer", "709")
    if settings.get("overwrite_matrix", False) and v.format.color_family != vs.RGB:
        if settings.get("matrix_709", True):
            v = core.std.SetFrameProps(v, _Matrix=vs.MATRIX_BT709, _Transfer=vs.TRANSFER_BT709, _Primaries=vs.PRIMARIES_BT709, _ColorRange=vs.RANGE_LIMITED)
        else:
            v = core.std.SetFrameProps(v, _Matrix=vs.MATRIX_ST170_M, _Transfer=vs.TRANSFER_BT601, _Primaries=vs.PRIMARIES_ST170_M, _ColorRange=vs.RANGE_LIMITED)
    fmt = core.query_video_format(vs.YUV, vs.INTEGER, settings.get("default_depth", 16), v.format.subsampling_w, v.format.subsampling_h)
    if v.format.id != fmt.id:
        if v.format.color_family == vs.RGB:
            v = core.resize.Point(v, format=fmt.id, primaries_in_s="709", transfer_in_s="709", matrix_s=matrix, primaries_s=primaries, transfer_s=transfer)
        else:
            v = core.resize.Point(v, format=fmt.id, matrix_in_s=matrix, primaries_in_s=primaries, transfer_in_s=transfer)
    return v


def vk_conform(ref, source, speed, sections, framing=()):
    """
    An aligned side chain's video, put on the timeline of `source` (the main
    source as loaded, before any trim): frame n is the moment at main frame n,
    by the mapping align_videos.py measured (reference time = speed * main
    time + the offset of that time's section). Each framing (from, left, top,
    width, height) is the part of the video, as fractions of it, that shows
    the whole main frame; it is cut out and drawn at the video's own size, so
    the picture sits where the main one does.
    """
    core = vs.core
    w, h = ref.width, ref.height
    framed = [(start, core.resize.Bicubic(ref, w, h, src_left=left * w, src_top=top * h, src_width=fw * w, src_height=fh * h))
              for start, left, top, fw, fh in framing] or [(0, ref)]
    if not (source.fps_num and ref.fps_num):
        return framed[0][1]
    src_fps, ref_fps, last = float(source.fps), float(ref.fps), ref.num_frames - 1

    def _pick(n):
        t = n / src_fps
        offset = sections[0][1]
        for start, value in sections:
            if t >= start:
                offset = value
        picture = framed[0][1]
        for start, c in framed:
            if t >= start:
                picture = c
        return picture[min(max(int((speed * t + offset) * ref_fps + 0.5), 0), last)]

    base = core.std.BlankClip(ref, length=source.num_frames, fpsnum=source.fps_num, fpsden=source.fps_den)
    # Every clip _pick can return, so each section's framing is in the graph.
    return core.std.FrameEval(base, _pick, clip_src=[c for _, c in framed])


def vk_stage_missing(message):
    """Raised by a step reading a picture that is not there to read."""
    raise ValueError(message)


def _read_timecodes(path):
    """The frame start times, in milliseconds, of a timecodes v2 file; [] when it cannot be read."""
    try:
        with open(path, encoding="utf-8") as f:
            return [float(line) for line in f if line.strip() and not line.startswith("#")]
    except (OSError, ValueError):
        return []


def _frame_rate_varies(times):
    """
    Whether the frame durations in `times` vary by more than container rounding:
    a frame differs from the median duration by more than 10% of it, or by more
    than 1.5 ms, whichever is larger. A Matroska file stores times in whole
    milliseconds, so a constant 23.976 fps there has 41 and 42 ms frames.
    """
    durations = sorted(b - a for a, b in zip(times, times[1:]))
    if len(durations) < 2:
        return False
    median = durations[len(durations) // 2]
    tolerance = max(1.5, 0.1 * median)
    return durations[0] < median - tolerance or durations[-1] > median + tolerance


def vk_interpolated_timing(clip, source, multi):
    """
    Gives each frame of `clip`, made by interpolating `source` `multi` times
    (frames k*multi to k*multi + multi - 1 from source frame k onwards), an
    equal share of source frame k's duration. Interpolators set one constant
    rate, which would flatten a variable frame rate source. A fractional
    `multi` makes a constant rate on purpose, and `clip` is returned as it is.
    """
    if int(multi) != multi or multi < 2:
        return clip
    timing = vs.core.std.Interleave([source] * int(multi))
    return vs.core.std.CopyFrameProps(clip, timing, props=["_DurationNum", "_DurationDen"])


def vk_timed_output(clip, source_fps, timecodes):
    """
    The script's output clip, written with each frame's own duration when the
    source has a variable frame rate.

    `timecodes` is the file BestSource wrote for the source and `source_fps`
    the rate BestSource gave the source clip, which for a variable frame rate
    file is its average. vspipe writes per-frame timestamps only for a clip
    with no constant rate, so the output is marked as variable. That happens
    only while the output rate is a whole multiple of the source's (as it is
    after RIFE or a bob deinterlacer); a step that sets another rate, such as
    AssumeFPS or a decimation, asks for a constant one. Frames with no
    duration, such as the source's last, get the average one. A line starting
    [vk-timing] on stderr tells the app the result.
    """
    core = vs.core
    times = _read_timecodes(timecodes)
    if not _frame_rate_varies(times) or not clip.fps_num or not source_fps:
        return clip
    durations = [b - a for a, b in zip(times, times[1:])]
    low, high = 1000 / max(durations), 1000 / max(min(durations), 1e-3)
    ratio = clip.fps / source_fps
    if ratio.denominator != 1:
        print(f"[vk-timing] cfr The source has a variable frame rate ({low:.3f} to {high:.3f} fps); "
              f"the steps set a constant {float(clip.fps):.3f} fps, which the output keeps.", file=sys.stderr, flush=True)
        return clip
    print(f"[vk-timing] vfr average_rate={clip.fps_num}/{clip.fps_den} The source has a variable frame rate "
          f"({low:.3f} to {high:.3f} fps); the output keeps each frame's timestamp.", file=sys.stderr, flush=True)
    average = (clip.fps_den, clip.fps_num)

    def _fill(n, f):
        if f.props.get("_DurationNum", 0) > 0 and f.props.get("_DurationDen", 0) > 0:
            return f
        f = f.copy()
        f.props["_DurationNum"], f.props["_DurationDen"] = average
        return f

    clip = core.std.ModifyFrame(clip, clip, _fill)
    variable = core.std.Splice([clip, core.std.BlankClip(clip, length=1, fpsnum=0, fpsden=1)], mismatch=True)
    return variable[:clip.num_frames]


# The frame rates a timeline is given when no clip on it has the rate asked
# for: the app knows a source's rate only to two decimals.
_VK_COMMON_RATES = [(24000, 1001), (24, 1), (25, 1), (30000, 1001), (30, 1), (48, 1), (50, 1), (60000, 1001), (60, 1), (120, 1)]


def _timeline_rate(fps, clips):
    """The exact rate for a timeline the app describes as `fps` frames a second."""
    for c in clips:
        if c.fps_num and abs(float(c.fps) - fps) < 0.011:
            return c.fps_num, c.fps_den
    for num, den in _VK_COMMON_RATES:
        if abs(num / den - fps) < 0.011:
            return num, den
    rate = Fraction(fps).limit_denominator(1000)
    return rate.numerator, rate.denominator


def _black(fmt):
    """Black in `fmt`, as BlankClip and AddBorders take a colour."""
    if fmt.color_family == vs.YUV and fmt.sample_type == vs.INTEGER:
        return [16 << (fmt.bits_per_sample - 8), 128 << (fmt.bits_per_sample - 8), 128 << (fmt.bits_per_sample - 8)]
    return [0.0] * fmt.num_planes if fmt.sample_type == vs.FLOAT else [0] * fmt.num_planes


def _timeline_fit(c, like, width, height):
    """`c` in the timeline's frame and format: scaled to fit, centred, the rest black."""
    core = vs.core
    if c.format.id != like.format.id:
        c = core.resize.Bicubic(c, format=like.format.id)
    if c.width == width and c.height == height:
        return c
    step_w, step_h = 1 << like.format.subsampling_w, 1 << like.format.subsampling_h
    scale = min(width / c.width, height / c.height)
    w = max(step_w, min(width, int(round(c.width * scale / step_w)) * step_w))
    h = max(step_h, min(height, int(round(c.height * scale / step_h)) * step_h))
    c = core.resize.Bicubic(c, w, h)
    if w != width or h != height:
        left = ((width - w) // 2) // step_w * step_w
        top = ((height - h) // 2) // step_h * step_h
        c = core.std.AddBorders(c, left, width - w - left, top, height - h - top, color=_black(like.format))
    return c


def vk_model_strength(clip, source, strength):
    """
    A model's result mixed with the picture that went into it.

    `strength` is the model's share, 0 to 1. Both clips are RGB; `source` is
    brought to the model's output size and format first, so a 2x model is mixed
    with its input scaled up 2x. Frame properties are the model output's. At 0
    the model is left out of the graph and never runs.
    """
    core = vs.core
    if strength >= 1:
        return clip
    if (source.width, source.height) != (clip.width, clip.height):
        source = core.resize.Spline36(source, clip.width, clip.height, format=clip.format.id)
    elif source.format.id != clip.format.id:
        source = core.resize.Point(source, format=clip.format.id)
    if strength <= 0:
        return source
    return core.std.Expr([clip, source], expr=[f"x {strength:.6f} * y {1 - strength:.6f} * +"])


def vk_splice_over(clip, pieces, timeline_frames, all_custom=False):
    """
    `clip` with each clip that has its own workflow put back over its frames.

    `pieces` are (start, end, picture, label): a clip's frames start to end - 1
    on the timeline, and what its own workflow made of them. The whole video's
    workflow ran over every frame, but VapourSynth only renders what is asked
    for, so the frames these replace are never made. When the whole video's
    workflow changed the frame count (interpolation, say), each range scales
    with it, and a clip's own workflow has to have changed it the same way.

    When `all_custom` is True, every clip on the timeline has its own workflow
    and the whole video's workflow was skipped. In that case `clip` is still at
    the unprocessed timeline geometry/rate, so the first active piece defines
    the output size, format, and frame-count ratio (so custom upscalers are not
    downscaled back to source size), and any uncovered stretches (gaps) are
    filled with black matching that piece.
    """
    core = vs.core
    total = max(1, int(timeline_frames))
    active = [
        (start, min(end, total), piece, label)
        for start, end, piece, label in sorted(pieces, key=lambda p: p[0])
        if start < total
    ]
    if not active:
        return clip
    if all_custom:
        ref = active[0][2]
        ref_span = max(1, active[0][1] - active[0][0])
        ratio = ref.num_frames / ref_span
        out_total = max(1, int(round(total * ratio)))
    else:
        ref = clip
        ratio = clip.num_frames / total
        out_total = clip.num_frames
    out, at = [], 0
    prev_end = 0
    for idx, (start, end, piece, label) in enumerate(active):
        if all_custom:
            expected = piece.num_frames if idx == 0 else max(1, int(round((end - start) * ratio)))
            first = at if (idx > 0 and start == prev_end) else max(at, int(round(start * ratio)))
            last = first + expected
        else:
            first = int(round(start * ratio))
            last = max(first + 1, int(round(end * ratio)))
            expected = last - first
        if piece.num_frames != expected:
            raise vs.Error(
                label + "'s own workflow makes " + str(piece.num_frames) + " frames where the edit has "
                + str(expected) + ". A clip's workflow has to change the frame count the way the "
                "whole video's does, so it can be cut back in. Remove the step that changes it, or "
                "add the same one to the whole video's workflow."
            )
        piece = core.std.AssumeFPS(_timeline_fit(piece, ref, ref.width, ref.height), ref)
        if first > at:
            if all_custom:
                out.append(core.std.BlankClip(ref, length=first - at, color=_black(ref.format)))
            else:
                out.append(clip[at:first])
        out.append(piece)
        at = last
        prev_end = end
    if at < out_total:
        if all_custom:
            out.append(core.std.BlankClip(ref, length=out_total - at, color=_black(ref.format)))
        else:
            out.append(clip[at:out_total])
    return core.std.Splice(out) if len(out) > 1 else out[0]


def vk_timeline(clip, settings, items, width, height, fps, edl=None):
    """
    The edited timeline as one clip, which the chain then runs on.

    `items` are its stretches in order: (path, first, end, length) is frames
    first to end - 1 of a source, shown for `length` timeline frames, and
    (None, 0, 0, length) is a gap, shown black. `clip` is the source the
    template opened and `settings` the script's globals(); every other source
    is opened and prepared the same way. Each stretch is fitted to the
    timeline's `width` by `height` and given its rate, so sources of different
    sizes and rates cut together. A stretch whose length is not its frame
    count (another rate) shows the source frame nearest in time, and a source
    with a variable frame rate is read by its timestamps.

    When `edl` is a path, what the timeline cut is written there as JSON for
    the app to cut the audio by: the rate, and for each stretch its source,
    where it starts in that source in seconds, and how long it runs.
    """
    import bisect
    import json

    core = vs.core
    main_path = settings.get("source_path")
    opened = {}

    def _same_file(a, b):
        return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))

    def _source(path):
        if path in opened:
            return opened[path]
        if main_path is not None and _same_file(path, main_path):
            entry = (clip, _read_timecodes(settings.get("source_timecodes") or ""))
        else:
            if not os.path.isfile(path):
                raise ValueError("The timeline uses " + path + ", which is not there any more. Remove its clips or put the file back.")
            if edl:
                timecodes = edl + "." + str(len(opened)) + ".timecodes.txt"
                v = core.bs.VideoSource(source=path, cachemode=3, timecodes=timecodes)
                times = _read_timecodes(timecodes)
                try:
                    os.remove(timecodes)
                except OSError:
                    pass
            else:
                v, times = core.bs.VideoSource(source=path, cachemode=3), []
            entry = (_prepared(v, settings), times)
        opened[path] = entry
        return entry

    paths = [item[0] for item in items if item[0] is not None]
    if not paths:
        raise ValueError("The timeline has no clips on it.")
    like = _source(paths[0])[0]
    num, den = _timeline_rate(fps, [_source(path)[0] for path in dict.fromkeys(paths)])
    black = core.std.SetFrameProps(
        core.std.BlankClip(like, width=width, height=height, length=1, color=_black(like.format), keep=True),
        _Matrix=vs.MATRIX_BT709, _Transfer=vs.TRANSFER_BT709, _Primaries=vs.PRIMARIES_BT709, _ColorRange=vs.RANGE_LIMITED)

    pieces, cuts = [], []
    for path, first, end, length in items:
        length = max(1, int(length))
        if path is None:
            pieces.append(core.std.AssumeFPS(core.std.Loop(black, length), fpsnum=num, fpsden=den))
            cuts.append({"path": None, "duration": length * den / num})
            continue
        src, times = _source(path)
        first = min(max(int(first), 0), src.num_frames - 1)
        end = min(max(int(end), first + 1), src.num_frames)
        varies = len(times) >= src.num_frames and _frame_rate_varies(times)
        if length == end - first and not varies:
            piece = core.std.Trim(src, first, end - 1)
        else:
            if varies:
                def _at(n, first=first, end=end, times=times):
                    at = bisect.bisect_right(times, times[first] + n * 1000.0 * den / num + 0.5) - 1
                    return min(max(at, first), end - 1)
            else:
                def _at(n, first=first, end=end, length=length):
                    return min(first + (n * (end - first)) // length, end - 1)
            base = core.std.BlankClip(src, length=length)
            piece = core.std.FrameEval(base, lambda n, src=src, _at=_at: src[_at(n)], clip_src=[src])
        pieces.append(core.std.AssumeFPS(_timeline_fit(piece, like, width, height), fpsnum=num, fpsden=den))
        if len(times) > first:
            start = times[first] / 1000.0
        else:
            start = first * src.fps_den / src.fps_num if src.fps_num else 0.0
        cuts.append({"path": path, "start": start, "duration": length * den / num})

    out = pieces[0] if len(pieces) == 1 else core.std.Splice(pieces)
    if edl:
        staged = edl + ".tmp"
        with open(staged, "w", encoding="utf-8") as f:
            json.dump({"fps": [num, den], "frames": out.num_frames, "items": cuts}, f)
        os.replace(staged, edl)
    return out


_VK_AVS_LOADED = set()
_VK_AVS_DLL_DIRS = {}

_VK_AVS_UNAVAILABLE = (
    "AviSynth plugin support (core.avs) is only available on Windows with "
    "VapourSynth's avscompat plugin. This step cannot run on this system."
)


def _vk_avs_namespace(core):
    """The core.avs namespace. Tests replace this to stand in for avscompat."""
    if not hasattr(core, "avs"):
        raise vs.Error(_VK_AVS_UNAVAILABLE)
    return core.avs


def _vk_avs_search_path(folder):
    """
    Lets a plugin find the DLLs it loads at run time (FFTW, for example) in
    its own folder. Imports in the plugin's import table already resolve
    there, but LoadLibrary calls made later by the plugin search PATH.
    """
    key = os.path.normcase(os.path.abspath(folder))
    if key in _VK_AVS_DLL_DIRS:
        return
    entries = os.environ.get("PATH", "").split(os.pathsep)
    if key not in (os.path.normcase(e) for e in entries if e):
        os.environ["PATH"] = folder + os.pathsep + os.environ.get("PATH", "")
    handle = None
    if hasattr(os, "add_dll_directory"):
        try:
            handle = os.add_dll_directory(folder)
        except OSError:
            handle = None
    _VK_AVS_DLL_DIRS[key] = handle


def vk_avs_load(plugin, plugins_dir=None):
    """
    Loads a 64-bit AviSynth/AviSynth+ DLL plugin via VapourSynth's built-in
    core.avs compatibility layer (Windows only). Idempotent per environment and canonical path.
    """
    core = vs.core
    avs = _vk_avs_namespace(core)
    if os.path.isabs(plugin):
        resolved = plugin
    else:
        base = plugins_dir or os.environ.get("VK_AVS_PLUGINS_DIR", "")
        resolved = os.path.join(base, plugin) if base else plugin
    canonical = os.path.normcase(os.path.abspath(resolved))
    try:
        env_key = vs.get_current_environment().env_id if hasattr(vs, "get_current_environment") else id(core)
    except Exception:
        env_key = id(core)
    cache_key = (env_key, canonical)
    if cache_key in _VK_AVS_LOADED:
        return
    if not os.path.isfile(resolved):
        raise vs.Error(
            f"AviSynth plugin DLL not found: {resolved}. Import {os.path.basename(resolved)} "
            "in Plugins > AviSynth plugins on this computer, then validate again."
        )
    _vk_avs_search_path(os.path.dirname(os.path.abspath(resolved)))
    avs.LoadPlugin(path=resolved)
    _VK_AVS_LOADED.add(cache_key)


def _vk_avs_formats(core, fmt):
    """
    The formats to offer an AviSynth function, best first.

    The clip's own format goes first: AviSynth+ plugins often take high bit
    depth and planar RGB. Then 16-bit, then 8-bit, which every AviSynth
    plugin takes. RGB falls back to 8-bit 4:4:4 YUV last, for plugins that
    only take YUV.
    """
    q = core.query_video_format
    out = [fmt]
    if fmt.color_family == vs.RGB:
        out += [q(vs.RGB, vs.INTEGER, 16, 0, 0), q(vs.RGB, vs.INTEGER, 8, 0, 0), q(vs.YUV, vs.INTEGER, 8, 0, 0)]
    else:
        ssw, ssh = fmt.subsampling_w, fmt.subsampling_h
        out += [q(fmt.color_family, vs.INTEGER, 16, ssw, ssh), q(fmt.color_family, vs.INTEGER, 8, ssw, ssh)]
        if fmt.color_family == vs.YUV and (ssw, ssh) not in ((0, 0), (1, 0), (1, 1), (2, 0)):
            out.append(q(vs.YUV, vs.INTEGER, 8, 1, 1))
    seen, unique = set(), []
    for f in out:
        if f.id not in seen:
            seen.add(f.id)
            unique.append(f)
    return unique


def _vk_avs_convert(core, clip, fmt):
    """Converts between formats, carrying the matrix across RGB and YUV."""
    if clip.format.id == fmt.id:
        return clip
    kwargs = {"format": fmt.id}
    if fmt.bits_per_sample < clip.format.bits_per_sample or fmt.sample_type != clip.format.sample_type:
        kwargs["dither_type"] = "error_diffusion"
    if (clip.format.color_family == vs.RGB) != (fmt.color_family == vs.RGB):
        if fmt.color_family == vs.YUV:
            kwargs["matrix_s"] = "709"
        else:
            kwargs["matrix_in_s"] = "709"
    src = clip.format
    if (src.subsampling_w, src.subsampling_h) != (fmt.subsampling_w, fmt.subsampling_h) or src.color_family != fmt.color_family:
        return core.resize.Spline36(clip, **kwargs)
    return core.resize.Point(clip, **kwargs)


def vk_avs_args(spec=None, /, **more):
    """
    Turns template settings into AviSynth arguments.

    Takes a dict (generated templates use one, since an AviSynth argument may
    be named like a Python keyword) or keyword arguments. Each value is
    (type, text) as the generated template writes it, where type is the
    core.avs signature type (int, float or data). Empty text means the
    plugin's own default, so the argument is left out.
    """
    out = {}
    for name, item in {**(spec or {}), **more}.items():
        kind, raw = item if isinstance(item, tuple) else (None, item)
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            continue
        if not isinstance(raw, str):
            out[name] = int(raw) if isinstance(raw, bool) else raw
            continue
        text = raw.strip()
        try:
            if kind == "int":
                lowered = text.lower()
                if lowered in ("true", "yes", "on"):
                    value = 1
                elif lowered in ("false", "no", "off"):
                    value = 0
                else:
                    number = float(text)
                    if not number.is_integer():
                        raise ValueError(text)
                    value = int(number)
            elif kind == "float":
                value = float(text)
            else:
                value = raw
        except ValueError:
            wanted = "a whole number (or true/false)" if kind == "int" else "a number"
            raise vs.Error(f'AviSynth argument "{name}" needs {wanted}, not "{text}".') from None
        out[name] = value
    return out


def vk_avs_call(clip, func_name, *args, plugin=None, depth=None, compatpack=False, avs_args=None, **kwargs):
    """
    Invokes a function registered under core.avs, optionally loading `plugin`
    first.

    The clip goes in its own format when the function takes it, and otherwise
    in the closest format it does take (see _vk_avs_formats); the result is
    converted back. `depth` forces one integer bit depth instead, as before.
    `avs_args` holds AviSynth arguments whose names could clash with these
    parameters (a plugin may well have a "depth" argument).
    """
    core = vs.core
    if plugin:
        vk_avs_load(plugin)
    fn = getattr(_vk_avs_namespace(core), func_name)
    if avs_args:
        kwargs.update(avs_args)
    if compatpack:
        kwargs["compatpack"] = True

    orig_format = clip.format
    if depth is not None:
        candidates = [orig_format] if orig_format.bits_per_sample == depth else [core.query_video_format(
            orig_format.color_family, vs.INTEGER, depth,
            orig_format.subsampling_w, orig_format.subsampling_h,
        )]
    else:
        candidates = _vk_avs_formats(core, orig_format)

    errors = []
    for fmt in candidates:
        work = _vk_avs_convert(core, clip, fmt)
        try:
            out = fn(work, *args, **kwargs)
        except vs.Error as error:
            if depth is not None:
                raise
            errors.append((fmt, error))
            continue
        if fmt.id != orig_format.id:
            sys.stderr.write(f"[vk] AviSynth {func_name}: ran in {fmt.name}, converted from and back to {orig_format.name}.\n")
        if out.format is not None and out.format.id != orig_format.id:
            out = _vk_avs_convert(core, out, orig_format)
        return out

    first_fmt, first_error = errors[0]
    tried = ", ".join(f.name for f, _ in errors)
    raise vs.Error(f"AviSynth {func_name} failed in every format tried ({tried}). In {first_fmt.name}: {first_error}")
