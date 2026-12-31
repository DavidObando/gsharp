"""ADR-0244: record C# Auto layout metadata and CoreCLR behavior."""

import os
from pathlib import Path
import subprocess

from support import build, execute, gsharp, native_library, project


NATIVE = """
#ifdef _WIN32
#define API __declspec(dllexport)
#else
#define API
#endif

typedef struct { int value; } Payload;
API int PassValue(Payload value) { return value.value; }
API int PassPointer(const void *value) { return value != 0; }
"""

MANAGED = """
using System;
using System.IO;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Auto)]
struct PlainAuto { public int Value; }

[StructLayout(LayoutKind.Auto, CharSet = CharSet.Unicode, Pack = 2)]
struct PackedAuto { public int Value; }

[StructLayout(LayoutKind.Auto, Size = 24)]
struct SizedAuto { public int Value; }

[StructLayout(LayoutKind.Auto)]
sealed class PlainAutoClass { public int Value; }

[StructLayout(LayoutKind.Auto, Pack = 2)]
sealed class PackedAutoClass { public int Value; }

[StructLayout(LayoutKind.Auto, Size = 24)]
sealed class SizedAutoClass { public int Value; }

[StructLayout(LayoutKind.Auto)]
unsafe struct FixedAuto {
    public fixed byte Bytes[4];
    public bool Flag;
}

internal static unsafe class Program {
#pragma warning disable CA1420 // Let the negative probe reach CoreCLR.
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern int PassValue(PlainAuto value);
#pragma warning restore CA1420
    [DllImport("fixture", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern int PassPointer(PlainAuto* value);

    private static void Require(bool condition, string label) {
        if (!condition) throw new InvalidOperationException(label);
    }

    private static void CheckLayout(MetadataReader reader, string name, int pack, int size, bool unicode = false) {
        foreach (var handle in reader.TypeDefinitions) {
            var type = reader.GetTypeDefinition(handle);
            if (reader.GetString(type.Name) != name) continue;
            Require((type.Attributes & TypeAttributes.LayoutMask) == TypeAttributes.AutoLayout, name + " layout flag");
            var encoding = unicode ? TypeAttributes.UnicodeClass : TypeAttributes.AnsiClass;
            Require((type.Attributes & TypeAttributes.StringFormatMask) == encoding, name + " charset");
            var layout = type.GetLayout();
            Require(layout.IsDefault == (pack == 0 && size == 0), name + " ClassLayout row");
            Require(layout.PackingSize == pack && layout.Size == size, name + " Pack/Size");
            Console.WriteLine($"{name}: Auto, Pack={layout.PackingSize}, Size={layout.Size}");
            return;
        }
        throw new InvalidOperationException(name + " not emitted");
    }

    private static int UnmanagedSize<T>() where T : unmanaged => sizeof(T);

    private static void ObserveAutoLayout(Type type, int? managedSize = null) {
        var layout = type.StructLayoutAttribute!;
        Require(layout.Value == LayoutKind.Auto, type.Name + " reflection layout");
        Console.WriteLine($"{type.Name} at runtime: Pack={layout.Pack}, Size={layout.Size}, managed size={managedSize}");
    }

    public static void Main(string[] args) {
        NativeLibrary.SetDllImportResolver(typeof(Program).Assembly, (_, _, _) => NativeLibrary.Load(args[0]));
        using var pe = new PEReader(File.OpenRead(args.Length > 1 ? args[1] : typeof(Program).Assembly.Location));
        var metadata = pe.GetMetadataReader();
        CheckLayout(metadata, nameof(PlainAuto), 0, 0);
        CheckLayout(metadata, nameof(PackedAuto), 2, 0, unicode: true);
        CheckLayout(metadata, nameof(SizedAuto), 0, 24);
        CheckLayout(metadata, nameof(PlainAutoClass), 0, 0);
        CheckLayout(metadata, nameof(PackedAutoClass), 2, 0);
        CheckLayout(metadata, nameof(SizedAutoClass), 0, 24);
        ObserveAutoLayout(typeof(PlainAuto), sizeof(PlainAuto));
        ObserveAutoLayout(typeof(PackedAuto), sizeof(PackedAuto));
        ObserveAutoLayout(typeof(SizedAuto), sizeof(SizedAuto));
        ObserveAutoLayout(typeof(PlainAutoClass));
        ObserveAutoLayout(typeof(PackedAutoClass));
        ObserveAutoLayout(typeof(SizedAutoClass));

        FixedAuto* buffer = stackalloc FixedAuto[2];
        buffer[0].Bytes[3] = 17;
        buffer[1].Flag = true;
        Require(buffer[0].Bytes[3] == 17 && buffer[1].Flag, "managed stackalloc with fixed buffer");
        Require((byte*)(buffer + 1) - (byte*)buffer == UnmanagedSize<FixedAuto>(), "Auto pointer stride");

        var heap = new PlainAutoClass();
        fixed (int* field = &heap.Value) *field = 73;
        Require(heap.Value == 73, "fixed Auto-layout field");

        var plain = new PlainAuto { Value = 41 };
        Require(PassPointer(&plain) == 1, "C# permits passing a pointer to Auto layout");
        try {
            PassValue(plain);
            throw new InvalidOperationException("CoreCLR accepted Auto layout by value");
        } catch (MarshalDirectiveException) { }
        Console.WriteLine("Managed Auto layout worked; the native pointer passed and the by-value call was rejected.");
    }
}
"""

