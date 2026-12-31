"""ADR-0242: verify CoreCLR reverse P/Invoke callback layouts."""

from pathlib import Path

from support import WINDOWS, build, invoke, native_library, project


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
