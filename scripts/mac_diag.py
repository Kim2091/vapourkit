import glob, os, pathlib, shutil, subprocess, sys
vk = pathlib.Path(sys.argv[1]); py = str(vk / 'vapoursynth-portable/bin/python3')
import re
site = vk / 'vapoursynth-portable/lib/python3.13/site-packages/vapoursynth/plugins'
libs = {n: [p for p in site.rglob('*.dylib') if p.name == f'libvs{n}.dylib'] for n in ('ncnn', 'ort', 'ov')}
print(libs)
for n, ps in libs.items():
    for p in ps:
        out = subprocess.run(['nm', '-gU', str(p)], capture_output=True, text=True).stdout
        print(n, 'exports', len(out.splitlines()), 'onnx/protobuf:', sum('4onnx' in l or 'google8protobuf' in l for l in out.splitlines()))
        print(subprocess.run(['otool', '-L', str(p)], capture_output=True, text=True).stdout[:900])
clip = next(iter(glob.glob(str(vk / '**/model-clip.mkv'), recursive=True)))
work = pathlib.Path(sys.argv[1] + '-diag'); work.mkdir(exist_ok=True)
hidden = work / 'hidden'; hidden.mkdir(exist_ok=True)
CODE = r'''
import sys, time, os, numpy as np, onnx, vapoursynth as vs
model, backend, out, clip = sys.argv[1:]
i = onnx.load(model, load_external_data=False).graph.input[0].type.tensor_type
half = i.elem_type == 10; ch = i.shape.dim[1].dim_value or 3
core = vs.core
s = core.resize.Bicubic(core.bs.VideoSource(clip, cachemode=0), format=vs.RGBH if half else vs.RGBS, matrix_in=1)[:8]
c = [s] * (ch // 3) if ch > 3 else s
t = time.perf_counter()
if backend == 'ncnn': c = core.ncnn.Model(c, network_path=model, fp16=True)
else: c = core.ort.Model(c, network_path=model, provider='COREML' if backend.startswith('coreml') else '', fp16=False, **({'ml_program': int(backend[-1])} if backend.startswith('coreml') else {}))
c = core.resize.Point(c, format=vs.RGBS); f = c.get_frame(0); first = time.perf_counter() - t
t = time.perf_counter()
for f in c[1:].frames(close=True): pass
fps = 7 / (time.perf_counter() - t)
f = c.get_frame(2); np.save(out, np.stack([np.asarray(f[p]) for p in range(3)]))
print(f'OK first {first:.1f}s {fps:.2f} fps half={half} in={ch}', flush=True)
'''
(work / 'one.py').write_text(CODE)
def one(tag, model, backend):
    out = work / f'{tag}-{backend}-{model.stem}.npy'
    try: r = subprocess.run([py, str(work / 'one.py'), str(model), backend, str(out), clip], capture_output=True, text=True, timeout=150)
    except subprocess.TimeoutExpired: return out, 'TIMEOUT'
    return out, f'exit {r.returncode} {r.stdout.strip()} ' + ('' if r.returncode == 0 else r.stderr.strip()[-350:])
def hide(names):
    for n in names:
        for p in libs[n]: shutil.move(str(p), hidden / p.name)
def show(names):
    for n in names:
        for p in libs[n]: shutil.move(str(hidden / p.name), str(p))
CMP = 'import sys,numpy as np\na,b=(np.load(x) for x in sys.argv[1:]);d=abs(a.clip(0,1)-b.clip(0,1));print("same size",a.shape==b.shape,"finite",np.isfinite(a).all(),"mean %.5f max %.3f"%(d.mean(),d.max()))'
def compare(a, b): return subprocess.run([py, '-c', CMP, str(a), str(b)], capture_output=True, text=True).stdout.strip() if a.exists() and b.exists() else '-'
models = sorted((vk / 'models').glob('*.onnx'))
quick = next(m for m in models if 'V2_UltraCompact' in m.name)
print('all loaded      ', one('all', quick, 'cpu')[1], flush=True)
hide(['ncnn']); print('without ncnn    ', one('no-ncnn', quick, 'cpu')[1], flush=True)
hide(['ov']); print('without ncnn, ov', one('no-both', quick, 'cpu')[1], flush=True); show(['ov'])
ref = {}
for m in models:
    ref[m], text = one('x', m, 'cpu'); print('\n', m.name, '\n  cpu    ', text, flush=True)
    for b in ('coreml1', 'coreml0'):
        o, text = one('x', m, b); print(' ', b, text, compare(o, ref[m]), flush=True)
show(['ncnn']); hide(['ort'])
print('\nncnn without ort (ov present)', one('t', quick, 'ncnn')[1]); hide(['ov'])
for m in models:
    o, text = one('x', m, 'ncnn'); print('ncnn', m.name, text, compare(o, ref[m]), flush=True)
