"""ADR-0243: compare CoreCLR aggregate marshalling with a native C ABI."""

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import shutil
import subprocess

from support import WINDOWS, build, execute, invoke, native_library, project


@dataclass(frozen=True)
class Field:
    managed: str
    native: str
    before: str
    after: str
    native_before: str
    native_after: str
    descriptor: str = ""
    string: bool = False


@dataclass(frozen=True)
class Case:
    name: str
    charset: str
    fields: tuple[Field, ...]
    returns: bool = False
    nested: bool = False


def cases():
    for descriptor in ("", "I1", "U1"):
        yield Case(
            "Bool" + (descriptor or "Default"), "None",
            (Field("bool", "int32_t" if not descriptor else "uint8_t", "true", "false",
                   "1", "0", descriptor),),
            returns=descriptor == "U1",
        )
    for charset in ("None", "Ansi", "Unicode", "Auto"):
        wide = charset == "Unicode" or charset == "Auto" and WINDOWS
        yield Case(
            "Char" + charset, charset,
            (Field("char", "uint16_t" if wide else "uint8_t", "'Z'", "'Q'", "'Z'", "'Q'"),),
        )
    for descriptor in ("I2", "U2"):
        yield Case(
            "Char" + descriptor, "None",
            (Field("char", "uint16_t", "'Ā'", "'ā'", "256", "257", descriptor),),
        )
    for charset in ("Ansi", "Unicode", "Auto"):
        wide = charset == "Unicode" or charset == "Auto" and WINDOWS
        yield Case(
            "Text" + charset, charset,
            (Field("string", "WideText" if wide else "NarrowText", '"Z"', '"Q"', "'Z'", "'Q'",
                   "ByValTStr, SizeConst = 5", True),),
            returns=True,
        )
    boolean = Field("bool", "uint8_t", "true", "false", "1", "0", "U1")
    character = Field("char", "uint16_t", "'Ā'", "'ā'", "256", "257", "U2")
    yield Case("Multiple", "Unicode", (boolean, character))
    yield Case("Nested", "Unicode", (boolean, character), nested=True)


def native_case(case, name, explicit):
    members = ["uint8_t Lead;"]
    if explicit:
        members.append("uint8_t PadStart[7];")
    for i, item in enumerate(case.fields):
        members.append(f"{item.native} Field{i};")
        if explicit:
            members.append(f"uint8_t Pad{i}[12 - sizeof({item.native})];")
    if case.nested:
        members = ["uint8_t Lead;", "MultipleSequential Payload;"]
    members.append("int32_t Tail;")
    offset = "offsetof(T, Payload) + offsetof(MultipleSequential, Field0)" if case.nested else "offsetof(T, Field0)"
    get = "value.Payload.Field" if case.nested else "value.Field"
    initial = ["value.Lead == 31", "value.Tail == 12345"]
    if case.nested:
        initial += ["value.Payload.Lead == 31", "value.Payload.Tail == 12345"]
    update = ["value.Lead = 32;", "value.Tail = 54321;"]
    if case.nested:
        update += ["value.Payload.Lead = 32;", "value.Payload.Tail = 54321;"]
    for i, item in enumerate(case.fields):
        field = f"{get}{i}"
        initial.append(f"{field}{'[0]' if item.string else ''} == {item.native_before}")
        if item.string:
            initial.append(f"{field}[1] == 0")
            update += [f"{field}[0] = {item.native_after};", f"{field}[1] = 0;"]
        else:
            update.append(f"{field} = {item.native_after};")
    returned = f"API {name} {name}_result(void) {{ {name} value = {{0}}; return {name}_replace(value); }}" if case.returns else ""
    return f"""
typedef struct {{ {' '.join(members)} }} {name};
API int {name}_layout(int size, int first, int tail) {{
    return size == (int)sizeof({name}) && first == (int)({offset.replace('offsetof(T,', f'offsetof({name},')})
        && tail == (int)offsetof({name}, Tail);
}}
API int {name}_check({name} value) {{ return {' && '.join(initial)}; }}
API int {name}_shares_storage(const {name} *value, const void *original) {{ return value == original; }}
static {name} {name}_replace({name} value) {{ {' '.join(update)} return value; }}
API int {name}_change({name} *value) {{
    int passed = {name}_check(*value);
    *value = {name}_replace(*value);
    return passed;
}}
API void {name}_output({name} *value) {{ {name} blank = {{0}}; *value = {name}_replace(blank); }}
{returned}
"""


