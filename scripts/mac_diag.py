import glob, json, os, pathlib, subprocess, sys
vk = pathlib.Path(sys.argv[1]); py = str(vk / 'vapoursynth-portable/bin/python3')
def run(title, code, tail=1500):
    try:
        r = subprocess.run([py, '-X', 'faulthandler', '-u', '-c', code], capture_output=True, text=True, timeout=180)
        rc, out, err = r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired as e:
        rc, out, err = 'timeout', str(e.stdout), str(e.stderr)
    print(f'=== {title}: exit {rc}\n{out[-1500:]}\n{err[:tail]}', flush=True)
    return rc
run('import only', 'import vapoursynth as vs; print("imported")')
run('core', 'import vapoursynth as vs; c=vs.core; print(c.core_version); print(sorted(p.namespace for p in c.plugins())); print("end")')
run('core, hard exit', 'import os, vapoursynth as vs; c=vs.core; n=len(list(c.plugins())); print(n, flush=True); os._exit(0)')
run('numpy then core', 'import numpy, vapoursynth as vs; n=len(list(vs.core.plugins())); print(n)')
# every library on its own, in a core that loads nothing by itself
site = subprocess.run([py, '-c', 'import vapoursynth,os;print(os.path.dirname(vapoursynth.__file__))'], capture_output=True, text=True).stdout.strip()
print('vapoursynth in', site)
libs = sorted(set(glob.glob(site + '/plugins/**/*.dylib', recursive=True)) | set(glob.glob(site + '/plugins/**/*.so', recursive=True)))
print(len(libs), 'libraries')
bad = []
for lib in libs:
    r = subprocess.run([py, '-c', f'import ctypes; ctypes.CDLL({lib!r})'], capture_output=True, text=True)
    if r.returncode: bad.append(lib); print('LOAD', r.returncode, lib, r.stderr[-300:].strip())
print('failed to load alone:', len(bad))
script = next(iter(glob.glob(str(vk / '**/model-test.py'), recursive=True)), None)
print('left-over script:', script)
model = str(vk / 'models/2x_AnimeJaNai_V2_UltraCompact_fp16.onnx')
base = f'''
import vapoursynth as vs
core = vs.core; print("core", flush=True)
c = core.std.BlankClip(format=vs.RGBH, width=320, height=192, length=8, color=[0.2,0.5,0.7]); print("clip", flush=True)
'''
def model_run(title, call):
    run(title, base + f'c = {call}; print("made", flush=True)\nf = c.get_frame(0); print("frame", f.width, f.height, flush=True)\ndel f\nprint("end", flush=True)')
model_run('ort cpu', f'core.ort.Model(c, network_path={model!r}, provider="", fp16=False)')
model_run('ort coreml', f'core.ort.Model(c, network_path={model!r}, provider="COREML", ml_program=1, fp16=False)')
clip = next(iter(glob.glob(str(vk / '**/model-clip.mkv'), recursive=True)), None)
if clip: run('bestsource', base + f's = core.bs.VideoSource({clip!r}, cachemode=0); print("opened", flush=True); s.get_frame(0); print("end")')
if script: 
    r = subprocess.run([py, '-X', 'faulthandler', '-u', script], capture_output=True, text=True); print('=== real script', r.returncode, r.stdout[-800:], r.stderr[:2500])
# macOS crash reports: one per distinct stack
import time; time.sleep(15)
seen = set()
for report in sorted(glob.glob(os.path.expanduser('~/Library/Logs/DiagnosticReports/*.ips'))):
    try:
        body = json.loads(pathlib.Path(report).read_text().split('\n', 1)[1])
        images = body['usedImages']; t = body['threads'][body['faultingThread']]
        stack = [f"{images[f['imageIndex']].get('name')} {f.get('symbol', '?')}+{f.get('symbolLocation', f['imageOffset'])}" for f in t['frames'][:25]]
    except Exception as e:
        print('unreadable', report, e); continue
    key = tuple(stack[:6])
    if key in seen: continue
    seen.add(key); print('=== CRASH', os.path.basename(report), body.get('exception'), '\n  ' + '\n  '.join(stack))
