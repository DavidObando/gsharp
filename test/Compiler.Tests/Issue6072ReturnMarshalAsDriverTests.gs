package GSharp.Compiler.Tests

import GSharp.Tests
import System
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Text
import System.Text.RegularExpressions
import Xunit

class Issue6072ReturnMarshalAsDriverTests {
    @Theory
    @InlineData("R4")
    @InlineData("R8")
    @InlineData("Currency")
    @InlineData("Error")
    @InlineData("FunctionPtr")
    @InlineData("AsAny")
    @InlineData("Interface")
    @InlineData("IUnknown")
    @InlineData("IDispatch")
    @InlineData("IInspectable")
    @InlineData("HString")
    @InlineData("LPStruct")
    func StringNonStringNative_ReportsLocatedDiagnostic(form string) {
        for position in[]string{"field", "parameter", "return"} {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let annotation = "@" +
                (
                    if position == "return" {
                        "return:"
                    } else {
                        ""
                    }
                ) +
                "MarshalAs(UnmanagedType." +
                form +
                ")"
            let body = if position == "field" {
                "public struct Payload { " + annotation + " public var Value string }"
            } else if position == "parameter" {
                "public func Probe(" + annotation + " value string) {}"
            } else {
                annotation + " public func Probe() string -> \"hello\""
            }
            let (code, output) = fixture.TryCompile(
                "import System.Runtime.InteropServices\n" + body,
                "stringCompatibility6597",
                false
            )
            Assert.NotEqual(0, code)
            let column = body.IndexOf(annotation, StringComparison.Ordinal) + 1
            let diagnostics = Regex
                .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
                .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
                .ToArray()
            Assert.Equal(
                []string{"GS0358@2," + column.ToString() + ",2," + (column + annotation.Length).ToString()},
                diagnostics
            )
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "stringCompatibility6597.dll")))
        }
    }

    @Fact
    func RoslynStringR8_CompilesButClrRejectsTheNativeCall() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = if OperatingSystem.IsWindows() {
            "kernel32.dll"
        } else {
            "libc"
        }
        let entry = if OperatingSystem.IsWindows() {
            "GetCurrentProcessId"
        } else {
            "getpid"
        }
        let dll = fixture.CompileCSharp(
            "using System.Runtime.InteropServices; public class NativeControl { [DllImport(\"" +
                library +
                "\", EntryPoint=\"" +
                entry +
                "\")] public static extern int Probe([MarshalAs(UnmanagedType.R8)] string value); }",
            "stringR8Clr6597"
        )
        let method = EmittedFixture.Load(dll).GetType("NativeControl")!!.GetMethod("Probe")!!
        let exception = Assert.Throws[TargetInvocationException](() -> method.Invoke(nil, []object? {"hello"}))
        Assert.IsType[MarshalDirectiveException](exception.InnerException)
    }

    @Theory
    @InlineData("[]int32", "LPArray")
    @InlineData("[4]int32", "LPArray")
    @InlineData("[,]int32", "LPArray")
    @InlineData("[]int32", "SafeArray")
    @InlineData("[4]int32", "SafeArray")
    @InlineData("[,]int32", "SafeArray")
    func ArrayParameterDescriptors_MatchRoslynAndNativeCall(type string, form string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = if OperatingSystem.IsWindows() {
            "msvcrt"
        } else {
            "libc"
        }
        let csharpType = if type == "[,]int32" {
            "int[,]"
        } else {
            "int[]"
        }
        let operands = if form == "LPArray" {
            ", SizeConst=4, ArraySubType=UnmanagedType.I4"
        } else {
            ", SafeArraySubType=VarEnum.VT_I4"
        }
        let gsOperands = operands.Replace("=", ": ")
        let native = fixture.CompileCSharp(
            "using System; using System.Runtime.InteropServices; public class NativeControl { [DllImport(\"" +
                library +
                "\", EntryPoint=\"memcmp\")] public static extern int Probe([MarshalAs(UnmanagedType." +
                form +
                operands +
                ")] " +
                csharpType +
                " left, [MarshalAs(UnmanagedType." +
                form +
                operands +
                ")] " +
                csharpType +
                " right, UIntPtr count); }",
            "arrayParameter6597cs"
        )
        let emitted = fixture.Compile(
            "import System.Runtime.InteropServices\n@DllImport(\"" +
                library +
                "\", EntryPoint: \"memcmp\") public func Probe(@MarshalAs(UnmanagedType." +
                form +
                gsOperands +
                ") left " +
                type +
                ", @MarshalAs(UnmanagedType." +
                form +
                gsOperands +
                ") right " +
                type +
                ", count nuint) int32;",
            "arrayParameter6597gs",
            false
        )
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeMethod = nativeMd
            .MethodDefinitions
            .Select(nativeMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> nativeMd.GetString(m.Name) == "Probe")
        let emittedMethod = emittedMd
            .MethodDefinitions
            .Select(emittedMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> emittedMd.GetString(m.Name) == "Probe")
        let nativeRows = nativeMethod.GetParameters().Select(nativeMd.GetParameter).ToArray()
        let emittedRows = emittedMethod.GetParameters().Select(emittedMd.GetParameter).ToArray()
        Assert.Equal(3, nativeRows.Length)
        Assert.Equal(3, emittedRows.Length)
        for var i = 0; i < 2; i++ {
            AssertMarshal(emittedMd, emittedRows[i], nativeMd.GetBlobBytes(nativeRows[i].GetMarshallingDescriptor()))
        }
        if form == "LPArray" {
            let values = Array.CreateInstance(
                typeof(int32),
                if type == "[,]int32" {
                    []int32{2, 2}
                } else {
                    []int32{4}
                }
            )
            for path in[]string{native, emitted} {
                let method = EmittedFixture
                    .Load(path)
                    .GetTypes()
                    .SelectMany((t Type) -> t.GetMethods())
                    .Single((m MethodInfo) -> m.Name == "Probe")
                Assert.Equal(0, method.Invoke(nil, []object? {values, values, UIntPtr(uint32(16))}))
            }
        }
    }

    @Theory
    @InlineData("[]int32")
    @InlineData("[4]int32")
    @InlineData("[,]int32")
    func ByValArrayField_RoundTripsLikeRoslyn(type string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let csharpType = if type == "[,]int32" {
            "int[,]"
        } else {
            "int[]"
        }
        let native = fixture.CompileCSharp(
            "using System.Runtime.InteropServices; public struct Payload { [MarshalAs(UnmanagedType.ByValArray, SizeConst=4, ArraySubType=UnmanagedType.I4)] public " +
                csharpType +
                " Data; }",
            "inlineArray6597cs"
        )
        let emitted = fixture.Compile(
            "import System.Runtime.InteropServices\npublic struct Payload { @MarshalAs(UnmanagedType.ByValArray, SizeConst: 4, ArraySubType: UnmanagedType.I4) public var Data " +
                type +
                " }",
            "inlineArray6597gs",
            false
        )
        IlVerifier.Verify(emitted)
        for path in[]string{native, emitted} {
            let payload = EmittedFixture.Load(path).GetTypes().Single((t Type) -> t.Name == "Payload")
            Assert.Equal(16, Marshal.SizeOf(payload))
            let value = Activator.CreateInstance(payload)!!
            let values = Array.CreateInstance(
                typeof(int32),
                if type == "[,]int32" {
                    []int32{2, 2}
                } else {
                    []int32{4}
                }
            )
            for var i = 0; i < 4; i++ {
                if type == "[,]int32" {
                    values.SetValue(i + 1, i / 2, i % 2)
                } else {
                    values.SetValue(i + 1, i)
                }
            }
            payload.GetField("Data")!!.SetValue(value, values)
            let buffer = Marshal.AllocHGlobal(16)
            try {
                Marshal.StructureToPtr(value, buffer, false)
                let actual = []int32{0, 0, 0, 0}
                Marshal.Copy(buffer, actual, 0, 4)
                Assert.Equal([]int32{1, 2, 3, 4}, actual)
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        }
    }

    @Fact
    func FixedBufferMarshalAs_IsRejectedRatherThanDropped() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        using let control = CSharpFixture(
            "using System.Runtime.InteropServices; public unsafe struct Payload { [MarshalAs(UnmanagedType.ByValArray, SizeConst=4)] public fixed int Data[4]; }",
            allowUnsafe: true
        )
        let nativeType = EmittedFixture.Load(control.AssemblyPath).GetType("Payload")!!
        Assert.Equal(
            UnmanagedType.ByValArray,
            nativeType.GetField("Data")!!.GetCustomAttribute[MarshalAsAttribute]().Value
        )
        Assert.Throws[ArgumentException](() -> Marshal.SizeOf(nativeType))
        let annotation = "@MarshalAs(UnmanagedType.ByValArray, SizeConst: 4)"
        let body = "public unsafe struct Payload { " + annotation + " public fixed Data [4]int32 }"
        let (code, output) = fixture.TryCompile(
            "import System.Runtime.InteropServices\n" + body,
            "fixedMarshal6597",
            false
        )
        Assert.NotEqual(0, code)
        let column = body.IndexOf(annotation, StringComparison.Ordinal) + 1
        let diagnostics = Regex
            .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
            .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
            .ToArray()
        Assert.Equal(
            []string{"GS0358@2," + column.ToString() + ",2," + (column + annotation.Length).ToString()},
            diagnostics
        )
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "fixedMarshal6597.dll")))
        let valid = fixture.Compile(
            "public unsafe struct Payload { public fixed Data [4]int32 }",
            "fixedPlain6597",
            false
        )
        Assert.Equal(16, Marshal.SizeOf(EmittedFixture.Load(valid).GetTypes().Single((t Type) -> t.Name == "Payload")))
    }

    @Theory
    @InlineData(false, false, false, "value")
    @InlineData(true, false, false, "value")
    @InlineData(false, true, false, "value")
    @InlineData(true, true, false, "value")
    @InlineData(false, false, true, "value")
    @InlineData(true, false, true, "value")
    @InlineData(false, true, true, "value")
    @InlineData(true, true, true, "value")
    @InlineData(false, false, false, "ref")
    @InlineData(true, false, false, "ref")
    @InlineData(false, false, false, "return")
    @InlineData(true, false, false, "return")
    @InlineData(false, false, false, "backing")
    @InlineData(true, false, false, "backing")
    @InlineData(false, false, false, "library")
    @InlineData(true, false, false, "library")
    @InlineData(false, false, false, "plain")
    @InlineData(true, false, false, "plain")
    func AggregatePInvoke_ValidatesCompletedDeclarations(importFirst bool, nested bool, split bool, kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let preamble = "import System.Runtime.InteropServices\n"
        let annotation = if kind == "library" {
            "@LibraryImport(\"native\")"
        } else {
            "@DllImport(\"native\")"
        }
        let signature = if kind == "return" {
            "func Probe() Payload;"
        } else if kind == "ref" {
            "func Probe(ref value Payload) int32;"
        } else {
            "func Probe(value Payload) int32;"
        }
        let imports = "class Imports {\nshared {\n" + annotation + "\n" + signature + "\n}\n}\n"
        let storage = if kind == "backing" {
            "@field:MarshalAs(UnmanagedType.U1) prop Value int32 { get; set; }\n"
        } else {
            (
                if kind == "plain" {
                    ""
                } else {
                    "@MarshalAs(UnmanagedType.U1) "
                }
            ) +
                "var Value int32\n"
        }
        let payload = if nested {
            "struct Payload {\nvar Value Inner\n}\nstruct Inner {\n" + storage + "}\n"
        } else {
            "struct Payload {\n" + storage + "}\n"
        }
        let first = if importFirst {
            imports
        } else {
            payload
        }
        let second = if importFirst {
            payload
        } else {
            imports
        }
        let source = preamble +
            first +
            (
                if split {
                    ""
                } else {
                    second
                }
            )
        let otherSource = preamble + second
        let otherPath = Path.Combine(fixture.Directory, "other.gs")
        if split {
            File.WriteAllText(otherPath, otherSource)
        }
        let (code, output) = if split {
            fixture.TryCompile(source, "deferredInterop6597", false, otherPath)
        } else {
            fixture.TryCompile(source, "deferredInterop6597", false)
        }
        let emitted = Path.Combine(fixture.Directory, "deferredInterop6597.dll")
        if kind == "plain" {
            Assert.True(code == 0, output)
            IlVerifier.Verify(emitted)
            using let stream = File.OpenRead(emitted)
            using let pe = PEReader(stream)
            let md = pe.GetMetadataReader()
            let method = md
                .MethodDefinitions
                .Select(md.GetMethodDefinition)
                .Single((m MethodDefinition) -> md.GetString(m.Name) == "Probe")
            Assert.False(method.GetImport().Module.IsNil)
            return
        }
        Assert.NotEqual(0, code)
        let diagnosticSource = if split && !importFirst {
            otherSource
        } else {
            source
        }
        let typePosition = diagnosticSource.IndexOf(
            "Payload",
            diagnosticSource.IndexOf("class Imports", StringComparison.Ordinal),
            StringComparison.Ordinal
        )
        let prefix = diagnosticSource.Substring(0, typePosition)
        let line = prefix.Count((c char) -> c == '\n') + 1
        let column = typePosition - prefix.LastIndexOf('\n')
        let diagnostics = Regex
            .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
            .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
            .ToArray()
        Assert.Equal(
            []string{
                "GS0349@" +
                    line.ToString() +
                    "," +
                    column.ToString() +
                    "," +
                    line.ToString() +
                    "," +
                    (column + "Payload".Length).ToString()
            },
            diagnostics
        )
        Assert.False(File.Exists(emitted))
    }

    @Fact
    func FieldMarshalAndCharSet_MatchRoslyn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(`using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 2, Size = 16)]
public struct Payload {
    [MarshalAs(UnmanagedType.U1)] public int Value;
}`, "marshal6597cs")
        let emitted = fixture.Compile(`import System.Runtime.InteropServices
@StructLayout(LayoutKind.Sequential, CharSet: CharSet.Unicode, Pack: 2, Size: 16)
public struct Payload {
    @MarshalAs(UnmanagedType.U1)
    public var Value int32
}`, "marshal6597gs", false)
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeType = nativeMd
            .TypeDefinitions
            .Select(nativeMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> nativeMd.GetString(t.Name) == "Payload")
        let emittedType = emittedMd
            .TypeDefinitions
            .Select(emittedMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> emittedMd.GetString(t.Name) == "Payload")
        Assert.Equal(
            nativeType.Attributes & TypeAttributes.StringFormatMask,
            emittedType.Attributes & TypeAttributes.StringFormatMask
        )
        Assert.Equal(nativeType.GetLayout().PackingSize, emittedType.GetLayout().PackingSize)
        Assert.Equal(nativeType.GetLayout().Size, emittedType.GetLayout().Size)
        let nativeField = nativeMd.GetFieldDefinition(nativeType.GetFields().Single())
        let emittedField = emittedMd.GetFieldDefinition(emittedType.GetFields().Single())
        AssertNoMarshalAttribute(emittedMd, emittedField.GetCustomAttributes())
        Assert.Equal(
            nativeField.Attributes & FieldAttributes.HasFieldMarshal,
            emittedField.Attributes & FieldAttributes.HasFieldMarshal
        )
        Assert.Equal(
            nativeMd.GetBlobBytes(nativeField.GetMarshallingDescriptor()),
            emittedMd.GetBlobBytes(emittedField.GetMarshallingDescriptor())
        )
        let reflected = EmittedFixture.Load(emitted).GetTypes().Single((t Type) -> t.Name == "Payload")
        Assert.Equal(CharSet.Unicode, reflected.StructLayoutAttribute!!.CharSet)
        Assert.Equal(UnmanagedType.U1, reflected.GetField("Value")!!.GetCustomAttribute[MarshalAsAttribute]().Value)
        let nativeReflected = EmittedFixture.Load(native).GetType("Payload")!!
        Assert.Throws[ArgumentException](() -> Marshal.SizeOf(nativeReflected))
        Assert.Throws[ArgumentException](() -> Marshal.SizeOf(reflected))
    }

    @Theory
    @InlineData("R8")
    @InlineData("LPWStr")
    @InlineData("LPArray")
    func GenericDefinitionFieldMarshal_MatchesRoslyn(form string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(`using System.Runtime.InteropServices;
public struct Box<T> { [MarshalAs(UnmanagedType.` + form + `)] public T Value; }`, "generic6597cs")
        let emitted = fixture.Compile(`import System.Runtime.InteropServices
public struct Box[T] { @MarshalAs(UnmanagedType.` + form + `) public var Value T }
public func Echo(value Box[int32]) Box[int32] -> value`, "generic6597gs", false)
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeField = nativeMd
            .FieldDefinitions
            .Select(nativeMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> nativeMd.GetString(f.Name) == "Value")
        let emittedField = emittedMd
            .FieldDefinitions
            .Select(emittedMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> emittedMd.GetString(f.Name) == "Value")
        Assert.True((emittedField.Attributes & FieldAttributes.HasFieldMarshal) != 0)
        Assert.Equal(
            nativeField.Attributes & FieldAttributes.HasFieldMarshal,
            emittedField.Attributes & FieldAttributes.HasFieldMarshal
        )
        Assert.Equal(
            nativeMd.GetBlobBytes(nativeField.GetMarshallingDescriptor()),
            emittedMd.GetBlobBytes(emittedField.GetMarshallingDescriptor())
        )
        AssertNoMarshalAttribute(emittedMd, emittedField.GetCustomAttributes())
    }

    @Fact
    func BodyConstantMarshalAs_IsEmitted() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let emitted = fixture.Compile(`import System.Runtime.InteropServices
public struct Payload {
    @MarshalAs(UnmanagedType.U1) public const Value int32 = 1
}`, "constant6597", false)
        using let stream = File.OpenRead(emitted)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let payload = md
            .TypeDefinitions
            .Select(md.GetTypeDefinition)
            .Single((t TypeDefinition) -> md.GetString(t.Name) == "Payload")
        let field = md.GetFieldDefinition(
            payload
                .GetFields()
                .Single((h FieldDefinitionHandle) -> md.GetString(md.GetFieldDefinition(h).Name) == "Value")
        )
        Assert.True((field.Attributes & FieldAttributes.HasFieldMarshal) != 0)
        Assert.Equal([]uint8{uint8(UnmanagedType.U1)}, md.GetBlobBytes(field.GetMarshallingDescriptor()))
        AssertNoMarshalAttribute(md, field.GetCustomAttributes())
    }

    @Theory
    @InlineData("let f = func (@MarshalAs(UnmanagedType.U1) value int32) int32 { return value }\nreturn f(1)")
    @InlineData("let f = (@MarshalAs(UnmanagedType.U1) value int32) -> value\nreturn f(1)")
    @InlineData(
        "let seed = 1\nlet f = func (@MarshalAs(UnmanagedType.U1) value int32) int32 { return value + seed }\nreturn f(0)"
    )
    func NestedCallableMarshalAs_ReachesGeneratedParameter(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let emitted = fixture.Compile(
            "import System.Runtime.InteropServices\npublic func Probe() int32 {\n" + body + "\n}",
            "nestedMarshal6597",
            false
        )
        IlVerifier.Verify(emitted)
        using let stream = File.OpenRead(emitted)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let rows = md
            .MethodDefinitions
            .SelectMany((h MethodDefinitionHandle) -> md.GetMethodDefinition(h).GetParameters())
            .Select(md.GetParameter)
            .Where((p Parameter) -> md.GetString(p.Name) == "value")
            .ToArray()
        Assert.NotEmpty(rows)
        for row in rows {
            AssertMarshal(md, row, []uint8{uint8(UnmanagedType.U1)})
        }
        let reflected = EmittedFixture
            .Load(emitted)
            .GetTypes()
            .SelectMany((t Type) -> t.GetMethods(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic))
            .Single((m MethodInfo) -> m.Name == "Probe")
        Assert.Equal(1, reflected.Invoke(nil, nil))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func AutoPropertyFieldMarshal_IsEmitted(sharedProperty bool, generic bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let property = "@field:MarshalAs(UnmanagedType.U1) public prop Value int32 { get; set; }"
        let source = "import System.Runtime.InteropServices\npublic struct Payload" +
            (
                if generic {
                    "[T]"
                } else {
                    ""
                }
            ) +
            " {\n" +
            (
                if sharedProperty {
                    "shared {\n" + property + "\n}"
                } else {
                    property
                }
            ) +
            "\n}"
        let emitted = fixture.Compile(source, "propertyMarshal6597", false)
        IlVerifier.Verify(emitted)
        using let stream = File.OpenRead(emitted)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let field = md
            .FieldDefinitions
            .Select(md.GetFieldDefinition)
            .Single((f FieldDefinition) -> md.GetString(f.Name).Contains("Value"))
        Assert.True((field.Attributes & FieldAttributes.HasFieldMarshal) != 0)
        Assert.Equal([]uint8{uint8(UnmanagedType.U1)}, md.GetBlobBytes(field.GetMarshallingDescriptor()))
        AssertNoMarshalAttribute(md, field.GetCustomAttributes())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func EventBackingFieldMarshal_IsEmitted(sharedEvent bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let eventDeclaration = "@field:MarshalAs(UnmanagedType.FunctionPtr) public event Changed Action?"
        let source = "import System\nimport System.Runtime.InteropServices\npublic class Payload {\n" +
            (
                if sharedEvent {
                    "shared {\n" + eventDeclaration + "\n}"
                } else {
                    eventDeclaration
                }
            ) +
            "\n}"
        let emitted = fixture.Compile(source, "eventMarshal6597", false)
        IlVerifier.Verify(emitted)
        using let stream = File.OpenRead(emitted)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let field = md
            .FieldDefinitions
            .Select(md.GetFieldDefinition)
            .Single((f FieldDefinition) -> md.GetString(f.Name).Contains("Changed"))
        Assert.True((field.Attributes & FieldAttributes.HasFieldMarshal) != 0)
        Assert.Equal([]uint8{uint8(UnmanagedType.FunctionPtr)}, md.GetBlobBytes(field.GetMarshallingDescriptor()))
        AssertNoMarshalAttribute(md, field.GetCustomAttributes())
    }

    @Theory
    @InlineData("struct Payload {", "}")
    @InlineData("struct Payload { shared {", "} }")
    @InlineData("class Payload { shared {", "} }")
    @InlineData("interface Payload { shared {", "} }")
    func InferredConstantMarshalAs_ReportsLocatedDiagnostic(prefix string, suffix string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let annotation = "@MarshalAs(UnmanagedType.LPWStr)"
        let (code, output) = fixture.TryCompile(
            "import System.Runtime.InteropServices\n" + prefix + "\n" + annotation + " const Value = 1 + 1\n" + suffix,
            "inferredConstant6597",
            false
        )
        Assert.NotEqual(0, code)
        let diagnostics = Regex
            .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
            .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
            .ToArray()
        Assert.Equal([]string{"GS0358@3,1,3," + (annotation.Length + 1).ToString()}, diagnostics)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "inferredConstant6597.dll")))
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(true, true, false)
    @InlineData(false, false, true)
    @InlineData(true, false, true)
    @InlineData(false, true, true)
    @InlineData(true, true, true)
    func InheritedFieldMarshal_PInvokeChecksBaseLayout(decorated bool, generic bool, imported bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = fixture.CompileCSharp(
            "using System.Runtime.InteropServices; namespace Contracts { " +
                "[StructLayout(LayoutKind.Sequential)] public class Base" +
                (
                    if generic {
                        "<T>"
                    } else {
                        ""
                    }
                ) +
                " { " +
                (
                    if decorated {
                        "[MarshalAs(UnmanagedType.U1)] "
                    } else {
                        ""
                    }
                ) +
                "public " +
                (
                    if generic {
                        "T"
                    } else {
                        "int"
                    }
                ) +
                " Value; } }",
            "base6597cs"
        )
        let source = "import System.Runtime.InteropServices\n" +
            (
                if imported {
                    ""
                } else {
                    "@StructLayout(LayoutKind.Sequential) open class Base" +
                        (
                            if generic {
                                "[T]"
                            } else {
                                ""
                            }
                        ) +
                        " {\n" +
                        (
                            if decorated {
                                "@MarshalAs(UnmanagedType.U1) "
                            } else {
                                ""
                            }
                        ) +
                        "public var Value " +
                        (
                            if generic {
                                "T"
                            } else {
                                "int32"
                            }
                        ) +
                        "\n}\n"
                }
            ) +
            "@StructLayout(LayoutKind.Sequential) class Derived : " +
            (
                if imported {
                    "Contracts."
                } else {
                    ""
                }
            ) +
            "Base" +
            (
                if generic {
                    "[int32]"
                } else {
                    ""
                }
            ) +
            " {}\n" +
            "@DllImport(\"native\") func Probe(value Derived) int32;"
        let (code, output) = fixture.TryCompile(source, "inheritedMarshal6597", false, "/r:" + reference)
        if decorated {
            Assert.NotEqual(0, code)
            Assert.Contains("error GS0349:", output)
            Assert.Equal(1, Regex.Matches(output, "error GS[0-9]+:").Count)
        } else {
            Assert.True(code == 0, output)
        }
    }

    @Theory
    @InlineData(false, "int32", false, false)
    @InlineData(true, "int32", false, false)
    @InlineData(true, "float64", true, false)
    @InlineData(false, "int32", false, true)
    @InlineData(true, "int32", false, true)
    @InlineData(true, "float64", true, true)
    func AutoPropertyFieldMarshal_InteropChecksBackingField(callback bool, type string, accepted bool, inside bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let signature = if callback {
            "@UnmanagedCallersOnly func Probe(value Payload) int32 { return 7 }"
        } else {
            "@DllImport(\"native\") func Probe(value Payload) int32;"
        }
        let source = "import System.Runtime.InteropServices\nstruct Payload {\n" +
            "@field:MarshalAs(UnmanagedType.R8) prop Value " +
            type +
            " { get; set; }\n" +
            (
                if inside {
                    "shared {\n" + signature + "\n}\n}"
                } else {
                    "}\n" + signature
                }
            )
        let (code, output) = fixture.TryCompile(source, "propertyInterop6597", false)
        if accepted {
            Assert.True(code == 0, output)
        } else {
            Assert.NotEqual(0, code)
            Assert.Contains(
                if callback {
                    "error GS0648:"
                } else {
                    "error GS0349:"
                },
                output
            )
            Assert.Equal(1, Regex.Matches(output, "error GS[0-9]+:").Count)
        }
    }

    @Theory
    @InlineData("class Payload {", "prop Value int32 { get { return 1 } }")
    @InlineData("interface Payload {", "prop Value int32 { get; }")
    @InlineData("interface Payload {", "event Changed System.Action?")
    func FieldMarshalWithoutBackingStorage_ReportsLocatedDiagnostic(prefix string, declaration string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "import System.Runtime.InteropServices\n" +
                prefix +
                "\n@field:MarshalAs(UnmanagedType.U1) " +
                declaration +
                "\n}",
            "missingStorage6597",
            false
        )
        Assert.NotEqual(0, code)
        let diagnostics = Regex
            .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
            .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
            .ToArray()
        Assert.Equal([]string{"GS0201@3,2,3,7"}, diagnostics)
    }

    @Theory
    @InlineData("int[]", "[]?int32", "LPArray", "LPArray")
    @InlineData("string", "string?", "LPWStr", "LPWStr")
    @InlineData("System.DayOfWeek", "System.DayOfWeek", "I4", "I4")
    @InlineData("int[]", "[]int32", "LPArray", "LPArray")
    @InlineData("int[]", "[]int32", "LPArray, SizeConst = 3", "LPArray, SizeConst: 3")
    @InlineData("int[]", "[]int32", "LPArray, SizeParamIndex = 1", "LPArray, SizeParamIndex: 1")
    @InlineData(
        "int[]",
        "[]int32",
        "LPArray, SizeParamIndex = 1, SizeConst = 3",
        "LPArray, SizeParamIndex: 1, SizeConst: 3"
    )
    @InlineData("int[]", "[]int32", "ByValArray", "ByValArray")
    @InlineData(
        "int[]",
        "[4]int32",
        "ByValArray, SizeConst = 4, ArraySubType = UnmanagedType.I4",
        "ByValArray, SizeConst: 4, ArraySubType: UnmanagedType.I4"
    )
    @InlineData(
        "int[,]",
        "[,]int32",
        "ByValArray, SizeConst = 4, ArraySubType = UnmanagedType.I4",
        "ByValArray, SizeConst: 4, ArraySubType: UnmanagedType.I4"
    )
    @InlineData("int[]", "[4]int32", "LPArray, SizeConst = 4", "LPArray, SizeConst: 4")
    @InlineData(
        "int[]",
        "[4]int32",
        "SafeArray, SafeArraySubType = VarEnum.VT_I4",
        "SafeArray, SafeArraySubType: VarEnum.VT_I4"
    )
    @InlineData(
        "int[]",
        "[]int32",
        "ByValArray, SizeConst = 3, ArraySubType = UnmanagedType.I4",
        "ByValArray, SizeConst: 3, ArraySubType: UnmanagedType.I4"
    )
    @InlineData("string", "string", "ByValTStr, SizeConst = 3", "ByValTStr, SizeConst: 3")
    @InlineData(
        "int[]",
        "[]int32",
        "SafeArray, SafeArraySubType = VarEnum.VT_RECORD, SafeArrayUserDefinedSubType = typeof(Marker)",
        "SafeArray, SafeArraySubType: VarEnum.VT_RECORD, SafeArrayUserDefinedSubType: typeof(Marker)"
    )
    @InlineData("int[]", "[]int32", "SafeArray", "SafeArray")
    @InlineData("object", "object?", "Interface, IidParameterIndex = 3", "Interface, IidParameterIndex: 3")
    @InlineData("object", "object?", "IUnknown, IidParameterIndex = 3", "IUnknown, IidParameterIndex: 3")
    @InlineData("object", "object?", "IDispatch, IidParameterIndex = 3", "IDispatch, IidParameterIndex: 3")
    @InlineData(
        "object",
        "object?",
        "CustomMarshaler, MarshalTypeRef = typeof(string)",
        "CustomMarshaler, MarshalTypeRef: typeof(string)"
    )
    @InlineData(
        "object",
        "object?",
        "CustomMarshaler, MarshalType = \"Example.Marshaller\", MarshalCookie = \"cookie\"",
        "CustomMarshaler, MarshalType: \"Example.Marshaller\", MarshalCookie: \"cookie\""
    )
    @InlineData(
        "object",
        "object?",
        "CustomMarshaler, MarshalTypeRef = typeof(Marker)",
        "CustomMarshaler, MarshalTypeRef: typeof(Marker)"
    )
    func FieldDescriptors_MatchRoslyn(csharpType string, gsType string, csharpForm string, gsForm string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(
            "using System.Runtime.InteropServices; namespace Default { public class Marker { } public struct Payload { [MarshalAs(UnmanagedType." +
                csharpForm +
                ")] public " +
                csharpType +
                " Value; } }",
            "field6597cs"
        )
        let emitted = fixture.Compile(
            "import System.Runtime.InteropServices\npublic class Marker {}\npublic struct Payload { @MarshalAs(UnmanagedType." +
                gsForm +
                ") public var Value " +
                gsType +
                " }",
            "field6597gs",
            false
        )
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeType = nativeMd
            .TypeDefinitions
            .Select(nativeMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> nativeMd.GetString(t.Name) == "Payload")
        let emittedType = emittedMd
            .TypeDefinitions
            .Select(emittedMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> emittedMd.GetString(t.Name) == "Payload")
        let nativeField = nativeMd.GetFieldDefinition(nativeType.GetFields().Single())
        let emittedField = emittedMd.GetFieldDefinition(emittedType.GetFields().Single())
        AssertNoMarshalAttribute(emittedMd, emittedField.GetCustomAttributes())
        Assert.Equal(
            nativeField.Attributes & FieldAttributes.HasFieldMarshal,
            emittedField.Attributes & FieldAttributes.HasFieldMarshal
        )
        Assert.Equal(
            nativeMd.GetBlobBytes(nativeField.GetMarshallingDescriptor()),
            emittedMd.GetBlobBytes(emittedField.GetMarshallingDescriptor())
        )
    }

    @Fact
    func ManagedMethodParameterAndReturn_MatchRoslyn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(`using System.Runtime.InteropServices;
public static class NativeControl {
    [return: MarshalAs(UnmanagedType.U1)]
    public static bool Echo([MarshalAs(UnmanagedType.U1)] bool value) => value;
}`, "managed6597cs")
        let emitted = fixture.Compile(`import System.Runtime.InteropServices
@return:MarshalAs(UnmanagedType.U1)
public func Echo(@MarshalAs(UnmanagedType.U1) value bool) bool -> value`, "managed6597gs", false)
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeMethod = nativeMd
            .MethodDefinitions
            .Select(nativeMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> nativeMd.GetString(m.Name) == "Echo")
        let emittedMethod = emittedMd
            .MethodDefinitions
            .Select(emittedMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> emittedMd.GetString(m.Name) == "Echo")
        let nativeRows = nativeMethod.GetParameters().Select(nativeMd.GetParameter).ToArray()
        let emittedRows = emittedMethod.GetParameters().Select(emittedMd.GetParameter).ToArray()
        Assert.Equal([]int32{0, 1}, emittedRows.Select((p Parameter) -> p.SequenceNumber).ToArray())
        for var i = 0; i < nativeRows.Length; i++ {
            AssertNoMarshalAttribute(emittedMd, emittedRows[i].GetCustomAttributes())
            Assert.Equal(
                nativeRows[i].Attributes & ParameterAttributes.HasFieldMarshal,
                emittedRows[i].Attributes & ParameterAttributes.HasFieldMarshal
            )
            Assert.Equal(
                nativeMd.GetBlobBytes(nativeRows[i].GetMarshallingDescriptor()),
                emittedMd.GetBlobBytes(emittedRows[i].GetMarshallingDescriptor())
            )
        }
        let method = EmittedFixture
            .Load(emitted)
            .GetTypes()
            .SelectMany((t Type) -> t.GetMethods())
            .Single((m MethodInfo) -> m.Name == "Echo")
        Assert.Equal(UnmanagedType.U1, method.ReturnParameter.GetCustomAttribute[MarshalAsAttribute]().Value)
        Assert.Equal(UnmanagedType.U1, method.GetParameters()[0].GetCustomAttribute[MarshalAsAttribute]().Value)
    }

    @Fact
    func EnumMemberAndSignature_MatchRoslyn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(`using System.Runtime.InteropServices;
public enum Color { [MarshalAs(UnmanagedType.U1)] Red = 1 }
public static class Host {
    [return: MarshalAs(UnmanagedType.U1)]
    public static Color Echo([MarshalAs(UnmanagedType.U1)] Color value) => value;
}`, "enum6597cs")
        let emitted = fixture.Compile(`import System.Runtime.InteropServices
public enum Color { @MarshalAs(UnmanagedType.U1) Red = 1 }
@return:MarshalAs(UnmanagedType.U1)
public func Echo(@MarshalAs(UnmanagedType.U1) value Color) Color -> value`, "enum6597gs", false)
        IlVerifier.Verify(emitted)
        using let nativeStream = File.OpenRead(native)
        using let emittedStream = File.OpenRead(emitted)
        using let nativePe = PEReader(nativeStream)
        using let emittedPe = PEReader(emittedStream)
        let nativeMd = nativePe.GetMetadataReader()
        let emittedMd = emittedPe.GetMetadataReader()
        let nativeField = nativeMd
            .FieldDefinitions
            .Select(nativeMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> nativeMd.GetString(f.Name) == "Red")
        let emittedField = emittedMd
            .FieldDefinitions
            .Select(emittedMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> emittedMd.GetString(f.Name) == "Red")
        Assert.Equal(
            nativeField.Attributes & FieldAttributes.HasFieldMarshal,
            emittedField.Attributes & FieldAttributes.HasFieldMarshal
        )
        Assert.Equal(
            nativeMd.GetBlobBytes(nativeField.GetMarshallingDescriptor()),
            emittedMd.GetBlobBytes(emittedField.GetMarshallingDescriptor())
        )
        AssertNoMarshalAttribute(emittedMd, emittedField.GetCustomAttributes())
        let method = emittedMd
            .MethodDefinitions
            .Select(emittedMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> emittedMd.GetString(m.Name) == "Echo")
        let rows = method.GetParameters().Select(emittedMd.GetParameter).ToArray()
        Assert.Equal([]int32{0, 1}, rows.Select((p Parameter) -> p.SequenceNumber).ToArray())
        for row in rows {
            AssertMarshal(emittedMd, row, []uint8{4})
        }
    }

    @Fact
    func GlobalFieldMarshal_HasDescriptorWithoutCustomAttribute() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let emitted = fixture.Compile(`package P
import System.Runtime.InteropServices
@MarshalAs(UnmanagedType.U1)
public var Value int32 = 0`, "global6597", true)
        IlVerifier.Verify(emitted)
        using let stream = File.OpenRead(emitted)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let field = md
            .FieldDefinitions
            .Select(md.GetFieldDefinition)
            .Single((f FieldDefinition) -> md.GetString(f.Name) == "Value")
        Assert.True((field.Attributes & FieldAttributes.HasFieldMarshal) != 0)
        Assert.Equal([]uint8{4}, md.GetBlobBytes(field.GetMarshallingDescriptor()))
        Assert.Empty(field.GetCustomAttributes())
    }

    @Theory
    @InlineData("Unicode")
    @InlineData("Auto")
    func ClassLayoutCharSet_MatchesRoslyn(charset string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(
            "using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential, CharSet = CharSet." +
                charset +
                ", Pack = 2, Size = 16)] public class Payload { public int Value; }",
            "class6597cs"
        )
        let emitted = fixture.Compile(
            "import System.Runtime.InteropServices\n@StructLayout(LayoutKind.Sequential, CharSet: CharSet." +
                charset +
                ", Pack: 2, Size: 16)\npublic class Payload { public var Value int32 }",
            "class6597gs",
            false
        )
        IlVerifier.Verify(emitted)
        let expected = EmittedFixture.Load(native).GetType("Payload")!!
        let actual = EmittedFixture.Load(emitted).GetTypes().Single((t Type) -> t.Name == "Payload")
        Assert.Equal(expected.StructLayoutAttribute!!.CharSet, actual.StructLayoutAttribute!!.CharSet)
        Assert.Equal(expected.StructLayoutAttribute!!.Pack, actual.StructLayoutAttribute!!.Pack)
        Assert.Equal(expected.StructLayoutAttribute!!.Size, actual.StructLayoutAttribute!!.Size)
        Assert.Equal(Marshal.SizeOf(expected), Marshal.SizeOf(actual))
    }

    @Theory
    @InlineData("DllImport", "U1", 4)
    @InlineData("DllImport", "I1", 3)
    @InlineData("DllImport", "Bool", 2)
    @InlineData("DllImport", "VariantBool", 37)
    @InlineData("LibraryImport", "U1", 4)
    @InlineData("LibraryImport", "I1", 3)
    @InlineData("LibraryImport", "Bool", 2)
    @InlineData("LibraryImport", "VariantBool", 37)
    func BoolOverride_ReachesReturnRowAndRuntimeReflection(importName string, form string, token int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.ComponentModel
import System.Diagnostics.CodeAnalysis
import System.Reflection
import System.Runtime.InteropServices
class Native {
    shared {
        @` + importName + `("unused6072")
        @return:MarshalAs(UnmanagedType.` + form + `)
        @return:Description("result")
        public func Probe(@MarshalAs(UnmanagedType.U1) flag bool) bool;
        @` + importName + `("unused6072")
        public func DefaultBool() bool;
        @return:MaybeNull
        public func Managed() string? -> nil
    }
}
let type = typeof(Native)
let method = type.GetMethod("Probe")!!
Console.Write(method.ReturnParameter.GetCustomAttribute[MarshalAsAttribute]().Value.ToString())
Console.Write("|")
Console.Write(method.GetParameters()[0].GetCustomAttribute[MarshalAsAttribute]().Value.ToString())
Console.Write("|")
Console.Write(method.ReturnParameter.GetCustomAttribute[DescriptionAttribute]().Description)
Console.Write("|")
Console.Write(type.GetMethod("DefaultBool")!!.ReturnParameter.GetCustomAttribute[MarshalAsAttribute]() == nil)
Console.Write("|")
Console.Write(type.GetMethod("Managed")!!.ReturnParameter.GetCustomAttribute[MaybeNullAttribute]() != nil)
`
        let dll = fixture.Compile(source, "return6072", true, "/deterministic+", "/debug:none")
        let bytes = File.ReadAllBytes(dll)
        fixture.Compile(source, "return6072", true, "/deterministic+", "/debug:none")
        Assert.Equal(bytes, File.ReadAllBytes(dll))
        IlVerifier.Verify(dll)
        using let stream = File.OpenRead(dll)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let methods = md.MethodDefinitions.Select(md.GetMethodDefinition).ToArray()
        let probe = methods.Single((m MethodDefinition) -> md.GetString(m.Name) == "Probe")
        let rows = probe.GetParameters().Select(md.GetParameter).ToArray()
        Assert.Equal([]int32{0, 1}, rows.Select((p Parameter) -> p.SequenceNumber).ToArray())
        AssertMarshal(md, rows[0], []uint8{uint8(token)})
        AssertMarshal(md, rows[1], []uint8{uint8(UnmanagedType.U1)})
        let nativeType = EmittedFixture.Load(dll).GetTypes().Single((t Type) -> t.Name == "Native")
        let reflected = nativeType.GetMethod("Probe")!!
        Assert.Equal((UnmanagedType(token)), reflected.ReturnParameter.GetCustomAttribute[MarshalAsAttribute]().Value)
        Assert.Single(
            reflected.ReturnParameter.GetCustomAttributesData(),
            (a CustomAttributeData) -> a.AttributeType == typeof(MarshalAsAttribute)
        )
        if importName == "LibraryImport" {
            let inner = methods.Single((m MethodDefinition) -> md.GetString(m.Name) == "<Probe>g__PInvoke|0_0")
            let innerRows = inner.GetParameters().Select(md.GetParameter).ToArray()
            Assert.Equal([]int32{0, 1}, innerRows.Select((p Parameter) -> p.SequenceNumber).ToArray())
            AssertMarshal(md, innerRows[0], []uint8{uint8(token)})
            AssertMarshal(md, innerRows[1], []uint8{uint8(UnmanagedType.U1)})
            let reflectedInner = nativeType.GetMethod(
                "<Probe>g__PInvoke|0_0",
                BindingFlags.NonPublic | BindingFlags.Static
            )!!
            Assert.Equal(
                UnmanagedType(token),
                reflectedInner.ReturnParameter.GetCustomAttribute[MarshalAsAttribute]().Value
            )
        }
        let defaults = methods.Where((m MethodDefinition) -> md.GetString(m.Name).Contains("DefaultBool")).ToArray()
        Assert.Equal(
            if importName == "LibraryImport" {
                2
            } else {
                1
            },
            defaults.Length
        )
        Assert.All(defaults, (m MethodDefinition) -> Assert.Empty(m.GetParameters()))
        Assert.Equal(Encoding.UTF8.GetBytes(form + "|U1|result|True|True"), fixture.RunBytes(dll))
    }

    @Theory
    @InlineData("DllImport", "LPWStr", "string", "15")
    @InlineData("DllImport", "LPStr", "string", "14")
    @InlineData("DllImport", "LPTStr", "string", "16")
    @InlineData("DllImport", "LPUTF8Str", "string", "30")
    @InlineData("DllImport", "BStr", "string", "13")
    @InlineData("DllImport", "AnsiBStr", "string", "23")
    @InlineData("DllImport", "TBStr", "string", "24")
    @InlineData("DllImport", "LPArray, ArraySubType: UnmanagedType.I4, SizeConst: 3", "[]int32", "2A07000300")
    @InlineData("LibraryImport", "LPArray, SizeParamIndex: 1", "[]int32", "2A5001")
    @InlineData("DllImport", "SafeArray, SafeArraySubType: VarEnum.VT_I4", "[]int32", "1D03")
    @InlineData("LibraryImport", "SafeArray, SafeArraySubType: VarEnum.VT_I4", "[]int32", "1D03")
    func StringAndArrayOverrides_UseTheSharedDescriptor(importName string, form string, type string, hex string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(
            "import System.Runtime.InteropServices\n@" +
                importName +
                "(\"unused6072\")\n" +
                "@return:MarshalAs(UnmanagedType." +
                form +
                ")\nfunc Probe(x int32, count int32) " +
                type +
                ";",
            "descriptor6072",
            false
        )
        IlVerifier.Verify(dll)
        using let stream = File.OpenRead(dll)
        using let pe = PEReader(stream)
        let md = pe.GetMetadataReader()
        let methods = md
            .MethodDefinitions
            .Select(md.GetMethodDefinition)
            .Where((m MethodDefinition) -> md.GetString(m.Name).Contains("Probe"))
            .ToArray()
        Assert.Equal(
            if importName == "LibraryImport" {
                2
            } else {
                1
            },
            methods.Length
        )
        for method in methods {
            let rows = method.GetParameters().Select(md.GetParameter).ToArray()
            Assert.Equal([]int32{0, 1, 2}, rows.Select((p Parameter) -> p.SequenceNumber).ToArray())
            AssertMarshal(md, rows[0], Convert.FromHexString(hex))
        }
        let reflected = EmittedFixture
            .Load(dll)
            .GetTypes()
            .SelectMany((t Type) -> t.GetMethods())
            .Single((m MethodInfo) -> m.Name == "Probe")
            .ReturnParameter
            .GetCustomAttribute[MarshalAsAttribute]()
        Assert.Equal(Convert.FromHexString(hex)[0], uint8(reflected.Value))
        if form.Contains("SizeParamIndex") {
            Assert.Equal(int16(1), reflected.SizeParamIndex)
        }
        if form.Contains("SizeConst") {
            Assert.Equal(3, reflected.SizeConst)
            Assert.Equal(UnmanagedType.I4, reflected.ArraySubType)
        }
        if form.Contains("SafeArraySubType") {
            let control = fixture.CompileCSharp(`using System.Runtime.InteropServices;
public static class NativeControl {
    [DllImport("unused6072")]
    [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_I4)]
    public static extern int[] Probe();
}`, "safeArrayControl6072")
            let expected = EmittedFixture.Load(control).GetType("NativeControl")!!.GetMethod("Probe")!!
                .ReturnParameter
                .GetCustomAttribute[MarshalAsAttribute]()
                .SafeArraySubType
            Assert.Equal(expected, reflected.SafeArraySubType)
        }
    }

    @Theory
    @InlineData("DllImport", "U1", "string", "GS0358")
    @InlineData("LibraryImport", "LPWStr", "string", "GS0360")
    @InlineData("DllImport", "ByValArray, SizeConst: 4", "[]int32", "GS0360")
    @InlineData("DllImport", "ByValTStr, SizeConst: 4", "string", "GS0360")
    @InlineData("LibraryImport", "U1", "void", "GS0358")
    func InvalidReturnOverride_ReportsLocatedDiagnostic(importName string, form string, type string, id string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let annotation = "@return:MarshalAs(UnmanagedType." + form + ")"
        let importAnnotation = "@" +
            importName +
            `("unused6072"` +
            (
                if importName == "LibraryImport" && type == "string" {
                    ", StringMarshalling: StringMarshalling.Utf16"
                } else {
                    ""
                }
            ) +
            ")"
        let (code, output) = fixture.TryCompile(
            "import System.Runtime.InteropServices\n" +
                importAnnotation +
                "\n" +
                annotation +
                "\nfunc Probe() " +
                type +
                ";",
            "invalid6072",
            false
        )
        Assert.NotEqual(0, code)
        let diagnostics = Regex
            .Matches(output, `\((\d+,\d+,\d+,\d+)\): error (GS\d+):`)
            .Select((m Match) -> m.Groups[2].Value + "@" + m.Groups[1].Value)
            .ToArray()
        Assert.Equal([]string{id + "@3,1,3," + (annotation.Length + 1).ToString()}, diagnostics)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "invalid6072.dll")))
    }

    shared {
        private func AssertMarshal(md MetadataReader, row Parameter, descriptor []uint8) {
            Assert.True((row.Attributes & ParameterAttributes.HasFieldMarshal) != 0)
            Assert.False(row.GetMarshallingDescriptor().IsNil)
            Assert.Equal(descriptor, md.GetBlobBytes(row.GetMarshallingDescriptor()))
            AssertNoMarshalAttribute(md, row.GetCustomAttributes())
        }

        private func AssertNoMarshalAttribute(md MetadataReader, attributes CustomAttributeHandleCollection) {
            Assert.DoesNotContain(
                attributes.Select(md.GetCustomAttribute),
                (a CustomAttribute) -> {
                    if a.Constructor.Kind != HandleKind.MemberReference {
                        return false
                    }
                    let constructor = md.GetMemberReference(MemberReferenceHandle(a.Constructor))
                    return constructor.Parent.Kind == HandleKind.TypeReference &&
                        md.GetString(
                            md.GetTypeReference(TypeReferenceHandle(constructor.Parent)).Name
                        ) == "MarshalAsAttribute"
                }
            )
        }
    }
}
