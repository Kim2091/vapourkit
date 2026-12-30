import sys as _vk_sys
_vk_sys.stdout = _vk_sys.stderr
import vapoursynth as vs
core = vs.core
core.max_cache_size = 15000

# Load source video
source_path = "C:/Videos/input.mkv"
source_timecodes = "C:/Users/user/AppData/Local/Temp/VSR_upscale_golden.timecodes.txt"
clip = core.bs.VideoSource(source=source_path, cachemode=3, timecodes=source_timecodes)
vk_source_fps = clip.fps


# default values
default_matrix    = "709"
default_primaries = "709"
default_transfer  = "709"
default_depth     = 16
overwrite_matrix  = False
matrix_709        = False
input_format      = clip.format.id
output_format     = vs.YUV420P8


# overwrite clip color tagging
if overwrite_matrix and clip.format.color_family != vs.RGB: # rgb has no matrix
    if matrix_709: # mostly HD
        clip = core.std.SetFrameProps(clip, _Matrix=vs.MATRIX_BT709,   _Transfer=vs.TRANSFER_BT709, _Primaries=vs.PRIMARIES_BT709,   _ColorRange=vs.RANGE_LIMITED)
    else:          # mostly SD
        clip = core.std.SetFrameProps(clip, _Matrix=vs.MATRIX_ST170_M, _Transfer=vs.TRANSFER_BT601, _Primaries=vs.PRIMARIES_ST170_M, _ColorRange=vs.RANGE_LIMITED)


# find and convert to filter format
filter_format = core.query_video_format(vs.YUV, vs.INTEGER, default_depth, clip.format.subsampling_w, clip.format.subsampling_h)
if clip.format.id != filter_format.id:
    if clip.format.color_family == vs.RGB:
        clip = core.resize.Point(clip, format=filter_format.id, primaries_in_s="709", transfer_in_s="709", matrix_s=default_matrix, primaries_s=default_primaries, transfer_s=default_transfer)
    else:
        clip = core.resize.Point(clip, format=filter_format.id, matrix_in_s=default_matrix, primaries_in_s=default_primaries, transfer_in_s=default_transfer)


# reference to original unprocessed clip
original_clip = clip

# Inference backend selected in the app; vk_backend() resolves it to a
# vsmlrt Backend for custom filters (kwargs pass through, e.g. fp16=True)
VK_BACKEND = "tensorrt"
# vsmlrt builds TensorRT engines at runtime by spawning trtexec with a nearly
# empty environment; these are what the app's trtexec shim needs to start.
VK_BUILD_ENV = {"SystemRoot": "C:\\Windows", "COMSPEC": "C:\\Windows\\System32\\cmd.exe"}
# Helpers every script shares (data/config/vk_runtime.py)
import sys as _vk_sys
if "C:/Users/user/AppData/Local/Programs/Vapourkit/data/config" not in _vk_sys.path:
    _vk_sys.path.insert(0, "C:/Users/user/AppData/Local/Programs/Vapourkit/data/config")
import vk_runtime
from vk_runtime import vk_backend, vk_device_id, vk_migx_model, vk_paired_by_time, vk_reference_video, vk_open_video, vk_conform, vk_stage_missing, vk_interpolated_timing, vk_timed_output, vk_avs_load, vk_avs_args, vk_avs_call
vk_runtime.configure(VK_BACKEND, {"tensorrt": "TRT", "directml": "ORT_DML", "coreml": "ORT_COREML", "ncnn": "NCNN_VK", "migraphx": "MIGX"}, VK_BUILD_ENV,
                     models_path="C:/Users/user/AppData/Local/Programs/Vapourkit/data/vsmlrt-models",
                     trtexec_path="C:/Users/user/AppData/Local/Programs/Vapourkit/data/trtexec.cmd",
                     migraphx_driver_path="C:/Users/user/AppData/Local/Programs/Vapourkit/data/vapoursynth-portable/Lib/site-packages/vapoursynth/plugins/migx/vsmlrt-hip/migraphx-driver.exe",
                     gpu=None)



clip = core.std.SetFrameProps(clip, _vk_stage="0")
# AI Model
# Convert to RGB format for upscaling
if clip.format.id != vs.RGBH:
    if clip.format.color_family == vs.RGB:
        clip = core.resize.Point(clip, format=vs.RGBH)
    else:
        clip = core.resize.Bilinear(clip, format=vs.RGBH, matrix_in_s="709", primaries_in_s="709", transfer_in_s="709")
clip = core.std.Expr(clip, expr=['x 0 max 1 min'])
clip = core.std.SetFrameProps(clip, _vk_stage="1")
# Single-frame upscaling (non-temporal architecture)
import vk_model_runtime as _vk_models
clip = _vk_models.load_model(clip, "C:/Vapourkit/data/models/1x_clean_fp16.engine", streams=1)
clip = core.std.SetFrameProps(clip, _vk_stage="2")

# Left in RGB: the next step is a model too

# AI Model
# Convert to RGB format for upscaling
if clip.format.id != vs.RGBS:
    if clip.format.color_family == vs.RGB:
        clip = core.resize.Point(clip, format=vs.RGBS)
    else:
        clip = core.resize.Bilinear(clip, format=vs.RGBS, matrix_in_s="709", primaries_in_s="709", transfer_in_s="709")
clip = core.std.Expr(clip, expr=['x 0 max 1 min'])
clip = core.std.SetFrameProps(clip, _vk_stage="3")
# Single-frame upscaling (non-temporal architecture)
import vk_model_runtime as _vk_models
clip = _vk_models.load_model(clip, "C:/Vapourkit/data/models/2x_model_fp32.engine", streams=1)
clip = core.std.SetFrameProps(clip, _vk_stage="4")

# Convert to YUV for filter compatibility
clip = core.resize.Point(clip, format=vs.YUV444P16, matrix_s="709", primaries_s="709", transfer_s="709")
clip = core.std.SetFrameProps(clip, _vk_stage="5")

# Custom Filter: Box Blur
clip = core.std.BoxBlur(clip)
clip = core.std.SetFrameProps(clip, _vk_stage="6")

# vk-profile-stages: [{"key":0,"step":null,"part":"source","label":"Source","where":""},{"key":1,"step":"ai-0","part":"to-rgb","label":"1x_clean_fp16","where":""},{"key":2,"step":"ai-0","part":"model","label":"1x_clean_fp16","where":"","streams":1},{"key":3,"step":"ai-1","part":"to-rgb","label":"2x_model_fp32","where":""},{"key":4,"step":"ai-1","part":"model","label":"2x_model_fp32","where":"","streams":1},{"key":5,"step":"ai-1","part":"to-yuv","label":"2x_model_fp32","where":""},{"key":6,"step":"custom-2","part":"filter","label":"Box Blur","where":""}]



# convert to output format and output
output_format = core.get_video_format(output_format)
color_family  = output_format.color_family 
if clip.format.id != output_format:
    if color_family == vs.RGB:
        clip = core.resize.Bilinear(clip, format=output_format, primaries_s="709", transfer_s="709", dither_type="error_diffusion")
    else:
        clip = core.resize.Bilinear(clip, format=output_format, primaries_s="709", transfer_s="709", dither_type="error_diffusion", matrix_s="709")
clip = vk_timed_output(clip, vk_source_fps, source_timecodes)
clip.set_output()
