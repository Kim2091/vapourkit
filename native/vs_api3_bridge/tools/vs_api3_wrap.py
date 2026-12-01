#!/usr/bin/env python3
"""
CLI utility to inspect, wrap, and unwrap VapourSynth API 3 plugins for VapourSynth R80+.
"""

from __future__ import annotations

import argparse
import dataclasses
import pathlib
import platform
import shutil
import struct
import sys
from typing import Iterable


@dataclasses.dataclass
class PluginInspection:
    path: str
    binary_format: str  # "PE", "ELF", or "unknown"
    status: str  # "api4", "api3_bridgeable", "api3_direct_core_import", "support_library", "unknown"
    exports: list[str]
    imports_get_vs_api: bool
    reason: str


def _parse_cstr(data: bytes, offset: int) -> str:
    if offset < 0 or offset >= len(data):
        return ""
    end = data.find(b"\x00", offset, min(len(data), offset + 512))
    if end < 0:
        end = min(len(data), offset + 512)
    return data[offset:end].decode("ascii", errors="replace")


def _rva_to_offset(rva: int, sections: list[tuple[int, int, int, int]]) -> int | None:
    for vaddr, vsize, raw_size, raw_ptr in sections:
        span = max(vsize, raw_size)
        if vaddr <= rva < vaddr + span:
            off = raw_ptr + (rva - vaddr)
            return off if off >= 0 else None
    return None


def _inspect_pe(data: bytes) -> tuple[list[str], list[str]] | None:
    if len(data) < 0x40 or data[:2] != b"MZ":
        return None
    pe_off = struct.unpack_from("<I", data, 0x3C)[0]
    if pe_off + 24 > len(data) or data[pe_off : pe_off + 4] != b"PE\x00\x00":
        return None

    _, num_sections, _, _, _, opt_size, _ = struct.unpack_from("<HHIIIHH", data, pe_off + 4)
    opt_off = pe_off + 24
    if opt_off + opt_size > len(data) or opt_size < 24:
        return None

    magic = struct.unpack_from("<H", data, opt_off)[0]
    if magic == 0x20B:  # PE32+
        num_rvas = struct.unpack_from("<I", data, opt_off + 108)[0]
        dd_off = opt_off + 112
        is_64 = True
    elif magic == 0x10B:  # PE32
        num_rvas = struct.unpack_from("<I", data, opt_off + 92)[0]
        dd_off = opt_off + 96
        is_64 = False
    else:
        return None

    sec_off = opt_off + opt_size
    sections: list[tuple[int, int, int, int]] = []
    for i in range(num_sections):
        entry = sec_off + i * 40
        if entry + 40 > len(data):
            break
        vsize, vaddr, raw_size, raw_ptr = struct.unpack_from("<IIII", data, entry + 8)
        sections.append((vaddr, vsize, raw_size, raw_ptr))

    exports: list[str] = []
    if num_rvas >= 1 and dd_off + 8 <= len(data):
        exp_rva, exp_size = struct.unpack_from("<II", data, dd_off)
        if exp_rva and exp_size:
            exp_off = _rva_to_offset(exp_rva, sections)
            if exp_off is not None and exp_off + 40 <= len(data):
                num_names = struct.unpack_from("<I", data, exp_off + 24)[0]
                names_rva = struct.unpack_from("<I", data, exp_off + 32)[0]
                names_off = _rva_to_offset(names_rva, sections)
                if names_off is not None:
                    for i in range(min(num_names, 16384)):
                        if names_off + i * 4 + 4 > len(data):
                            break
                        nrva = struct.unpack_from("<I", data, names_off + i * 4)[0]
                        noff = _rva_to_offset(nrva, sections)
                        if noff is not None:
                            name = _parse_cstr(data, noff)
                            if name:
                                exports.append(name)

    imports: list[str] = []
    if num_rvas >= 2 and dd_off + 16 <= len(data):
        imp_rva, imp_size = struct.unpack_from("<II", data, dd_off + 8)
        if imp_rva and imp_size:
            imp_off = _rva_to_offset(imp_rva, sections)
            if imp_off is not None:
                desc_off = imp_off
                for _ in range(1024):
                    if desc_off + 20 > len(data):
                        break
                    orig_ft, _, _, name_rva, ft = struct.unpack_from("<IIIII", data, desc_off)
                    if orig_ft == 0 and name_rva == 0 and ft == 0:
                        break
                    thunk_rva = orig_ft if orig_ft != 0 else ft
                    thunk_off = _rva_to_offset(thunk_rva, sections)
                    if thunk_off is not None:
                        step = 8 if is_64 else 4
                        fmt = "<Q" if is_64 else "<I"
                        ord_mask = 1 << 63 if is_64 else 1 << 31
                        for _j in range(16384):
                            if thunk_off + step > len(data):
                                break
                            val = struct.unpack_from(fmt, data, thunk_off)[0]
                            thunk_off += step
                            if val == 0:
                                break
                            if val & ord_mask:
                                continue
                            hint_off = _rva_to_offset(int(val & 0xFFFFFFFF), sections)
                            if hint_off is not None and hint_off + 2 < len(data):
                                sym = _parse_cstr(data, hint_off + 2)
                                if sym:
                                    imports.append(sym)
                    desc_off += 20

    return exports, imports


