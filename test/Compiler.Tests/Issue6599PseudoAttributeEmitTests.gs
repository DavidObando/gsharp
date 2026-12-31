// <copyright file="Issue6599PseudoAttributeEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

open class Issue6599PseudoAttributeEmitTests {
    // ECMA-335 II.23.1.15 and II.23.1.5: test the metadata bits, not formatter APIs.
    private let serializableTypeFlag TypeAttributes = cast[TypeAttributes](0x00002000)
    private let notSerializedFieldFlag FieldAttributes = cast[FieldAttributes](0x0080)

    @Fact
    func PseudoAttributeFlags_MatchRoslyn_AndDoNotEmitCustomAttributeRows() {
        const gsharp = `package PseudoFlags
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@Serializable
@SpecialName
public class Payload {
    @NonSerialized
    @SpecialName
    public var Field int32

    @SpecialName
    @method:PreserveSig
    prop Property int32 { get; set; }

    @SpecialName
    @method:SpecialName
    public event Changed EventHandler?

    @SpecialName
    @PreserveSig
    public func Method(@In @Out @Optional value int32) void { }
}

@ComImport
@Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public interface Imported { }

public class Primary(@In @Out @Optional value int32) { }

public delegate Reader(@In @Out @Optional value int32) void;
`
        const csharp = `using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace PseudoFlags {
    [Serializable, SpecialName]
    public class Payload {
        [NonSerialized, SpecialName]
        public int Field;

        [SpecialName]
        public int Property { [PreserveSig] get; [PreserveSig] set; }

        [SpecialName]
        [method: SpecialName]
        public event EventHandler? Changed { add { } remove { } }

        [SpecialName, PreserveSig]
        public void Method([In, Out, Optional] int value) { }
    }

    [ComImport, Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")]
    public interface Imported { }

    public class Primary([In, Out, Optional] int value) { }

    public delegate void Reader([In, Out, Optional] int value);
}`
        using let fixture = NativeSliceLanguageTests.Fixture()
        let gsPath = fixture.Compile(gsharp, "pseudo6599", false)
        let csPath = fixture.CompileCSharp(csharp, "roslyn_pseudo6599")
        let gsAssembly = EmittedFixture.Load(gsPath)
        let csAssembly = EmittedFixture.Load(csPath)
        using let gsPe = PEReader(File.OpenRead(gsPath))
        using let csPe = PEReader(File.OpenRead(csPath))
        let gsMetadata = gsPe.GetMetadataReader()
        let csMetadata = csPe.GetMetadataReader()
        let gsPayload = gsAssembly.GetType("PseudoFlags.Payload", throwOnError: true)!!
        let csPayload = csAssembly.GetType("PseudoFlags.Payload", throwOnError: true)!!

        let typeFlags = serializableTypeFlag | TypeAttributes.SpecialName | TypeAttributes.Import
        Assert.Equal(csPayload.Attributes & typeFlags, gsPayload.Attributes & typeFlags)
        Assert.Equal(serializableTypeFlag, gsPayload.Attributes & serializableTypeFlag)
        AssertNoPseudoAttribute(gsMetadata, gsPayload.MetadataToken, "System.SerializableAttribute")
        AssertNoPseudoAttribute(
            gsMetadata,
            gsPayload.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )

        let gsField = gsPayload.GetField("Field")!!
        let csField = csPayload.GetField("Field")!!
        let fieldFlags = notSerializedFieldFlag | FieldAttributes.SpecialName
        Assert.Equal(csField.Attributes & fieldFlags, gsField.Attributes & fieldFlags)
        Assert.Equal(notSerializedFieldFlag, gsField.Attributes & notSerializedFieldFlag)
        AssertNoPseudoAttribute(gsMetadata, gsField.MetadataToken, "System.NonSerializedAttribute")
        AssertNoPseudoAttribute(
            gsMetadata,
            gsField.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )

        let gsProperty = gsPayload.GetProperty("Property")!!
        let csProperty = csPayload.GetProperty("Property")!!
        Assert.Equal(
            csProperty.Attributes & PropertyAttributes.SpecialName,
            gsProperty.Attributes & PropertyAttributes.SpecialName
        )
        AssertNoPseudoAttribute(
            gsMetadata,
            gsProperty.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )
        let gsGetter = gsProperty.GetMethod!!
        let csGetter = csProperty.GetMethod!!
        Assert.Equal(
            csGetter.Attributes & MethodAttributes.SpecialName,
            gsGetter.Attributes & MethodAttributes.SpecialName
        )
        Assert.Equal(csGetter.GetMethodImplementationFlags(), gsGetter.GetMethodImplementationFlags())
        Assert.True((gsGetter.GetMethodImplementationFlags() & MethodImplAttributes.PreserveSig) != 0)
        AssertNoPseudoAttribute(
            gsMetadata,
            gsGetter.MetadataToken,
            "System.Runtime.InteropServices.PreserveSigAttribute"
        )
        AssertNoPseudoAttribute(
            gsMetadata,
            gsGetter.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )
        let gsSetter = gsProperty.SetMethod!!
        let csSetter = csProperty.SetMethod!!
        Assert.Equal(csSetter.GetMethodImplementationFlags(), gsSetter.GetMethodImplementationFlags())
        Assert.True((gsSetter.GetMethodImplementationFlags() & MethodImplAttributes.PreserveSig) != 0)
        AssertNoPseudoAttribute(
            gsMetadata,
            gsSetter.MetadataToken,
            "System.Runtime.InteropServices.PreserveSigAttribute"
        )

        let gsEvent = gsPayload.GetEvent("Changed")!!
        let csEvent = csPayload.GetEvent("Changed")!!
        Assert.Equal(csEvent.Attributes & EventAttributes.SpecialName, gsEvent.Attributes & EventAttributes.SpecialName)
        AssertNoPseudoAttribute(
            gsMetadata,
            gsEvent.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )
        let gsAdd = gsEvent.AddMethod!!
        let csAdd = csEvent.AddMethod!!
        let gsRemove = gsEvent.RemoveMethod!!
        let csRemove = csEvent.RemoveMethod!!
        Assert.Equal(csAdd.Attributes & MethodAttributes.SpecialName, gsAdd.Attributes & MethodAttributes.SpecialName)
        Assert.Equal(
            csRemove.Attributes & MethodAttributes.SpecialName,
            gsRemove.Attributes & MethodAttributes.SpecialName
        )
        AssertNoPseudoAttribute(gsMetadata, gsAdd.MetadataToken, "System.Runtime.CompilerServices.SpecialNameAttribute")
        AssertNoPseudoAttribute(
            gsMetadata,
            gsRemove.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )

        let gsMethod = gsPayload.GetMethod("Method")!!
        let csMethod = csPayload.GetMethod("Method")!!
        Assert.Equal(
            csMethod.Attributes & MethodAttributes.SpecialName,
            gsMethod.Attributes & MethodAttributes.SpecialName
        )
        Assert.Equal(csMethod.GetMethodImplementationFlags(), gsMethod.GetMethodImplementationFlags())
        Assert.True((gsMethod.GetMethodImplementationFlags() & MethodImplAttributes.PreserveSig) != 0)
        AssertNoPseudoAttribute(
            gsMetadata,
            gsMethod.MetadataToken,
            "System.Runtime.InteropServices.PreserveSigAttribute"
        )
        AssertNoPseudoAttribute(
            gsMetadata,
            gsMethod.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )
        AssertParameterFlags(csMethod.GetParameters()[0], gsMetadata, gsMethod.GetParameters()[0])

        let gsImported = gsAssembly.GetType("PseudoFlags.Imported", throwOnError: true)!!
        let csImported = csAssembly.GetType("PseudoFlags.Imported", throwOnError: true)!!
        Assert.Equal(csImported.Attributes & TypeAttributes.Import, gsImported.Attributes & TypeAttributes.Import)
        Assert.True(gsImported.IsImport)
        AssertNoPseudoAttribute(
            gsMetadata,
            gsImported.MetadataToken,
            "System.Runtime.InteropServices.ComImportAttribute"
        )

        let gsPrimaryCtor = gsAssembly.GetType("PseudoFlags.Primary", throwOnError: true)!!.GetConstructors().Single()
        let csPrimaryCtor = csAssembly.GetType("PseudoFlags.Primary", throwOnError: true)!!.GetConstructors().Single()
        AssertParameterFlags(csPrimaryCtor.GetParameters()[0], gsMetadata, gsPrimaryCtor.GetParameters()[0])

        let gsInvoke = gsAssembly.GetType("PseudoFlags.Reader", throwOnError: true)!!.GetMethod("Invoke")!!
        let csInvoke = csAssembly.GetType("PseudoFlags.Reader", throwOnError: true)!!.GetMethod("Invoke")!!
        AssertParameterFlags(csInvoke.GetParameters()[0], gsMetadata, gsInvoke.GetParameters()[0])
    }

