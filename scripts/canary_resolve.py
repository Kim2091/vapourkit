"""Resolve a fresh install's package set today and compare it with the baseline.

Run by the weekly canary (.github/workflows/canary.yml) once per platform,
GPU vendor and Python version, with the interpreter of that Python version:

    npx tsx scripts/printInstallPlan.ts --platform linux --vendor nvidia > plan.json
    python scripts/canary_resolve.py --plan plan.json --key linux-nvidia-py3.13 \
        --baseline .github/canary/resolved.json --out result.json

Each pip run of the install (scripts/printInstallPlan.ts lists them) is
resolved with `pip install --dry-run --report`, so nothing is installed and no
multi-GB wheel is fetched where the index serves metadata. A real install
resolves later steps with torch already present, so here they are held to the
torch the torch step chose.

It fails when:
  - a step does not resolve (no wheel for this Python, a conflict), which is
    what a user's fresh install would hit; or
  - a package resolves to a different major version than the baseline (for
    0.x versions, a different minor), anywhere in the tree, the way vsjetpack
    3.0 and vapoursynth-mvutensils 10 arrived on 2026-11-06 and broke three
    templates. Check the templates against the new version, then accept it
    with --update.

A pinned or capped requirement whose project has released past the pin is
reported as a notice, so the caps get revisited instead of forgotten.

--update rewrites this key's entry in the baseline with today's resolve.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name
from packaging.version import InvalidVersion, Version

IN_ACTIONS = os.environ.get('GITHUB_ACTIONS') == 'true'


def annotate(level: str, message: str) -> None:
    """A GitHub annotation when in Actions, a plain line otherwise."""
    if IN_ACTIONS:
        print(f'::{level}::{message}'.replace('\n', '%0A'))
    else:
        print(f'{level.upper()}: {message}')


def major_key(version: str) -> str:
    """The part of a version whose change is treated as breaking."""
    try:
        release = Version(version).release
    except InvalidVersion:
        return version
    if release[0] == 0 and len(release) > 1:
        return f'0.{release[1]}'
    return str(release[0])


def resolve_step(step: dict, constraints: list[str], work: Path) -> dict[str, str]:
    """Runs one pip step as a dry run; returns {name: version} it would install."""
    report = work / f'{step["id"]}.json'
    constraint_file = work / f'{step["id"]}-constraints.txt'
    constraint_file.write_text(''.join(f'{c}\n' for c in constraints))
    command = [
        sys.executable, '-m', 'pip', 'install', '--dry-run', '--ignore-installed',
        '--quiet', '--report', str(report), '-c', str(constraint_file),
        *step['args'], *step['packages'],
    ]
    completed = subprocess.run(command, capture_output=True, text=True)
    if completed.returncode != 0:
        raise RuntimeError(f'step "{step["id"]}" does not resolve:\n{completed.stderr.strip()[-4000:]}')
    data = json.loads(report.read_text(encoding='utf-8'))
    return {
        canonicalize_name(item['metadata']['name']): item['metadata']['version']
        for item in data['install']
    }


def resolve_plan(plan: list[dict], lock: list[str] | None = None) -> dict[str, str]:
    resolved: dict[str, str] = {}
    # A locked plan (printInstallPlan --lock) carries its own -c.
    constraints: list[str] = []
    extra_index: list[str] = []
    with tempfile.TemporaryDirectory(prefix='vk-canary-') as tmp:
        for step in plan:
            step = {**step, 'args': [*step['args'], *extra_index]}
            got = resolve_step(step, constraints, Path(tmp))
            print(f'  {step["id"]}: {len(got)} packages')
            if step['id'] == 'torch':
                # Hold later steps to this torch, and let them find it on the
                # index it came from (local versions like +cu130 match ==X).
                if not lock:
                    constraints = [f'{name}=={got[name].split("+")[0]}' for name in ('torch', 'torchvision') if name in got]
                args = step['args']
                if '--index-url' in args:
                    extra_index = ['--extra-index-url', args[args.index('--index-url') + 1]]
            resolved.update(got)
    return resolved


def latest_release(name: str) -> str | None:
    try:
        with urllib.request.urlopen(f'https://pypi.org/pypi/{name}/json', timeout=30) as response:
            return json.load(response)['info']['version']
    except Exception:
        return None


def held_back(plan: list[dict]) -> list[str]:
    """Pinned or capped requirements that the project's newest release is past."""
    notes = []
    seen = set()
    for step in plan:
        for spec in step['packages']:
            requirement = Requirement(spec)
            name = canonicalize_name(requirement.name)
            if name in seen or requirement.marker and not requirement.marker.evaluate():
                continue
            if not any(s.operator in ('==', '<', '<=', '~=', '===') for s in requirement.specifier):
                continue
            seen.add(name)
            latest = latest_release(name)
            if latest and not requirement.specifier.contains(latest, prereleases=True):
                notes.append(f'{spec} excludes {name} {latest}, the newest release')
    return notes


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--plan', required=True, type=Path)
    parser.add_argument('--key', required=True, help='e.g. linux-nvidia-py3.13')
    parser.add_argument('--baseline', required=True, type=Path)
    parser.add_argument('--out', type=Path, help='write {key: resolved} here')
    parser.add_argument('--update', action='store_true', help="accept today's resolve into the baseline")
    parser.add_argument('--lock', type=Path, help='resolve under this lock (include/python-env/lock/<key>.txt) instead: '
                        'checks the lock still installs with pip, and nothing else')
    args = parser.parse_args()

    plan = json.loads(args.plan.read_text(encoding='utf-8'))
    if args.lock:
        lock = [line.strip() for line in args.lock.read_text(encoding='utf-8').splitlines() if '==' in line and not line.startswith('#')]
        print(f'[{args.key}] resolving {len(plan)} pip steps under {args.lock.name}')
        try:
            resolved = resolve_plan(plan, lock)
        except RuntimeError as error:
            annotate('error', f'[{args.key}] the lock no longer installs: {error}')
            return 1
        pinned = {canonicalize_name(line.split('==')[0]): line.split('==')[1] for line in lock}
        def same(a: str | None, b: str) -> bool:
            # PEP 440 equality: vs-mlrt's wheels call themselves v17.1.1.
            try:
                return a is not None and Version(a) == Version(b)
            except InvalidVersion:
                return a == b
        off = [f'{n} {v} (lock {pinned.get(n)})' for n, v in resolved.items() if not same(pinned.get(n), v)]
        if off:
            annotate('error', f'[{args.key}] pip installs packages the lock does not pin as resolved: {"; ".join(off)}')
            return 1
        print(f'[{args.key}] OK: the lock installs ({len(resolved)} packages, all as pinned)')
        return 0
    print(f'[{args.key}] resolving {len(plan)} pip steps')
    try:
        resolved = dict(sorted(resolve_plan(plan).items()))
    except RuntimeError as error:
        annotate('error', f'[{args.key}] a fresh install fails to resolve today: {error}')
        return 1

    if args.out:
        args.out.write_text(json.dumps({args.key: resolved}, indent=2) + '\n', encoding='utf-8')

    baseline = json.loads(args.baseline.read_text(encoding='utf-8')) if args.baseline.exists() else {}
    if args.update:
        baseline[args.key] = resolved
        args.baseline.write_text(json.dumps(dict(sorted(baseline.items())), indent=2) + '\n', encoding='utf-8')
        print(f'[{args.key}] baseline updated ({len(resolved)} packages)')
        return 0

    for note in held_back(plan):
        annotate('notice', f'[{args.key}] {note}')

    known = baseline.get(args.key)
    if known is None:
        annotate('warning', f'[{args.key}] no baseline entry; run with --update to record one')
        return 0

    jumps = [
        f'{name} {known[name]} -> {version}'
        for name, version in resolved.items()
        if name in known and major_key(known[name]) != major_key(version)
    ]
    added = sorted(set(resolved) - set(known))
    removed = sorted(set(known) - set(resolved))
    if added:
        annotate('notice', f'[{args.key}] newly pulled in: {", ".join(f"{n} {resolved[n]}" for n in added)}')
    if removed:
        annotate('notice', f'[{args.key}] no longer pulled in: {", ".join(removed)}')
    if jumps:
        annotate('error', f'[{args.key}] a fresh install now gets a new major version: {"; ".join(jumps)}. '
                          'Check the templates against it, then cap it or accept it with --update.')
        return 1
    print(f'[{args.key}] OK: {len(resolved)} packages, no major version changes')
    return 0


if __name__ == '__main__':
    sys.exit(main())
