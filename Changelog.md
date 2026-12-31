# Changelog

## Unreleased

### macOS test builds (Apple Silicon)
- Vapourkit can be built for Macs with an M1 or newer and macOS 15 or newer. Setup installs its own Python, VapourSynth, FFmpeg and plugins, as on Linux.
- New backend **CoreML**, the only one on a Mac. It runs ONNX models on the Mac's GPU and Neural Engine. NCNN Vulkan is left out: it cannot load most of the included models, and its plugin conflicts with the CoreML one. TensorRT and VOSR2 need an NVIDIA GPU and are not offered.
- New encoder **Apple (VideoToolbox)** for H.264 and HEVC.
- `--self-test-models`, together with `--self-test`, installs the plugins, runs every bundled model on each backend, and compares the picture with the same model on the processor.

### VOSR2: a diffusion upscaler that rebuilds fine detail (NVIDIA only, experimental)
- [VOSR2](https://huggingface.co/CSWRY/VOSR) is the first diffusion model in Vapourkit. It invents believable detail where the source has little, such as hair, skin and fabric in low-quality video. Install it from the model catalog in Settings with **Show experimental models** on. The download is 7.0 GB from Hugging Face, and setting it up needs about 14 GB of free disk space.
- It is much slower than the other models: about 2 to 3 frames per second for 480p at 2x on an RTX 5080, and it uses about 5 GB of graphics memory.
- The first preview or render with it prepares the model for your GPU, once, which takes a minute or two. After that it runs on any video size without building anything again.
- Its step has its own settings: **Output size** (same size, 2x, 3x or 4x), **Colors** (keep the source's, or use the model's) and **Detail variation**.
- Without an NVIDIA GPU it is listed with the reason and can't be installed.
- If you delete VOSR2 while a step still uses it, **Start processing** stays off and says how to get it back.
- The preview and a render never hold VOSR2 at the same time, so it fits on cards with less graphics memory. Starting a render closes an open preview that uses it, and you can open the preview again once the render has finished.
- A large download that breaks off, or that you stop, goes on from where it was the next time.
- If you stop the app while it prepares VOSR2, the half-finished files (several GB) are removed the next time it prepares.
- **Fixed:** with a slow model, the render progress sat at 0% for the first 40 to 60 frames, because it counted only frames the encoder had written. It now also counts the frames the model has finished.
- **Fixed:** after **Stop**, the action bar could stay on "Stopping" even though the render had stopped, so a new render couldn't be started without **Force stop**.

### Turn a model down
- Every AI model step has a **Strength** slider. 100% is the model's full result, as before. Lower values mix it with the picture going into the step: at 60%, a dehalo model does 60% of its change. A model that upscales is mixed with its input scaled up to the same size.
- The strength is kept in the queue, in profiles and in exported workflows, and a step below 100% shows it beside the model's name.

### Keep your own package versions
- Settings → General → **Keep package versions I changed** stops Vapourkit from putting Python packages you upgraded or downgraded yourself, such as vsjetpack 3.0, back to its tested versions at every start. It is off by default, and the setting lists the packages it concerns with their tested versions.
- Packages you did not change still move with app updates, and missing ones are still installed. Turning the setting off puts the tested versions back at the next start, and so does reinstalling the plugins.
- The log names every kept package with its tested version at each start.

### TensorRT engines: build the size you need and switch in one click
- **Build new engine**, on a model in the model picker, opens the build page for a model you already have, without importing it again. Pick the precision and the video size: **Up to 1080p** (the default, as before), **Up to 4K**, **Only this video's size**, or **Custom**. Larger ranges take longer to build and use more video memory. The trtexec command is still there under **Advanced**.
- The build page offers only the precisions a model's export can be built at: an FP16 export builds only at FP16, and the page says so beside the choices.
- A build that fails now says why up front where the cause is known: the GPU ran out of video memory (with the size it was built for and what to try instead), or the export's precision does not allow the one picked. The progress bar stays where the build stopped.
- Engines are named for their precision and size, such as `model_fp16_1080p.engine` or `model_fp16_4k.engine`, so several engines of one model sit side by side. Engines you already have keep their names; their size is read from their build record, or shows as "size unknown".
- The model picker lists each model with its engines under it, with their precision, size, file size and build date. **Use** switches the step to an engine, and the one in use is marked. Each step shows the precision and size it runs at.
- Vapourkit checks each engine against this PC. An engine built for another GPU, an older TensorRT or vs-mlrt, or another GPU driver shows "Needs rebuild" with the reason and a **Rebuild** button, which builds it again with the same name and settings. It is a warning: the engine can still be used. Several reasons share one short line, with all of them in the tooltip.
- When a step's engine is missing, a bar under the title bar says so and offers **Rebuild engine** with the engine's old precision and size.
- The same bar now also appears, before you press Start, when a step's engine needs rebuilding: it was built for another graphics card, an older TensorRT or vs-mlrt, or another driver. It names the reason and offers **Rebuild engine**, or **Keep using it** to hide the notice for that engine until something else changes. Engines without a build record are not judged.
- **Fixed:** after an update changed TensorRT, nothing said that the engines built before had to be rebuilt. The dialog only appeared when the vs-mlrt plugin's version changed, which had not happened for a year, while TensorRT itself changed (2.1.0 installed whatever version was newest, 2.2.0 installs a fixed one). Vapourkit now remembers the TensorRT version at each start, and when it changes it says so ("TensorRT was updated from 10.13 to 11.5, so the 4 engines you built before need rebuilding") and offers **Delete the old engines**. Only engines that may not run are deleted; engines already built for this TensorRT, graphics card and driver stay. Each step that used a deleted engine then shows **Rebuild engine** at the top of the window. Engines built by Vapourkit 2.2.0 or older without a build record are asked about once.
- **Fixed:** an engine that TensorRT can't load (built for another TensorRT version, graphics card or driver, or a damaged file) failed with "engine deserialization failed" and nothing else. The render, preview, Measure and Validate now say that the engine for the model could not be loaded and should be rebuilt. The bar under the title bar then offers **Rebuild engine** for it, and the model picker marks it "Needs rebuild: failed to load" until it is rebuilt. Once it is rebuilt, the preview opens again by itself.
- **Start processing** stays off, with the reason, while a step's engine is missing or the first step's engine was built for sizes that leave the loaded video out, instead of starting a render that would fail.
- Switching a step to another engine marks the profile as "(changed)".
- Deleting an engine also removes its build record, checks and checksum cache, never the model it was built from. A model folder goes once its last model file is deleted.
- The edit dialog shows an engine's precision as it was built. To run at another precision, build a new engine. ONNX models keep the precision choice, limited to what their export can use.
- **Fixed:** static engines (built for one exact size) refused the frames a step before them prepared, since 2.2: "This TensorRT engine accepts only 720x540, but this stage sends 768x576". A Modulus step pads 720x540 to 768x576 (multiples of 64); before 2.2 the TensorRT plugin cut that into tiles of the engine's size, and it does so again now, with the tiles overlapping so they no longer meet in a visible seam. Models that need multiples of a number (FDAT: 16) were also padded by Vapourkit itself past a static engine's exact size (1920x1080 sent as 1920x1088); a static engine built for exactly the incoming size now gets it unpadded. A static engine larger than the frames it gets still says so plainly.
- **Fixed:** BF16 engines, and engines with a size in their name, are grouped under their model and found again by profiles and workflows.
- **Fixed:** BF16 engines of some models, such as ATLA Restore, could not be built: "Engine validation failed (nonfinite-output)". TensorRT turns a value limit that only has a lower or only an upper end into 0 at BF16, and the model then divides by it. Vapourkit now writes these limits in a form TensorRT gets right.
- **Fixed:** engines of models exported at BF16 could not pass the accuracy check, because the CPU run they are compared with can't use BF16. That run now uses the same model in FP32.
- **Fixed:** FP16 engines of models such as ATLA Restore gave a wrong picture on videos larger than about 1 megapixel (1440x1080, 1920x1080), while smaller ones were right. The model calculates with the number of pixels, which is too large for FP16; that part now runs in FP32. FP16 engines of these models built before have to be built again.
- FP16 and BF16 engines are now also checked at the larger sizes they are built for, not only at the smallest. An engine that gives a wrong picture there is not used, and the message says so.
- The separate "Building TensorRT Engine" window is gone: every build goes through the build page.

### MIGraphX is no longer offered on Windows ([#20](https://github.com/Kim2091/vapourkit/issues/20))
- On Windows, MIGraphX stopped every preview and render at its start, on every AMD GPU. The Windows build of its AMD runtime looks for its own functions in the wrong file and closes the program (Windows error 0xC06D007F). It also has no support for Radeon RX 9000 cards. Use DirectML on Windows. MIGraphX still works on Linux with ROCm installed.
- If MIGraphX was your default backend, it switches to DirectML, and a message says so once. A step set to MIGraphX runs on DirectML, and its backend menu says so. The settings page explains why MIGraphX is missing. The MIGraphX runtime the app downloaded (383 MB) is deleted at the next launch.
- When VapourSynth closes because a plugin can't find a DLL it needs, or finds the wrong version of it (Windows errors 0xC06D007E and 0xC06D007F), the preview and the render now say so in plain words and name the backend in use. Before, the preview showed only "Preview session exited (code 3228369023)". A render could blame an unrelated plugin instead, such as hysteresis.dll.

### Linux: installing plugins no longer fills up /tmp
- **Fixed:** on Fedora and other distributions that keep `/tmp` in memory, installing the plugins on an NVIDIA PC could stop while downloading TensorRT, with "Connection interrupted while downloading" or "Disk quota exceeded". The download needs almost 8 GB of temporary space. It now goes to a folder in Vapourkit's data folder, which is removed after the install.
- The space check before an install looks at that drive, and asks for the space the TensorRT download really needs.
- An install stopped by a disk quota now says that the space ran out, instead of only that it failed.

## 2.2.0

### Profiles: switch between quality setups in one click
Save the current setup as a named profile, such as "Fast" or "Max quality", and switch between them from the Profile menu in the title bar ([#1](https://github.com/Kim2091/vapourkit/issues/1)).
- A profile holds the filter chain (models and filters with all their settings), the video encoding (codec, encoder, preset, quality or bitrate, audio codec), the container, the processing format, the inference backend and the stream count. Trim, picked tracks and their per-track settings, and colorimetry stay with each video.
- The menu shows which profile the current settings match. Once you change something it shows "(changed)" and offers to update that profile.
- Profiles apply to whatever the window shows: the project, or the queue item being edited. To switch a pending queue item without opening it, use the profile button on its row. Queue rows show the profile each item matches.
- Manage profiles to rename, update, delete, export to a `.vkprofile` file and import. An imported profile finds your copy of each model by name, whatever its precision or format. Models you don't have are listed so you can pick a replacement.
- Profiles are kept in `profiles.json` in the config folder. A profile that can't be read is hidden but kept in the file, and a file from a newer Vapourkit is never written over.
- **Fixed since RC2:** with Windows display scaling at 150% (a 1186-pixel-wide window, say) or a narrow window, the title bar and the bar at the bottom ran past the right edge, hiding the GPU meter, Start benchmark or Start processing. On narrower windows the buttons there now show only their icons (with the name on hover), and the wordmark and meter bars make room, so both bars fit down to the smallest window size.

### Cut a video and process each part differently
The track editor replaces Segment. Click **Tracks** in the timeline bar to cut the loaded video into clips, then give each clip its own steps: a heavier denoise on a grainy scene, a different grade on a flashback.
- Select a clip and the Filters column edits that clip. Its first change makes it a **Custom** chain; until then it uses the **Default** chain, which every other clip shares. **Reset** puts a clip back on Default. Each clip on the timeline shows which chain it runs.
- Grade a clip on its own, and make LUTs from a clip's own steps.
- Split, trim to the playhead, delete leaving a gap or ripple delete, move clips with snapping, undo and redo. Audio tracks show waveforms, and the pane can be resized.
- The keys are DaVinci Resolve's: Ctrl+B split, Backspace delete leaving a gap, Delete or Shift+Backspace ripple delete, Shift+[ and Shift+] trim to the playhead, J/K/L, Up and Down to move between cuts, Shift+Z fit, N snapping, Ctrl+Shift+A deselect.
- Every audio and subtitle track is cut to match the edit and kept, with its Audio & Subtitles settings. Audio set to Copy is encoded with the default audio codec, since a cut track is new sound. Text subtitles are retimed to the cuts.
- One video track. Every clip is fitted to the first clip's frame size and frame rate.
- **Known limitation:** picture subtitles (PGS, VobSub, DVB) can't be cut, so they are left out of an edited timeline. The track's settings say so, set to Keep or Burn in. An unedited video keeps them.
- **Fixed since RC2:** on an edited timeline, a kept or burned-in text subtitle track lost its delay (the sync offset set in Audio & Subtitles), and in a video whose streams don't start at 0 every cue moved earlier by that start (1.25 s early in an MKV starting at 1.25 s). Cues are now placed by the source's own timestamps, and the delay moves them before the cut, as it does for audio.
- **Fixed since RC2:** after a restart, an edited timeline came back without its video loaded: Start processing stayed greyed out and the Audio & Subtitles panel was empty until you loaded the same video again. The video the timeline cuts is now loaded again on start, so the edit, each clip's own chain and the track settings come back as you left them. If the file is gone, the console says so and the timeline waits for it.
- **Fixed since RC2:** with Inspect closed, the picture was not the frame a cut lands on: about 14 frames early an hour into a 23.976 fps video, and further out on a variable frame rate one. The picture for a frame number is now the frame the render takes for it, placed by the source's own frame times.
- **Fixed since RC2:** on Windows, a timeline of about 90 clips or more with audio failed to start (`spawn ENAMETOOLONG`): each clip added roughly 340 characters per audio track to the FFmpeg command, past Windows' 32,767-character limit. The audio of each clip is now read inside the filter graph, which goes to FFmpeg as a file next to the script, so the command stays the same length (about 600 characters) for any number of clips. Cut points land within a millisecond of where they did before. A burned-in subtitle file carrying hundreds of fonts no longer risks the same limit either.
- **Fixed since RC2:** Queue with Tracks open queued the whole video on the Default chain, without the cuts or any clip's own chain, said nothing, and left Tracks off after the queue closed. The queue item now carries the edited timeline and renders what Start would: clips on Default use the item's filters, and its segment does not apply. Its row reads "timeline N clips", and a note says so when it is queued. Tracks opens again when the queue closes. A video already waiting in the queue is not queued again, and a warning says the timeline was not added.
- **Fixed since RC2:** on an edited timeline, a kept ASS subtitle track lost the fonts attached to its file, so players drew it in a fallback font. The fonts now go into an MKV (or MKA/MKS) output with it, from the video or the added file the track came from. The same now holds for the video's own ASS track on an unedited video, which only carried an added file's fonts before.
- **Fixed since RC2:** a video opened from a network share was not recognised as the same file when the share, folder or file name was written with different capitals, or with a long-path prefix, so an edited timeline could leave out its subtitles. Share paths now compare without case, as Windows does.
- **Fixed since RC2:** on an edited timeline, an audio track set to Copy still read "→ Copy" in Audio & Subtitles, though a cut track is always encoded. It now reads what is written, such as "→ AAC 192k (cut)" (the audio setting in Output; Opus in WebM), and its tooltip, its expanded card and the track's popover on the timeline say why.
- **Fixed since RC2:** at 23.976 fps the timeline ruler read 00:29, 00:39 and so on where 00:30 and 00:40 belonged. Each label now sits on the first frame at or after its second.
- **Fixed since RC2:** after a restart with an edited timeline, or after loading a video, the preview could keep saying "Drop a video file to start" with the video loaded, until the playhead was moved. The frame at the playhead is now shown as soon as the video is ready.

### Burn subtitles into the picture
- **B** on a subtitle track draws it onto the finished frame, after every step, so it stays sharp over upscaling and blur. Works with text and picture subtitles.
- **Fixed since RC2:** a burned-in ASS track was drawn in a fallback font, not the fonts attached to its file. The attached fonts are now used, whether the track is in the video or an added file.

### Measure a workflow
- **Measure**, next to Benchmark in Output, runs 60, 150 or 300 frames of the workflow from the playhead (or from the segment's start) and shows which step holds the run back. Nothing is written.
- One line says what the limit is: the GPU, a model whose threads queue while the GPU is not busy (its copies or CPU side), one filter that works a frame at a time, the CPU, or the encoder.
- Each step shows how many threads were inside it on average against what it can hold: a model against its streams (working and waiting), a filter that runs one frame at a time against one thread, the rest against the thread pool. Model steps open to their RGB and YUV conversions, and every step to VapourSynth's own nodes. A step the run could not see is listed as not in the graph.
- With an NVIDIA GPU the run reads the chosen GPU's utilisation, VRAM and video encoder through nvidia-smi, from the first frame on; startup (loading the script and the engine) is given apart, and so is a GPU that another program was already busy on. Other GPUs show the model's queue without a GPU figure.
- CPU use of vspipe and FFmpeg. On Windows this uses a small helper in the bundled Python, not yet tried on Windows.
- **Include encoder** sends the frames through your video encoder settings, without audio or a file, to see whether encoding is the limit.
- **Time models alone** runs each TensorRT model by itself afterwards, on the GPU with no copies, at the same size and streams, and says how much of that the run reached.
- Copy the report as text or save it as JSON. Every report is also kept with the logs.
- **Fixed since RC2:** a profile run that failed before it started left nvidia-smi running.

### AviSynth plugins (Windows)
- Plugins → AviSynth plugins imports 64-bit C++ AviSynth and AviSynth+ plugin DLLs through VapourSynth's `core.avs`. Each function that takes one clip becomes a filter template under AviSynth, with its arguments as settings. Empty settings use the plugin's defaults.
- A clip goes into the plugin in its own format when the plugin takes that format. Otherwise it is converted to the closest format the plugin takes and back afterwards, so an AviSynth step can follow an AI model.
- The DLLs a plugin uses (FFTW, for example) are copied in with it from its folder. A 32-bit DLL is refused with an explanation, and the import names any functions it made no template for. A DLL you copy into the plugins folder yourself gets a **Make templates** button.
- Validate explains a workflow whose AviSynth plugin isn't imported on this computer.
- Not supported: `.avs` scripts, AviSynth C plugins, and Linux, which has no `core.avs`.
- **Fixed since RC2:** an AviSynth step with settings stopped with `NameError: name 'vk_avs_args' is not defined`.

### VapourSynth R82, and filters from PyPI
- VapourSynth R82. API 3 plugins keep working through a bridge on Windows and Linux, and a script that uses one gets a warning.
- **Fixed: a failed run on Windows was reported as "One or more plugins (bm3dcpu.dll, bm3dhip.dll) use VapourSynth API 3".** The API 3 plugins pip puts in their own folders (bm3dcpu, bm3dhip, bilateralgpu) are now bridged, at the next launch on existing installs. A plugin VapourSynth still refuses is only named as the cause when the script asks for a plugin that is missing; otherwise the real error is shown, which for MIGraphX runs it was not (#20).
- Browse and install VapourSynth filter packages from PyPI. Their single-clip functions become filter templates.
- **Fixed since RC2:** the website button on a package in Get More Filters opened nothing and showed an "Invalid arguments for 'open-release-url'" error. It opens the package's page in the browser again.
- 441 settings across 137 built-in filters are now sliders and dropdowns. A `.vkfilter` can declare `min`, `max`, `step` and `options` for its variables.

### Filter settings on the right scale
- **Levels**, **Clamp Values**, **Convolution** (bias) and **Tweak** (brightness) take their values on a 0-255 scale and convert them as VapourSynth converts an 8-bit picture to the clip's depth, so Levels 16/235 on a 16-bit clip gives what it gives on the 8-bit original. Limited range (the YUV default) is x256 at 16 bits (16 is 4096, 235 is 60160), full range and RGB x257, float 0-1; the range is read from each frame. They were raw 16-bit sample values (0-65535), which were wrong on any clip that wasn't 16-bit at that point; Tweak's brightness was raw too, so 100 barely moved a 16-bit picture.
- **Levels** changes luma only on YUV. It used to apply the same mapping to U and V, which moved neutral grey and tinted the picture. A Chroma setting scales U and V around neutral by the same contrast instead, as AviSynth's Levels does. RGB and greyscale clips have every plane levelled. At its defaults Levels leaves the picture alone, and Clamp Values treats 0 and 255 as no limit, so a 16-bit limited clip keeps values above 255 (65280).
- **Binarize Mask**, **Difference Mask** and the **Sobel, Prewitt, Scharr, Farid, Frey-Chen, FDoG and Ridge** masks take their thresholds on 0-255. vsmasktools wants them from 0 to 1, so the old 16-bit numbers turned Binarize Mask's default into an almost all-black mask and any low threshold above 0 into an empty edge mask.
- **CLAHE**'s contrast limit is on the 8-bit scale (default 7). At 16 bits the plugin's limit had two settings in practice, so the equalisation runs on luma at 10 bits, where the limit works as it does at 8.
- **STPresso**'s spatial and temporal bias are percentages, 1-100 (they offered 0-255, and 0 crashed it). **Edge Mask**, **Deblock QED** and **LSFmod Sharpen** name their modes correctly, and NNEDI3 allows 0 neurons.
- **CLAHE** and **Retinex** keep the colour. They equalised luma and returned it as a greyscale clip; the clip's own chroma now goes back on, in its own format and bit depth. CLAHE equalises RGB on the luma of a BT.709 copy and converts back; Retinex takes RGB whole, as its MSRCP keeps each pixel's chromaticity.
- **Blank Clip** has a Colour setting (#RRGGBB, default black) and makes it right on every clip: by the source's matrix and range at any bit depth, and on RGB and float clips (it wrote 8-bit YUV black shifted to the bit depth, wrong on float, RGB and full range).
- **Edge Mask** defaults to TCanny's own settings: a Canny edge map (thin white edges on black) from the Prewitt operator after a 1.5 blur. It defaulted to a gradient magnitude after a 0.5 blur, which with Prewitt is only 1.5 times the step across an edge, a dim mask.
- **Guided Filter**'s strength defaults to 0.33, the function's own default (1/3; it divides by 256), and goes from 0.01 to 5. The old default, 0.01, left the picture all but unchanged.
- **Fixed since RC2:** **Levels** on a float clip made from limited-range video (a YUV float processing format, for example) read its 0-255 values as full range, so Levels 16/235 there did not match the 8-bit original (black and white points about 16 codes off). Float samples are 0-1 at any range, but such a clip still carries the limited-range tag, and on it 16 is now 0.0 and 235 is 1.0, matching the 8-bit result to within 1 code. Full-range and RGB float clips are unchanged (value/255). A float YUV or greyscale clip with no range tag is now taken as limited, as VapourSynth's resize takes it. Clamp Values, Convolution and Tweak still read float as full range.
- Steps already in a workflow, a preset or the queue keep their own copy of the filter and behave as before. The changed settings have new names, so an old value is never read on the new scale.
- **Update step**: a step whose filter has changed since it was added says so when opened, and one button brings it to the current version. It lists what happens to each setting first: old 16-bit Levels, Clamp Values, Convolution and Tweak values are divided by 256, which gives the same picture on the 16-bit pipeline (within 1/255 on full range); mask thresholds the old code read as a fraction convert exactly, and ones that blanked the picture, like CLAHE's old limit, go back to the default with the reason. A setting still at the old default takes the new one; the rest carry over. A step whose code was edited can take the filter's code the same way.

### FFmpeg with SVT-AV1-Essential
- Vapourkit now installs one FFmpeg build on Windows and Linux: FFmpeg 9.0 from [nekotrix/FFmpeg-Builds-SVT-AV1-Essential](https://github.com/nekotrix/FFmpeg-Builds-SVT-AV1-Essential), whose AV1 encoder is [SVT-AV1-Essential](https://github.com/nekotrix/SVT-AV1-Essential) 4.3.1. Windows used to download gyan.dev's latest git build, and Linux used your distribution's FFmpeg. The build is pinned to one release and checked against its SHA-256 before it is unpacked, so every install gets exactly the same FFmpeg. It goes in the data folder (`ffmpeg/`), about 90 MB to download and 230 MB unpacked.
- **CPU AV1 encoding** offers Essential's speeds: Faster, Fast, Medium (the default), Slow and Slower, in place of the numbered presets 0 to 12. Quality is a CRF from 1 to 70 in quarter steps. Settings, profiles and workflows saved with a numbered preset get the nearest speed: 0 to 3 Slower, 4 Slow, 5 Medium, 6 and 7 Fast, 8 and up Faster.
- **Changed:** CPU AV1 always encodes in 10-bit, as Essential does; 8-bit video is converted on the way in, and Media info shows the output as YUV420P10. Arguments typed in Advanced that use `libsvtav1` get `-pix_fmt yuv420p10le` too, since Essential refuses 8-bit. Essential's own defaults apply (its tuning, variance boost, sharpness and so on), so the same CRF does not give the same file size as before.
- **Fixed since RC2:** with CPU AV1 chosen, the Pixel Format menu still showed the earlier choice (YUV 4:2:0 8-Bit, say) while the note under it said the output is always 10-bit. Choosing CPU AV1 now sets the menu to YUV 4:2:0 10-Bit and locks it, with a line saying why; choosing another encoder or codec brings back the format picked before.
- **Fixed since RC2:** some format choices always failed when FFmpeg started writing: AV1 video, or FLAC or Opus audio (encoded, or copied from the source), in MOV. Start processing is now off with the reason under Format, and a queued item with such settings stops before processing with the same sentence. Choosing AV1 while the format is MOV switches it to MP4, and MOV reads "(not with AV1)". The video's own SRT or ASS subtitles copied into MP4 or MOV also failed: they are now written as MP4's text subtitles (mov_text), WebVTT in WebM, and picture subtitles (PGS, VobSub), which those formats cannot hold, are left out. Audio & Subtitles says so, and that ASS styling is lost there.
- **Updating:** at the first launch after the update, Vapourkit replaces the old FFmpeg in the background. Renders keep using the old one until the new one is in place. If the download fails (offline, say), the old one keeps working and the update is tried again at the next launch. On Windows, if FFmpeg is busy at that moment, the new build goes in at the next launch.
- **Linux:** a distribution FFmpeg is no longer needed. Until the download is done, or on a machine with no build for it (ARM), Vapourkit uses `ffmpeg` and `ffprobe` from `PATH` as before.

### Updates and installation
- Update from inside the app. The portable build updates in place and rolls back if the update fails.
- **Fixed since RC2:** a Setup install on Windows was taken for the portable build, so an in-app update would have swapped the folder and removed the uninstaller instead of running the installer.
- **Fixed since RC2:** updating the portable build deleted everything you kept beside `Vapourkit.exe` (a `models` or `output` folder, finished videos). The update now replaces only the app's own files and leaves the rest where it is. Something of yours with the same name as a file in the new build is kept beside it as "name (before update)". Updating from 2.2.0-RC1 or RC2 also keeps them: those run their old swap, which moves everything beside the exe aside and deletes it once the new version starts, so the new version moves your files back before it lets the update finish. Anything it cannot put back is moved to a `kept-<date>` folder in `.vapourkit-update` instead of being deleted, and a warning names that folder. The update notice now lists what was put back, and no longer says everything was kept when it means the data folder.
- **Fixed since RC2:** updating a portable copy that had not been set up yet (or whose settings had lost the version it was on) showed no update notice, so the list of your files beside `Vapourkit.exe` that were put back or renamed was never shown. The notice is now written whenever an update moves or renames something of yours, and shows once setup is complete. When the data folder had not been set up before the update, it no longer says that nothing was set up again. Files of yours that this version's own update renames, because the new build has a file of that name, are listed too.
- **Fixed since RC2:** when the settings file could not be read and settings went back to their defaults, the update notice opened at the same time as the "Settings reset" message and said the data folder was kept "as it was: your settings, ...". It now opens after that message is closed, says the settings could not be read and names where the old file was kept. A reset on its own no longer opens an update notice when nothing was changed, since the lost settings only made it look like an update.
- **Fixed since RC2:** a second Vapourkit could run on the same data folder, and the edits made in one of them were lost when the other saved. Starting Vapourkit again now brings the open window to the front instead. Each data folder has its own lock, so two portable copies in different folders, or a development run beside an installed copy, still run side by side. A version started by an update waits up to 30 seconds for the previous one to finish closing rather than taking it for a second copy.
- **Fixed since RC2:** after any in-app update of the portable build, starting Vapourkit again while it was open took 30 seconds to bring the open window to the front, and brought it to the front about 60 times meanwhile: every later start was taken for one the update had just made. Only a start the update really made (the new version, or the old one again after a rollback) now waits, and a start brings the open window to the front once.
- **Fixed since RC2:** closing the window while a message was open over it ("Update not installed" after a rolled-back update, say) left Vapourkit running in the background with no window, so the next start ran beside it. Messages now close with their window, and Vapourkit exits at most 10 seconds after its last window closes.
- **Fixed since RC2:** `.vapourkit-update\swap.log` mixed time zones when updating from 2.2.0-RC1 or RC2: the lines saying which of your files were put back were in UTC, the update script's own lines in local time, so the log read out of order. Every line, and the name of a `kept-<date>` folder, is now in local time.
- **Fixed since RC2:** an update that was rolled back left the new version's files (about 660 MB) in `.vapourkit-update\staging`. They are removed at the next start.
- A release candidate is offered the release it leads to (2.2.0-RC2 is offered 2.2.0). It used to wait for the next version after that.
- The Python environment is locked per platform, GPU vendor and Python version, and repaired at launch when it drifts from the lock.
- **Fixed since RC2:** updating from 2.1.0 on an NVIDIA GPU never finished bringing the Python packages to this version's set. At every launch (then once a day) it downloaded about 110 packages, failed with "a required package version is not available for this system" and put the old ones back, so TensorRT, VapourSynth and the plugins stayed at their 2.1.0 versions. TensorRT 11.5 is published as source only, and building it needs a package the offline install step could not fetch. Packages like it are now built while the download step is still online, so the update goes through at the next launch.
- **Fixed since RC2:** "Update and clear" in the vs-mlrt update dialog upgraded the TensorRT engine builder's packages (TensorRT, ModelOpt, onnxscript, onnxslim, polygraphy and others) to their newest releases, off the lock, just before engines were rebuilt on them, and the next launch downloaded them again to move them back. It now installs the locked versions.
- **Fixed since RC2:** after updating from 2.1.0, "Update and clear" in the vs-mlrt update dialog always failed with "the requested packages need incompatible versions of a shared dependency. If you installed extra Python packages yourself, remove them", though nothing extra was installed. The locked versions it installs included PyTorch's, which the launch update deliberately leaves as installed (a download of several GB), so the installed PyTorch did not fit. It now leaves an installed PyTorch and the packages it needs as they are, as the launch update does, and gets PyTorch from PyTorch's own server only when it is missing.
- **Fixed since RC2:** the vs-mlrt update dialog counted and cleared only the engines at the top of the models folder, so engines of imported model packages (in `models/packages/...`) were missed: the dialog could say there was nothing to clear, and those old engines stayed in use. It now finds and clears every engine in the models folder, with its build manifest, and leaves the ONNX files and weights alone.
- **Fixed since RC2:** installing pip into a new Python environment (get-pip) used pip's cache in your user profile instead of Vapourkit's own `pip-cache` folder, which every other install uses and which is cleared after a plugin install.
- **Fixed since RC2:** a settings file saved with a byte order mark (Windows PowerShell 5 and some editors add one) was taken for a damaged file: it was moved aside and every setting silently went back to its default. Settings, the queue, profiles, workflows, filters and the update policy are now read with or without one. When the settings or the queue really can't be read, a warning now says so and names the file the old copy was kept in.
- **Fixed since RC2:** after settings went back to their defaults, the vs-mlrt update dialog opened with "Pre-tracking" as the previous version although nothing was out of date. Settings that were just reset record no vs-mlrt version, which says nothing about your engines, so the dialog no longer opens for that.
- Electron 45.

### Preview
- The source frame under the playhead is shown full size and lossless (it was a 640 px JPEG).
- **Fixed since RC2:** after a render failed (DirectML failing to start a model, say), was stopped without a partial file, or was a benchmark, the preview read "Drop a video file to start" with the video still loaded, and stayed that way. It now shows the frame under the playhead again.
- **Fixed since RC2:** dragging the playhead with Inspect closed started a new FFmpeg decode for every mouse move and ran them all at once: 40 to 70 side by side on a 3-second drag, about 100 CPU-seconds at 1080p and 200 at 4K. They finished in any order, so the picture jumped back and forth and often stayed on an older frame than the one you let go on. In the track editor the picture did not move at all until the drag ended. At 4K many decodes gave up and the right frame took 6 to 8 seconds. Now one frame is decoded at a time and the newest position wins: frames shown during a drag are smaller previews of the same frame, and the frame you stop on is then shown full size and lossless, about 0.25 s after letting go at 1080p and 0.5 s at 4K. The same applies on the track editor's ruler and when dragging a clip's edge.
- The bottom-bar Preview button is now **Open in vs-view**, so it isn't confused with the Preview panel or Inspect.

### Performance
- Two AI models in a row pass the picture between them in RGB. It used to be converted to YUV and straight back on the CPU, about 2 ms a frame at 1080p and 8 ms at 4K. A filter after a model, a preview tab and the end of the chain get YUV as before.
- Idle GPU spikes are gone. The GPU meter animated for half a second after every 3-second reading, and every reading re-rendered the whole window and reloaded every open code editor. The animated frames were the load the meter then reported, so with the app open long enough it kept itself busy. An idle window now draws one frame per changed reading (about 3 frames in 12 s, was 50 to 100).
- The grading scopes draw into one image per repaint instead of one rectangle per sample (about 23 million calls during a 6-second trackball drag, now about 700), and grade the sample once for all four scopes. Scope repaints take about half the time.
- AI models now run with 1 stream by default instead of 2. A second stream needs a second copy of the model's working memory, and on a 16 GB GPU at 1080p it filled the VRAM and made renders much slower: the shipped FDAT model at FP32 ran at 0.35 fps with 2 streams and 1.30 fps with 1 (RTX 5080 Laptop). Settings you saved before keep their stream count; set Streams to 1 to switch.

### Security
- A strict content security policy, a sandboxed renderer and navigation guards.
- File access from the window is limited to the paths you picked. Generated scripts reject values that could inject Python. Archives are checked for path traversal and links before extraction, and synced scripts are verified by SHA-256.
- **Fixed since RC2:** an added audio or subtitle track in a workflow file went to FFmpeg as written, so a shared workflow could make a render fetch a URL or read any path FFmpeg can open (`concat:`, `subfile`, a device). Added tracks now have to be local files: on loading a workflow, a track that is a URL, an FFmpeg protocol, a relative path or something other than a regular file (a folder, a device) is left out, and the log says so. A render checks again and stops, naming the file. A track whose file is only missing is kept, and the render names it as before.
- **Fixed since RC2:** a workflow whose added track was a web address or a folder loaded without that track and said so only in the log. Loading it now shows a notice naming each track that was left out and why.

### Linux
- Many runtime fixes (CUDA libraries, a stale venv, paths). The venv is built on the managed Python instead of the host's. TensorRT is the default backend on NVIDIA.
- **Fixed since RC2:** one failed check of the venv's Python during setup deleted the whole venv and every package in it, and the check ran with your `PYTHONHOME`/`PYTHONPATH`, which can stop a venv's Python from starting. The check now runs without those variables and tries three times. The venv is rebuilt only when it clearly has to be: its Python is gone, is another version than it was made with, or is unsupported. A Python that is there but does not start keeps the venv, and setup stops with its error.

### Testing
- `--self-test` renders a clip end to end on both packaged builds in CI, and on Windows checks that AviSynth support is present. It also downloads and installs the pinned FFmpeg build on every CI run, checks that its AV1 encoder is SVT-AV1-Essential, and renders CPU AV1 (10-bit) next to the H.264 render. The generated scripts have golden tests on both platforms.

### Browse more VapourSynth filters
- **Get More Filters** in the VS filter picker browses VapourSynth packages on PyPI and vs-wheels, shows API/platform compatibility and source links, and installs compatible plugins or scripts with their dependencies.
- Downloads are hash-checked and tested in a temporary Python process before publication. Existing files are preserved, verified dependencies are reused, and app-managed inference packages and BestSource stay under Vapourkit's installer.
- The browser uses the picker layout: filter by status, type and category, sort by name, release date, installed or compatible first, and see why a package can't be installed. Packages with loose registry metadata (such as the NNEDI3 weights) are no longer dropped, so their dependents install.

### Guided encoding and container tracks
- Simple encoding exposes bitrate/quality, keyframes, audio and codec-specific settings; Advanced starts from the current Simple controls.
- **Changed from 2.1.0:** switching between Simple and Advanced now replaces the FFmpeg arguments typed in Advanced with the ones the Simple controls make. 2.1.0 kept typed arguments across a switch. Copy your arguments before switching if you want to keep them, or save them in a profile.
- Select which source audio/subtitle tracks to retain, with selections saved in workflows and queue items.
- **Fixed since RC2:** an audio or subtitle file added in Audio & Subtitles, and the title, language, delay, gain and default/forced flags set on a track, stayed applied to every video loaded or queued after it. If the added file was then moved or deleted, every render failed with an FFmpeg "No such file or directory" error. These now stay with the video they were set for: loading or queuing another video drops them, while which source tracks are kept, their order, how audio is encoded and which subtitle is burned in still carry over. A queue item keeps the files added for its own video, and a workflow loaded with a video open applies its tracks to that video. A render whose added file is missing stops at once and names the file.
- **Fixed since RC2:** adding a file with several audio or subtitle tracks, such as an `.mka` with four audio tracks and two subtitle tracks, added only its first track. Each track in the file is now its own row, with its codec, language and title, and all of them are on. The file's subtitles come with it from either Add button. A track the file marks default stays default unless the video already has a default track of that type. The file is read once for all its tracks. When one of its ASS subtitle tracks is kept in an MKV output, the fonts attached to the file go into the output too, so the styling survives.
- **Fixed since RC2:** with Tracks open, every audio and subtitle track added a row under the picture and the track pane grew to fit them all, so a video with many tracks squeezed the preview and the side panels in a small window. The pane now stops at about a third of the window and its rows scroll. A track's settings popup stays inside the window.
- **Fixed since RC2:** in Audio & Subtitles, a track with a long name, or an opened track's settings on Windows, made the whole section wider than the side panel. The right edge was cut off: the mute, solo and default buttons, the sync offset, the end of the gain slider and the stream title. Track rows now keep to the panel's width at any panel size: long names end in "…" with the buttons still showing, and the settings fields shrink to fit.
- NVENC capability checks explain common failures and offer CPU recovery. A failed default-options preflight is advisory, with an explicit Continue anyway option.

### Preview and queue controls
- Toggle preview without losing the pane, choose encoding-preview height/FPS, and keep the console within the preview area.
- Apply current settings to all pending jobs; new queue items wait for saved settings to load. Canceling a model/filter picker leaves no empty chain item, and output naming avoids collisions.
- Session restoration remains the default; fresh startup is an opt-in preference.

### Processing diagnostics
- Validate the Matroska stream header and parse FFmpeg's structured progress. Report the underlying VapourSynth error when a producer exits before writing video.
- Track actual processing outcomes, validate imported filter declarations, cache Linux site-packages discovery, and support the packaged application's --version command.

### Build verification
- Build Windows x64 installer and portable packages in CI, print their SHA256 hashes, and smoke-test the packaged executable's --version command.
- Run model unit tests against local generated fixtures when present. Live registry/model downloads and benchmarks remain outside default CI.
- Keep Windows basename handling consistent in the cross-platform unit suite.

### Models supplied with the app
- Browse the model catalog bundled with this release. Every installation requires consent showing the creator, source, linked licence, download size and file hashes.
- Verify model downloads, retain previous model versions and workflows, and record installed model versions in installed-components.json.
- The catalog installs models only. It does not fetch a remote catalog or replace FFmpeg, Python runtimes, filters or pinned dependencies.

### Model preparation
- TensorRT engines stay dynamic by default: build a model once with a shape range, and that one engine serves every resolution inside it. Processing waits until each TensorRT model is built, and a resolution outside the range names the range and asks for a rebuild. Static single-resolution engines remain an explicit choice in the build dialog.
- Import complete ONNX packages (external weights included) and resolve symbolic RGB layouts. Catalog models go through the same build step.
- Validate each newly built engine through real inference before it replaces the working one, keep the old engine on failure, and serialize builds of one engine across processes.
- Cast to the engine's own input type from its build manifest, and pad to a model's spatial multiple, cropping the result.
- Identify CUDA's selected visible GPU without requiring an active context. Keep same-named model packages' metadata separate.
- Compare against a pinned CPU ONNX Runtime in a separate process with a 60-second timeout, bounded input/output data, and limited CPU threads. Reference failures are explicit; generic vs-mlrt RIFE/DPIR builds retain their existing path.
- BF16 TensorRT builds keep optical-flow warp coordinates and the final image path in FP32, reducing line wobble on temporal models. Rebuild existing BF16 engines to get the fix.
- Engine validation uses a moving-edge test pattern.
- **Fixed since RC2:** a failed engine build ended with "The candidate was rejected; the existing engine was kept." even when there was no engine before, and the Import dialog showed the whole build log as one red paragraph. It now says an earlier engine was kept only when there was one, leads with one sentence about the cause where the log shows it (a tensor with more than 8 dimensions, which TensorRT can't run; an ONNX file TensorRT can't read), and keeps the log behind Details. A render that DirectML can't start because it refuses one of the model's operations (`AbiCustomRegistry.cpp ... 80070057 The parameter is incorrect`) now says that in plain words too.
- **Fixed since RC2:** that plain sentence was never shown for a render, a benchmark or a queue item: DirectML fails while the script is first evaluated, and that error went to the message as it was, so it still showed ONNX Runtime's own text. A failure while the script is evaluated now gets the same plain sentence as one during the render (DirectML refusing the model, the GPU running out of memory, MIGraphX unable to start), and Validate and the vs-view preview lead with it above the full output. ONNX Runtime's warnings no longer read spaced out in the log ("[ 0 ; 9 3 m 2 0 2 6 ..."): their UTF-16 text and colour codes are turned into plain text.
- **Fixed since RC2:** the supplied 2x_bndl_animefilm_v1.5_FDAT model could not render 1080p video ("failed to get internal activation buffer size"): FDAT needs the width and height in multiples of 16, and nothing told the app so. It now comes with that rule, and the app pads the frame up (1080 to 1088) with the picture mirrored at its edge, not black (black padding left a dark line along the bottom), and crops the result back. The same rule for the animefilm v3 model was left out of the built app and is now included. A model imported from one of these keeps the rule, and DirectML, NCNN and MIGraphX now pad such a model as TensorRT does. A model without the rule that gets a size it can't divide now says so in plain words (the width and height must be multiples of a fixed number, with an example size) instead of TensorRT's or ONNX Runtime's message.
- **Fixed since RC2:** every TensorRT engine build left a `<engine>.prepare.lock` file beside the engine. The file only keeps two builds of one engine from running at once, and it is now removed when the build ends, whether it succeeded or failed. (A build whose process is killed outright can still leave one; the next build of that engine removes it.)
- **Fixed since RC2:** a TensorRT import whose engine build failed (or was cancelled) left its copy of the ONNX in the models folder, and that copy then showed up in the DirectML and other ONNX model lists. A failed import now removes the copy it made and the settings it wrote. A model that was already there before the import is never removed, and its settings are put back.
- **Fixed since RC2:** importing a model whose file name says one precision (`..._fp32.onnx`) and building it at another kept that name: an FP16 engine was called `..._fp32.engine`, and the FP16 and FP32 builds of the same file shared one name. A build at another precision than the name says now adds it (`..._fp32_fp16.engine`); a name that already says the build precision is kept as it is (`foo_bf16.onnx` built as BF16 is still `foo_bf16.engine`). Engines built before keep working under their names. BF16 engines named `<model>_bf16.engine` are now matched to `<model>.onnx` too, so that ONNX no longer looks unbuilt.

### Choose which GPU runs inference
Settings → Engine & GPU → GPU Device picks the GPU, and every backend uses it. Until now each backend took its API's first GPU, and those differ: DirectML and NCNN often landed on a laptop's integrated GPU while TensorRT used the NVIDIA one.
- TensorRT, MIGraphX and PyTorch-based filters see only the chosen GPU, so engine and program builds happen on it too
- DirectML and NCNN are given the chosen GPU's number in their own API. Custom filters that call `vk_backend()` follow the setting as well
- If a backend can't run on the chosen GPU (TensorRT on an AMD or Intel GPU, say), Settings says so and that backend keeps its default GPU
- Automatic, the default, keeps the old behaviour
- The GPU meter and the GPU figures in render logs show the chosen GPU. They always showed the first NVIDIA GPU, and with a non-NVIDIA GPU chosen they are now hidden rather than showing another GPU's numbers
- **Fixed since RC2:** a chosen GPU that was no longer in the computer (an unplugged eGPU, a swapped card) kept TensorRT, MIGraphX and PyTorch filters pinned to it, so they found no GPU and failed, while Settings said the default GPU was used. The app now checks the chosen GPU at launch and whenever Settings lists the GPUs: while it is missing, every backend uses its default GPU, and the log says so. The choice is kept and applies again once the GPU is back.

## 2.1.0

### Updating no longer costs you a re-setup
Until now, installing a new Vapourkit over an old one deleted the whole `data` folder: the Python/VapourSynth environment (several GB, ~20 minutes to rebuild), your settings, workflows, custom filters and built TensorRT engines. That is why copying a new portable build over an old one has been the faster way to update. From 2.1 the setup installer updates in place. `data` is kept, and the update takes seconds.

- **Coming from 2.0 (setup install):** just run the 2.1 installer. The uninstaller that runs during an update belongs to the version being *replaced*, and 2.0's could not cope with the environment's long file paths. It would have failed with "Vapourkit can't be closed" (or "Failed to uninstall old application files"), and clicking Retry never helped. The 2.1 installer now moves `data` out of the way before 2.0's uninstaller runs and puts it back afterwards, so the hop works and nothing is rebuilt
  - If you pick a different install folder on another drive, the installer can't move `data` across drives. It leaves it in a folder named `<old install folder>.update-data`, tells you where, and never deletes it. Move it into the new install folder as `data` and start Vapourkit
  - If an update is interrupted, `data` may be left in that `.update-data` folder. Running the installer again puts it back
- **Coming from 0.16 or older:** unchanged from 2.0. The old environment isn't compatible, so setup runs once. Export your workflows and filters first
- **Portable users:** extract 2.1 over your existing folder, keeping `data`, as before
- **Uninstalling** removes everything, including the long-path files the old uninstaller left behind, so the install folder no longer lingers after an uninstall
- **What an update does to an existing install, and how it tells you:** you don't have to reinstall plugins to get a release's fixes. On the first launch after an update, Vapourkit brings your install up to date and then shows a notice listing what it did. The notice stays in Settings → Last Update until every decision in it is made
  - **Filters you haven't edited** are updated to the new version, or removed if the release dropped them. This release updates 42 and removes 14
  - **Filters you have edited** are never changed without asking. If the release changed a filter you edited, the notice offers *Use new version* or *Keep mine*. If it dropped one, the notice offers *Remove* or *Keep*, and names the replacement when the filter was only renamed. Your copy is saved to `data\config\template-backups` before anything replaces or removes it. An edit made to a filter the release didn't change is left alone and not mentioned
  - **Filters you deleted** stay deleted. Updates used to put them back
  - **Python packages** are checked against the list this version installs. Anything missing or below its minimum version is installed: this release, `vapoursynth-timecube` (fast LUTs) and `vs_undistort>=2.3.1`. This needs an internet connection once. If it fails, the app still starts and tries again a day later
  - **VapourSynth scripts** (the Hybrid scripts and the bundled script pack) are versioned too. An update replaces the ones you haven't edited when a release changes them, keeps any you edited and lists them in the notice, and downloads nothing when nothing changed. Reinstalling plugins restores every shipped script, saving your edited ones to `data\config\script-backups` first
  - **Saved workflows are never touched**: each step keeps its own copy of the filter's code
  - How it knows: `data\config\installed-components.json` records the version of every filter, plugin and script Vapourkit put into your install, so later updates can tell its files from your changes

### Installing is more reliable
- NVIDIA plugin setup no longer fails on Linux hosts with Python 3.14: onnxruntime stays pinned to 1.23.2 on Python 3.12/3.13 and uses 1.24.1, the first release with 3.14 wheels, on 3.14.
- **Downloads no longer hang.** Every download now gives up on a stalled connection instead of sitting at "Downloading… N%" forever, retries, and only hands a file to 7-Zip once it's completely written. That covers Python, pip, FFmpeg, video-compare, the model packs and the VapourSynth scripts. It also uses Windows' proxy settings. Before this, the "7-zip exited with code 2 / 0 bytes / file in use" fix only covered the scripts download
- **Errors say what went wrong.** A failed install used to say only "exit code 1". It now names the cause and what to do, with the relevant lines under Details and the log's location. Recognised causes: disk full, antivirus or a locked file, Windows' path-length limit, no connection, proxy or HTTPS interception, a damaged pip, and an interrupted earlier install
- **Checked before starting:** free space on the data drive and the temp folder (an NVIDIA plugin install needs 12 GB, and warns below 18 GB to leave room for pip's downloads and the TensorRT engines you'll build), whether Vapourkit's folder is writable, and warnings for a portable copy under Program Files or a folder path too long for Windows. After a successful install, pip's download cache is cleared, instead of growing to several GB
- **No more tangled retries.** Setup retries a failed plugin install once, as before, but no longer shows "Retry" while that retry is already running. Clicking it there used to start a second install into the same environment. Only one install or uninstall can run at a time
- **Cancel works during downloads and extraction**, not only while pip is running
- **A failed setup no longer leaves "Start Setup" stuck** on its spinner until you restart the app
- **The VapourSynth scripts download no longer fails the whole install.** If GitHub can't be reached, the rest installs, and the next launch fetches the scripts
- **Repairs itself where it can:**
  - At launch, a pip that no longer runs is reinstalled
  - A half-extracted Python is re-extracted instead of being trusted because `python.exe` exists
  - Plugin DLLs that vanish right after extraction are reported as antivirus quarantine, naming the folder to exclude, instead of failing later with a missing-plugin error
- On Linux, setup runs `vapoursynth config`, which fixes "Failed to initialize VSScript" on first launch (not yet tested on a Linux machine)
- **The dependency check runs once per launch.** It could run twice at once, and the two runs could spoil each other's files; this was the cause of the occasional "Failed to write the trtexec shim" in logs
- **Only one thing changes the Python environment at a time.** The launch-time repairs, plugin installs, the vs-mlrt update and the vs-view install now take turns instead of running pip into the same environment at once. A plugin install that has to wait says *Waiting for another Python package operation…*
- The vs-mlrt update retries a dropped connection and reports a failure in a plain sentence, as plugin installs do, instead of pip's raw output
- Plugins read as not installed when any package the install asks for is missing. Before, only 9 of them were checked

### Colour grading
- Colour grading is a step in the filter chain, so it can sit anywhere: before the model to fix the source, after it to finish the result, or both. Reorder or disable it like any other step
- Opening a grade docks a Resolve-style panel under the preview: lift/gamma/gain/offset trackballs, a tone grid, and scopes. On a wide enough window the scopes get their own column beside the picture
- Grading is live against the real chain at full resolution, shaded on the GPU. Closing the panel re-renders once with the values baked in
- The tone sliders follow the cursor and take typed values
- A Clip toggle stripes clipped pixels (red at the top, blue at the bottom) live while you drag
- A black point picker: click something that should be black, and lift is solved per channel for level and colour cast together
- The preview reports where the picture sits in 8-bit code values, and flags footage that looks like limited-range video being read as full range
- Lift and gain are now a single ramp, as in Resolve, so setting a black point no longer drags the highlights. Highlight headroom above 1.0 is kept through gamma and contrast. An unedited Color Grade template is upgraded automatically
- LUTs (experimental): export a grade as `.cube` or `.3dl`, or import one as an Apply LUT step. **Create LUT** / **Load LUT** is a pair of steps that captures the colour at one point in the chain and restores it at another, either exactly or by fitting when a model sits between them, and reports how well it fit
- LUTs render through `timecube` (installed automatically), which is about 4x faster and half the memory of the fallback. Fixed a `.3dl` round trip that could come back up to 16x too bright, and importing two LUTs with the same filename no longer repoints saved workflows at the wrong one

### Inspect: preview the real chain in the app
- **Inspect** shows the actual output of each step at full resolution, one step at a time, instead of a 640px ffmpeg snapshot. Number keys switch steps, and Ctrl+R reloads after a chain change
- Playback: the chain plays in the app, each step at its own frame rate. Every frame is shown in order and none are dropped, so combing, cadence and ghosting are visible
- Timeline: position readout, drag to scrub, loop, Home/End, Shift+arrows for one-second steps. The picture follows a segment handle while you drag it, and the Segment button now toggles the mode directly
- The Before/After wipe works in Inspect
- Inspect can be cancelled while it's opening, even mid engine build
- **Removed:** the "Preview selection" button, which rendered a segment to a temp file. Playback plus loop replaces it. Preview errors now show as a toast
- Fixed the timeline seeking to the wrong moment on steps that change the clip length (e.g. a bob deinterlacer), and being off by the segment's in point
- Opening Inspect evaluates the chain once instead of twice, so it opens sooner after a chain change, and an engine build still shows its banner. An error opening it shows the Python exception instead of vspipe's whole output

### MIGraphX backend (AMD)
- New inference backend for AMD GPUs, built on vs-mlrt's MIGraphX plugin. Pick it from the backend menu, globally or per step. DirectML stays the default on AMD
- There's no build step at import. The first render at a new resolution compiles the model for that size, with a build banner while it works (expect minutes), and later renders reuse the result
- **Windows:** needs an RX 6800-class (gfx1030) or RDNA3-or-newer GPU and a current AMD driver. The plugin and its HIP runtime aren't on PyPI, so AMD installs download them from the vs-mlrt release (68 MB, 383 MB on disk); existing AMD installs fetch them in the background on the next launch. On a GPU or driver MIGraphX can't use, a render stops with a message saying to switch to DirectML or NCNN
- **Linux:** needs ROCm with MIGraphX installed on the system (`migraphx-driver` on `PATH`, or under `$ROCM_PATH`/`/opt/rocm`)
- Models whose input is 5-D (some multi-frame VSR architectures) aren't supported by MIGraphX and say so; 4-D models, including frame-stacked VSR, work
- Not yet tested on AMD hardware

### Queue
- **Fixed: filters disappearing after a restart.** Opening the queue sets the project's chain aside and editing a queue item shows that item's chain; the set-aside copy was only kept in memory, so restarting with the queue open and closing it left the item's chain in place of the project's. It is now kept across restarts
- **Fixed: queue item settings reverting.** Edits made just before closing the app are now saved as it closes (they were saved on a delay that closing cut short); selecting a completed item no longer drops the last edit to the item being edited; an item's encoding settings (FFmpeg arguments, processing format, colorimetry) are loaded when it is selected instead of being overwritten by the current ones; and undo no longer reaches back into a different item's chain
- **Fixed: closing the queue while editing an item saved the project's chain and settings into that item**, and reset the project's segment
- **Fixed: adding several videos at once opened the queue without setting the project aside**, so closing it kept a queue item's chain as the project's
- Restarting while editing a queue item picks the editing back up, instead of showing the item's settings with nowhere for edits to go
- The queue is saved promptly while it runs: an item finishing, starting or failing is written at once, and progress at least every 10 s. A crash mid-batch no longer re-encodes finished items
- Items that are processing or done no longer take edits, so what is stored is what was rendered
- **Fixed: Stop during the start of a run was ignored.** Stopping while a run was still evaluating the chain (which includes building a TensorRT engine) let the encode start anyway, and it could no longer be stopped. It now stops. Quitting also stops an encode that is still shutting down, and any Align in progress
- **Each queue item renders with its own FFmpeg arguments, processing format and colorimetry.** Before, every item used whatever the main window showed when it started
- **Fixed: running the queue changed the project.** Starting an item loaded it into the main window, which reset the project's segment and could point the finished-video preview at the wrong file. The queue now shows the running item in its own panel and progress bar, and the progress bar moves (it stayed at 0)
- Viewing a completed item no longer writes its settings into the project, and project edits made while the queue is open with nothing selected survive closing it
- Stopping the queue no longer loads the stopped item's partial file or marks the item as failed
- Choosing an output file while editing a queue item saves it to that item
- **Fixed: the settings and queue files could be corrupted, then replaced with defaults.** Saves made in quick succession (selecting a queue item writes five) could interleave into invalid JSON, and the next start silently started over. Writes are now atomic and ordered, and a file that cannot be read is moved aside (`*.unreadable-<time>.json`) rather than saved over

### Workflows
- **New: edit a filter in place.** An Edit button on a step's card (and the pencil in the filter picker) opens one dialog for the filter's name, categories, description and code, and saves it as the same filter, no deleting and re-importing, no duplicate. Steps using it follow a rename, and get the new code unless their own code was changed
- A loaded workflow can still be cleared after a restart (its "before" state is kept), and clearing it puts the backend back too
- Workflow files now carry the default backend
- Align and Generate LUT apply their result to the chain as it is when they finish, keeping edits made meanwhile; if a different chain was loaded in between, they leave it alone and say so
- Code typed into a step and not yet committed is saved when the app closes
- Importing filters, saving or renaming a template, or importing a .vkfilter asks before replacing an existing template with the same name
- **Encoding: Advanced mode no longer gets stuck on.** Simple or Advanced is now saved with the settings (the project's, each queue item's and each workflow file's), and only that choice decides what is encoded. Before, the mode was guessed from the FFmpeg arguments, so a fresh install opened in Advanced mode and encoded with those arguments, and switching modes could write old arguments over the current settings
  - Both halves are kept: the simple settings and the typed arguments survive switching back and forth, so switching never asks to replace anything. *Copy from simple settings* fills the arguments from the simple controls
  - Existing settings open in Simple mode when the simple controls can show their arguments, and otherwise in Advanced mode with the arguments unchanged and the simple controls set to their codec
  - MP4 and MOV output gets `-movflags +faststart` unless the arguments set movflags themselves
  - Quoted values in the FFmpeg and video-compare arguments (`-metadata "title=My Video"`) stay one argument
  - A render started right after changing a setting uses the new value
- Confirmations (delete, replace, overwrite, reinstall) use the app's own dialog instead of the system one, veiled in privacy mode; Escape cancels, and destructive ones start on Cancel
- Escape closes only the topmost dialog. In the Edit Model dialog it closed the whole model picker
- Renaming a model keeps it in Favourites and Recent
- Ctrl+Shift+Z redoes, as well as Ctrl+Y
- Crop, Color Grade and Crop (Auto) with edited settings or description are no longer replaced or removed silently by an update: the update notice asks, as it does for other edited filters

### Filters
- **New: Grain Synth.** Adds film grain fitted to real sources, with two models: `mega_v1` (stronger, harsher) and `real_v5` (softer). Apply it after upscaling, at the final resolution. The grain is the same on every render of a frame, and it runs on CUDA with TensorRT or on the CPU otherwise
- **New: IVTC (AI Fallback).** Inverse telecine for film on DVD that rebuilds the original 23.976 frames losslessly and runs Deep Deinterlace only on the frames field matching leaves combed (credits laid over film on video, edits that break the cadence). On a telecined Hokuto no Ken episode that is about 1 frame in 400, so it runs at IVTC speed. Use it instead of deinterlacing to 59.94 and dropping frames
- **VIVTC** keeps full bit depth and 4:2:0 instead of passing through 8-bit 4:2:2, and no longer replaces `original_clip`, which made a later step reading "the source" get the un-IVTC'd 29.97 clip
- **sRestore** restores NTSC film (23.976) by default; it restored 25 fps, which only suits PAL shows converted to NTSC
- **New: side chains.** Add a Load Video step to bring in a second video (another release, a reference) and drag steps into it to run on that video only; a step like Guided Color Fix can then read it. **Align** lines it up with the main source: timing (offset, speed, sections where the releases are cut differently) and framing (crop, scale and position, which can change partway). On Hokuto no Ken ep. 1 the reference sat 2% larger and up to 10 px off; aligned, it is within 1 px and colour stays on the lines. Aligning an episode takes about 30 s on the GPU
- **New: Guided Color Fix.** An AI colour correction (PACC V4) that matches an upscale's or restoration's colour to the source, or to any step you pick, while keeping its detail. Ships the `2x_bndl_anicc` model (CC BY-NC-SA 4.0), and also takes your own PACC V4 `.onnx`, `.safetensors` or `.pth`. Runs on every inference backend: about 9 fps at 1080p and 2 fps at 4K with TensorRT fp16 on an RTX 5080 Laptop. Each frame is checked against its reference first, by outlines and by layout (where light and dark sit, so a glow, sky or flash with few lines still matches): it is corrected against the best-matching reference frame within 3 either side, picking by colour where outlines tie (flashes, fades). Whether to correct is decided per scene: a scene that mostly matches is corrected throughout, and one that mostly does not (credits one release lacks) is passed through whole, so nothing flickers between corrected and not. On Hokuto no Ken ep. 1, 99.9% of frames before the ending are corrected, against 91% before. Frames with no detail in either release (black, a flash) are only moved to the reference's average colour, so faint captions and shapes in them are kept. Each reference frame is also warped onto its frame before correcting: a displacement field measured tile by tile, then refined per pixel, so pans, zooms, layers moving at different speeds and characters moving across a background no longer give doubled lines (misalignment median 2.1 px to 0.14 px; 99th percentile 6.5 to 1.5). Where the reference still disagrees after that (a drawing timed differently, a frame that release blended), its shapes are blurred there, so only its colour is taken. Matching and warping run on the GPU: about 50 fps at 480p, where the model alone runs at 140
- Every shipped filter is now checked against the real VapourSynth core, at both ends of the clip. **All 151 build and render**
- 37 filters that failed to build now work, most of them broken by upstream renames: Detail/Luma/Ridge/Difference/Normalize Mask, MC_Degrain, Binarize Mask, Maximum/Minimum and their combinations, Clense, Grain Stabilize, EEDI3, Warp Sharp, Temporal Median, SpotLess, the four descalers, Undistort, and more
- Also fixed: QTGMC (Old) on every preset, Guided Filter (refused every real source), Read Image, GradFun3, Add Duplicates, Replace Multiple Frames, LUTDeCrawl (now works at 10-bit instead of 8)
- **Removed 13 filters that could not run**, because their native plugins have no build available: Based AA, Fill Drops RIFE/SVP, Fine Dehalo2, Frame Rate Converter, Grain Factory, LGhost Deghost, Oyster, Rainbow Smooth, Remove Dirt, Remove Dirt MC, TFMBobN, TFMBobQ. Workflows that use them keep their copy of the step. Fine Dehalo2 will come back once an upstream bug is fixed
- Undistort works on 50-series GPUs again (needs `vs_undistort` 2.3.1, installed automatically) and gets its `window_overlap` control back
- Crop at all zeros removes the padding a Pad or Modulus step added, as it originally did, and passes straight through when nothing was padded. Crop (Auto) is merged into it. Crop also has a visual editor
- A step can take its picture from any step above it, not only from the original clip. Wavelet Color Fix from Step is the first filter to use this
- Start is disabled while a filter editor is open, with the reason on hover

### Models and encoding
- **New model: bndl animefilm v3** (2x, video). It uses 9 neighbouring frames and is CC BY-NC-SA 4.0
- The model licenses in About are up to date: AnimeJaNai V2 is listed, and AnimeJaNai HD V3 covers its Sharp1 variant
- BF16 TensorRT engines no longer produce corrupt output
- Model precision is read from the ONNX graph, so BF16 models import correctly. Auto-build now actually builds BF16 models as BF16
- Editing a model offers the same precisions as importing it, taken from the backend instead of assuming TensorRT
- Building a TensorRT engine no longer flashes a console window, and the import progress bar no longer jumps backwards
- A render probes the video once and evaluates the chain once before encoding, instead of three and two times, so it starts sooner (most noticeably with a model that takes a while to load)
- The quality slider now works on hardware encoders (NVENC, AMF, QSV). Before, it had no effect, and every quality setting produced the same few-Mbps output
- **Variable frame rate videos keep their timing.** Phone and screen recordings, and other videos whose frame rate changes, came out at one constant average rate, so the picture drifted away from the audio (by over 300 ms on a 60/30 fps test clip). Every frame now keeps its own timestamp, in MP4 and MKV, and the log says when a source has a variable frame rate
  - RIFE keeps the timing too: each new frame gets its share of the frame it starts from. A step that sets a rate on purpose (Assume FPS, Change FPS, decimation) still gives a constant rate
  - A segment's audio is cut at the real time of its first frame instead of frame number ÷ frame rate, which was off by up to a few hundred ms on a variable rate source and drifted a little even at 23.976 fps
  - A video that starts later than its audio (a common camera and capture quirk) no longer comes out with the audio early by that gap
  - Temporal (multi-frame) models gave each frame the properties of the frame two before it, such as its duration and scene-change flags. Each frame keeps its own now

### Other
- **Built-in filters no longer vanish.** 2.1 took any missing built-in filter as one you deleted and never put it back, so a filter removed by anything else was gone for good. Vapourkit now records a delete when you make it in the app, and restores at launch any built-in filter that is missing without one
  - The trash button on a filter step asks before deleting, and the filter picker offers *Restore N deleted built-in filters* for the ones you did delete
  - A filter of your own that shares a name with one a new release ships is no longer shown as an edited built-in
  - On Linux, leftover copies of Windows-only filters are cleaned up even when their line endings differ
- **Reinstalling plugins has two options** (Plugins window):
  - **Partial** installs any package that is missing or out of date, and any missing built-in filter. Everything you changed stays: edited filters and scripts, and filters you deleted. Try this first
  - **Complete** removes the plugin packages and installs them again from scratch, which fixes a damaged package a partial reinstall leaves in place. Every built-in filter and script goes back to how it ships, including ones you deleted; edited copies are saved to `dataconfig	emplate-backups` and `script-backups` first. Filters you made yourself are never touched
  - Before, Reinstall overwrote every edited plugin filter with no backup
- Renaming a filter saves it under the new name before removing the old one, so a failed save no longer loses it. Deleting or editing DeHalo Alpha (Old) and Undistort (PyTorch) now works on the right file
- Plugins no longer read as "not installed" on NVIDIA laptops. When `nvidia-smi` took more than 3 seconds to wake a sleeping GPU, or failed once, the app decided the machine had no NVIDIA GPU and checked for the wrong package set. It now waits longer and keeps a known NVIDIA GPU through one failed check
- TensorRT no longer fails with "bits per sample mismatch" on models that take 32-bit input despite 16-bit weights, such as the bundled TSPAN models (#12)
- The video picker shows MTS, M2TS, TS, M4V, MPG and VOB files, and has an All Files option (#9)
- A duplicated queue item writes to its own file (`name-2.mp4`), and an automatically named output follows edits to its item's chain. Before, a duplicate overwrote the original's output (#2)
  - This now also works with a default output folder set, which broke the renaming
- New app icon, in the same teal as the rest of the app and the website
- Descriptive output filenames now describe what actually ran
  - Steps are named in the order they run: an AI model by its own name (`2xbndlanimefilmv3`, not a scale guessed from the filename), and a filter by what it does (`deint`, `denoise`, `color`, `crop`…). Before, almost every filter was named by the first word of its title
  - The resolution and frame rate in the name (`2160p`, `59.94fps`) come from the evaluated workflow, and only appear when they differ from the source. The old guess ignored every resize, crop and second model
  - A model that is selected but not in the chain no longer adds a scale (`-4x`) to a run that never used it
  - Mask, utility and comparison steps are left out, each tag appears once, and a long name drops whole steps instead of cutting a word in half
- Discord Rich Presence, off by default (Settings)
- The VapourSynth core is pinned to R79, the version every plugin and filter is verified against, and a newer one is put back at launch
- An interrupted plugin install no longer makes every later install fail. Stranded package metadata and half-removed folders are cleaned up first
- Fixed "7-zip exited with code 2" when setup extracted the VapourSynth scripts download
- Compare opens its window again. Before, it ran hidden, holding up to ~1GB

## 2.0.0
- Filters that build TensorRT engines at runtime no longer look like a frozen app
  - A banner names the engine being built, shows progress when the builder reports it, and explains that this is the first run at that resolution; it clears when the build ends, and on every cancel/crash path
  - Engine builds are kill-safe: the engine is written to a temp file and renamed into place, so force-closing mid-build can no longer leave a truncated engine that gets reused as a cache hit and permanently breaks the filter
  - Builds are recorded in the per-item queue log, and the vs-view launch now evaluates the script first so builds happen under Vapourkit's UI instead of freezing vs-view's window
  - Covers `vs_temporalfix`'s TemporalFix (AI) engine builds too — it builds engines its own way, so its existing build log lines are recognized directly (no progress percentage available, so the banner spins)
  - Third-party filters can opt into the same banner by printing `[vk-build] begin/progress/end` lines to stderr — see the [project documentation](https://github.com/Kim2091/vapourkit-site)
- The RIFE and DPIR filter templates now use real TensorRT when the TensorRT backend is selected, instead of ONNX Runtime CUDA
  - vs-mlrt builds those engines by shelling out to `trtexec`, which the TensorRT pip wheels don't ship; Vapourkit now installs a `trtexec` shim that routes the build through its own TensorRT Python API builder (the same one the model importer uses)
  - The first run at each resolution builds an engine (a few minutes, with the banner above); later runs at that resolution start instantly from the cached engine in `data/vsmlrt-models`
  - The RIFE model packs now also install the `rife_v2` model folder, so templates can select the v2 representation with `_implementation=2`; existing installs fetch it in the background at startup
- Python packages are now installed to match your GPU vendor, detected automatically at startup
  - NVIDIA: unchanged — CUDA PyTorch, `vsjetpack[full,nvidia]`, and both vs-mlrt backends (TensorRT + ONNX Runtime)
  - AMD: `vsjetpack[full,amd]` (HIP/OpenCL/Vulkan plugins) with the DirectML backend, and no multi-GB TensorRT/CUDA stack
  - Intel and unrecognized GPUs: `vsjetpack[full,cl,vulkan]` with the DirectML backend
  - PyTorch-based filters (vs_deepdeinterlace) get CPU PyTorch on non-NVIDIA GPUs instead of being broken — slower, but they run
- Installs now clean up packages left over from a different GPU configuration before installing (e.g. TensorRT/cuDNN and CUDA PyTorch when moving to an AMD GPU), including the duplicate ONNX Runtime plugin folder that could otherwise win the autoload race
- The Plugins modal reports "not installed" when the installed package set targets a different GPU than the one detected, so reinstalling repairs it
  - Existing NVIDIA installs are recognized as-is and are not forced through a reinstall; AMD/Intel users who installed the old CUDA-only package set are prompted to reinstall to get the correct packages
- Set `VAPOURKIT_FORCE_GPU_VENDOR=nvidia|amd|intel|unknown` to override GPU detection
- Fix the RIFE and DPIR filter templates failing with `"...models\rife\rife_v4.10.onnx" not found`
  - The old zip-based vs-mlrt shipped its model zoo next to the plugin DLLs; the PyPI wheels don't, so the vsmlrt RIFE/DPIR wrappers had nothing to load
  - The needed packs (RIFE v4.10, DPIR, ~75MB) now download to `data/vsmlrt-models` during plugin install, and existing installs fetch them automatically in the background at startup; generated scripts point `vsmlrt.models_path` there so pip reinstalls can't remove them
  - Other RIFE model versions can be dropped into `data/vsmlrt-models/rife` manually
- Rework inference backends into self-contained provider modules (`electron/providers/`)
  - Each backend (TensorRT, DirectML) owns its script codegen, model-file resolution, pip packages, plugin health checks, and engine building in one place; adding a backend (NCNN, OpenVINO) no longer touches the rest of the codebase
  - The DML/TRT header toggle is now a backend dropdown driven by the provider registry, with the same selection available in Settings
  - Backend choice is now per AI-model filter: every filter defaults to "Auto" (follows the app default) and can override it in the expanded filter card; overridden filters show a badge on the collapsed card
  - Generated scripts now include a `vk_backend()` helper so custom filters follow the app-selected backend; the bundled RIFE and DPIR templates use it (RIFE previously forced DirectML on every GPU, DPIR needed a hand-edited `nvidia_gpu` flag). On the TensorRT selection, script filters get real TensorRT through the `trtexec` shim described above
  - Settings, queue items, and workflow files store a backend id (`tensorrt`/`directml`) instead of the `useDirectML` boolean; existing values migrate automatically on load
- Migrate the entire install path from manual zip downloads to PyPI
  - VapourSynth (R79), vs-mlrt (16.1), BestSource, and all of pifroggi's plugins (`vs_temporalfix`, `vs_undistort`, `vs_colorfix`, `vs_grain`, `vs_tiletools`) now install via pip
  - Native VapourSynth plugins (akarin, vszip, zsmooth, bestsource, ...) arrive automatically as dependencies of `vsjetpack[full,nvidia]` and the pifroggi packages, using the NVIDIA and JET vs-wheels package indexes
  - `vspipe.exe` and the core runtime now come from the VapourSynth wheel in `Lib\site-packages\vapoursynth`; plugins autoload from `Lib\site-packages\vapoursynth\plugins`
  - vsjetpack is no longer pinned to 1.1.0 (the old `vapoursynth==72` ABI pin is obsolete)
  - `vsview[full]` is installed with the main plugin step instead of a separate pinned install
- TensorRT engine building now uses the TensorRT Python API instead of `trtexec` (the TensorRT pip wheels don't ship trtexec)
  - The Import Model dialog still accepts trtexec-style parameters; unsupported flags are ignored with a warning
- Portable installs that reuse an existing `data` folder are migrated in place: the old portable runtime, `vs-plugins` folder, and bundled script modules that PyPI now provides are cleaned up during setup, and the Python environment is upgraded in place
  - Existing TensorRT engines were built with an older TensorRT and need rebuilding — the existing vs-mlrt version-change prompt handles clearing them
- NOTE: upgrading a **setup install** from 0.16.x or older starts fresh (the old installer's upgrade flow removes the `data` folder) — export your workflows and filters before upgrading, then re-import them
- Bundled `vs_deepdeinterlace` (not yet on PyPI) and the Hybrid scripts continue to install as before
- Groundwork for Linux support: all platform-specific filenames and the site-packages layout are centralized in `electron/constants.ts`; the pip install phases are platform-neutral, leaving only the Python bootstrap (and FFmpeg/video-compare downloads) Windows-specific
- Fix update checker falsely prompting nightly builds to "update" to the stable release they were cut from
  - Nightly version suffixes (e.g. `0.16.1-nightly.2026-05-13`) broke the version comparison; nightlies are now only offered stable releases with a strictly newer base version
- Fix vspipe crashing at startup with `v3bdg: unable to acquire api3 VSAPI, abort`
  - The bundled `fft3dfilter.dll` build contains its own API3-bridge guard that aborts the process under VapourSynth R79; it is now removed at install (fft3dfilter is unavailable until an API4 build is sourced)
  - Other API3 plugins load fine through VapourSynth's compat bridge (with deprecation warnings)
- Replace API3-only bundled plugins with API4 wheels from PyPI: mvtools, CAS, adaptivegrain, WNNM, KNLMeansCL (nlm-cuda), SCXvid, DCTFilter
- Fix vs-mlrt ONNX Runtime CUDA support: both `vapoursynth-mlrt-ort` (CPU/DirectML) and `vapoursynth-mlrt-ort-cuda` ship a `vsort.dll` and the CPU-only copy always won the autoload race; the redundant CPU-only folder is now removed post-install (the CUDA build bundles DirectML too)
- Bundled plugins now extract with skip-existing semantics so they can never overwrite pip-managed plugin files (several share identical filenames)
- Fix fresh installs on NVIDIA GPUs silently starting in DirectML mode
  - A race persisted `useDirectML=true` to localStorage before async CUDA detection resolved, permanently blocking the detection-based default
- Fix DirectML failing with `open ..._fp16_fp16.onnx failed` when a TensorRT engine model is selected
  - The engine→ONNX path mapping now understands the doubled precision suffix of custom-built engines and picks whichever ONNX candidate exists on disk
- Pre-included models now get the same ONNX auto-detection as custom imports when opening the build modal
  - Temporal frame count, precision, and static shapes were previously hardcoded (15 channels for any VSR model, precision from filename only), and the frame count was missing from the form entirely

## 0.16.1
- Fix `Cannot read properties of null (reading 'execute')` crash when canceling or restarting an upscale during the frame count probe
  - Same fix applied to the preview-segment path
- Stream BestSource indexing progress during the frame count probe so cold-cache runs don't look like a hang
  - Indexing progress now shows in the same progress bar used on first video load, and is written to the queue item log

## 0.16.0
- Auto-install plugins at the end of setup
  - Removes the manual "reinstall your plugins" step required by 0.15.0
  - Auto-retries once on transient failure; falls back to Retry / Continue-without-plugins on hard failure
- Add Privacy mode (lock icon in the header)
  - Hides preview frames, input/output filenames, queue thumbnails, and queue item names behind clickable veils
  - Notification toasts become generic so filenames don't leak to screen
  - Console auto-collapses when privacy is enabled
  - Setting persists across launches
- Add descriptive output filenames (enabled by default) — thanks @fs10102020!
  - See 0.15.1 entry below for details
- Add no-filters safety
  - Persistent banner above the Upscale button when no filters are enabled
  - Confirm dialog before upscaling with zero filters
  - Removed the old "default-upscale" silent fallback that would secretly run whichever AI model was selected first
- Add BestSource indexing progress bar under the video drop zone on first video load
- Rename Temporal Fix filters
  - `Temporal Fix V2` → `TemporalFix (AI)`
  - `Temporal Fix` → `TemporalFix (Classic)`
- Fix "Failed to initialize VSScript" on fresh installs
  - Pinned `vapoursynth==72` and `vsjetpack==1.1.0` so pip doesn't silently upgrade to an ABI-incompatible Python binding
- Fix vsview failing to launch (switched from `python -m vsview` to `vsview.exe`)
- Fix descriptive-naming regen ignoring the configured default output folder
- Fix duplicate `video-index-progress` terminal event in the `get-video-info` handler
- Fix content-length parseInt type error under newer `@types/axios`

## 0.15.1
- Add descriptive output filenames (enabled by default)
  - Output filenames now reflect your workflow instead of using a generic `_processed` suffix
  - Example: `EpisodeName-colorimetry_denoise_4x_resize2160.mkv`
  - Includes applied filters, AI model scale, and output resolution
  - Automatically truncates to 32 characters if too long
  - Manually selecting an output path disables auto-generation for that file
  - Toggle available in Settings under Processing
- Fix TypeScript compilation error in `electron/vsMlrtManager.ts`

## 0.14.0
This release in in dedication to my Mom. She passed away on 1/1/26 after a long battle with small cell lung cancer. Rest in peace
- Adds over 150 new filters, including many from Hybrid!
- Replaces the filter selection dropdown with a new modal
  - This has a tag system to make finding filters easier
  - It also has a search!
- Fixes the lag and focus issues present in previous versions of Vapourkit
  - You can now have 20+ filters expanded in your workflow and it will not slow down!
  - The bug that required alt tabbing to fix is no longer present
- Adds vse-previewer! This allows for realtime previewing of how your video will turn out without having to render the whole thing
  - Replaced vse-previewer with vs-view, a much more modern solution that has more features and is more robust
- Adds ESC button support to all pop up modals
- Added [vs_grain](https://github.com/pifroggi/vs_grain)
- Replaces pop up dialogs with notifications within the GUI
- Change legacy "TSPAN" text to "VSR". This change was made in conjunction with releasing [TFDAT](https://github.com/Kim2091/TFDAT), which effectively replaces TSPAN + TSPANv2
- Lots of GUI tweaks and bug fixes to make it more cohesive and consistent
- Add option to Settings to set a permanent output path for all videos
- Add option to duplicate queued items, and overhaul the behavior of the queue button

## 0.12.2
- Fix BF16 engine names (previously appended _fp16 when it's _bf16)
- Remove unused code
- Hide Validate button during processing
- Rename Color Matrix to Colorimetry as it does more than the name implies
- Improve GUI responsiveness
- Change the way Developer Log works. It now polls main.log instead of printing directly to the UI
  - This also has the added benefit of fixing formatting issues that were present previously
- Include 2x_bndl_animefilm_v1.5 FDAT

## 0.12.1
- Overhaul validation method. It will no longer automatically run in the background, instead you must manually run it if desired
- Fix issue where "Same as Input" was the default for fresh installs of Vapourkit
- Fix broken AV1 presets

## 0.12.0
- Remove simple mode to (ironically) simplify codebase
- Move encoding settings from Settings panel to the right pane, and add easy toggles for common settings
- Add RIFE filter for frame interpolation
- Overhaul vkfilter parsing to be more robust
- Fix GUI design inconsistencies
- Reverted to vs-mlrt 15.13 as 15.14 has noticeably lower performance
- Update vs_tiletools 
- Update zsmooth to 0.15

## 0.11.0
- Change the way file names are handled for models
- Overhaul the design of the header to save space
- Move the DirectML toggle from Settings to the header
- Change the default model type from `vsr` to `image` to reduce chance of error for models without metadata
- Fix audio clipping when using segments
- Allow users to customize video-compare settings in the Settings menu
- Force kill trtexec and vspipe processes when beginning workflow processing
- Add MC_Degrain filters
- Change to vs-mlrt version 15.14 from 15.13 RTX
- Add detection for vs-mlrt version changing (will not take effect in this release)
- Add BF16 toggle when building TensorRT models
- Add automatic static + shape detection when building TensorRT models
- Add update system for vs-mlrt plugin
- Update vs_undistort to version 2.0.0 (thanks tepete!)
- Update queue panel behavior and design to be more intuitive

## 0.10.2
- Implement segment selection. Users can now select a small segment of a video to process and preview!
  - When using this mode, the comparison buttons are disabled
- Fix issue where highlighted code wasn't visible in the Filter panel
- Minor bug fixes
- Fix GUI lag
- Add search function to Manage Models menu

## 0.10.1
- Redesign "Show Queue" button and change location
- Allow the user to change the color space the output video is saved in
- Rework the Settings menu to be easier to use
- Fix the way videos are displayed when processing is complete

## 0.10.0
- Add batch video processing support
- Add ability to launch comparisons in from queue list
- Add experimental update checker
- Add force stop button for stuck processes
- Clean up About menu
- Improve changelog display
- Fix processing bug with batch processing
- Update zsmooth plugin to 0.14
- Overhaul internal code for start/stop processing button
- Overhaul Video Info Panel
- Add documentation for Batch Processing
- Shrink queue panel and clean up unused files
- Fix color scheme of syntax highlighting

## 0.9.4
- Clarify precision options in GUI
- Add syntax highlighting for filters
- Add section for license information of included models
- Add link to GitHub page in About window

## 0.9.3
- Fix Logo in header being misaligned in Simple Mode
- Fix program icon being missing

## 0.9.2
- Fix race condition with filters
- Fix "Start Processing" button not working when Advanced mode AND TensorRT mode are enabled without any built engines

## 0.9.1
- Expose previously forced ffmpeg arguments to be edited
- Remove automatic CUDA detection, turned out to be a driver based issue
- Add menu to manage models (modify metadata, change precision, rename, delete)
- Refactored `main.ts

## 0.9.0
- Change preview to PNG from mJPEG to improve compatibility and avoid YUV errors
- ACTUALLY fix --fp32 being added to trt build command
- Move ffmpeg settings to Settings menu, remove old config file
- Add automatic detection for CUDA versions, and install different Pytorch versions depending on that

## 0.8.9
- Update VapourSynth and filter templates (thanks tepete)

## 0.8.8:
- Add custom engine build command support for tensorrt
- Rework "Import Model" interface
- Hopefully fix scrolling bug on right pane when processing a video

## 0.8.7:
- Add labels on header buttons
- Relabel certain buttons to make their function clearer
- Prevent processing when ONNX model is selected in TensorRT mode
- Fix model auto select after building engine

## 0.8.6:
- Fix progress bar in setup screen, round ffmpeg download to nearest integer
- Fix plugins being missing
- Fix workflows not notifying the user of missing models
- Fix workflow names including the extension when loaded

## 0.8.5:
- Static engine support
- Adds version number to about menu and window title
- Fixes ffmpeg and vspipe handling when stopping processing, prevents corrupt files
- Added animations and progress bar text when ffmpeg is stopping
- Adds MOV as an output option
- Rolled back to version 0.12 of zsmooth to fix temporalfix
- Fixed visual bug with num_streams slider