def managed_layout(case, name, explicit):
    layout = "Explicit" if explicit else "Sequential"
    lead = "[FieldOffset(0)] " if explicit else ""
    fields = [f"{lead}public byte Lead;"]
    for i, item in enumerate(case.fields):
        offset = f"[FieldOffset({8 + 12 * i})] " if explicit else ""
        marshalling = f"[MarshalAs(UnmanagedType.{item.descriptor})] " if item.descriptor else ""
        fields.append(f"{offset}{marshalling}public {item.managed} Field{i};")
    if case.nested:
        fields = ["public byte Lead;", "public MultipleSequential Payload;"]
    tail = f"[FieldOffset({8 + 12 * len(case.fields)})] " if explicit else ""
    fields.append(f"{tail}public int Tail;")
    return (
        f"[StructLayout(LayoutKind.{layout}, CharSet = CharSet.{case.charset})]\n"
        f"public struct {name} {{ {' '.join(fields)} }}\n"
    )


def managed_case(case, name, explicit):
    declarations = [
        ("int", "layout", "int size, int first, int tail", "layout"),
        ("int", "check", f"{name} value", "check"),
        ("int", "shares_storage", f"in {name} value, nint original", "shares_storage"),
        ("int", "change", f"ref {name} value", "change"),
        ("int", "input", f"in {name} value", "change"),
        ("void", "output", f"out {name} value", "output"),
    ]
    if case.returns:
        declarations.append((name, "result", "", "result"))
    imports = "\n".join(
        f'[DllImport("fixture", EntryPoint = "{name}_{native}", ExactSpelling = true, '
        f'CallingConvention = CallingConvention.Cdecl)]\n'
        f'private static extern {result} {name}_{managed}({arguments});'
        for result, managed, arguments, native in declarations
    )
    first = (
        f'Marshal.OffsetOf<{name}>("Payload").ToInt32() + '
        'Marshal.OffsetOf<MultipleSequential>("Field0").ToInt32()'
        if case.nested else f'Marshal.OffsetOf<{name}>("Field0").ToInt32()'
    )
    if case.nested:
        initial = "Payload = new MultipleSequential { Lead = 31, Tail = 12345, Field0 = true, Field1 = 'Ā' }"
        changed = (
            "value.Payload.Lead == 32 && value.Payload.Tail == 54321 "
            "&& !value.Payload.Field0 && value.Payload.Field1 == 'ā'"
        )
    else:
        initial = ", ".join(f"Field{i} = {item.before}" for i, item in enumerate(case.fields))
        changed = " && ".join(f"value.Field{i} == {item.after}" for i, item in enumerate(case.fields))
    return f"""
{managed_layout(case, name, explicit)}
{imports}
private static bool {name}_changed({name} value) => value.Lead == 32 && value.Tail == 54321 && {changed};
private static unsafe void Verify{name}() {{
    var original = new {name} {{ Lead = 31, Tail = 12345, {initial} }};
    var value = original;
    Require({name}_layout(Marshal.SizeOf<{name}>(), {first}, Marshal.OffsetOf<{name}>("Tail").ToInt32()) == 1, "{name} layout");
    Require({name}_check(value) == 1, "{name} by value");
    bool sharesStorage = {name}_shares_storage(in value, (nint)Unsafe.AsPointer(ref value)) == 1;
    Require({name}_input(in value) == 1, "{name} in value");
    bool copiedBack = {name}_changed(value);
    Require(copiedBack || {name}_check(value) == 1, "{name} in: partially written");
    {f'Require(!copiedBack, "{name} in: U1 bool must not copy back");' if case.name == "BoolU1" else ''}
    Console.WriteLine($"{name}: size={{Marshal.SizeOf<{name}>()}}, in shares storage={{sharesStorage}}, in writes visible={{copiedBack}}");
    value = original;
    Require({name}_change(ref value) == 1 && {name}_changed(value), "{name} ref");
    {name}_output(out value);
    Require({name}_changed(value), "{name} out");
    {f'Require({name}_changed({name}_result()), "{name} return");' if case.returns else ''}
}}
"""


