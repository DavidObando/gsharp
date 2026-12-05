#!/usr/bin/env python3
"""Controlled ADR-0023 vs ADR-0232 benchmark runner on .NET 11 (ADR-0232 Slice 3, #6400)."""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
BENCH_GS = Path(__file__).resolve().parent / "AsyncBench.gs"
OUT_DIR = REPO / "out" / "bench-runtime-async"

SCENARIOS = [
    "task-chain-sync",
    "valuetask-chain-sync",
    "task-chain-yield",
    "valuetask-chain-yield",
    "task-chain-tcs",
    "chan-buf64-async",
    "chan-buf64-suspend",
    "chan-rendezvous-async",
    "chan-rendezvous-suspend",
    "chan-call-rendezvous-async",
    "chan-call-rendezvous-suspend",
    "parked-200k-d1-async",
    "parked-200k-d4-async",
    "parked-200k-d1-suspend",
    "parked-200k-d4-suspend",
]

ROW_RE = re.compile(
    r"^(?P<name>[A-Za-z0-9_.-]+) ns_per_op (?P<ns>[0-9.]+) bytes_per_op (?P<bytes>-?[0-9.]+) "
    r"ms (?P<ms>[0-9.]+) checksum (?P<checksum>-?[0-9]+)$"
)
META_RE = re.compile(
    r"^metadata types (?P<types>[0-9]+) methods (?P<methods>[0-9]+) "
    r"state_machines (?P<sm>[0-9]+) runtime_async_methods (?P<ra>[0-9]+)$"
)
RUNTIME_RE = re.compile(r"^runtime (?P<version>(?P<major>[0-9]+)\.[0-9.]+) cores (?P<cores>[0-9]+)$")

PINNED_JIT_ENV = {
    "DOTNET_TieredCompilation": "1",
    "DOTNET_TieredPGO": "1",
    "DOTNET_TC_CallCountingDelayMs": "0",
    "DOTNET_TC_CallCountThreshold": "30",
}


def clean_env(roll_forward: str = "LatestMinor") -> dict[str, str]:
    env = dict(os.environ)
    for key in list(env):
        upper = key.upper()
        if upper.startswith(("DOTNET_TIERED", "COMPLUS_TIERED", "DOTNET_TC_", "COMPLUS_TC_", "DOTNET_JIT", "COMPLUS_JIT")):
            del env[key]
    env.pop("GSHARP_TEST_RUNTIME_ASYNC", None)
    env.update(PINNED_JIT_ENV)
    env["DOTNET_ROLL_FORWARD"] = roll_forward
    return env


def find_net11_ref_pack() -> list[Path]:
    candidates = [
        Path(os.environ.get("DOTNET_ROOT", "")) / "packs" / "Microsoft.NETCore.App.Ref",
        Path("/usr/local/share/dotnet/packs/Microsoft.NETCore.App.Ref"),
        Path("/usr/share/dotnet/packs/Microsoft.NETCore.App.Ref"),
        Path("/opt/homebrew/Cellar/dotnet/11.0.100/libexec/packs/Microsoft.NETCore.App.Ref"),
    ]
    for root in candidates:
        if not root.is_dir():
            continue
        versions = sorted(
            (p for p in root.iterdir() if p.is_dir() and p.name.startswith("11.")),
            reverse=True,
        )
        for ver in versions:
            ref_dir = ver / "ref" / "net11.0"
            if ref_dir.is_dir():
                dlls = sorted(ref_dir.glob("*.dll"))
                if dlls:
                    return dlls
    raise RuntimeError("Could not locate .NET 11 Microsoft.NETCore.App.Ref targeting pack.")