def _inspect_elf(data: bytes) -> tuple[list[str], list[str]] | None:
    if len(data) < 64 or data[:4] != b"\x7fELF":
        return None
    ei_class = data[4]
    ei_data = data[5]
    if ei_class != 2 or ei_data != 1:  # ELF64 little-endian
        return None
    e_shoff = struct.unpack_from("<Q", data, 40)[0]
    e_shentsize, e_shnum = struct.unpack_from("<HH", data, 58)
    if e_shoff == 0 or e_shnum == 0 or e_shoff + e_shentsize * e_shnum > len(data):
        return None

    sections = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        sh_type = struct.unpack_from("<I", data, off + 4)[0]
        sh_offset, sh_size = struct.unpack_from("<QQ", data, off + 24)
        sh_link = struct.unpack_from("<I", data, off + 40)[0]
        sh_entsize = struct.unpack_from("<Q", data, off + 56)[0]
        sections.append((sh_type, sh_offset, sh_size, sh_link, sh_entsize))

    exports: list[str] = []
    imports: list[str] = []
    for sh_type, sh_offset, sh_size, sh_link, sh_entsize in sections:
        if sh_type == 11 and sh_link < len(sections) and sh_entsize >= 24:  # SHT_DYNSYM
            _, str_off, str_size, _, _ = sections[sh_link]
            count = sh_size // sh_entsize
            for j in range(count):
                sym_off = sh_offset + j * sh_entsize
                if sym_off + 24 > len(data):
                    break
                st_name, st_info, _, st_shndx = struct.unpack_from("<IBBH", data, sym_off)
                if st_name == 0 or str_off + st_name >= str_off + str_size:
                    continue
                bind = st_info >> 4
                if bind not in (1, 2):  # STB_GLOBAL, STB_WEAK
                    continue
                name = _parse_cstr(data, str_off + st_name)
                if not name:
                    continue
                if st_shndx == 0:
                    imports.append(name)
                else:
                    exports.append(name)
    return exports, imports


def inspect_binary(path: pathlib.Path) -> PluginInspection:
    data = path.read_bytes()
    pe = _inspect_pe(data)
    if pe is not None:
        btype = "PE"
        exports, imports = pe
    else:
        elf = _inspect_elf(data)
        if elf is not None:
            btype = "ELF"
            exports, imports = elf
        else:
            return PluginInspection(str(path), "unknown", "unknown", [], False, "Not a PE or ELF64 shared library")

    has_init2 = any(e == "VapourSynthPluginInit2" or e.startswith("_VapourSynthPluginInit2@") for e in exports)
    has_init1 = any(e == "VapourSynthPluginInit" or e.startswith("_VapourSynthPluginInit@") for e in exports)
    imports_vs_api = any("getVapourSynthAPI" in imp for imp in imports)

    vs_exports = [e for e in exports if "VapourSynth" in e]
    if has_init2:
        status = "api4"
        reason = "Exports VapourSynthPluginInit2 (native API 4 plugin)"
    elif has_init1 and imports_vs_api:
        status = "api3_direct_core_import"
        reason = "Exports VapourSynthPluginInit AND directly imports getVapourSynthAPI (not bridgeable via shim)"
    elif has_init1:
        status = "api3_bridgeable"
        reason = "Exports VapourSynthPluginInit without direct getVapourSynthAPI import (bridgeable)"
    else:
        status = "support_library"
        reason = "No VapourSynthPluginInit entry point found (dependency/support library)"

    return PluginInspection(str(path), btype, status, vs_exports, imports_vs_api, reason)