    @Fact
    func ComImportClassConstructor_MatchesRoslyn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let gs = fixture.Compile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public class ImportedClass { }`, "comclass6599", false)
        let cs = fixture.CompileCSharp(`using System.Runtime.InteropServices;
[ComImport, Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")]
public class ImportedClass { }`, "comclass6599cs")
        using let gsPe = PEReader(File.OpenRead(gs))
        using let csPe = PEReader(File.OpenRead(cs))
        let gsMd = gsPe.GetMetadataReader()
        let csMd = csPe.GetMetadataReader()
        let gsType = gsMd
            .TypeDefinitions
            .Select(gsMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> gsMd.GetString(t.Name) == "ImportedClass")
        let csType = csMd
            .TypeDefinitions
            .Select(csMd.GetTypeDefinition)
            .Single((t TypeDefinition) -> csMd.GetString(t.Name) == "ImportedClass")
        let gsCtor = gsType
            .GetMethods()
            .Select(gsMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> gsMd.GetString(m.Name) == ".ctor")
        let csCtor = csType
            .GetMethods()
            .Select(csMd.GetMethodDefinition)
            .Single((m MethodDefinition) -> csMd.GetString(m.Name) == ".ctor")
        Assert.Equal(csCtor.ImplAttributes, gsCtor.ImplAttributes)
        Assert.Equal(csCtor.Attributes, gsCtor.Attributes)
        Assert.Equal(0, gsCtor.RelativeVirtualAddress)
    }

    @Theory
    @InlineData("class")
    @InlineData("interface")
    func ComImportWithoutGuid_IsRejected(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n@ComImport\npublic " + kind + " Missing { }"
        let (code, output) = fixture.TryCompile(source, "missingguid6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(2,1,2,11): error GS0655", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "missingguid6599.dll")))
    }

    @Theory
    @InlineData("public class ComField { var value int32 = 3 }", "(3,14,3,22): error GS0653")
    @InlineData("public class ComCtor { init() { } }", "(3,14,3,21): error GS0653")
    @InlineData("public class ComPrimary(value int32) { }", "(3,14,3,24): error GS0653")
    func ComImportInstanceInitialization_IsRejected(declaration string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            declaration
        let (code, output) = fixture.TryCompile(source, "cominitializer6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains(diagnostic, output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "cominitializer6599.dll")))
    }

    @Fact
    func InterfaceConstant_FlagsMatchRoslyn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let gs = fixture.Compile(`import System
import System.Runtime.CompilerServices
public interface IConstants {
    shared {
        @NonSerialized @SpecialName
        public const Value int32 = 7
    }
}`, "interfaceconst6599", false)
        let cs = fixture.CompileCSharp(`using System;
using System.Runtime.CompilerServices;
public interface IConstants { [NonSerialized, SpecialName] public const int Value = 7; }`, "interfaceconst6599cs")
        using let gsPe = PEReader(File.OpenRead(gs))
        using let csPe = PEReader(File.OpenRead(cs))
        let gsMd = gsPe.GetMetadataReader()
        let csMd = csPe.GetMetadataReader()
        let gsField = gsMd
            .FieldDefinitions
            .Select(gsMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> gsMd.GetString(f.Name) == "Value")
        let csField = csMd
            .FieldDefinitions
            .Select(csMd.GetFieldDefinition)
            .Single((f FieldDefinition) -> csMd.GetString(f.Name) == "Value")
        let mask = notSerializedFieldFlag | FieldAttributes.SpecialName
        Assert.Equal(csField.Attributes & mask, gsField.Attributes & mask)
        Assert.Empty(gsField.GetCustomAttributes())
    }

    @Theory
    @InlineData("@In out value int32", "value = 0", "(2,17,2,20): error GS0652")
    @InlineData("@Out in value int32", "", "(2,17,2,21): error GS0652")
    @InlineData("@Out ref value int32", "", "(2,17,2,21): error GS0652")
    func ConflictingDirection_IsRejected(parameter string, body string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\npublic func Bad(" + parameter + ") void { " + body + " }"
        let (code, output) = fixture.TryCompile(source, "direction6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains(diagnostic, output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "direction6599.dll")))
    }

    @Fact
    func CompatibleDirections_RoundTripThroughImportedMetadata() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (badCode, badOutput) = fixture.TryCompile(`import System.Runtime.InteropServices
public func Bad(@In out value int32) void { value = 0 }`, "badproducer6599", false)
        Assert.NotEqual(0, badCode)
        Assert.Contains("GS0652", badOutput)
        let producer = fixture.Compile(`package Direction6599
import System.Runtime.InteropServices
public class Api {
    shared {
        public func Fill(@Out out value int32) void { value = 42 }
        public func Read(@In in value int32) int32 -> value
    }
}`, "Direction6599", false)
        let api = EmittedFixture.Load(producer).GetType("Direction6599.Api", throwOnError: true)!!
        let fill = api.GetMethod("Fill")!!.GetParameters()[0]
        let read = api.GetMethod("Read")!!.GetParameters()[0]
        Assert.True(fill.IsOut)
        Assert.False(fill.IsIn)
        Assert.True(read.IsIn)
        Assert.False(read.IsOut)
        let consumer = fixture.Compile(`import System
import Direction6599
var n int32 = 0
Api.Fill(out n)
Console.WriteLine(Api.Read(in n))`, "consumer6599", true, "/r:" + producer)
        Assert.Equal("42" + Environment.NewLine, fixture.Run(consumer))
    }

    @Fact
    func RefDirections_RoundTripAndRejectReadonlyStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.Compile(`package RefDirections6599
import System.Runtime.InteropServices
public class Api {
    shared {
        public func Plain(ref value int32) void { value = value + 1 }
        public func Read(in value int32) int32 -> value
        public func Write(out value int32) void { value = 5 }
        public func Input(@In ref value int32) void { value = value + 2 }
        public func Both(@In @Out ref value int32) void { value = value + 3 }
        public func Generic[T](@In ref value T) void { }
    }
}`, "RefDirections6599", false)
        let api = EmittedFixture.Load(producer).GetType("RefDirections6599.Api", throwOnError: true)!!
        Assert.Equal(RefKind.Ref, RefCapabilities.GetParameterRefKind(api.GetMethod("Plain")!!.GetParameters()[0]))
        Assert.Equal(RefKind.In, RefCapabilities.GetParameterRefKind(api.GetMethod("Read")!!.GetParameters()[0]))
        Assert.Equal(RefKind.Out, RefCapabilities.GetParameterRefKind(api.GetMethod("Write")!!.GetParameters()[0]))
        Assert.Equal(RefKind.Ref, RefCapabilities.GetParameterRefKind(api.GetMethod("Input")!!.GetParameters()[0]))
        Assert.Equal(RefKind.Ref, RefCapabilities.GetParameterRefKind(api.GetMethod("Both")!!.GetParameters()[0]))
        let generic = api.GetMethod("Generic")!!.MakeGenericMethod(typeof(int32))
        Assert.Equal(RefKind.Ref, RefCapabilities.GetParameterRefKind(generic.GetParameters()[0]))
        let roslynPath = fixture.CompileCSharp(`using System.Runtime.InteropServices;
namespace RefDirectionsCs6599 {
    public class Api {
        public static void Plain(ref int value) { }
        public static int Read(in int value) => value;
        public static void Write(out int value) { value = 5; }
        public static void Input([In] ref int value) { }
        public static void Both([In, Out] ref int value) { }
    }
}`, "refdirectionscs6599")
        let roslyn = EmittedFixture.Load(roslynPath).GetType("RefDirectionsCs6599.Api", throwOnError: true)!!
        for name in[]string{"Plain", "Read", "Write", "Input", "Both"} {
            let gsParam = api.GetMethod(name)!!.GetParameters()[0]
            let csParam = roslyn.GetMethod(name)!!.GetParameters()[0]
            Assert.Equal(csParam.Attributes, gsParam.Attributes)
            Assert.Equal(RefCapabilities.GetParameterRefKind(csParam), RefCapabilities.GetParameterRefKind(gsParam))
        }
        let consumer = fixture.Compile(`import System
import RefDirections6599
var value int32 = 0
Api.Write(out value)
Api.Plain(ref value)
Api.Input(ref value)
Api.Both(ref value)
Api.Generic[int32](ref value)
Console.WriteLine(Api.Read(in value))`, "refconsumer6599", true, "/r:" + producer)
        Assert.Equal("11" + Environment.NewLine, fixture.Run(consumer))
        for call in[]string{"Api.Input(in value)", "Api.Input(value)", "Api.Both(in value)"} {
            let (code, output) = fixture.TryCompile(
                "import RefDirections6599\nfunc Bad(in value int32) { " + call + " }",
                "readonlyconsumer6599",
                false,
                "/r:" + producer
            )
            Assert.NotEqual(0, code)
            Assert.Contains("error GS", output)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "readonlyconsumer6599.dll")))
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func RefReadonlyImportedMethods_RoundTripAndAreSame(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`using System.Runtime.InteropServices;
namespace ReadonlyDirections6599 {
    public static class Api {
        public static int Read(ref readonly int value) => value;
        public static void Write([In] ref int value) { value++; }
    }
}`, "ReadonlyDirections6599")
        let api = EmittedFixture.Load(producer).GetType("ReadonlyDirections6599.Api", throwOnError: true)!!
        let parameter = api.GetMethod("Read")!!.GetParameters()[0]
        Assert.True(parameter.IsIn)
        Assert.Contains(
            parameter.GetCustomAttributesData(),
            (a CustomAttributeData) ->
            a.AttributeType.FullName == "System.Runtime.CompilerServices.RequiresLocationAttribute"
        )
        Assert.Equal(RefKind.Ref, RefCapabilities.GetParameterRefKind(api.GetMethod("Write")!!.GetParameters()[0]))
        using let resolver = ReferenceResolver.WithReferences([]string{producer})
        if mode == MetadataModelMode.Handles {
            Assert.True(resolver.TryResolveTypeSymbol("ReadonlyDirections6599.Api", out var symbol))
            let handleApi = Assert.IsType[MetadataTypeSymbol](symbol)
            let handleParameter = handleApi.GetMethods("Read").Single().Signature.Parameters[0]
            Assert.Equal(
                RefKind.RefReadOnly,
                DeclarationBinderHandleQueries.GetMetadataParameterRefKind(handleParameter)
            )
        }
        Assert.Equal(RefKind.RefReadOnly, RefCapabilities.GetParameterRefKind(parameter))
        let consumer = fixture.Compile(`import System
import System.Runtime.CompilerServices
import ReadonlyDirections6599
func main() {
var value = 42
let ref readonly observed = value
Console.WriteLine(Api.Read(in observed))
Console.WriteLine(Api.Read(ref value))
Console.WriteLine(Api.Read(value))
Api.Write(ref value)
Console.WriteLine(Unsafe.AreSame(in observed, in value))
Console.WriteLine(value)
}
main()`, "readonlydirectionsconsumer6599", true, "/r:" + producer)
        Assert.Equal("42\n42\n42\nTrue\n43\n", fixture.Run(consumer))
        let (badCode, badOutput) = fixture.TryCompile(`import ReadonlyDirections6599
func Bad(in value int32) { Api.Write(in value) }`, "readonlybad6599", false, "/r:" + producer)
        Assert.NotEqual(0, badCode)
        Assert.Contains("error GS", badOutput)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func OmittedModifier_RanksInAndRefReadonlyAlike(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace ReadonlyRank6599 {
    public static class Api {
        public static string M(in int x, int y = 0) => "in";
        public static string M(ref readonly int x, long y = 0) => "ref readonly";
    }
}`, "ReadonlyRank6599")
        // Roslyn reports CS0121 for `M(1)`, and picks `in` for `M(1, 2)` by the better conversion of `y`.
        let (code, output) = fixture.TryCompile(
            "import ReadonlyRank6599\nlet r = Api.M(1)",
            "readonlyrankambiguous6599",
            false,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
        Assert.Contains("ambiguous", output, StringComparison.OrdinalIgnoreCase)
        let consumer = fixture.Compile(`import System
import ReadonlyRank6599
Console.WriteLine(Api.M(1, 2))`, "readonlyrankconsumer6599", true, "/r:" + producer)
        Assert.Equal("in\n", fixture.Run(consumer))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func VirtualRefReadonlyImportedMethods_PreserveKind(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace VirtualReadonly6599 {
    public interface IApi { int Read(ref readonly int value); }
    public abstract class AbstractApi { public abstract int Read(ref readonly int value); }
    public class Api : AbstractApi, IApi { public override int Read(ref readonly int value) => value; }
}`, "VirtualReadonly6599")
        let assembly = EmittedFixture.Load(producer)
        using let resolver = ReferenceResolver.WithReferences([]string{producer})
        for name in[]string{"IApi", "AbstractApi", "Api"} {
            let fullName = "VirtualReadonly6599." + name
            let parameter = assembly.GetType(fullName, throwOnError: true)!!.GetMethod("Read")!!.GetParameters()[0]
            Assert.Contains(
                parameter.GetCustomAttributesData(),
                (attribute CustomAttributeData) -> attribute.AttributeType.FullName ==
                    "System.Runtime.CompilerServices.RequiresLocationAttribute"
            )
            Assert.Contains(
                parameter.GetRequiredCustomModifiers(),
                (modifier Type) -> modifier.FullName == "System.Runtime.InteropServices.InAttribute"
            )
            Assert.Equal(RefKind.RefReadOnly, RefCapabilities.GetParameterRefKind(parameter))
            if mode == MetadataModelMode.Handles {
                Assert.True(resolver.TryResolveTypeSymbol(fullName, out var symbol))
                let type = Assert.IsType[MetadataTypeSymbol](symbol)
                let handleParameter = type.GetMethods("Read").Single().Signature.Parameters[0]
                Assert.Equal(
                    RefKind.RefReadOnly,
                    DeclarationBinderHandleQueries.GetMetadataParameterRefKind(handleParameter)
                )
            }
        }
        let (code, output) = fixture.TryCompile(`import System
import VirtualReadonly6599
let api = Api()
var value = 42
Console.WriteLine(api.Read(ref value))
Console.WriteLine(api.Read(in value))
Console.WriteLine(api.Read(value))`, "virtualreadonlyconsumer6599", true, "/r:" + producer)
        Assert.True(code == 0, output)
        Assert.Equal(1, output.Split("warning GS0657", StringSplitOptions.None).Length - 1)
        Assert.Equal("42\n42\n42\n", fixture.Run(Path.Combine(fixture.Directory, "virtualreadonlyconsumer6599.dll")))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedReadonlyAdapterForwardsAddress(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contracts = fixture.CompileCSharp(`namespace AdapterRef6599 {
    public interface IReader {
        int Read(ref readonly int value);
        int Mixed(in int value);
        int Reverse(ref readonly int value);
        void Change(ref int value);
        void Init(out int value);
    }
    public sealed class Source {
        public int Read(ref readonly int value) => value + 1;
        public int Mixed(ref readonly int value) => value + 2;
        public int Reverse(in int value) => value + 3;
        public void Change(ref int value) => value++;
        public void Init(out int value) => value = 7;
    }
}`, "AdapterRef6599")
        let consumer = fixture.Compile(`import System
import AdapterRef6599
let reader = adapt[IReader](Source())
var value int32 = 41
Console.WriteLine(reader.Read(in value))
Console.WriteLine(reader.Mixed(in value))
Console.WriteLine(reader.Reverse(in value))
reader.Change(ref value)
Console.WriteLine(value)
reader.Init(out value)
Console.WriteLine(value)`, "adapterrefconsumer6599", true, "/r:" + contracts)
        IlVerifier.Verify(consumer, []string{contracts})
        Assert.Equal("42\n43\n44\n42\n7\n", fixture.Run(consumer))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ReadonlyDelegateAcceptsInMethodGroups(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace Delegates6599 {
    public delegate int Reader(ref readonly int value);
    public delegate int Writer(ref int value);
    public static class Api {
        public static int Invoke(Reader reader, int value) => reader(in value);
        public static int Imported(in int value) => value + 1;
        public static int Readonly(ref readonly int value) => value + 4;
        public static int Writable(ref int value) => value;
    }
}`, "Delegates6599")
        let output = fixture.Compile(`import System
import Delegates6599
public delegate InReader(in value int32) int32;
func Read(in value int32) int32 -> value + 2
func Read(value string) int32 -> 0
let native Reader = Read
let imported Reader = Api.Imported
let lambda Reader = func(in value int32) int32 { return value + 3 }
let reverse InReader = Api.Readonly
var value = 40
Console.WriteLine(Api.Invoke(native, 40))
Console.WriteLine(Api.Invoke(imported, 40))
Console.WriteLine(Api.Invoke(lambda, 40))
Console.WriteLine(Api.Invoke(Read, 40))
Console.WriteLine(reverse(in value))`, "delegateconsumer6599", true, "/r:" + producer)
        Assert.Equal("42\n41\n43\n42\n44\n", fixture.Run(output))
        for source in[]string{`func Write(ref value int32) int32 -> value
let reader Reader = Write`, `func Read(in value int32) int32 -> value
let writer Writer = Read`, `let reader Reader = Api.Writable`} {
            let (code, diagnostics) = fixture.TryCompile(
                "import Delegates6599\n" + source,
                "baddelegate6599",
                true,
                "/r:" + producer
            )
            Assert.NotEqual(0, code)
            Assert.True(diagnostics.Contains("error GS0155") || diagnostics.Contains("error GS0218"), diagnostics)
        }
    }