def compile_mode(mode: str, gsc_dll: Path, channels_dll: Path, values_dll: Path, net11_refs: list[Path]) -> Path:
    mode_dir = OUT_DIR / mode
    if mode_dir.exists():
        shutil.rmtree(mode_dir)
    mode_dir.mkdir(parents=True, exist_ok=True)
    out_dll = mode_dir / "AsyncBench.dll"
    flag = "/runtime-async+" if mode == "adr0232" else "/runtime-async-"
    cmd = [
        "dotnet",
        str(gsc_dll),
        str(BENCH_GS),
        f"/out:{out_dll}",
        "/target:exe",
        "/targetframework:net11.0",
        "/optimize+",
        "/deterministic+",
        "/debug:portable",
        flag,
        f"/r:{channels_dll}",
        f"/r:{values_dll}",
        *[f"/r:{ref}" for ref in net11_refs],
    ]
    res = subprocess.run(cmd, env=clean_env(roll_forward="LatestMajor"), capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"gsc failed for {mode}:\n{res.stdout}\n{res.stderr}")
    for dep in (channels_dll, values_dll):
        target = mode_dir / dep.name
        if not target.exists():
            shutil.copy2(dep, target)
    return out_dll


def inspect_metadata(dll_path: Path) -> dict[str, int]:
    pdb_path = dll_path.with_suffix(".pdb")
    cmd = [
        "dotnet",
        "exec",
        "--runtimeconfig",
        str(dll_path.with_suffix(".runtimeconfig.json")),
        str(dll_path),
        "--inspect",
        str(dll_path),
    ]
    res = subprocess.run(cmd, env=clean_env(), capture_output=True, text=True, check=True)
    meta = {
        "pe_bytes": dll_path.stat().st_size,
        "pdb_bytes": pdb_path.stat().st_size if pdb_path.exists() else 0,
    }
    for line in res.stdout.splitlines():
        m = META_RE.match(line.strip())
        if m:
            meta["types"] = int(m.group("types"))
            meta["methods"] = int(m.group("methods"))
            meta["state_machines"] = int(m.group("sm"))
            meta["runtime_async_methods"] = int(m.group("ra"))
            return meta
    raise RuntimeError(f"Missing metadata output from {dll_path}:\n{res.stdout}\n{res.stderr}")


