# Vapourkit

![Version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FKim2091%2Fvapourkit%2Fmain%2Fpackage.json&query=%24.version&label=version&color=blue)
![License](https://img.shields.io/badge/license-GPL%203.0-green)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey)
![Discord](https://img.shields.io/discord/1470824551456706580)


**Vapourkit** is a free, open-source application for upscaling and enhancing videos with VapourSynth and AI models. It runs on **Windows and Linux**, with inference backends varying by operating system:

- **Windows:** TensorRT for NVIDIA GPUs, DirectML for AMD/Intel/NVIDIA GPUs, and NCNN Vulkan. MIGraphX is not available on Windows: the Windows build of its AMD runtime fails before it can run a model.
- **Linux:** NCNN Vulkan on GPUs with a working Vulkan driver, TensorRT on NVIDIA GPUs with a compatible CUDA/TensorRT stack, and MIGraphX on AMD GPUs with ROCm installed. DirectML is Windows-only.
- **macOS (test builds):** CoreML on Apple Silicon Macs. See [macOS](#macos-apple-silicon-test-builds).

![Vapourkit v2.0.0 interface](assets/vapourkit-cover.png)

## Getting Started

### Installation
[Download Vapourkit](https://ko-fi.com/s/2e5ebd456d)

Linux testing builds are available on the [nightly releases page](https://github.com/Kim2091/vapourkit-nightly/releases).

#### Windows

1. Download Vapourkit and extract the archive or run the installer.
2. On first launch, click **Start Setup** when prompted to install dependencies.

#### Linux (x86_64 AppImage)

1. Install the host prerequisites listed below.
2. Make the downloaded AppImage executable: `chmod +x Vapourkit-*.AppImage`.
3. Run it with `./Vapourkit-*.AppImage`, then click **Start Setup** when prompted.

The AppImage contains Vapourkit itself and relies on your distribution's Vulkan driver; setup downloads its own Python and FFmpeg. If FUSE is unavailable, run it with `APPIMAGE_EXTRACT_AND_RUN=1 ./Vapourkit-*.AppImage`.

First-run setup creates a private virtual environment and installs VapourSynth, plugins, and models under `~/.config/vapourkit-gui/data/`. It does not install Python packages globally or require `sudo`. Replacing the AppImage with a newer build preserves this data, your settings, queue, models, and custom templates. Vapourkit refreshes bundled files when needed.

#### Linux (x86_64 AppImage)

1. Install the host prerequisites listed below.
2. Make the downloaded AppImage executable: `chmod +x Vapourkit-*.AppImage`.
3. Run it with `./Vapourkit-*.AppImage`, then click **Start Setup** when prompted.

The AppImage contains Vapourkit itself and relies on your distribution's Vulkan driver; setup downloads its own Python and FFmpeg. If FUSE is unavailable, run it with `APPIMAGE_EXTRACT_AND_RUN=1 ./Vapourkit-*.AppImage`.

First-run setup creates a private virtual environment and installs VapourSynth, plugins, and models under `~/.config/vapourkit-gui/data/`. It never installs Python packages globally or requires `sudo`. Replacing the AppImage with a newer build preserves this data, your settings, queue, models, and custom templates; Vapourkit refreshes bundled files when needed.

At every start Vapourkit also puts its Python packages back to the versions it was tested with. If you upgrade some yourself, turn on **Settings → General → Keep package versions I changed**.

### Quick Start

1. Select or drag-and-drop a video file
2. Choose an upscaling model
3. Configure output location and format
4. Click **Upscale Video** to process it.
5. Use **Preview Output** or **Compare Videos** to review the result.

For advanced features like custom filters and workflows, see the [Vapourkit documentation](https://www.vapourkit.app/introduction/).

## Features

### Core Capabilities
- **AI Video Upscaling**: Upscale videos with high-quality AI models
- **Inference Backends**: TensorRT, DirectML, CoreML, NCNN Vulkan, and MIGraphX; availability depends on your operating system and GPU
- **Real-time Preview**: See results while processing
- **Video Comparison**: Compare source and output in a built-in side-by-side viewer
- **Batch Processing**: Process multiple videos sequentially with custom workflows

### Customization
- **Ready-to-use Filters**: Use dozens of ready-to-use filters, with thanks to [pifroggi](https://github.com/pifroggi/)
- **Custom VapourSynth Filters**: Write and chain custom video processing filters
- **Templates & Workflows**: Save and share filter configurations (`.vkfilter`) and complete workflows (`.vkworkflow`)
- **Custom Models**: Import your own ONNX models
- **Diffusion Upscaling (experimental, NVIDIA only)**: VOSR2 rebuilds fine detail in low-quality video; install it from the model catalog in Settings. It is slow (about 2 to 3 frames per second for 480p at 2x on an RTX 5080) and needs about 5 GB of graphics memory and 14 GB of disk space
- **Model Strength**: Turn a model down with a slider on its step, mixing its result with the picture going into it
- **TensorRT Engines**: Build engines for the video sizes you need (up to 1080p, up to 4K, one fixed size, or your own range), switch between them from the model picker, and rebuild any that are out of date for this PC

### Model Support


#### macOS (Apple Silicon, test builds)

Needs an Apple Silicon Mac (M1 or newer) with macOS 15 or newer. Intel Macs are not supported.

1. Open the DMG and drag Vapourkit into **Applications**.
2. Open it once. macOS says it can't check the app, because the test builds are not registered with Apple. Close that message, open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
3. Click **Start Setup**.

If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/Vapourkit.app` in Terminal and open it again.

Models run through CoreML. NCNN Vulkan is not available: it cannot load most of the included models, and its plugin conflicts with the CoreML one. TensorRT engines and VOSR2 need an NVIDIA GPU and are not available. H.264 and HEVC can be encoded with Apple's hardware encoder (**Encoder → Apple (VideoToolbox)**). FFmpeg is [Jellyfin's portable build](https://github.com/jellyfin/jellyfin-ffmpeg), which has the regular SVT-AV1 instead of SVT-AV1-Essential. The FGrain filter is missing, because a plugin it needs has no Mac version. Everything is stored in `~/Library/Application Support/vapourkit-gui/data`; delete that folder and the app to remove Vapourkit. Updates are installed by hand.

See the [Vapourkit documentation](https://www.vapourkit.app/introduction/) for included models, custom model requirements, and model licensing details.

## System Requirements

### Requirements
- **OS**: Windows 10/11 (x64), or an x86_64 glibc-based Linux distribution running the AppImage. Test builds: macOS 15 or newer on Apple Silicon
- **RAM**: 8 GB or more recommended
- **Storage**: 15 GB free to install on NVIDIA, 10 GB on other GPUs; 25 GB recommended, since TensorRT engines built with use add up to several GB
- **GPU**:
  - 6 GB VRAM or more recommended
  - Windows: NVIDIA 16-series or newer for TensorRT (driver 580.x or newer), or an AMD/Intel/NVIDIA GPU with DirectX 12 support for DirectML
  - Linux: a working Vulkan loader and GPU driver for NCNN Vulkan inference. TensorRT on Linux requires a separately installed, compatible NVIDIA CUDA/TensorRT stack; MIGraphX requires a system ROCm install with MIGraphX.

### Linux prerequisites

Before first launch, install the following through your distribution's package manager:

- The Vulkan loader and a working GPU driver/ICD, such as Mesa's Vulkan driver on supported AMD/Intel hardware or NVIDIA's proprietary driver.

Setup downloads its own FFmpeg (see [FFmpeg](#ffmpeg)) and its own Python (with [uv](https://github.com/astral-sh/uv)) into the data folder; it falls back to your distribution's Python 3.12 to 3.14, with its `venv` package, only when that download fails. `video-compare` is optional on Linux. Package names vary by distribution, so use the names supplied by your distribution rather than copying commands intended for another release.

You can also install `video-compare` through Linuxbrew. The AppImage detects the usual Linuxbrew locations even when launched from the desktop.

### Linux filter availability

Windows includes the complete bundled filter catalog. Linux exposes a curated set of verified filters whose dependencies are installed by Vapourkit's Linux setup. These include VapourSynth core filters, compatible `vsjetpack` filters, supported PyPI-backed filters such as `vs_undistort`, `vs_temporalfix`, `vs_grain`, `vs_tiletools`, and `vs_colorfix`, as well as NCNN and Deep Deinterlace.

Templates that depend on Windows-native binaries, CUDA-only plugins, Hybrid scripts, or other unverified native dependencies are hidden on Linux. This prevents them from appearing in the catalog and then failing during rendering. On Linux, Undistort and Deep Deinterlace use CPU fallbacks with NCNN; on NVIDIA systems, they use CUDA when TensorRT is selected.

## FFmpeg

Setup downloads one pinned FFmpeg build into the data folder on Windows and Linux: FFmpeg 9.0 from [nekotrix/FFmpeg-Builds-SVT-AV1-Essential](https://github.com/nekotrix/FFmpeg-Builds-SVT-AV1-Essential) (GPL, shared libraries), whose `libsvtav1` is [SVT-AV1-Essential](https://github.com/nekotrix/SVT-AV1-Essential). The release and the archive's SHA-256 are fixed in `electron/ffmpegBuild.ts`. It includes x264, x265, SVT-AV1-Essential, NVENC, AMF, QSV and VAAPI encoders, libass and the audio encoders Vapourkit offers. CPU AV1 encodes are always 10-bit. On Linux without that build (offline at the first launch after updating, or on ARM), `ffmpeg` and `ffprobe` from `PATH` are used. FFmpeg is GPL software, downloaded from its publisher at setup rather than shipped inside Vapourkit; its licence is `LICENSE.txt` in the `ffmpeg` folder.

## Development

Development documentation is maintained in the [Vapourkit documentation site](https://www.vapourkit.app/introduction/).

## License

GPL 3.0 — see [LICENSE](LICENSE) for details.

## Discord

Join the [Vapourkit Discord community](https://discord.gg/uYKMn2hGwB).

## Credits

- [VapourSynth](https://github.com/vapoursynth/vapoursynth/releases) & [vs-mlrt](https://github.com/AmusementClub/vs-mlrt/releases)
- Filter work and plugins by [tepete](https://github.com/pifroggi/)
- [video-compare](https://github.com/pixop/video-compare)
- Models from [Sirosky](https://github.com/Sirosky/Upscale-Hub) and [the database](https://github.com/the-database/)
- [vs-jetpack](https://github.com/Jaded-Encoding-Thaumaturgy/vs-jetpack/) for additional VapourSynth filters

### Other acknowledgments

- [tepete/pifroggi](https://github.com/pifroggi/), Bendel, leobby, Princess, and Hermes for beta testing!

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Kim2091/vapourkit&type=date&legend=top-left)](https://www.star-history.com/#Kim2091/vapourkit&type=date&legend=top-left)
