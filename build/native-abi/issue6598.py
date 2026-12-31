"""ADR-0242: verify CoreCLR reverse P/Invoke callback layouts."""

import json
import os
from pathlib import Path
import subprocess

from support import ROOT, WINDOWS, build, gsharp, invoke, native_library, project


CASES = (
    # Name, managed type, charset, descriptor, native width, enabled result.
    ("Unicode", "char", "Unicode", "", "uint16_t", True),
    ("Auto", "char", "Auto", "", "uint16_t" if WINDOWS else "uint8_t", WINDOWS),
    ("Ansi", "char", "Ansi", "", "uint8_t", False),
    ("Default", "char", "None", "", "uint8_t", False),
    ("I2", "char", "Ansi", "I2", "uint16_t", True),
    ("U2", "char", "Ansi", "U2", "uint16_t", True),
    ("U1", "char", "Unicode", "U1", "uint8_t", False),
    ("Boolean", "bool", "None", "", "int32_t", False),
)

HEADER = """
#include <stdint.h>
#ifdef _WIN32
#define API __declspec(dllexport)
#else
#define API
#endif
"""


def probes(disabled):
    native = [HEADER]
    managed = ["""
using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
"""]
    if disabled:
        managed.append("[assembly: DisableRuntimeMarshalling]\n")
    managed.append("internal static unsafe class Program {\n")
    arms = []
    expectations = {}
    for stem, managed_type, charset, marshal_as, native_type, enabled in CASES:
        if disabled:
            native_type = "uint8_t" if managed_type == "bool" else "uint16_t"
        wide = native_type == "uint16_t"
        value = "1" if managed_type == "bool" else "256" if wide else "65"
        expected = "value.Value" if managed_type == "bool" else f"value.Value == (char){value}"
        for explicit in (False, True):
            name = stem + ("Explicit" if explicit else "Sequential")
            padding = f"{native_type} Value;"
            if explicit:
                padding = "uint8_t Before[3]; " + padding
                if native_type != "int32_t":
                    padding += f" uint8_t After[4 - sizeof({native_type})];"
            native.append(f"""
typedef struct {{ uint8_t Lead; {padding} uint8_t Tail; }} {name};
API int Drive{name}(int (*callback)({name})) {{
    {name} value = {{0}};
    value.Lead = 31;
    value.Value = {value};
    value.Tail = 127;
    return callback(value);
}}
""")
            field = f"[MarshalAs(UnmanagedType.{marshal_as})] " if marshal_as else ""
            managed.append(f"""
[StructLayout(LayoutKind.{"Explicit" if explicit else "Sequential"}, CharSet = CharSet.{charset})]
public struct {name} {{
    {"[FieldOffset(0)] " if explicit else ""}public byte Lead;
    {"[FieldOffset(4)] " if explicit else ""}{field}public {managed_type} Value;
    {"[FieldOffset(8)] " if explicit else ""}public byte Tail;
}}
[DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
private static extern int Drive{name}(nint callback);
[UnmanagedCallersOnly(CallConvs = new[] {{ typeof(CallConvCdecl) }})]
private static int Callback{name}({name} value) =>
    value.Lead == 31 && value.Tail == 127 && {expected} ? 173 : -1;
""")
            arms.append(f'"{name}" => Drive{name}((nint)(delegate* unmanaged[Cdecl]<{name}, int>)&Callback{name}),')
            expectations[name] = disabled or enabled
    dispatch = "\n".join(arms)
    managed.append(f"""
public static int Main(string[] args) {{
    NativeLibrary.SetDllImportResolver(typeof(Program).Assembly, (_, _, _) => NativeLibrary.Load(args[0]));
    int observed = args[1] switch {{
        {dispatch}
        _ => throw new ArgumentOutOfRangeException(nameof(args))
    }};
    Console.WriteLine(observed);
    return observed == 173 ? 0 : 3;
}}
}}
""")
    return "".join(native), "".join(managed), expectations


def run(directory: Path) -> None:
    if "GSHARP_ABI_GSC" in os.environ:
        verify_sdk_target(directory)
    for disabled in (False, True):
        mode = "disabled" if disabled else "enabled"
        native, managed, expectations = probes(disabled)
        work = directory / mode
        library = native_library(work, native)
        path = project(work, managed, unsafe=True)
        build(path)
        for name, accepted in expectations.items():
            trial = invoke(path, str(library), name)
            output = trial.stdout + trial.stderr
            if accepted:
                if trial.returncode != 0 or trial.stdout.strip() != "173":
                    raise RuntimeError(f"{mode}/{name}: expected callback to reach managed code: {output}")
            elif trial.returncode == 0 or "non-blittable" not in output.lower():
                raise RuntimeError(f"{mode}/{name}: expected a non-blittable callback rejection: {output}")
            print(f"{mode}/{name}: {'accepted and checked native values' if accepted else 'rejected as non-blittable'}")
        if "GSHARP_ABI_GSC" in os.environ:
            verify_gsharp(work, library, disabled)