    @Theory
    @InlineData("Dll", MetadataModelMode.Mlc)
    @InlineData("Lib", MetadataModelMode.Mlc)
    @InlineData("Dll", MetadataModelMode.Handles)
    @InlineData("Lib", MetadataModelMode.Handles)
    func ImportedNativeInParametersRemainReadonly(name string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.Compile(`package NativeReadonly6599
import System.Runtime.InteropServices
public class Api {
    shared {
        @DllImport("native") public func Dll(in value int32) void;
        @LibraryImport("native") public func Lib(in value int32) void;
    }
}`, "NativeReadonly6599", false)
        let api = EmittedFixture.Load(producer).GetType("NativeReadonly6599.Api", throwOnError: true)!!
        using let resolver = ReferenceResolver.WithReferences([]string{producer})
        let parameter = api.GetMethod(name)!!.GetParameters()[0]
        Assert.Equal(RefKind.In, RefCapabilities.GetParameterRefKind(parameter))
        Assert.Contains(
            parameter.GetCustomAttributesData(),
            (a CustomAttributeData) ->
            a.AttributeType.FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
        )
        if mode == MetadataModelMode.Handles {
            Assert.True(resolver.TryResolveTypeSymbol("NativeReadonly6599.Api", out var symbol))
            let type = Assert.IsType[MetadataTypeSymbol](symbol)
            let handleParameter = type.GetMethods(name).Single().Signature.Parameters[0]
            Assert.Equal(RefKind.In, DeclarationBinderHandleQueries.GetMetadataParameterRefKind(handleParameter))
        }
        let (code, diagnostics) = fixture.TryCompile(`import NativeReadonly6599
func Call(in value int32) {
    Api.Dll(in value)
    Api.Lib(in value)
    Api.Dll(value)
    Api.Lib(value)
}`, "nativeconsumer6599", false, "/r:" + producer)
        Assert.True(code == 0, diagnostics)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ReadonlySlotImplementedByIn_EmitsMatchingSignature(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace Slots6599 {
    public abstract class Base { public abstract int Read(ref readonly int value); }
    public interface I { int Read(ref readonly int value); }
    public interface IGeneric<T> { int Read(ref readonly T value); }
}`, "Slots6599")
        let output = fixture.Compile(`import System
import Slots6599
public class Derived : Base { public override func Read(in value int32) int32 -> value + 1 }
public class Impl : I { public func Read(in value int32) int32 -> value + 2 }
public class Generic : IGeneric[int32] { public func Read(in value int32) int32 -> value + 3 }
let d Base = Derived()
let i I = Impl()
let g IGeneric[int32] = Generic()
var value = 40
Console.WriteLine(d.Read(in value))
Console.WriteLine(i.Read(in value))
Console.WriteLine(g.Read(in value))`, "slotconsumer6599", true, "/r:" + producer)
        Assert.Equal("41\n42\n43\n", fixture.Run(output))
        let assembly = EmittedFixture.LoadTogether(producer, output)[1]
        for name in[]string{"Derived", "Impl", "Generic"} {
            let method = assembly.GetTypes().Single((t Type) -> t.Name == name).GetMethod("Read")!!
            let modifiers = method.GetParameters()[0].GetRequiredCustomModifiers()
            Assert.Contains(
                modifiers,
                (modifier Type) -> modifier.FullName == "System.Runtime.InteropServices.InAttribute"
            )
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ReadonlyIndexerSlotImplementedByIn_Dispatches(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace IndexSlots6599 {
    public class Base { public int this[ref readonly int i] => i + 4; }
    public interface I { int this[ref readonly int i] { get; } }
}`, "IndexSlots6599")
        let output = fixture.Compile(`import System
import IndexSlots6599
public interface ISource { prop this[in i int32] int32 { get; } }
public class Inherited : Base, ISource { }
public class Implementer : I { public prop this[in i int32] int32 { get -> i + 5 } }
func Generic[T I](v T, in index int32) int32 -> v[in index]
let a ISource = Inherited()
let b I = Implementer()
let direct = Base()
var value = 40
Console.WriteLine(a[in value])
Console.WriteLine(b[in value])
Console.WriteLine(direct[in value])
Console.WriteLine(direct[ref value])
Console.WriteLine(Generic(Implementer(), in value))`, "indexslotsconsumer6599", true, "/r:" + producer)
        Assert.Equal("44\n45\n44\n44\n45\n", fixture.Run(output))
    }

