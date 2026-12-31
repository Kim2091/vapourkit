import glob, pathlib, re, subprocess, sys
vk = pathlib.Path(sys.argv[1]); py = str(vk / 'vapoursynth-portable/bin/python3')
work = pathlib.Path(sys.argv[1] + '-diag'); work.mkdir(exist_ok=True)
clip = next(iter(glob.glob(str(vk / '**/model-clip.mkv'), recursive=True)))
print(subprocess.run('sysctl -n machdep.cpu.brand_string hw.ncpu; sw_vers -productVersion; system_profiler SPDisplaysDataType | head -20', shell=True, capture_output=True, text=True).stdout)
print(subprocess.run([py, '-c', 'import vapoursynth as vs; print(vs.core.ort.Model.signature); print(vs.core.ort.version())'], capture_output=True, text=True).stdout)
INFO = "import onnx,sys,collections\nm=onnx.load(sys.argv[1]);i=m.graph.input[0].type.tensor_type\nprint(i.elem_type==10,[d.dim_value or d.dim_param for d in i.shape.dim],m.opset_import[0].version,dict(collections.Counter(n.op_type for n in m.graph.node)))"
CODE = r'''
import sys, time, numpy as np, vapoursynth as vs
model, backend, out, clip, half, ch = sys.argv[1:]; half = half == 'True'; ch = int(ch)
core = vs.core
s = core.resize.Bicubic(core.bs.VideoSource(clip, cachemode=0), format=vs.RGBH if half else vs.RGBS, matrix_in=1)[:6]
c = [s] * (ch // 3) if ch > 3 else s
c = core.ort.Model(c, network_path=model, fp16=False, verbosity=1, **(dict(provider='COREML', ml_program=int(backend[-1])) if backend != 'cpu' else dict(provider='')))
c = core.resize.Point(c, format=vs.RGBS); c.get_frame(0); t = time.perf_counter()
for f in c[1:].frames(close=True): pass
print(f'{5 / (time.perf_counter() - t):.2f} fps')
f = c.get_frame(2); np.save(out, np.stack([np.asarray(f[p]) for p in range(3)]))
'''
(work / 'one.py').write_text(CODE)
CMP = 'import sys,numpy as np\na,b=(np.load(x) for x in sys.argv[1:]);d=abs(a-b);print("mean %.3g max %.3g identical %s"%(d.mean(),d.max(),(a==b).all()))'
for m in sorted((vk / 'models').glob('*.onnx')):
    info = subprocess.run([py, '-c', INFO, str(m)], capture_output=True, text=True).stdout.strip(); print('\n#####', m.name, '\n', info[:700], flush=True)
    half = info.split(' ')[0]; ch = re.search(r'\[[^,]*, (\d+)', info).group(1)
    for b in ('cpu', 'coreml1', 'coreml0'):
        out = work / f'{b}.npy'; out.unlink(missing_ok=True)
        try: r = subprocess.run([py, str(work / 'one.py'), str(m), b, str(out), clip, half, ch], capture_output=True, text=True, timeout=200)
        except subprocess.TimeoutExpired: print(b, 'TIMEOUT'); continue
        text = r.stdout + r.stderr
        print(f'  {b}: exit {r.returncode}', r.stdout.strip()[-60:], subprocess.run([py, '-c', CMP, str(out), str(work / 'cpu.npy')], capture_output=True, text=True).stdout.strip() if out.exists() and b != 'cpu' else r.stderr[-300:] if r.returncode else '')
        if b != 'cpu':
            seen = []
            for l in text.splitlines():
                if re.search(r'coreml|GetCapability|not supported|unsupported|placed on|fallback', l, re.I):
                    l = re.sub(r'^.*?\]\s*', '', l)[:260]
                    key = re.sub(r'\d+|\[[^]]*\]|/\S+', '#', l)
                    if key not in seen: seen.append(key); print('      ', l)
                if len(seen) > 14: break