def gsharp_case(case, name, explicit, library, *, disabled=False, imported=False):
    layout = "Explicit" if explicit else "Sequential"

    def field(name, type_, offset, descriptor=""):
        prefix = f"@FieldOffset({offset}) " if explicit else ""
        if descriptor:
            prefix += f"@MarshalAs(UnmanagedType.{descriptor.replace(' =', ':')}) "
        return f"    {prefix}var {name} {type_}"

    fields = [field("Lead", "uint8", 0)]
    for i, item in enumerate(case.fields):
        desc = "Bool" if disabled and i == 0 else item.descriptor
        fields.append(field(f"Field{i}", item.managed, 8 + 12 * i, desc))
    if case.nested:
        fields = [field("Lead", "uint8", 0), field("Payload", "MultipleSequential", 0)]
    fields.append(field("Tail", "int32", 8 + 12 * len(case.fields)))
    declarations = [("int32", "check", f"value {name}", "check")]
    if not disabled:
        declarations += [
            ("int32", "layout", "size int32, first int32, tail int32", "layout"),
            ("int32", "change", f"ref value {name}", "change"),
            ("int32", "input", f"in value {name}", "change"),
            ("", "output", f"out value {name}", "output"),
        ]
    if case.returns:
        declarations.append((name, "result", "", "result"))
    imports = "\n".join(
        f'@DllImport({json.dumps(library.as_posix())}, EntryPoint: "{name}_{native}", '
        f'ExactSpelling: true, CallingConvention: CallingConvention.Cdecl)\n'
        f'func {name}_{managed}({arguments}) {result};'
        for result, managed, arguments, native in declarations
    )
    initial = ", ".join(f"Field{i}: {item.before}" for i, item in enumerate(case.fields))
    target = "value.Payload" if case.nested else "value"
    changed = " && ".join(f"{target}.Field{i} == {item.after}" for i, item in enumerate(case.fields))
    if case.nested:
        initial = f"Payload: MultipleSequential{{Lead: 31, Tail: 12345, {initial}}}"
        changed += " && value.Payload.Lead == 32 && value.Payload.Tail == 54321"
    first = (
        f'Marshal.OffsetOf[{name}]("Payload").ToInt32() + '
        'Marshal.OffsetOf[MultipleSequential]("Field0").ToInt32()'
        if case.nested else f'Marshal.OffsetOf[{name}]("Field0").ToInt32()'
    )
    extra = "" if disabled else f"""
    Require({name}_layout(Marshal.SizeOf[{name}](), {first}, Marshal.OffsetOf[{name}]("Tail").ToInt32()) == 1, "{name} layout")
    Require({name}_input(in value) == 1, "{name} in")
    let wrote = {name}_changed(value)
    Require(wrote || {name}_check(value) == 1, "{name} in: partially written")
    Console.WriteLine("{name}: in writes visible=" + wrote.ToString())
    value = original
    Require({name}_change(ref value) == 1 && {name}_changed(value), "{name} ref")
    {name}_output(out value)
    Require({name}_changed(value), "{name} out")
"""
    suffix = f'Require({name}_changed({name}_result()), "{name} return")' if case.returns else ""
    fields_text = "\n".join(fields)
    definition = "" if imported else f"""
@StructLayout(LayoutKind.{layout}, CharSet: CharSet.{case.charset})
struct {name} {{
{fields_text}
}}
"""
    return f"""
{definition}
{imports}
func {name}_changed(value {name}) bool -> value.Lead == 32 && value.Tail == 54321 && {changed}
func Verify{name}() {{
    let original = {name}{{Lead: 31, Tail: 12345, {initial}}}
    var value = original
    Require({name}_check(value) == 1, "{name} by value")
{extra}
    {suffix}
}}
"""