    @Theory
    @InlineData("ref", MetadataModelMode.Mlc)
    @InlineData("out", MetadataModelMode.Mlc)
    @InlineData("ref", MetadataModelMode.Handles)
    @InlineData("out", MetadataModelMode.Handles)
    func WritableParametersDoNotImplementReadonlySlots(modifier string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace SlotsNegative6599 {
    public interface I { int Read(ref readonly int value); }
}`, "SlotsNegative6599")
        let source = "import SlotsNegative6599\npublic class Impl : I { public func Read(" +
            modifier +
            " value int32) int32 -> 1 }"
        let (code, output) = fixture.TryCompile(source, "badslot6599", false, "/r:" + producer)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0187", output)
    }

    @Theory
    @InlineData("RequiresLocation", MetadataModelMode.Mlc)
    @InlineData("IsReadOnly", MetadataModelMode.Mlc)
    @InlineData("ScopedRef", MetadataModelMode.Mlc)
    @InlineData("RequiresLocation", MetadataModelMode.Handles)
    @InlineData("IsReadOnly", MetadataModelMode.Handles)
    @InlineData("ScopedRef", MetadataModelMode.Handles)
    func CompilerOwnedRefMarker_OnParameter_IsRejected(marker string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.CompilerServices\npublic func Evil(@" +
            marker +
            " ref value int32) void { value = 42 }"
        let (code, output) = fixture.TryCompile(source, "badmarker6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(2,18,", output)
        Assert.Contains("error GS0700", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "badmarker6599.dll")))
    }

    @Theory
    @InlineData("RequiresLocation", MetadataModelMode.Mlc)
    @InlineData("IsReadOnly", MetadataModelMode.Mlc)
    @InlineData("RequiresLocation", MetadataModelMode.Handles)
    @InlineData("IsReadOnly", MetadataModelMode.Handles)
    func WritableProducerCannotMasqueradeAsReadonly(marker string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "package Unsafe6599\nimport System.Runtime.CompilerServices\npublic class Api { shared { public func Evil(@" +
            marker +
            " ref value int32) { value = 42 } } }"
        let (code, output) = fixture.TryCompile(source, "Unsafe6599", false)
        if code == 0 {
            let producer = Path.Combine(fixture.Directory, "Unsafe6599.dll")
            let consumer = fixture.Compile(`package Consumer6599
import System
import Unsafe6599
func Run() {
    var value = 1
    let ref readonly observed = value
    Api.Evil(in observed)
    Console.WriteLine(value)
}
Run()`, "badconsumer6599", true, "/r:" + producer)
            Assert.Equal("42\n", fixture.Run(consumer))
        }
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0700", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Unsafe6599.dll")))
    }

    @Theory
    @InlineData("RequiresLocation")
    @InlineData("IsReadOnly")
    @InlineData("ScopedRef")
    func SourceDefinedReservedRefMarker_IsRejected(marker string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "package System.Runtime.CompilerServices\nimport System\npublic class " +
            marker +
            "Attribute : Attribute {}\npublic func Evil(@" +
            marker +
            " ref value int32) {}"
        let (code, output) = fixture.TryCompile(source, "sourcebadmarker6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,18,", output)
        Assert.Contains("error GS0700", output)
    }

    @Fact
    func UnrelatedSameNamedAttribute_IsAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        fixture.Compile(`package Example
import System
public class RequiresLocationAttribute : Attribute {}
public func Test(@RequiresLocation ref value int32) {}`, "unrelatedmarker6599", false)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func RefReadonlyConvertedConstants_AreAccepted(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace ReadonlyConstants6599 {
    public class Api {
        public long Long(ref readonly long value) => value;
        public byte Byte(ref readonly byte value) => value;
    }
}`, "ReadonlyConstants6599")
        let (code, output) = fixture.TryCompile(`import System
import ReadonlyConstants6599
let api = Api()
Console.WriteLine(api.Long(42))
Console.WriteLine(api.Byte(42))`, "readonlyconstantsconsumer6599", true, "/r:" + producer)
        Assert.True(code == 0, output)
        Assert.Equal(2, output.Split("warning GS0657", StringSplitOptions.None).Length - 1)
        Assert.Equal("42\n42\n", fixture.Run(Path.Combine(fixture.Directory, "readonlyconstantsconsumer6599.dll")))
        let (explicitCode, explicitOutput) = fixture.TryCompile(`import ReadonlyConstants6599
let api = Api()
var value int64 = 42
api.Long(in value)
api.Long(ref value)`, "readonlyexplicit6599", true, "/r:" + producer)
        Assert.True(explicitCode == 0, explicitOutput)
        Assert.DoesNotContain("GS0657", explicitOutput)
        let refs = cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES"))
            .Split(Path.PathSeparator)
            .Select(
                (path string) -> cast[Microsoft.CodeAnalysis.MetadataReference](
                    Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(path)
                )
            )
        let cs = CSharpCompilation.Create(
            "ReadonlyConstantsOracle6599",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`class Api {
    long Long(ref readonly long value) => value;
    byte Byte(ref readonly byte value) => value;
    void Test() { Long(42); Byte(42); }
}`)},
            refs,
            CSharpCompilationOptions(Microsoft.CodeAnalysis.OutputKind.DynamicallyLinkedLibrary)
        )
        Assert.Equal(
            2,
            cs.GetDiagnostics().Count((diagnostic Microsoft.CodeAnalysis.Diagnostic) -> diagnostic.Id == "CS9193")
        )
    }

    @Fact
    func InOutRef_IsNotAnOutDeconstructionSlot() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`using System.Runtime.InteropServices;
namespace DeconstructDirections6599 {
    public class Bad {
        public void Deconstruct([In, Out] ref int left, out int right) { left++; right = 2; }
    }
    public class Good {
        public void Deconstruct(out int left, out int right) { left = 1; right = 2; }
    }
}`, "DeconstructDirections6599")
        let good = fixture.Compile(`import System
import DeconstructDirections6599
let (a, b) = Good()
Console.WriteLine(a + b)`, "deconstructgood6599", true, "/r:" + producer)
        Assert.Equal("3" + Environment.NewLine, fixture.Run(good))
        let (code, output) = fixture.TryCompile(`import DeconstructDirections6599
let (a, b) = Bad()`, "deconstructbad6599", true, "/r:" + producer)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS", output)
    }

    @Theory
    @InlineData("public func M() void { }")
    @InlineData("public prop P int32 { get { return 1 } }")
    @InlineData("public prop P int32 { get; set; }")
    @InlineData("public event E System.EventHandler?")
    @InlineData("deinit { }")
    @InlineData("shared { public func M() void { } }")
    @InlineData("shared { @LibraryImport(\"native\") public func M() void; }")
    @InlineData("shared { var Value int32 = 1 }")
    func ComImportManagedMember_IsRejected(member string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            "public class Imported { " +
            member +
            " }"
        let (code, output) = fixture.TryCompile(source, "commember6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0654", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "commember6599.dll")))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ComImportPartialClass_RejectsManagedMembers(attributeOnFirst bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let attributes = "@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\") "
        let first = if attributeOnFirst { attributes } else { "" }
        let second = if attributeOnFirst { "" } else { attributes }
        let source = "import System.Runtime.InteropServices\n" +
            first +
            "public partial class Imported { }\n" +
            second +
            "public partial class Imported { public func M() void { } }"
        let (code, output) = fixture.TryCompile(source, "compartial6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0654", output)
    }

    @Theory
    @InlineData("open class Base { }", "Base")
    @InlineData("", "System.Exception")
    func ComImportExplicitBase_IsRejected(declaration string, baseType string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n" +
            declaration +
            "\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            "public class Imported : " +
            baseType +
            " { }"
        let (code, output) = fixture.TryCompile(source, "combase6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0656", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "combase6599.dll")))
    }

    @Fact
    func ComImportInterfaceImplementation_IsAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        fixture.Compile(`import System.Runtime.InteropServices
public interface IMarker { }
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public class Imported : IMarker { }`, "cominterface6599", false)
    }

    @Fact
    func ComImportAbstractAndExternMembers_AreAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let path = fixture.Compile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public abstract class Imported {
    public open func M() void;
    public abstract prop P int32 { get; set; }
    public open prop Q int32 { get; }
    shared { @DllImport("native") public func F() void; }
}`, "comabstract6599", false)
        using let pe = PEReader(File.OpenRead(path))
        let md = pe.GetMetadataReader()
        let methods = md.MethodDefinitions.Select(md.GetMethodDefinition).ToArray()
        for name in[]string{"M", "get_P", "set_P", "get_Q"} {
            let method = methods.Single((m MethodDefinition) -> md.GetString(m.Name) == name)
            Assert.True((method.Attributes & MethodAttributes.Abstract) != 0)
            Assert.Equal(0, method.RelativeVirtualAddress)
        }
        let external = methods.Single((m MethodDefinition) -> md.GetString(m.Name) == "F")
        Assert.True((external.Attributes & MethodAttributes.PinvokeImpl) != 0)
    }

    @Theory
    @InlineData("struct Inner { var Number int32 }")
    @InlineData("struct Inner { var Number int32 }\nstruct Outer { var Value Inner }")
    func ComImportPlainStructField_DoesNotRequireInitialization(declaration string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let fieldType = if declaration.Contains("Outer") { "Outer" } else { "Inner" }
        let source = "import System.Runtime.InteropServices\n" +
            declaration +
            "\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            "public class Imported { var Value " +
            fieldType +
            " }"
        fixture.Compile(source, "complainstruct6599", false)
    }

    @Theory
    @InlineData("var Value []int32", "")
    @InlineData("var Value Outer", "struct Outer { var Nested Inner }\nstruct Inner { var Items []int32 }")
    @InlineData("var Value Outer", "struct Inner { var Items []int32 }\nstruct Outer { var Nested Inner }")
    func ComImportNestedStructWithMagicField_RequiresInitialization(field string, declarations string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            "public class Imported { " +
            field +
            " }\n" +
            declarations
        let (code, output) = fixture.TryCompile(source, "commagicstruct6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0653", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "commagicstruct6599.dll")))
    }

    @Theory
    @InlineData("func M() void { }")
    @InlineData("prop P int32 { get { return 1 } }")
    func ComImportInterfaceManagedMember_IsRejected(member string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Runtime.InteropServices\n@ComImport @Guid(\"A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10\")\n" +
            "public interface Imported {\n    " +
            member +
            "\n}"
        let (code, output) = fixture.TryCompile(source, "cominterfacemember6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,10,4,11): error GS0654", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "cominterfacemember6599.dll")))
    }

    @Fact
    func ComImportInterfaceEventAccessor_IsRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public interface Imported {
    event E System.EventHandler { add { } remove { } }
}`, "comevent6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,11,4,12): error GS0654", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "comevent6599.dll")))
    }

    @Fact
    func ComImportInterfaceStaticInitializer_IsRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public interface Imported {
    shared { var Value int32 = 1 }
}`, "cominterfaceinit6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,18,3,26): error GS0654", output)
    }

    @Fact
    func ComImportTopLevelConversion_IsRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public class Imported { }
public func operator implicit(value Imported) int32 { return 1 }`, "comconversion6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,13,4,24): error GS0654", output)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "comconversion6599.dll")))
    }

    @Fact
    func ComImportAttachedMethod_IsRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public class Imported { }