def run_launch(dll_path: Path, scenario: str) -> dict[str, float | int | str]:
    cmd = [
        "dotnet",
        "exec",
        "--runtimeconfig",
        str(dll_path.with_suffix(".runtimeconfig.json")),
        str(dll_path),
        scenario,
    ]
    res = subprocess.run(cmd, env=clean_env(roll_forward="LatestMinor"), capture_output=True, text=True, check=True)
    runtime_line = ""
    runtime_match = None
    for line in res.stdout.splitlines():
        stripped = line.strip()
        if stripped.startswith("runtime "):
            runtime_line = stripped
            runtime_match = RUNTIME_RE.match(stripped)
        m = ROW_RE.match(stripped)
        if m and m.group("name") == scenario:
            if runtime_match is None or int(runtime_match.group("major")) != 11:
                raise RuntimeError(
                    f"Expected .NET 11 runtime for {scenario}, got {runtime_line!r}:\n{res.stdout}\n{res.stderr}"
                )
            return {
                "runtime": runtime_line,
                "ns_per_op": float(m.group("ns")),
                "bytes_per_op": float(m.group("bytes")),
                "ms": float(m.group("ms")),
                "checksum": int(m.group("checksum")),
            }
    raise RuntimeError(f"Missing result row for {scenario}:\n{res.stdout}\n{res.stderr}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launches", type=int, default=5, help="number of interleaved launches per scenario")
    parser.add_argument("--scenarios", nargs="*", default=SCENARIOS)
    parser.add_argument("--json", type=Path, default=None)
    args = parser.parse_args()

    gsc_dll = REPO / "out" / "bin" / "Release" / "Compiler" / "gsc.dll"
    channels_dll = REPO / "out" / "bin" / "Release" / "Gsharp.Runtime.Channels" / "Gsharp.Runtime.Channels.dll"
    values_dll = REPO / "out" / "bin" / "Release" / "Gsharp.Runtime.Values" / "Gsharp.Runtime.Values.dll"

    net11_refs = find_net11_ref_pack()
    dlls = {
        "adr0023": compile_mode("adr0023", gsc_dll, channels_dll, values_dll, net11_refs),
        "adr0232": compile_mode("adr0232", gsc_dll, channels_dll, values_dll, net11_refs),
    }
    sizes = {mode: inspect_metadata(path) for mode, path in dlls.items()}

    samples: dict[str, dict[str, list[dict]]] = {
        s: {"adr0023": [], "adr0232": []} for s in args.scenarios
    }
    runtime_info = ""
    for launch in range(args.launches):
        order = ("adr0023", "adr0232") if launch % 2 == 0 else ("adr0232", "adr0023")
        for scenario in args.scenarios:
            for mode in order:
                row = run_launch(dlls[mode], scenario)
                runtime_info = str(row["runtime"])
                samples[scenario][mode].append(row)
        print(f"Completed launch {launch + 1}/{args.launches}", file=sys.stderr, flush=True)

    summary = {
        "host": {
            "platform": platform.platform(),
            "machine": platform.machine(),
            "runtime": runtime_info,
        },
        "launches": args.launches,
        "sizes": sizes,
        "scenarios": {},
    }

    s0 = sizes["adr0023"]
    s1 = sizes["adr0232"]
    print(f"\nHost: {platform.platform()} ({platform.machine()}), {runtime_info}")
    print(
        f"PE size:        ADR-0023 = {s0['pe_bytes']} B, ADR-0232 = {s1['pe_bytes']} B "
        f"({(s1['pe_bytes'] - s0['pe_bytes']) / s0['pe_bytes'] * 100:+.1f}%)"
    )
    print(
        f"PDB size:       ADR-0023 = {s0['pdb_bytes']} B, ADR-0232 = {s1['pdb_bytes']} B "
        f"({(s1['pdb_bytes'] - s0['pdb_bytes']) / s0['pdb_bytes'] * 100:+.1f}%)"
    )
    print(
        f"TypeDefs:       ADR-0023 = {s0['types']} (state machines: {s0['state_machines']}), "
        f"ADR-0232 = {s1['types']} (state machines: {s1['state_machines']})"
    )
    print(
        f"MethodDefs:     ADR-0023 = {s0['methods']} (runtime-async: {s0['runtime_async_methods']}), "
        f"ADR-0232 = {s1['methods']} (runtime-async: {s1['runtime_async_methods']})\n"
    )

    header = f"{'Scenario':<25} {'0023 ns/op':>11} {'0232 ns/op':>11} {'Speedup':>9} {'0023 B/op':>10} {'0232 B/op':>10}"
    print(header)
    print("-" * len(header))

    for scenario in args.scenarios:
        m0 = samples[scenario]["adr0023"]
        m1 = samples[scenario]["adr0232"]
        c0 = {r["checksum"] for r in m0}
        c1 = {r["checksum"] for r in m1}
        if c0 != c1 or len(c0) != 1:
            raise RuntimeError(f"Checksum mismatch on {scenario}: adr0023={c0}, adr0232={c1}")
        ns0 = statistics.median(r["ns_per_op"] for r in m0)
        ns1 = statistics.median(r["ns_per_op"] for r in m1)
        b0 = statistics.median(r["bytes_per_op"] for r in m0)
        b1 = statistics.median(r["bytes_per_op"] for r in m1)
        speedup = ns0 / ns1 if ns1 > 0 else 0.0
        print(f"{scenario:<25} {ns0:>11.2f} {ns1:>11.2f} {speedup:>8.2f}x {b0:>10.1f} {b1:>10.1f}")
        summary["scenarios"][scenario] = {
            "checksum": next(iter(c0)),
            "adr0023_ns_median": ns0,
            "adr0232_ns_median": ns1,
            "speedup": speedup,
            "adr0023_bytes_median": b0,
            "adr0232_bytes_median": b1,
            "adr0023_ns_samples": [r["ns_per_op"] for r in m0],
            "adr0232_ns_samples": [r["ns_per_op"] for r in m1],
            "adr0023_bytes_samples": [r["bytes_per_op"] for r in m0],
            "adr0232_bytes_samples": [r["bytes_per_op"] for r in m1],
        }

    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(summary, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