def run_gsharp(directory, gsc, rows, disabled=False, contract=None):
    filename = "Disabled" if disabled else "Enabled"
    if contract:
        filename += "Imported"
    source = directory / (filename + ".gs")
    output = directory / (filename + ".dll")
    header = """import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
"""
    if contract:
        header += "import AbiContracts\n"
    if disabled:
        header += "@assembly: DisableRuntimeMarshalling\n"
    header += """func Require(condition bool, label string) {
    if !condition { throw InvalidOperationException(label) }
}
"""
    source.write_text(
        header
        + "".join(gsharp_case(*row, disabled=disabled, imported=contract is not None) for row in rows)
        + "\n"
        + "\n".join(f"Verify{name}()" for _, name, _, _ in rows)
        + "\n",
        encoding="utf-8",
    )
    sdks = subprocess.check_output(["dotnet", "--list-sdks"], text=True).splitlines()
    sdk_root = Path(next(row for row in reversed(sdks) if row.startswith("11.")).split("[", 1)[1][:-1]).parent
    packs = sorted((sdk_root / "packs/Microsoft.NETCore.App.Ref").glob("11.*/ref/net11.0"))
    refs = ["/r:" + str(path) for path in sorted(packs[-1].glob("*.dll"))]
    assert refs, "required .NET 11 reference pack"
    if contract:
        refs.append(f"/r:{contract}")
    for mode in ("handles", "mlc"):
        compilation = subprocess.run(
            ["dotnet", str(gsc), "/target:exe", "/targetframework:net11.0",
             f"/out:{output}", *refs, str(source)],
            cwd=directory, capture_output=True, text=True, timeout=120,
            env=dict(os.environ, GSHARP_METADATA_MODEL=mode),
        )
        diagnostics = compilation.stdout + compilation.stderr
        if compilation.returncode:
            raise RuntimeError(f"G# compilation failed ({mode}):\n{diagnostics}")
        if disabled:
            assert diagnostics.count("warning GS0710:") == 2, diagnostics
        result = subprocess.run(["dotnet", str(output)], cwd=directory, capture_output=True,
                                text=True, timeout=45)
        if result.returncode:
            raise RuntimeError(f"G# native probe failed ({mode}):\n{result.stdout}{result.stderr}")
        origin = "imported" if contract else "source"
        print(f"G# ({mode}): {len(rows)} {origin} aggregate layouts round-tripped.")
        yield dict(line.split(": in writes visible=") for line in result.stdout.splitlines()
                   if ": in writes visible=" in line)


NATIVE_HEADER = """\
#include <stddef.h>
#include <stdint.h>
#ifdef _WIN32
#define API __declspec(dllexport)
#else
#define API
#endif
typedef uint8_t NarrowText[5];
typedef uint16_t WideText[5];
"""

MANAGED_HEADER = """\
using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
internal static class Program {
    internal static void Require(bool condition, string label) {
        if (!condition) throw new InvalidOperationException(label);
    }
"""