@ExtensionOwner(typeof(Imported))
func (receiver Imported) M() void { }`, "comextension6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(5,26,5,27): error GS0654", output)
    }

    @Fact
    func NestedComImportInterfaceManagedMember_IsRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Runtime.InteropServices
class Outer {
    @ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
    interface Imported { func M() void { } }
}`, "comnested6599", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,31,4,32): error GS0654", output)
    }

    @Fact
    func ComImportInterfaceAbstractMembers_AreAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        fixture.Compile(`import System.Runtime.InteropServices
@ComImport @Guid("A9D50311-2EAA-4C5B-BF41-3F8D8EBC4F10")
public interface Imported { func M() void; prop P int32 { get; set; } event E System.EventHandler }`, "cominterfaceslots6599", false)
    }

    @Fact
    func LibraryImport_OptionalString_DefaultOnlyOnWrapper() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let path = fixture.Compile(`import System.Runtime.InteropServices
@LibraryImport("native", StringMarshalling: StringMarshalling.Utf8)
public func Test(@In value string = "hello") void;`, "libdefault6599", false)
        using let pe = PEReader(File.OpenRead(path))
        let md = pe.GetMetadataReader()
        let methods = md.MethodDefinitions.Select(md.GetMethodDefinition).ToArray()
        let outer = methods.Single((m MethodDefinition) -> md.GetString(m.Name) == "Test")
        let inner = methods.Single((m MethodDefinition) -> md.GetString(m.Name).Contains("PInvoke"))
        let wrapperParam = outer.GetParameters().Select(md.GetParameter).Single((p Parameter) -> p.SequenceNumber == 1)
        let innerParam = inner.GetParameters().Select(md.GetParameter).Single((p Parameter) -> p.SequenceNumber == 1)
        Assert.True((wrapperParam.Attributes & ParameterAttributes.HasDefault) != 0)
        Assert.False(wrapperParam.GetDefaultValue().IsNil)
        let constant = md.GetConstant(wrapperParam.GetDefaultValue())
        Assert.Equal(ConstantTypeCode.String, constant.TypeCode)
        Assert.Equal("hello", System.Text.Encoding.Unicode.GetString(md.GetBlobBytes(constant.Value)))
        Assert.True((innerParam.Attributes & ParameterAttributes.In) != 0)
        Assert.True((innerParam.Attributes & ParameterAttributes.HasDefault) == 0)
        Assert.True(innerParam.GetDefaultValue().IsNil)
    }

    @Fact
    func LibraryImport_OutArray_ReachesHiddenParameter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let path = fixture.Compile(`import System.Runtime.InteropServices
@LibraryImport("native", EntryPoint: "test")
public func Test(@Out @MarshalAs(UnmanagedType.LPArray, SizeParamIndex: 1) values []bool, count int32) void;`, "libimport6599", false)
        using let pe = PEReader(File.OpenRead(path))
        let md = pe.GetMetadataReader()
        let inner = md
            .MethodDefinitions
            .Select(md.GetMethodDefinition)
            .Single((m MethodDefinition) -> md.GetString(m.Name).Contains("PInvoke"))
        let parameter = inner
            .GetParameters()
            .Select(md.GetParameter)
            .Single((p Parameter) -> md.GetString(p.Name) == "values")
        Assert.True((parameter.Attributes & ParameterAttributes.Out) != 0)
        Assert.True((parameter.Attributes & ParameterAttributes.HasFieldMarshal) != 0)
        Assert.False(parameter.GetMarshallingDescriptor().IsNil)
        Assert.Equal(0x2a, int32(md.GetBlobBytes(parameter.GetMarshallingDescriptor())[0]))
    }

    private func AssertParameterFlags(expected ParameterInfo, actualMetadata MetadataReader, actual ParameterInfo) {
        let flags = ParameterAttributes.In | ParameterAttributes.Out | ParameterAttributes.Optional
        Assert.Equal(expected.Attributes & flags, actual.Attributes & flags)
        Assert.True(actual.IsOptional)
        AssertNoPseudoAttribute(actualMetadata, actual.MetadataToken, "System.Runtime.InteropServices.InAttribute")
        AssertNoPseudoAttribute(actualMetadata, actual.MetadataToken, "System.Runtime.InteropServices.OutAttribute")
        AssertNoPseudoAttribute(
            actualMetadata,
            actual.MetadataToken,
            "System.Runtime.InteropServices.OptionalAttribute"
        )
    }

    private func AssertNoPseudoAttribute(metadata MetadataReader, token int32, fullName string) {
        let handle = MetadataTokens.EntityHandle(token)
        let attributes = metadata.GetCustomAttributes(handle)
        Assert.DoesNotContain(
            attributes.Select(metadata.GetCustomAttribute),
            (attribute CustomAttribute) -> {
                if attribute.Constructor.Kind != HandleKind.MemberReference {
                    return false
                }
                let constructor = metadata.GetMemberReference(MemberReferenceHandle(attribute.Constructor))
                if constructor.Parent.Kind != HandleKind.TypeReference {
                    return false
                }
                let type = metadata.GetTypeReference(TypeReferenceHandle(constructor.Parent))
                return metadata.GetString(type.Namespace) + "." + metadata.GetString(type.Name) == fullName
            }
        )
    }
}
