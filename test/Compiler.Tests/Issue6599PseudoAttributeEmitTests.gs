// <copyright file="Issue6599PseudoAttributeEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Tests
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

        let typeFlags = TypeAttributes.Serializable | TypeAttributes.SpecialName | TypeAttributes.Import
        Assert.Equal(csPayload.Attributes & typeFlags, gsPayload.Attributes & typeFlags)
        Assert.True(gsPayload.IsSerializable)
        AssertNoPseudoAttribute(gsMetadata, gsPayload.MetadataToken, "System.SerializableAttribute")
        AssertNoPseudoAttribute(
            gsMetadata,
            gsPayload.MetadataToken,
            "System.Runtime.CompilerServices.SpecialNameAttribute"
        )

        let gsField = gsPayload.GetField("Field")!!
        let csField = csPayload.GetField("Field")!!
        let fieldFlags = FieldAttributes.NotSerialized | FieldAttributes.SpecialName
        Assert.Equal(csField.Attributes & fieldFlags, gsField.Attributes & fieldFlags)
        Assert.True(gsField.IsNotSerialized)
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
        Assert.Contains("(2,1,2,11): error GS0651", output)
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
        let mask = FieldAttributes.NotSerialized | FieldAttributes.SpecialName
        Assert.Equal(csField.Attributes & mask, gsField.Attributes & mask)
        Assert.Empty(gsField.GetCustomAttributes())
    }

    @Theory
    @InlineData("@In out value int32", "value = 0", "(2,17,2,20): error GS0652")
    @InlineData("@Out in value int32", "", "(2,17,2,21): error GS0652")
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