def lib_ext() -> str:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        return ".dll"
    if sys_name == "darwin":
        return ".dylib"
    return ".so"


def wrap_plugins(
    targets: Iterable[pathlib.Path],
    output_dir: pathlib.Path,
    bridge_bin_dir: pathlib.Path,
    copy_targets: bool = True,
) -> list[pathlib.Path]:
    ext = lib_ext()
    bridge_lib = bridge_bin_dir / f"vs_api3_bridge{ext}"
    shim_lib = bridge_bin_dir / f"vs_api3_shim{ext}"
    if not bridge_lib.is_file() or not shim_lib.is_file():
        raise FileNotFoundError(f"Expected {bridge_lib} and {shim_lib}")

    output_dir.mkdir(parents=True, exist_ok=True)
    targets_dir = output_dir / "targets"
    if copy_targets:
        targets_dir.mkdir(parents=True, exist_ok=True)

    shutil.copy2(bridge_lib, output_dir / bridge_lib.name)
    manifest = output_dir / "manifest.vs"
    if not manifest.exists():
        manifest.write_text("# Auto-generated by vs_api3_wrap.py\n", encoding="utf-8")

    wrapped: list[pathlib.Path] = []
    for target in targets:
        target = target.resolve()
        info = inspect_binary(target)
        if info.status != "api3_bridgeable":
            raise ValueError(f"{target}: cannot wrap ({info.status}: {info.reason})")

        shim_dst = output_dir / target.name
        shutil.copy2(shim_lib, shim_dst)

        sidecar = shim_dst.with_suffix(".api3target")
        if copy_targets:
            shutil.copy2(target, targets_dir / target.name)
            if sidecar.exists():
                sidecar.unlink()
        else:
            sidecar.write_text(str(target) + "\n", encoding="utf-8")

        wrapped.append(shim_dst)
    return wrapped


def unwrap_plugin(shim_path: pathlib.Path) -> None:
    shim_path = shim_path.resolve()
    sidecar = shim_path.with_suffix(".api3target")
    target_in_dir = shim_path.parent / "targets" / shim_path.name
    for candidate in (shim_path, sidecar, target_in_dir):
        if candidate.is_file():
            candidate.unlink()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inspect and wrap VapourSynth API 3 plugins for API 4")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect", help="Inspect shared libraries for VapourSynth API version")
    p_ins.add_argument("paths", nargs="+", type=pathlib.Path)

    p_wrap = sub.add_parser("wrap", help="Wrap API 3 plugins into an API 4 shim directory")
    p_wrap.add_argument("targets", nargs="+", type=pathlib.Path)
    p_wrap.add_argument("-o", "--output", required=True, type=pathlib.Path, help="Output api3_compat directory")
    p_wrap.add_argument("-b", "--bridge-dir", required=True, type=pathlib.Path, help="Directory with vs_api3_bridge and vs_api3_shim")
    p_wrap.add_argument("--sidecar-only", action="store_true", help="Point .api3target to original path instead of copying target")

    p_unwrap = sub.add_parser("unwrap", help="Remove a wrapped API 3 shim and sidecar/copied target")
    p_unwrap.add_argument("shims", nargs="+", type=pathlib.Path)

    args = parser.parse_args(argv)
    if args.cmd == "inspect":
        for p in args.paths:
            res = inspect_binary(p)
            print(f"{p.name}: status={res.status} format={res.binary_format} imports_getVapourSynthAPI={res.imports_get_vs_api} :: {res.reason}")
        return 0
    if args.cmd == "wrap":
        wrapped = wrap_plugins(args.targets, args.output, args.bridge_dir, copy_targets=not args.sidecar_only)
        for w in wrapped:
            print(f"Wrapped -> {w}")
        return 0
    if args.cmd == "unwrap":
        for s in args.shims:
            unwrap_plugin(s)
            print(f"Unwrapped -> {s}")
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