def run(directory: Path) -> None:
    matrix = [
        (case, f"{case.name}{'Explicit' if explicit else 'Sequential'}", explicit)
        for case in cases() for explicit in ((False,) if case.nested else (False, True))
    ]
    disabled = Case(
        "Disabled", "Ansi",
        (
            Field("bool", "uint8_t", "true", "false", "1", "0"),
            Field("char", "uint16_t", "'Ā'", "'ā'", "256", "257"),
        ),
        returns=True,
    )
    library = native_library(
        directory,
        NATIVE_HEADER + "".join(native_case(*row) for row in matrix)
        + native_case(disabled, "Disabled", False),
    )
    calls = "\n".join(f"Verify{name}();" for _, name, _ in matrix)
    managed = MANAGED_HEADER + "".join(managed_case(*row) for row in matrix) + f"""
    [StructLayout(LayoutKind.Sequential)]
    private struct InvalidInt {{ [MarshalAs(UnmanagedType.U1)] public int Value; }}
    public static void Main(string[] args) {{
        NativeLibrary.SetDllImportResolver(typeof(Program).Assembly, (_, _, _) => NativeLibrary.Load(args[0]));
        {calls}
        try {{
            Marshal.SizeOf<InvalidInt>();
            throw new InvalidOperationException("int field with U1 was accepted");
        }} catch (ArgumentException) {{ }}
        Console.WriteLine("{len(matrix)} formatted aggregates round-tripped; int with U1 was rejected.");
    }}
}}
"""
    enabled_project = project(directory / "enabled", managed, unsafe=True)
    build(enabled_project)
    enabled_result = invoke(enabled_project, str(library))
    print(enabled_result.stdout, end="")
    assert enabled_result.returncode == 0, enabled_result.stderr
    execute(project(directory / "disabled", DISABLED, unsafe=True), str(library))
    gsc = os.environ.get("GSHARP_ABI_GSC")
    if gsc:
        expected = {
            line.split(":", 1)[0]: line.rsplit("in writes visible=", 1)[1]
            for line in enabled_result.stdout.splitlines() if "in writes visible=" in line
        }
        disabled_layout = replace(disabled, fields=(replace(disabled.fields[0], descriptor="Bool"), disabled.fields[1]))
        contract_project = project(
            directory / "contract",
            "using System.Runtime.InteropServices;\nnamespace AbiContracts;\n"
            + "".join(managed_layout(*row) for row in matrix)
            + managed_layout(disabled_layout, "Disabled", False),
            library=True,
        )
        build(contract_project)
        contract = directory / "Probe.dll"
        shutil.copy2(contract_project.parent / "bin/Release/net11.0/Probe.dll", contract)
        for origin in (None, contract):
            for actual in run_gsharp(directory, Path(gsc).resolve(), [(*row, library) for row in matrix], contract=origin):
                assert actual == expected, (actual, expected)
            for _ in run_gsharp(directory, Path(gsc).resolve(), [(disabled, "Disabled", False, library)],
                                disabled=True, contract=origin):
                pass


DISABLED = """
using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
[assembly: DisableRuntimeMarshalling]

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
struct Disabled {
    public byte Lead;
    [MarshalAs(UnmanagedType.Bool)] public bool Field0;
    public char Field1;
    public int Tail;
}

internal static class Program {
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern int Disabled_layout(int size, int first, int tail);
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern int Disabled_check(Disabled value);
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern Disabled Disabled_result();
#pragma warning disable CA1420 // The negative control must reach CoreCLR.
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern int Disabled_change(ref Disabled value);
#pragma warning restore CA1420

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void TryByRef(Disabled value) => Disabled_change(ref value);

    public static unsafe void Main(string[] args) {
        NativeLibrary.SetDllImportResolver(typeof(Program).Assembly, (_, _, _) => NativeLibrary.Load(args[0]));
        var value = new Disabled { Lead = 31, Field0 = true, Field1 = 'Ā', Tail = 12345 };
        int first = (int)((byte*)&value.Field0 - (byte*)&value);
        int tail = (int)((byte*)&value.Tail - (byte*)&value);
        if (Disabled_layout(sizeof(Disabled), first, tail) != 1 || Disabled_check(value) != 1)
            throw new InvalidOperationException("disabled marshalling did not use the managed field ABI");
        var result = Disabled_result();
        if (result.Lead != 32 || result.Field0 || result.Field1 != 'ā' || result.Tail != 54321)
            throw new InvalidOperationException("disabled marshalling returned the wrong field values");
        try {
            TryByRef(value);
            throw new InvalidOperationException("disabled marshalling accepted a by-reference parameter");
        } catch (MarshalDirectiveException) { }
        Console.WriteLine("Disabled marshalling ignored the BOOL descriptor and ANSI charset, and rejected ref.");
    }
}
"""