def verify_gsharp(directory, library, disabled):
    for stem, managed, charset, descriptor, native, enabled in CASES:
        for explicit in (False, True):
            name = stem + ("Explicit" if explicit else "Sequential")
            for target_windows in ((False, True) if stem == "Auto" and not disabled else (False,)):
                expected = disabled or (target_windows if stem == "Auto" else enabled)
                value = "true" if managed == "bool" else "char(256)"
                lead = "@FieldOffset(0) " if explicit else ""
                field = ("@FieldOffset(4) " if explicit else "") + (
                    f"@MarshalAs(UnmanagedType.{descriptor}) " if descriptor else ""
                )
                tail = "@FieldOffset(8) " if explicit else ""
                assembly = "@assembly: DisableRuntimeMarshalling" if disabled else ""
                source = f"""
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
{assembly}
@StructLayout(LayoutKind.{"Explicit" if explicit else "Sequential"}, CharSet: CharSet.{charset})
struct Entry {{
    {lead}var Lead uint8
    {field}var Value {managed}
    {tail}var Tail uint8
}}
@DllImport({json.dumps(library.as_posix())}, EntryPoint: "Drive{name}", CallingConvention: CallingConvention.Cdecl)
func Drive(cb nint) int32;
@UnmanagedCallersOnly(CallConvs = []Type{{typeof(CallConvCdecl)}})
unsafe func Callback(value Entry) int32 {{
    return if value.Lead == 31 && value.Tail == 127 && value.Value == {value} {{ 173 }} else {{ -1 }}
}}
unsafe func Probe() int32 -> Drive(nint(&Callback))
Console.WriteLine(Probe())
"""
                for reader in ("handles", "mlc"):
                    target = "windows" if target_windows else "any"
                    result, output = gsharp(
                        directory, f"GSharp-{reader}-{name}-{target}", source, f"/targetos:{target}", mode=reader
                    )
                    diagnostics = result.stdout + result.stderr
                    if not expected:
                        assert result.returncode != 0 and "error GS0648:" in diagnostics, diagnostics
                    else:
                        assert result.returncode == 0, diagnostics
                        if not target_windows or WINDOWS:
                            observed = subprocess.check_output(["dotnet", str(output)], cwd=directory, text=True)
                            assert observed.strip() == "173", observed
                    print(f"G#/{reader}/{name}/{target}: {'accepted' if expected else 'rejected'}")


def verify_sdk_target(directory):
    directory.mkdir(parents=True, exist_ok=True)
    rsp = directory / "Probe.rsp"
    target = ROOT / "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets"
    command = [
        "dotnet", "msbuild", str(target), "-t:_GsharpValidateTargetOS", "-v:q",
        "-p:GsharpToolFullPath=unused.dll", "-p:TargetName=Probe",
        f"-p:IntermediateOutputPath={directory.as_posix()}/",
    ]
    for options, rejected_property in (
        (["-p:GSharpTargetOS= Windows ", "-p:RuntimeIdentifiers=win-x64%3BWIN-ARM64"], None),
        (["-p:RuntimeIdentifier=win-arm64"], None),
        (["-p:GSharpTargetOS=macos"], "GSharpTargetOS"),
        (["-p:GSharpTargetOS=windows", "-p:TargetPlatformIdentifier=linux"], "TargetPlatformIdentifier"),
        (["-p:GSharpTargetOS=windows", "-p:RuntimeIdentifier=linux-x64"], "RuntimeIdentifier"),
        (["-p:GSharpTargetOS=windows", "-p:RuntimeIdentifier=win-x64",
          "-p:RuntimeIdentifiers=win-x64%3Blinux-x64"], "RuntimeIdentifiers"),
    ):
        rsp.write_text("/targetos:windows\n", encoding="utf-8")
        result = subprocess.run([*command, *options], cwd=directory, capture_output=True, text=True, timeout=60)
        output = result.stdout + result.stderr
        if rejected_property:
            assert result.returncode != 0 and "GSDK0001" in output and rejected_property in output, output
            assert not rsp.exists(), "invalid target must remove stale editor options"
        else:
            assert result.returncode == 0, output