NEGATIVE_PREFIX = """
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Auto)]
struct ManagedAuto { public string Value; }
[StructLayout(LayoutKind.Auto)]
struct UnmanagedAuto { public int Value; }
"""

DECLARATION_CASES = (
    ("fixed-buffer", "CS1663", "unsafe struct Invalid { public fixed UnmanagedAuto Values[4]; }"),
    ("field-offset", "CS0636", "[StructLayout(LayoutKind.Auto)] struct Invalid { [FieldOffset(0)] public int Value; }"),
)

BODY_CASES = (
    ("pointer", "CS8500", "ManagedAuto* pointer = null; Console.WriteLine((nint)pointer);"),
    ("stackalloc", "CS0208", "var pointer = stackalloc ManagedAuto[2]; Console.WriteLine((nint)pointer);"),
    ("unmanaged-constraint", "CS8377", "NeedsUnmanaged<ManagedAuto>();"),
)


def run(directory: Path) -> None:
    library = native_library(directory, NATIVE)
    oracle = project(directory / "positive", MANAGED, unsafe=True)
    execute(oracle, str(library))
    if "GSHARP_ABI_GSC" in os.environ:
        for mode in ("handles", "mlc"):
            result, output = gsharp(directory, f"Auto-{mode}", GSHARP, mode=mode)
            assert result.returncode == 0, result.stdout + result.stderr
            seen = subprocess.check_output(["dotnet", str(output)], cwd=directory, text=True).strip()
            assert seen == "True", seen
            execute(oracle, str(library), str(output))
    disabled = MANAGED.replace(
        "[StructLayout(LayoutKind.Auto)]\nstruct PlainAuto",
        "[assembly: DisableRuntimeMarshalling]\n\n[StructLayout(LayoutKind.Auto)]\nstruct PlainAuto",
        1,
    )
    execute(project(directory / "disabled", disabled, unsafe=True), str(library))
    for label, code, member in DECLARATION_CASES + BODY_CASES:
        if label in {case[0] for case in DECLARATION_CASES}:
            source = NEGATIVE_PREFIX + member + "\nstatic class Program { public static void Main() {} }\n"
        else:
            source = NEGATIVE_PREFIX + f"""
static unsafe class Program {{
    static void NeedsUnmanaged<T>() where T : unmanaged {{ }}
    public static void Main() {{ {member} }}
}}
"""
        result = build(project(directory / label, source, unsafe=True), check=False)
        diagnostic_output = result.stdout + result.stderr
        if result.returncode == 0 or f"error {code}" not in diagnostic_output:
            raise RuntimeError(f"{label}: expected C# error {code}:\n{diagnostic_output}")
        print(f"{label}: C# rejected the probe with {code}.")


GSHARP = """
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Auto)
struct PlainAuto { var Value int32 }
@StructLayout(LayoutKind.Auto, CharSet: CharSet.Unicode, Pack: 2)
struct PackedAuto {
    var Value int32
    var Flag bool
}
@StructLayout(LayoutKind.Auto, Size: 24)
struct SizedAuto { var Value int32 }
@StructLayout(LayoutKind.Auto)
class PlainAutoClass { var Value int32 }
@StructLayout(LayoutKind.Auto, Pack: 2)
class PackedAutoClass { var Value int32 }
@StructLayout(LayoutKind.Auto, Size: 24)
class SizedAutoClass { var Value int32 }

unsafe func Probe() bool {
    var p *PackedAuto = stackalloc [2]PackedAuto
    p[0] = PackedAuto{Value: 31, Flag: true}
    p[1] = PackedAuto{Value: 127}
    return p[0].Flag && p[0].Value == 31 && p[1].Value == 127 &&
        nint(p + 1) - nint(p) == Unsafe.SizeOf[PackedAuto]()
}
Console.WriteLine(Probe())
"""
