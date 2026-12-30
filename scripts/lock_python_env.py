"""Generate the Python environment locks: include/python-env/lock/<key>.txt.

One lock per platform, GPU vendor and Python version the app installs into:
Windows on its embedded 3.13, Linux on the host's 3.12 to 3.14. Each holds an
exact `name==version` for everything a fresh install puts in the environment,
and the plugin install passes it to pip as a constraints file (-c), so every
user gets the set that was tested, not whatever was newest that day.

    python scripts/lock_python_env.py            # all of them
    python scripts/lock_python_env.py --only linux-nvidia-py3.14

Needs uv (`pip install uv`) and Node with the repo's node_modules. The intent,
which packages and why, stays in electron/vendorPackages.ts and the providers;
this only pins what they ask for. Regenerate after changing either, or to take
newer versions deliberately, then run the self-test and the templates.

How each plan (scripts/printInstallPlan.ts) is resolved:
  - the torch step alone against its own index, as the install runs it;
  - then the core and ecosystem steps in one `uv pip compile` with that torch
    held, so the versions agree with each other;
  - the --no-deps step on its own with --no-deps: off NVIDIA, vs_undistort
    is installed without its TensorRT dependencies, which must not enter the
    lock either.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
LOCK_DIR = REPO / 'include' / 'python-env' / 'lock'

COMBOS = [
    ('win32', vendor, '3.13') for vendor in ('nvidia', 'amd', 'intel')
] + [
    ('linux', vendor, python) for vendor in ('nvidia', 'amd', 'intel') for python in ('3.12', '3.13', '3.14')
] + [('darwin', 'apple', '3.13')]


def target_for(platform: str, vendor: str) -> str:
    """The oldest system each lock must install on.

    On Linux that is a glibc floor the package set already imposes: PySide6
    (vsview) ships nothing older than manylinux_2_34, and on NVIDIA
    vapoursynth-bilateralgpu (vsjetpack's nvidia extra) nothing older than
    manylinux_2_39. Resolving for an older tag fails; a newer one could pick
    versions those systems cannot install.
    """
    if platform == 'darwin':
        return 'aarch64-apple-darwin'
    if platform == 'win32':
        return 'x86_64-pc-windows-msvc'
    return 'x86_64-manylinux_2_39' if vendor == 'nvidia' else 'x86_64-manylinux_2_34'


def key_for(platform: str, vendor: str, python: str) -> str:
    return f'{platform}-{vendor}-py{python}'


def install_plan(platform: str, vendor: str, work: Path) -> list[dict]:
    out = work / f'plan-{platform}-{vendor}.json'
    if not out.exists():
        subprocess.run(
            ['node', '--import', 'tsx', 'scripts/printInstallPlan.ts', '--platform', platform, '--vendor', vendor, '--out', str(out)],
            cwd=REPO, check=True, stdout=subprocess.DEVNULL,
        )
    return json.loads(out.read_text(encoding='utf-8'))


def index_args(steps: list[dict]) -> list[str]:
    """Every index the steps use; PyPI stays the default."""
    urls: list[str] = []
    for step in steps:
        args = step['args']
        for flag in ('--index-url', '--extra-index-url'):
            for i, arg in enumerate(args):
                if arg == flag and args[i + 1] not in urls:
                    urls.append(args[i + 1])
    out = []
    for url in urls:
        out += ['--extra-index-url', url]
    return out


def compile_lock(uv: str, requirements: list[str], extra: list[str], target: str, python: str, work: Path) -> list[str]:
    if not requirements:
        return []
    source = work / 'requirements.in'
    source.write_text(''.join(f'{r}\n' for r in requirements), encoding='utf-8')
    command = [
        uv, 'pip', 'compile', str(source), '--quiet', '--no-header', '--no-annotate',
        '--python-platform', target, '--python-version', python,
        '--index-strategy', 'unsafe-best-match', *extra,
    ]
    # The vs-mlrt and BestSource Mac wheels need macOS 15.
    env = {**os.environ, 'MACOSX_DEPLOYMENT_TARGET': '15.0'}
    for attempt in range(4):
        completed = subprocess.run(command, capture_output=True, text=True, env=env)
        # GitHub Pages (the vs-wheels index) answers bursts with 429.
        if completed.returncode == 0 or '429' not in completed.stderr:
            break
        time.sleep(30 * (attempt + 1))
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip())
    return [line.strip() for line in completed.stdout.splitlines() if line.strip() and not line.startswith(('#', '-'))]


def lock(uv: str, platform: str, vendor: str, python: str, work: Path) -> Path:
    plan = install_plan(platform, vendor, work)
    target = target_for(platform, vendor)
    torch = next(s for s in plan if s['id'] == 'torch')
    rest = [s for s in plan if s['id'] not in ('torch', 'no-deps')]
    no_deps = [s for s in plan if s['id'] == 'no-deps']

    # Torch first, from its own index only, as the install does: the CUDA
    # index can lag PyPI, and letting PyPI's newer plain build win would mean
    # CPU torch on Windows NVIDIA. (Its args are --index-url <url> or nothing.)
    torch_pins = compile_lock(uv, torch['packages'], torch['args'], target, python, work)
    pinned = {pin.split('==')[0].lower(): pin for pin in torch_pins}
    constraints = work / 'torch-constraints.txt'
    constraints.write_text(''.join(f'{pinned[name]}\n' for name in ('torch', 'torchvision') if name in pinned), encoding='utf-8')

    # Then everything else with that torch held, so its dependents agree with it.
    pins = compile_lock(uv, [p for s in rest for p in s['packages']], [*index_args([torch, *rest]), '-c', str(constraints)], target, python, work)
    names = {pin.split('==')[0].lower() for pin in pins}
    pins += [pin for name, pin in pinned.items() if name not in names]
    names |= pinned.keys()
    for step in no_deps:
        for pin in compile_lock(uv, step['packages'], [*index_args(no_deps), '--no-deps'], target, python, work):
            if pin.split('==')[0].lower() not in names:
                pins.append(pin)
    key = key_for(platform, vendor, python)
    out = LOCK_DIR / f'{key}.txt'
    header = (
        f'# {key}: generated by scripts/lock_python_env.py; do not edit by hand.\n'
        '# Passed to pip as a constraints file (-c) by the plugin install.\n'
    )
    out.write_text(header + ''.join(f'{pin}\n' for pin in sorted(pins, key=str.lower)), encoding='utf-8')
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--only', action='append', help='a key like linux-nvidia-py3.14; repeatable')
    args = parser.parse_args()
    uv = shutil.which('uv') or str(Path(sys.executable).parent / 'uv')
    if not Path(uv).exists() and not shutil.which(uv):
        print('uv not found: pip install uv', file=sys.stderr)
        return 2
    LOCK_DIR.mkdir(parents=True, exist_ok=True)
    failed = False
    with tempfile.TemporaryDirectory(prefix='vk-lock-') as tmp:
        for platform, vendor, python in COMBOS:
            key = key_for(platform, vendor, python)
            if args.only and key not in args.only:
                continue
            try:
                out = lock(uv, platform, vendor, python, Path(tmp))
                count = sum(1 for line in out.read_text().splitlines() if '==' in line)
                print(f'{key}: {count} pins')
            except RuntimeError as error:
                failed = True
                print(f'{key}: FAILED\n{error}', file=sys.stderr)
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
