// <copyright file="Issue4675RecordLiteralDefaultsEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import GSharp.Tests
import Xunit
import GSharp.Compiler.Tests

class Issue4675RecordLiteralDefaultsEmitTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func RequiredImportedStructPrimary_RejectsFailedRecipeBeforeDefault(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "RequiredPrimary5425.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|struct|0|")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554434|Bad:rect1,Good:slice")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|class|1|Value:67108867")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554435|Value:struct")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554436|class|1|Value:67108869")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554436|Value:struct")]
namespace RequiredPrimary5425;
public struct Inner {
    public int[,] Bad;
    public int[] Good;
}
public class Holder<T> {
    public Inner Value;
    public int Tag;
    public Holder(Inner Value = default) {
        this.Value = Value;
        if (this.Value.Good is null) {
            this.Value.Bad = new int[0,0];
            this.Value.Good = new int[0];
        }
    }
}
public class Optional<T> {
    public Inner? Value;
    public int Tag;
    public Optional(Inner? Value = null) { this.Value = Value; }
}`, "RequiredPrimary5425", reference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        for (source, span) in[](string, string){
            ("data struct Local(Value Inner)\nlet value = Local{}", "(3,13,3,18)"),
            ("data class Local(Value Inner)\nlet value = Local{}", "(3,13,3,18)"),
            ("class Local(Value Inner)\nlet value = Local{}", "(3,13,3,18)"),
            ("data struct Local[T](Value T)\nlet value = Local[Inner]{}", "(3,13,3,18)"),
            ("data class Local[T](Value T)\nlet value = Local[Inner]{}", "(3,13,3,18)"),
            ("let value = Holder[int32]{}", "(2,13,2,19)"),
            ("data struct Source(Tag int32)\nlet value = Holder[int32]{...Source{Tag: 7}}", "(3,13,3,19)")
        } {
            let rejectedReference = System.IO.Path.Combine(fixture.Directory, "RequiredPrimary.ref.dll")
            let pdb = System.IO.Path.Combine(fixture.Directory, "RequiredPrimary.pdb")
            let (code, output) = fixture.TryCompile(
                "import RequiredPrimary5425\n" + source,
                "RequiredPrimary",
                true,
                "/r:" + selected,
                "/refout:" + rejectedReference,
                "/debug:portable",
                "/pdb:" + pdb
            )
            Assert.Equal(1, code)
            Assert.True(
                output.Contains("RequiredPrimary.gs" + span + ": error GS0267", StringComparison.Ordinal),
                output
            )
            Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "RequiredPrimary.dll")))
            Assert.False(System.IO.File.Exists(rejectedReference))
            Assert.False(System.IO.File.Exists(pdb))
        }
        let controls = fixture.Compile(`import RequiredPrimary5425
data struct Local(Value Inner)
data class Class(Value Inner)
data struct Generic[T](Value T)
data struct Nullable(Value Inner?)
data class NullableClass(Value Inner?)
data struct Source(Tag int32)
let input = Inner{Bad: [0,0]int32, Good: []int32{}}
System.Console.WriteLine(Local{Value: input}.Value.Good.Length)
System.Console.WriteLine(Class{Value: input}.Value.Good.Length)
System.Console.WriteLine(Generic[Inner]{Value: input}.Value.Good.Length)
System.Console.WriteLine(Holder[int32]{Value: input}.Value.Good.Length)
System.Console.WriteLine(Holder[int32]{...Source{Tag: 7}, Value: input}.Value.Good.Length)
System.Console.WriteLine(Holder[int32]().Value.Good.Length)
System.Console.WriteLine(System.Object.ReferenceEquals(Nullable{}.Value, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(NullableClass{}.Value, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(Optional[int32]{}.Value, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(Optional[int32]{...Source{Tag: 7}}.Value, nil))
`, "RequiredPrimaryControls", true, "/r:" + selected)
        VerifyPrimaryShapeIl(controls, []string{contract})
        Assert.Equal("0\n0\n0\n0\n0\n0\nTrue\nTrue\nTrue\nTrue\n", fixture.Run(controls))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedStructMarker_NullableOnlyClosureKeepsLegitimateDefault(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        for kind in[]string{"rect1", "slice"} {
            let reference = System.IO.Path.Combine(fixture.Directory, "NullableClosure5425.ref.dll")
            let contract = fixture.CompileCSharpWithReference((`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|struct|0|")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554434|Items:KIND")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|struct|1|Value:67108866")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554435|Value:struct")]
namespace NullableClosure5425;
public struct Inner { public int[]? Items; }
public struct Outer<T> {
    public Inner Value;
    public Outer(Inner Value) { this.Value = Value; }
}
`).Replace("KIND", kind, StringComparison.Ordinal), "NullableClosure5425", reference)
            VerifyPrimaryShapeIl(contract)
            VerifyPrimaryShapeIl(reference)
            let selected = if referenceAssembly {
                reference
            } else {
                contract
            }
            let controls = fixture.Compile(`import NullableClosure5425
System.Console.WriteLine(System.Object.ReferenceEquals(Inner{}.Items, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(Outer[int32]{}.Value.Items, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(Outer[int32]{Value: Inner{}}.Value.Items, nil))
System.Console.WriteLine(System.Object.ReferenceEquals(Outer[int32](Inner{}).Value.Items, nil))
`, "NullableClosure", true, "/r:" + selected)
            VerifyPrimaryShapeIl(controls, []string{contract})
            Assert.Equal("True\nTrue\nTrue\nTrue\n", fixture.Run(controls))
        }
        for carrier in[]string{"struct", "class"} {
            let reference = System.IO.Path.Combine(fixture.Directory, "RequiredNestedShape5425.ref.dll")
            let contract = fixture.CompileCSharpWithReference((`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|CARRIER|0|")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|struct|1|Value:67108866")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554435|Value:struct")]
namespace RequiredNestedShape5425;
public CARRIER Inner {
    public int[] Items;
    public Inner() { Items = new int[0]; }
}
public struct Outer<T> {
    public Inner Value;
    public Outer(Inner Value) { this.Value = Value; }
}
`).Replace("CARRIER", carrier, StringComparison.Ordinal), "RequiredNestedShape5425", reference)
            VerifyPrimaryShapeIl(contract)
            VerifyPrimaryShapeIl(reference)
            let selected = if referenceAssembly {
                reference
            } else {
                contract
            }
            let rejectedReference = System.IO.Path.Combine(fixture.Directory, "RequiredNestedShape.ref.dll")
            let pdb = System.IO.Path.Combine(fixture.Directory, "RequiredNestedShape.pdb")
            let (code, output) = fixture.TryCompile(
                "import RequiredNestedShape5425\nlet value = Outer[int32]{}",
                "RequiredNestedShape",
                true,
                "/r:" + selected,
                "/refout:" + rejectedReference,
                "/debug:portable",
                "/pdb:" + pdb
            )
            Assert.Equal(1, code)
            Assert.Contains("RequiredNestedShape.gs(2,13,2,18): error GS0267", output)
            Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "RequiredNestedShape.dll")))
            Assert.False(System.IO.File.Exists(rejectedReference))
            Assert.False(System.IO.File.Exists(pdb))
        }
    }

    private func VerifyPrimaryShapeIl(assemblyPath string, additionalReferences []?string = nil) {
        Assert.NotEqual("1", Environment.GetEnvironmentVariable("GSHARP_SKIP_ILVERIFY"))
        IlVerifier.Verify(
            assemblyPath,
            additionalReferences,
            report: (details string) -> Assert.Contains(
                "${Environment.NewLine}raw exit: 0${Environment.NewLine}",
                details
            )
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedDataStructPrimaryMarker_UnusableRecipeCannotUseGenericZero(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        for (kind, carrier, input) in[](string, string, string){
            ("rect1", "int[,]", "[0,0]int32"),
            ("rect3", "int[,]", "[0,0]int32"),
            ("rect2", "int[]", "[]int32{7}"),
            ("slice", "int[,]", "[0,0]int32"),
            ("arr-1", "int[]", "[]int32{7}"),
            ("unknown", "int[,]", "[0,0]int32"),
            ("unknown", "System.Collections.Generic.Dictionary<string, int>", "map[string,int32]{}"),
            ("unknown", "System.Collections.Generic.IEnumerable<int>", "[]int32{7}"),
            ("", "int[]", "[]int32{7}")
        } {
            let reference = System.IO.Path.Combine(fixture.Directory, "StructMarker5425.ref.dll")
            let marker = if kind.Length == 0 {
                ""
            } else {
                "[assembly: AssemblyMetadata(\"GSharp.MagicCollectionFields\", \"33554434|Items:" + kind + "\")]"
            }
            let contract = fixture.CompileCSharpWithReference((`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|struct|1|Items:67108865")]
MARKER
namespace StructMarker5425;
public struct Box<T> {
    public CARRIER Items;
    public Box(CARRIER Items) { this.Items = Items; }
}
`).Replace(
                        "MARKER",
                        marker,
                        StringComparison.Ordinal
                    ).Replace("CARRIER", carrier, StringComparison.Ordinal), "StructMarker5425", reference)
            VerifyPrimaryShapeIl(contract)
            VerifyPrimaryShapeIl(reference)
            let selected = if referenceAssembly {
                reference
            } else {
                contract
            }
            let rejectedReference = System.IO.Path.Combine(fixture.Directory, "MarkerOmission.ref.dll")
            let pdb = System.IO.Path.Combine(fixture.Directory, "MarkerOmission.pdb")
            let (code, output) = fixture.TryCompile(
                "import StructMarker5425\nlet value = Box[int32]{}",
                "MarkerOmission",
                true,
                "/r:" + selected,
                "/refout:" + rejectedReference,
                "/debug:portable",
                "/pdb:" + pdb
            )
            Assert.Equal(1, code)
            Assert.Contains("MarkerOmission.gs(2,13,2,16): error GS0267", output)
            Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "MarkerOmission.dll")))
            Assert.False(System.IO.File.Exists(rejectedReference))
            Assert.False(System.IO.File.Exists(pdb))
            let controls = fixture.Compile(
                (
                    "import StructMarker5425\n" +
                        "let value = Box[int32]{Items: INPUT}\n" +
                        "System.Console.WriteLine(System.Object.ReferenceEquals(value.Items, nil))\n" +
                        "let call = Box[int32](INPUT)\n" +
                        "System.Console.WriteLine(System.Object.ReferenceEquals(call.Items, nil))\n"
                ).Replace("INPUT", input, StringComparison.Ordinal),
                "MarkerControls",
                true,
                "/r:" + selected
            )
            VerifyPrimaryShapeIl(controls, []string{contract})
            Assert.Equal("False\nFalse\n", fixture.Run(controls))
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedStructMarkerClosure_UnusableRecipeFailsAtZeroConsumers(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "StructClosure5425.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|struct|0|")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554434|Bad:rect1,Good:slice")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|struct|1|Value:67108867")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554435|Value:struct")]
namespace StructClosure5425;
public struct Inner {
    public int[,] Bad;
    public int[] Good;
}
public struct Outer<T> {
    public Inner Value;
    public Outer(Inner Value) { this.Value = Value; }
}`, "StructClosure5425", reference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        for (source, span) in[](string, string){
            ("let value = Outer[int32]{}", "(2,13,2,18)"),
            ("let value = Inner{}", "(2,13,2,18)"),
            ("var value Inner", "(2,1,2,16)"),
            ("data struct Local { public var Value Inner }", "(2,21,2,43)"),
            ("data struct Local { shared { public var Value Inner } }", "(2,30,2,52)")
        } {
            let rejectedReference = System.IO.Path.Combine(fixture.Directory, "MarkerClosure.ref.dll")
            let pdb = System.IO.Path.Combine(fixture.Directory, "MarkerClosure.pdb")
            let (code, output) = fixture.TryCompile(
                "import StructClosure5425\n" + source,
                "MarkerClosure",
                true,
                "/r:" + selected,
                "/refout:" + rejectedReference,
                "/debug:portable",
                "/pdb:" + pdb
            )
            Assert.Equal(1, code)
            Assert.True(output.Contains("MarkerClosure.gs" + span + ": error GS0267", StringComparison.Ordinal), output)
            Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "MarkerClosure.dll")))
            Assert.False(System.IO.File.Exists(rejectedReference))
            Assert.False(System.IO.File.Exists(pdb))
        }
        let controlsReference = System.IO.Path.Combine(fixture.Directory, "StructZeroControls5425.ref.dll")
        let controlsContract = fixture.CompileCSharpWithReference(`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|struct|1|Items:67108865")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|struct|1|Items:67108866")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554436|struct|1|Value:67108867")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554435|Items:rect1")]
namespace StructZeroControls5425;
public struct Rect {
    public int[,] Items;
    public Rect(int[,] Items) { this.Items = Items; }
}
public struct Nullable {
    public int[]? Items;
    public Nullable(int[]? Items = null) { this.Items = Items; }
}
public struct Scalar {
    public int Value;
    public Scalar(int Value = 9) { this.Value = Value; }
}`, "StructZeroControls5425", controlsReference)
        VerifyPrimaryShapeIl(controlsContract)
        VerifyPrimaryShapeIl(controlsReference)
        let controls = fixture.Compile(`import StructZeroControls5425
let rect = Rect{}
System.Console.WriteLine(rect.Items.GetLength(0))
System.Console.WriteLine(rect.Items.GetLength(1))
System.Console.WriteLine(System.Object.ReferenceEquals(Nullable{}.Items, nil))
System.Console.WriteLine(Scalar{}.Value)
System.Console.WriteLine(Scalar().Value)
`, "MarkerlessControls", true, "/r:" +
                if referenceAssembly {
                    controlsReference
                } else {
                    controlsContract
                })
        VerifyPrimaryShapeIl(controls, []string{controlsContract})
        Assert.Equal("0\n0\nTrue\n0\n9\n", fixture.Run(controls))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedDataClassLegacyPrimaryStorage_RejectsInheritedProperty(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let baseContract = fixture.CompileCSharp(`namespace LegacyStorage5425;
public class Base {
    public int Value { get; }
    public Base(int value) { Value = value; }
}`, "LegacyStorageBase5425")
        let reference = System.IO.Path.Combine(fixture.Directory, "LegacyStorage5425.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|class|1|Value:0")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554435|class|1|Value:0")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554436|class|1|Value:0")]
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554437|class|1|Value:0")]
namespace LegacyStorage5425;
public class Box : Base {
    public Box(int Value) : base(Value) { }
}
public class Own {
    public int Value { get; }
    public Own(int Value = 9) { this.Value = Value; }
}
public class OwnField {
    public readonly int Value;
    public OwnField(int Value = 9) { this.Value = Value; }
}
public class OwnDualCtor {
    public int Value { get; }
    public OwnDualCtor() : this(0) { }
    public OwnDualCtor(int Value = 9) { this.Value = Value; }
}`, "LegacyStorage5425", reference, baseContract)
        VerifyPrimaryShapeIl(baseContract)
        VerifyPrimaryShapeIl(contract, []string{baseContract})
        VerifyPrimaryShapeIl(reference, []string{baseContract})
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let rejectedReference = System.IO.Path.Combine(fixture.Directory, "InheritedLegacy.ref.dll")
        let pdb = System.IO.Path.Combine(fixture.Directory, "InheritedLegacy.pdb")
        let (code, output) = fixture.TryCompile(
            "import LegacyStorage5425\nlet value = Box{}",
            "InheritedLegacy",
            true,
            "/r:" + baseContract,
            "/r:" + selected,
            "/refout:" + rejectedReference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        Assert.Equal(1, code)
        Assert.Contains("InheritedLegacy.gs(2,13,2,16): error GS0267", output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "InheritedLegacy.dll")))
        Assert.False(System.IO.File.Exists(rejectedReference))
        Assert.False(System.IO.File.Exists(pdb))
        let controls = fixture.Compile(`import LegacyStorage5425
System.Console.WriteLine(Own{}.Value)
System.Console.WriteLine(OwnField{}.Value)
System.Console.WriteLine(Own{Value: 7}.Value)
System.Console.WriteLine(OwnField{Value: 8}.Value)
System.Console.WriteLine(Own().Value)
System.Console.WriteLine(OwnField().Value)
System.Console.WriteLine(OwnDualCtor{}.Value)
System.Console.WriteLine(OwnDualCtor{Value: 7}.Value)
System.Console.WriteLine(OwnDualCtor().Value)
System.Console.WriteLine(OwnDualCtor(9).Value)
`, "LegacyOwnControls", true, "/r:" + baseContract, "/r:" + selected)
        VerifyPrimaryShapeIl(controls, []string{baseContract, contract})
        Assert.Equal("0\n0\n7\n8\n9\n9\n0\n7\n9\n9\n", fixture.Run(controls))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedDataClassPrimaryStorage_UsesDeclaringModule(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let baseContract = fixture.Compile(`package StorageBase5425
public open class Base {
    public var Other string = "base"
    public var OtherGeneric string = "generic"
    public var OtherSlice string = "slice"
    public var OtherFixed string = "fixed"
    public init() { }
    protected init(other Base) {
        Other = other.Other
        OtherGeneric = other.OtherGeneric
        OtherSlice = other.OtherSlice
        OtherFixed = other.OtherFixed
    }
}`, "StorageBase5425", false)
        let reference = System.IO.Path.Combine(fixture.Directory, "StorageProducer5425.ref.dll")
        let pdb = System.IO.Path.Combine(fixture.Directory, "StorageProducer5425.pdb")
        const producerSource = `package StorageProducer5425
import StorageBase5425
public data class Derived(Value int32) : Base() { }
public data class Generic[T](Value T) : Base() { }
public data class Slice[T](Items []T) : Base() { }
public data class Fixed[T](Items [3]T) : Base() { }`
        let producer = fixture.Compile(
            producerSource,
            "StorageProducer5425",
            false,
            "/r:" + baseContract,
            "/refout:" + reference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        let bytes = System.IO.File.ReadAllBytes(producer)
        let referenceBytes = System.IO.File.ReadAllBytes(reference)
        let pdbBytes = System.IO.File.ReadAllBytes(pdb)
        fixture.Compile(
            producerSource,
            "StorageProducer5425",
            false,
            "/r:" + baseContract,
            "/refout:" + reference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        Assert.Equal(bytes, System.IO.File.ReadAllBytes(producer))
        Assert.Equal(referenceBytes, System.IO.File.ReadAllBytes(reference))
        Assert.Equal(pdbBytes, System.IO.File.ReadAllBytes(pdb))
        let selected = if referenceAssembly {
            reference
        } else {
            producer
        }
        using let basePe = PEReader(System.IO.File.OpenRead(baseContract))
        using let producerPe = PEReader(System.IO.File.OpenRead(selected))
        let baseMetadata = basePe.GetMetadataReader()
        let producerMetadata = producerPe.GetMetadataReader()
        let foreign = baseMetadata.FieldDefinitions.First()
        let own = producerMetadata.FieldDefinitions.First()
        Assert.Equal(0x04000001, MetadataTokens.GetToken(foreign))
        Assert.Equal(MetadataTokens.GetToken(foreign), MetadataTokens.GetToken(own))
        Assert.NotEqual(
            baseMetadata.GetGuid(baseMetadata.GetModuleDefinition().Mvid),
            producerMetadata.GetGuid(producerMetadata.GetModuleDefinition().Mvid)
        )
        let inheritedField = baseMetadata.GetFieldDefinition(foreign)
        let primaryField = producerMetadata.GetFieldDefinition(own)
        Assert.Equal("Other", baseMetadata.GetString(inheritedField.Name))
        Assert.Equal("<Value>k__BackingField", producerMetadata.GetString(primaryField.Name))
        Assert.Equal(FieldAttributes.Private, primaryField.Attributes & FieldAttributes.FieldAccessMask)
        Assert.Equal([]uint8{0x06, 0x0e}, baseMetadata.GetBlobBytes(inheritedField.Signature))
        Assert.Equal([]uint8{0x06, 0x08}, producerMetadata.GetBlobBytes(primaryField.Signature))
        VerifyPrimaryShapeIl(baseContract)
        VerifyPrimaryShapeIl(producer, []string{baseContract})
        VerifyPrimaryShapeIl(reference, []string{baseContract})
        let consumer = fixture.Compile(`import StorageProducer5425
data struct Point(X int32)
func Build[T](value T) Generic[T] -> Generic[T]{Value: value}
let call = Derived(7)
System.Console.WriteLine(call.Value)
System.Console.WriteLine(call.Other)
System.Console.WriteLine(Derived{}.Value)
System.Console.WriteLine(Derived{Value: 11, Other: "changed"}.Other)
System.Console.WriteLine(Generic[int32](9).Value)
System.Console.WriteLine(Build[Point](Point{X: 13}).Value.X)
System.Console.WriteLine(Build[string?](nil).Value == nil)
System.Console.WriteLine(Slice[int32]{}.Items.Length)
System.Console.WriteLine(Fixed[int32]{}.Items.Length)
System.Console.WriteLine(Fixed[int32]{Items: [3]int32{2, 4, 6}}.Items[2])
`, "StorageConsumer5425", true, "/r:" + baseContract, "/r:" + selected)
        VerifyPrimaryShapeIl(consumer, []string{baseContract, producer})
        Assert.Equal("7\nbase\n0\nchanged\n9\n13\nTrue\n0\n3\n6\n", fixture.Run(consumer))
        let rejectedReference = System.IO.Path.Combine(fixture.Directory, "StorageRejected5425.ref.dll")
        let rejectedPdb = System.IO.Path.Combine(fixture.Directory, "StorageRejected5425.pdb")
        let (code, output) = fixture.TryCompile(
            "import StorageProducer5425\nlet value = Derived(\"wrong\")",
            "StorageRejected5425",
            true,
            "/r:" + baseContract,
            "/r:" + selected,
            "/refout:" + rejectedReference,
            "/debug:portable",
            "/pdb:" + rejectedPdb
        )
        Assert.Equal(1, code)
        Assert.Contains("StorageRejected5425.gs(2,21,2,28): error GS0154", output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "StorageRejected5425.dll")))
        Assert.False(System.IO.File.Exists(rejectedReference))
        Assert.False(System.IO.File.Exists(rejectedPdb))
    }

    @Fact
    func EmptyPrimaryList_SeparatesExplicitConstructionFromBareZeroInitialization() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package EmptyPrimaryDefaults
import System
class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
data struct Box() {
    private var Items []int32
    public var Marker int32 = Counter.Next()
    public prop Length int32 { get { return Items.Length } }
}
func Main() {
    let explicit = Box{}
    Console.WriteLine(explicit.Marker)
    Console.WriteLine(explicit.Length)
    Console.WriteLine(Counter.Count)
    var bare Box
    Console.WriteLine(bare.Marker)
    Console.WriteLine(bare.Length)
    Console.WriteLine(Counter.Count)
}`, "EmptyPrimaryDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`1
0
1
0
0
1
`, fixture.Run(dll))
        let assembly = EmittedFixture.Load(dll)
        let box Type? = assembly.GetType("EmptyPrimaryDefaults.Box", throwOnError: true)
        Assert.Single(box!!.GetConstructors())
        let boxHelper = Assert.Single(box!!.GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic))
        Assert.True(boxHelper.IsAssembly)
        Assert.Equal(typeof(bool), Assert.Single(boxHelper.GetParameters()).ParameterType)
    }

    @Fact
    func ComputedPositionalProperty_UsesPreparedPrimaryArgument() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package ComputedPrimaryDefaults
import System
data struct Item(Value int32) {
    private let Storage int32 = Value + 1
    public prop Value int32 -> Storage
}
func Main() {
    Console.WriteLine(Item{}.Value)
    Console.WriteLine(Item(8).Value)
}`, "ComputedPrimaryDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`1
9
`, fixture.Run(dll))
        let type Type? = EmittedFixture.Load(dll).GetType("ComputedPrimaryDefaults.Item", throwOnError: true)
        let constructor = Assert.Single(
            type!!.GetConstructors(),
            (constructor ConstructorInfo) -> constructor.GetParameters().Length == 1
        )
        Assert.Equal("Value", Assert.Single(constructor.GetParameters()).Name)
        Assert.Empty(type!!.GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic))
        let consumer = fixture.CompileCSharp(`using ComputedPrimaryDefaults;
public static class NamedConsumer
{
    public static int Run() => new Item(Value: 8).Value;
}`, "ComputedPrimaryDefaultsConsumer", dll)
        IlVerifier.Verify(consumer, additionalReferences: []string{dll})
        let loaded = EmittedFixture.LoadTogether(dll, consumer)
        Assert.Equal(9, loaded[1].GetType("NamedConsumer", throwOnError: true)!!.GetMethod("Run")!!.Invoke(nil, nil))
    }

    @Fact
    func ComputedPositionalProperty_AuthoredConstructorUsesPropertyForInitializers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package ComputedPrimaryAuthored
import System
data class Item(Value int32) {
    private let Saved int32 = Value + 1
    public prop Value int32 -> 41
    init(flag bool) { }
    public func Read() int32 -> Saved
}
func Main() {
    let item = Item(false)
    Console.WriteLine(item.Value)
    Console.WriteLine(item.Read())
}`, "ComputedPrimaryAuthored", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`41
42
`, fixture.Run(dll))
    }

    @Fact
    func EmptyDataClassPrimaryLiterals_ResolveTheDefaultConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package EmptyClassPrimary
import System
data class Empty()
data class Generic[T]()
func Main() {
    Console.WriteLine(Empty{} != nil)
    Console.WriteLine(Generic[int32]{} != nil)
}`, "EmptyClassPrimary", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`True
True
`, fixture.Run(dll))
    }

    @Theory
    @InlineData("data struct", "int64", "box.Value", "int64(9)")
    @InlineData("data class", "int64", "box.Value", "int64(9)")
    @InlineData("data struct", "Payload", "box.Value.Number", "Payload{Number: int64(9)}")
    @InlineData("data class", "Payload", "box.Value.Number", "Payload{Number: int64(9)}")
    @InlineData("data struct", "ImportedPayload", "box.Value.Number", "ImportedPayload{Number: int64(9)}")
    @InlineData("data class", "ImportedPayload", "box.Value.Number", "ImportedPayload{Number: int64(9)}")
    func OmittedArgument_IsPlanned_ExplicitCopyAndZeroControlsStayCorrect(
        kind string,
        parameterType string,
        read string,
        supplied string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contracts = if parameterType == "ImportedPayload" {
            []string{
                fixture.CompileCSharp(
                    "namespace DefaultContracts { public struct ImportedPayload { public long Number; } }",
                    "ImportedDefaultContract"
                )
            }
        } else {
            Array.Empty[string]()
        }
        let source = `package LiteralDefaults
import System
IMPORT
class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
struct Payload { public var Number int64 }
KIND Box(Value PARAMETER) {
    public var Marker int32 = Counter.Next()
    public var Items []int32
}
func Main() {
    let box = Box{}
    Console.WriteLine(READ)
    Console.WriteLine(box.Marker)
    Console.WriteLine(Counter.Count)
    let constructed = Box{Value: SUPPLIED}
    Console.WriteLine(EXPLICIT_READ)
    Console.WriteLine(constructed.Marker)
    Console.WriteLine(Counter.Count)
    let copied = constructed with {}
    Console.WriteLine(COPY_READ)
    Console.WriteLine(copied.Marker)
    Console.WriteLine(Counter.Count)
    BARE
}`.Replace(
                "KIND",
                kind,
                StringComparison.Ordinal
            ).Replace(
                "IMPORT",
                if parameterType == "ImportedPayload" {
                    "import DefaultContracts"
                } else {
                    string.Empty
                },
                StringComparison.Ordinal
            ).Replace(
                "PARAMETER",
                parameterType,
                StringComparison.Ordinal
            ).Replace(
                "EXPLICIT_READ",
                read.Replace("box.", "constructed.", StringComparison.Ordinal),
                StringComparison.Ordinal
            ).Replace(
                "COPY_READ",
                read.Replace("box.", "copied.", StringComparison.Ordinal),
                StringComparison.Ordinal
            ).Replace(
                "READ",
                read,
                StringComparison.Ordinal
            ).Replace(
                "SUPPLIED",
                supplied,
                StringComparison.Ordinal
            ).Replace(
                "BARE",
                if kind == "data struct" {
                    `var bare Box
Console.WriteLine(bare.Marker)
Console.WriteLine(bare.Items.Length)
Console.WriteLine(Counter.Count)`
                } else {
                    string.Empty
                },
                StringComparison.Ordinal
            )
        let dll = fixture.Compile(
            source,
            "LiteralDefaults",
            true,
            Array.ConvertAll(contracts, (path string) -> ("/r:" + path))
        )
        IlVerifier.Verify(dll, additionalReferences: contracts)
        Assert.Equal(`0
1
1
9
2
2
9
2
2
` + (
                    if kind == "data struct" {
                        `0
0
2
`
                    } else {
                        string.Empty
                    }
                ), fixture.Run(dll))
    }

    @Theory
    @InlineData("data struct")
    @InlineData("data class")
    func OpenGenericDefaults_ArePlannedForEveryInstantiation(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package GenericLiteralDefaults
import System
struct Payload { public var Number int64 }
KIND Box[T](Value T)
func make[T](useDefault bool, supplied T) Box[T] {
    if useDefault { return Box[T]{} }
    return Box[T]{Value: supplied}
}
func Main() {
    Console.WriteLine(make[int64](true, int64(9)).Value)
    Console.WriteLine(make[int64](false, int64(9)).Value)
    Console.WriteLine(make[Payload](true, Payload{Number: int64(8)}).Value.Number)
    Console.WriteLine(make[Payload](false, Payload{Number: int64(8)}).Value.Number)
}`.Replace("KIND", kind, StringComparison.Ordinal), "GenericLiteralDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
9
0
8
`, fixture.Run(dll))
    }

    @Theory
    @InlineData("data struct")
    @InlineData("data class")
    func AsyncAndIteratorDefaults_StayInTheRewrittenPlannedBody(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package LoweredLiteralDefaults
import System
import System.Threading.Tasks
KIND Box(Value int64, Other int32)
async func make() Box { return Box{Other: await Task.FromResult(7)} }
func stream() sequence[Box] { yield Box{Other: 9} }
func Main() {
    let box = make().GetAwaiter().GetResult()
    Console.WriteLine(box.Value)
    Console.WriteLine(box.Other)
    for item in stream() {
        Console.WriteLine(item.Value)
        Console.WriteLine(item.Other)
    }
}`.Replace("KIND", kind, StringComparison.Ordinal), "LoweredLiteralDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
7
0
9
`, fixture.Run(dll))
    }

    @Theory
    @InlineData("data struct")
    @InlineData("data class")
    func ExpressionTrees_ConsumeThePreparedDefaultAndExplicitArguments(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeLiteralDefaults
import System
import System.Linq.Expressions
KIND Box(Value int64, Other int32)
func Main() {
    let tree Expression[Func[Box]] = () -> Box{Other: 7}
    let box = tree.Compile()()
    Console.WriteLine(box.Value)
    Console.WriteLine(box.Other)
}`.Replace("KIND", kind, StringComparison.Ordinal), "TreeLiteralDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
7
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_NestedPositionalDefault_UsesTheZeroHelper() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeNestedZeroDefaults
import System
import System.Linq.Expressions
data struct Inner(Value int32) {
    public var Items []int32
    public prop Length int32 { get { return Items.Length } }
}
data class Box(Item Inner)
func Main() {
    let tree Expression[Func[Box]] = () -> Box{}
    let box = tree.Compile()()
    Console.WriteLine(box.Item.Value)
    Console.WriteLine(box.Item.Length)
}`, "TreeNestedZeroDefaults", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
0
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_ClosedGenericZero_AssignsRetainedStorageWithoutConstructorLookup() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeClosedGenericZero
import System
import System.Linq.Expressions
struct Payload {
    private var Items []int32
    public prop Length int32 { get { return Items.Length } }
}
data struct Inner[T](Value int32) { public var Child T }
data class Box(Item Inner[Payload])
func Main() {
    let tree Expression[Func[Box]] = () -> Box{}
    let box = tree.Compile()()
    Console.WriteLine(box.Item.Value)
    Console.WriteLine(box.Item.Child.Length)
}`, "TreeClosedGenericZero", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
0
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_ZeroHelper_DoesNotReassignFieldsWrittenByTheHelper() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeZeroHelperStores
import System
import System.Linq.Expressions
class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
struct Inner {
    private var Items []int32
    private var Marker int32 = Counter.Next()
    public func Mark() int32 -> Marker
}
data struct Outer(Value int32) {
    public var Child Inner
}
data class Box(Item Outer)
func Main() {
    let tree Expression[Func[Box]] = () -> Box{}
    let box = tree.Compile()()
    Console.WriteLine(box.Item.Child.Mark())
    Console.WriteLine(Counter.Count)
}`, "TreeZeroHelperStores", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`1
1
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_EmptyPrimaryZero_DoesNotInvokePrimaryConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeEmptyPrimaryZero
import System
import System.Linq.Expressions
class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
data struct Inner() {
    public var Items []int32
    public var Marker int32 = Counter.Next()
}
data class Box(Item Inner)
func Main() {
    let direct = Box{}
    let tree Expression[Func[Box]] = () -> Box{}
    let compiled = tree.Compile()()
    Console.WriteLine(direct.Item.Marker)
    Console.WriteLine(compiled.Item.Marker)
    Console.WriteLine(Counter.Count)
    Console.WriteLine(direct.Item.Items.Length)
    Console.WriteLine(compiled.Item.Items.Length)
}`, "TreeEmptyPrimaryZero", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
0
0
0
0
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_NonPositionalDataStructZero_UsesOwningConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeNonPositionalDataZero
import System
import System.Linq.Expressions
data struct Inner {
    private var Items []int32
    public prop Length int32 -> Items.Length
}
data class Box(Item Inner)
func Main() {
    let tree Expression[Func[Box]] = () -> Box{}
    Console.WriteLine(tree.Compile()().Item.Length)
}`, "TreeNonPositionalDataZero", true)
        IlVerifier.Verify(dll)
        Assert.Equal("0\n", fixture.Run(dll))
    }

    @Fact
    func EmptyPrimarySpread_EvaluatesDeclarationInitializersOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package EmptyPrimarySpread
import System
class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
data struct Source(Value int32)
data struct Target() {
    public var Value int32
    public var Marker int32 = Counter.Next()
}
func Main() {
    let target = Target{...Source{Value: 7}}
    Console.WriteLine(target.Value)
    Console.WriteLine(target.Marker)
    Console.WriteLine(Counter.Count)
}`, "EmptyPrimarySpread", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`7
1
1
`, fixture.Run(dll))
    }

    @Fact
    func ExpressionTree_OrdinaryStructZero_RetainsZeroStoreAfterInitializerConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package TreeOrdinaryZeroStore
import System
import System.Linq.Expressions
struct Inner[T] {
    public var Items []int32 = []int32{9}
    public init() { }
}
data class Box(Item Inner[int32])
func Main() {
    let direct = Box{}
    let tree Expression[Func[Box]] = () -> Box{}
    let compiled = tree.Compile()()
    Console.WriteLine(direct.Item.Items.Length)
    Console.WriteLine(compiled.Item.Items.Length)
}`, "TreeOrdinaryZeroStore", true)
        IlVerifier.Verify(dll)
        Assert.Equal(`0
0
`, fixture.Run(dll))
    }

    @Fact
    func ImportedRecordLiteral_KeepsItsExistingBoundDefaultPath() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(
            "namespace DefaultContracts { public readonly record struct ImportedBox(long Value); }",
            "ImportedRecordDefaultContract"
        )
        let dll = fixture.Compile(`import System
import DefaultContracts
func Main() {
    Console.WriteLine(ImportedBox{}.Value)
    Console.WriteLine(ImportedBox{Value: int64(7)}.Value)
}`, "ImportedRecordDefaults", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal(`0
7
`, fixture.Run(dll))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ImportedGenericDataClassLiteral_PreservesArgumentsAndEvaluatesOnce(csharp bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "ImportedLiteral5419.ref.dll")
        let contract = if csharp {
            fixture.CompileCSharpWithReference(`namespace ImportedLiteral5419;
public static class Counter {
    public static int Count;
    public static int Next() => ++Count;
}
public record Box<T>(T Value) {
    public int Stamp { get; } = Counter.Next();
}
public record Empty<T> {
    public T Echo(T value) => value;
}`, "ImportedLiteral5419", reference)
        } else {
            fixture.Compile(`package ImportedLiteral5419
public class Counter {
    shared {
        public var Count int32
        public func Next() int32 {
            Count += 1
            return Count
        }
    }
}
public data class Box[T](Value T) {
    public let Stamp int32 = Counter.Next()
}
public data class Empty[T] {
    public func Echo(value T) T -> value
}`, "ImportedLiteral5419", false, "/refout:" + reference)
        }
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import ImportedLiteral5419
func Input() string? {
    Console.WriteLine("input")
    return nil
}
func Main() {
    let value Box[string?] = Box[string?]{Value: Input()}
    Console.WriteLine(value.Value == nil)
    Console.WriteLine(value.Stamp)
    let call Box[string?] = Box[string?](nil)
    Console.WriteLine(call.Value == nil)
    Console.WriteLine(call.Stamp)
    let number = Box[int32]{Value: 7}
    Console.WriteLine(number.Value)
    Console.WriteLine(number.Stamp)
    Console.WriteLine(Counter.Count)
    let empty Empty[int32] = Empty[int32]{}
    Console.WriteLine(empty.Echo(9))
    let nullableEmpty Empty[string?] = Empty[string?]{}
    Console.WriteLine(nullableEmpty.Echo(nil) == nil)
}`, "GenericLiteral", true, "/r:" +
                if referenceAssembly {
                    reference
                } else {
                    contract
                })
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("input\nTrue\n1\nTrue\n2\n7\n3\n3\n9\nTrue\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(
        "let value = Box[string?]{Value: nil}\nlet narrowed string = value.Value",
        "Rejected.gs(3,23,3,34): error GS0155"
    )
    @InlineData("let value = Box[string]{Value: nil}", "Rejected.gs(2,32,2,35): error GS0155")
    @InlineData("let value = Box[string?]{Missing: nil}", "Rejected.gs(2,26,2,33): error GS0158")
    @InlineData("let value = Box[string?]{Value: nil, Value: nil}", "Rejected.gs(2,38,2,43): error GS0102")
    func ImportedGenericDataClassLiteral_ReportsLocatedTypeErrors(statement string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.Compile(
            "package ImportedLiteral5419\npublic data class Box[T](Value T)",
            "ImportedLiteral5419",
            false
        )
        let (code, output) = fixture.TryCompile(
            "import ImportedLiteral5419\n" + statement,
            "Rejected",
            true,
            "/r:" + contract
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains(diagnostic, StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "Rejected.dll")))
    }

    @Fact
    func ImportedGenericDataClassLiteral_PrimaryInputsKeepSourceOrderBeforeMemberWrites() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace ImportedLiteral5419;
public record Pair<T>(T First, T Second) {
    public T? Extra { get; set; }
    public int Stamp { get; } = Trace.Construct();
}
public static class Trace {
    public static int Construct() {
        System.Console.WriteLine("constructor");
        return 1;
    }
}`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import ImportedLiteral5419
func Input(label string) string? {
    Console.WriteLine(label)
    return nil
}
let pair Pair[string?] = Pair[string?]{
    Extra: Input("extra"),
    Second: Input("second"),
    First: Input("first")
}
Console.WriteLine(pair.First == nil && pair.Second == nil && pair.Extra == nil)
Console.WriteLine(pair.Stamp)
`, "PrimaryOrder", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("second\nfirst\nconstructor\nextra\nTrue\n1\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_SelectsPrimarySignatureBeforeClosing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace ImportedLiteral5419;
public record Collision<T> {
    public Collision(string Value) => throw new System.InvalidOperationException("not primary");
    public Collision(T Value) { this.Value = Value; }
    public T Value { get; init; }
}
public record DistinctSlots<T, U> {
    public DistinctSlots(U Value) => throw new System.InvalidOperationException("wrong slot");
    public DistinctSlots(T Value) { this.Value = Value; }
    public T Value { get; init; }
}`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import ImportedLiteral5419
let value = Collision[string?]{Value: nil}
System.Console.WriteLine(value.Value == nil)
let distinct = DistinctSlots[string?, string]{Value: nil}
System.Console.WriteLine(distinct.Value == nil)
`, "ConstructorIdentity", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("True\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_RejectsAbstractClass() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.Compile(
            "package ImportedLiteral5419\npublic abstract data class Box[T](Value T)",
            "ImportedLiteral5419",
            false
        )
        let (code, output) = fixture.TryCompile(
            "import ImportedLiteral5419\nlet value = Box[string?]{Value: nil}",
            "Abstract",
            true,
            "/r:" + contract
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains("Abstract.gs(2,13,2,16): error GS0386", StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "Abstract.dll")))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_SpreadUsesPrimaryConstructor(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "SpreadContract5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
namespace SpreadContract5419;
public static class Trace {
    public static T Construct<T>(T value) {
        System.Console.WriteLine("constructor");
        return value;
    }
}
public sealed class Source<T>(T value) {
    public T Value {
        get { System.Console.WriteLine("get"); return value; }
    }
}
public record Box<T>(T Value) {
    public Box() : this(default(T)!) { System.Console.WriteLine("default"); }
    public T Seen { get; } = Trace.Construct(Value);
    private int extra;
    public int Extra {
        get => extra;
        set { System.Console.WriteLine("tail-write"); extra = value; }
    }
}`, "SpreadContract5419", reference)
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import SpreadContract5419
func Input() Source[int32] {
    Console.WriteLine("source")
    return Source[int32](7)
}
func Tail() int32 {
    Console.WriteLine("tail")
    return 2
}
let value = Box[int32]{...Input(), Extra: Tail()}
Console.WriteLine(value.Value)
Console.WriteLine(value.Seen)
Console.WriteLine(value.Extra)
let overridden = Box[int32]{...Input(), Value: 9, Extra: Tail()}
Console.WriteLine(overridden.Value)
Console.WriteLine(overridden.Seen)
let call = Box[int32](11)
Console.WriteLine(call.Seen)
`, "SpreadPrimary", true, "/r:" +
                if referenceAssembly {
                    reference
                } else {
                    contract
                })
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal(
            "source\nget\nconstructor\ntail\ntail-write\n7\n7\n2\nsource\nconstructor\ntail\ntail-write\n9\n9\nconstructor\n11\n",
            fixture.Run(dll)
        )
        let generic = fixture.Compile(`import SpreadContract5419
data struct Point(X int32)
func Project[T](source Source[T]) Box[T] -> Box[T]{...source}
let nullable = Project[string?](Source[string?](nil))
System.Console.WriteLine(nullable.Seen == nil)
let point = Project[Point](Source[Point](Point{X: 5}))
System.Console.WriteLine(point.Seen.X)
`, "GenericSpreadPrimary", true, "/r:" +
                if referenceAssembly {
                    reference
                } else {
                    contract
                })
        IlVerifier.Verify(generic, additionalReferences: []string{contract})
        Assert.Equal("get\nconstructor\nTrue\nget\nconstructor\n5\n", fixture.Run(generic))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_RejectsLongerForeignOverloadAsPrimary(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "OverloadContract5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
namespace OverloadContract5419;
public record Box<T>(T Value) {
    public int Extra { get; set; }
    public Box(int Value, int Extra) : this(default(T)!) {
        throw new System.InvalidOperationException("not primary");
    }
}`, "OverloadContract5419", reference)
        IlVerifier.Verify(contract)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import OverloadContract5419
let nullable = Box[string?]{Value: nil}
System.Console.WriteLine(nullable.Value == nil)
let number = Box[int32]{Value: 7, Extra: 2}
System.Console.WriteLine(number.Value)
System.Console.WriteLine(number.Extra)
let call = Box[string?](nil)
System.Console.WriteLine(call.Value == nil)
`, "LongerOverload", true, "/r:" + selected)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("True\n7\n2\nTrue\n", fixture.Run(dll))
        let (code, output) = fixture.TryCompile(
            "import OverloadContract5419\nlet value = Box[string]{Value: nil}",
            "RejectedOverload",
            true,
            "/r:" + selected
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains("RejectedOverload.gs(2,32,2,35): error GS0155", StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "RejectedOverload.dll")))
    }

    @Fact
    func ImportedGenericDataClassLiteral_ForeignRecordWithoutPrimarySignatureUsesDefaultConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace ImportedLiteral5419;
public record Box<T> {
    public Box() { System.Console.WriteLine("default"); }
    public Box(string Value) => throw new System.InvalidOperationException("not primary");
    public T Value { get; init; } = default!;
}`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import ImportedLiteral5419
let value = Box[int32]{Value: 7}
System.Console.WriteLine(value.Value)
let call = Box[int32]()
System.Console.WriteLine(call.Value)
`, "ForeignDefault", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("default\n7\ndefault\n0\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_PrimaryPropertyHidesInheritedField(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "PropertyContract5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
namespace PropertyContract5419;
public record Base {
    public int Value;
}
public record Box<T>(T Value) : Base {
    public new T Value { get; init; } = Value;
    public string Selected { get; } = "primary";
    public Box(int Value) : this(default(T)!) { Selected = "secondary"; }
}`, "PropertyContract5419", reference)
        IlVerifier.Verify(contract)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import PropertyContract5419
let value = Box[int32]{Value: 7}
System.Console.WriteLine(value.Value)
System.Console.WriteLine(value.Selected)
`, "PrimaryProperty", true, "/r:" + selected)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("7\nprimary\n", fixture.Run(dll))
        let generic = fixture.Compile(`import PropertyContract5419
data struct Point(X int32)
func Build[T](value T) Box[T] -> Box[T]{Value: value}
let nullable = Build[string?](nil)
System.Console.WriteLine(nullable.Value == nil)
System.Console.WriteLine(nullable.Selected)
let point = Build[Point](Point{X: 9})
System.Console.WriteLine(point.Value.X)
System.Console.WriteLine(point.Selected)
let call = Box[string?](nil)
System.Console.WriteLine(call.Value == nil)
System.Console.WriteLine(call.Selected)
`, "GenericPrimaryProperty", true, "/r:" + selected)
        IlVerifier.Verify(generic, additionalReferences: []string{contract})
        Assert.Equal("True\nprimary\n9\nprimary\nTrue\nprimary\n", fixture.Run(generic))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_PrimaryPropertyHidesInheritedProperty(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "HiddenProperty5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
namespace HiddenProperty5419;
public record Base {
    public int Value { get; init; }
}
public record Box<T>(T Value) : Base {
    public new T Value { get; init; } = Value;
    public string Selected { get; } = "primary";
    public Box(int Value) : this(default(T)!) { Selected = "secondary"; }
}`, "HiddenProperty5419", reference)
        IlVerifier.Verify(contract)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import HiddenProperty5419
data struct Point(X int32)
func Build[T](value T) Box[T] -> Box[T]{Value: value}
let number = Box[int32]{Value: 7}
System.Console.WriteLine(number.Value)
System.Console.WriteLine(number.Selected)
let nullable = Build[string?](nil)
System.Console.WriteLine(nullable.Value == nil)
System.Console.WriteLine(nullable.Selected)
let point = Build[Point](Point{X: 9})
System.Console.WriteLine(point.Value.X)
System.Console.WriteLine(point.Selected)
`, "HiddenPrimaryProperty", true, "/r:" + selected)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("7\nprimary\nTrue\nprimary\n9\nprimary\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ImportedGenericDataClassLiteral_QualifiedNamesUseCanonicalConstruction(csharp bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "QualifiedContract5419.ref.dll")
        let contract = if csharp {
            fixture.CompileCSharpWithReference(`#nullable enable
namespace QualifiedContract5419;
public record Box<T>(T Value) {
    public Box() : this(default(T)!) { }
    public T Seen { get; } = Value;
}`, "QualifiedContract5419", reference)
        } else {
            fixture.Compile(`package QualifiedContract5419
public data class Box[T](Value T) {
    public let Seen T = Value
}`, "QualifiedContract5419", false, "/refout:" + reference)
        }
        IlVerifier.Verify(contract)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import QualifiedContract5419
let qualified = QualifiedContract5419.Box[int32]{Value: 7}
System.Console.WriteLine(qualified.Value)
System.Console.WriteLine(qualified.Seen)
let simple = Box[int32]{Value: 8}
System.Console.WriteLine(simple.Seen)
`, "QualifiedPrimary", true, "/r:" + selected)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("7\n7\n8\n", fixture.Run(dll))
        let generic = fixture.Compile(`import QualifiedContract5419
data struct Point(X int32)
func Build[T](value T) QualifiedContract5419.Box[T] -> QualifiedContract5419.Box[T]{Value: value}
let nullable = Build[string?](nil)
System.Console.WriteLine(nullable.Seen == nil)
let point = Build[Point](Point{X: 9})
System.Console.WriteLine(point.Seen.X)
let spread = QualifiedContract5419.Box[string?]{...nullable}
System.Console.WriteLine(spread.Seen == nil)
let call = QualifiedContract5419.Box[string?](nil)
System.Console.WriteLine(call.Seen == nil)
`, "QualifiedGenericPrimary", true, "/r:" + selected)
        IlVerifier.Verify(generic, additionalReferences: []string{contract})
        Assert.Equal("True\n9\nTrue\nTrue\n", fixture.Run(generic))
        let negativeReference = System.IO.Path.Combine(fixture.Directory, "QualifiedRejected.ref.dll")
        let negativePdb = System.IO.Path.Combine(fixture.Directory, "QualifiedRejected.pdb")
        let (code, output) = fixture.TryCompile(
            "let value = QualifiedContract5419.Box[string?]{Value: nil}\nlet narrowed string = value.Value",
            "QualifiedRejected",
            true,
            "/r:" + selected,
            "/refout:" + negativeReference,
            "/debug:portable",
            "/pdb:" + negativePdb
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains("QualifiedRejected.gs(2,23,2,34): error GS0155", StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "QualifiedRejected.dll")))
        Assert.False(System.IO.File.Exists(negativeReference))
        Assert.False(System.IO.File.Exists(negativePdb))
    }

    @Theory
    @InlineData("ArrayBox", "[]int32{}", "value.Items.Length", false)
    @InlineData("ArrayBox", "[]int32{}", "value.Items.Length", true)
    @InlineData("MapBox", "map[string,int32]{}", "value.Items.Count", false)
    @InlineData("MapBox", "map[string,int32]{}", "value.Items.Count", true)
    @InlineData("SequenceBox", "[]int32{}", "System.Linq.Enumerable.Count[int32](value.Items)", false)
    @InlineData("SequenceBox", "[]int32{}", "System.Linq.Enumerable.Count[int32](value.Items)", true)
    func ImportedGenericDataClassLiteral_SpreadOptionalPrimaryCollectionsRequireShape(
        box string,
        supplied string,
        count string,
        referenceAssembly bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "SpreadOmission5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
using System.Collections.Generic;
namespace SpreadOmission5419;
public record ArrayBox<T>(int Value, T[] Items = null!);
public record MapBox<T>(int Value, Dictionary<string,T> Items = null!);
public record SequenceBox<T>(int Value, IEnumerable<T> Items = null!);
public record ArgumentBox<T>(int Value, T Items = default!);
public record NullableBox<T>(int Value, T[]? Items = null);
public record ScalarBox<T>(int Value, int Extra = 9);
public class ProjectionBox<T> {
    public ProjectionBox(int Value, int Extra = 9) { this.Value = Value; this.Extra = Extra; }
    public int Value { get; }
    public int Extra { get; }
}
`, "SpreadOmission5419", reference)
        IlVerifier.Verify(contract)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let controls = fixture.Compile((`import SpreadOmission5419
struct Source { public var Value int32 }
let source = Source{Value: 7}
let value = BOX[int32]{...source, Items: SUPPLIED}
System.Console.WriteLine(value.Value)
System.Console.WriteLine(COUNT)
let nullable = NullableBox[int32]{...source}
System.Console.WriteLine(nullable.Items == nil)
let call = BOX[int32](7)
System.Console.WriteLine(System.Object.ReferenceEquals(call.Items, nil))
`).Replace(
                    "BOX",
                    box,
                    StringComparison.Ordinal
                ).Replace(
                    "SUPPLIED",
                    supplied,
                    StringComparison.Ordinal
                ).Replace("COUNT", count, StringComparison.Ordinal), "SpreadControls", true, "/r:" + selected)
        IlVerifier.Verify(controls, additionalReferences: []string{contract})
        Assert.Equal("7\n0\nTrue\nTrue\n", fixture.Run(controls))
        let negativeReference = System.IO.Path.Combine(fixture.Directory, "SpreadRejected.ref.dll")
        let negativePdb = System.IO.Path.Combine(fixture.Directory, "SpreadRejected.pdb")
        let (code, output) = fixture.TryCompile(
            "import SpreadOmission5419\nstruct Source { public var Value int32 }\nlet value = " +
                box +
                "[int32]{...Source{Value: 7}}",
            "SpreadRejected",
            true,
            "/r:" + selected,
            "/refout:" + negativeReference,
            "/debug:portable",
            "/pdb:" + negativePdb
        )
        Assert.Equal(1, code)
        Assert.True(
            output.Contains(
                "SpreadRejected.gs(3,13,3," + (13 + box.Length).ToString() + "): error GS0267",
                StringComparison.Ordinal
            ),
            output
        )
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "SpreadRejected.dll")))
        Assert.False(System.IO.File.Exists(negativeReference))
        Assert.False(System.IO.File.Exists(negativePdb))
        let knownShapes = fixture.Compile(`import SpreadOmission5419
struct Source { public var Value int32 }
struct Point { public var X int32 }
func Known[U]() {
    let source = Source{Value: 7}
    let sliceValue = ArgumentBox[[]U]{...source}
    System.Console.WriteLine(sliceValue.Items.Length)
    let fixedValue = ArgumentBox[[3]U]{...source}
    System.Console.WriteLine(fixedValue.Items.Length)
    let mapValue = ArgumentBox[map[string,U]]{...source}
    System.Console.WriteLine(mapValue.Items.Count)
    let sequenceValue = ArgumentBox[sequence[U]]{...source}
    System.Console.WriteLine(System.Linq.Enumerable.Count[U](sequenceValue.Items))
}
Known[int32]()
Known[Point]()
let source = Source{Value: 7}
System.Console.WriteLine(ScalarBox[int32]{...source}.Extra)
System.Console.WriteLine(cast[ProjectionBox[int32]](source).Extra)
System.Console.WriteLine(ScalarBox[int32](7).Extra)
`, "KnownSpreadShapes", true, "/r:" + selected)
        IlVerifier.Verify(knownShapes, additionalReferences: []string{contract})
        Assert.Equal("0\n3\n0\n0\n0\n3\n0\n0\n9\n9\n9\n", fixture.Run(knownShapes))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_DeclaredCollectionZerosPreserveShape(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "CollectionLiteral5419.ref.dll")
        let contract = fixture.Compile(`package CollectionLiteral5419
public data class SliceBox[T](Items []int32)
public data class FixedBox[T](Items [3]int32)
public data class GenericSliceBox[T](Items []T)
public data class GenericFixedBox[T](Items [3]T)
public data class RectBox[T](Items [,]T)
public data class ArgumentBox[T](Items T)
`, "CollectionLiteral5419", false, "/refout:" + reference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        using let context = MetadataLoadContext(
            PathAssemblyResolver(
                (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                    .Split(System.IO.Path.PathSeparator)
                    .Concat([]string{selected})
            )
        )
        let metadata = context.LoadFromAssemblyPath(selected)
        let slice = metadata.GetType("CollectionLiteral5419.SliceBox`1", throwOnError: true)!!
        let fixedType = metadata.GetType("CollectionLiteral5419.FixedBox`1", throwOnError: true)!!
        Assert.Equal(slice.GetProperty("Items")!!.PropertyType, fixedType.GetProperty("Items")!!.PropertyType)
        let markers = metadata
            .GetCustomAttributesData()
            .Where(
                (attribute CustomAttributeData) -> attribute
                    .AttributeType
                    .FullName == "System.Reflection.AssemblyMetadataAttribute" &&
                    cast[string](attribute.ConstructorArguments[0].Value) == "GSharp.MagicCollectionFields"
            )
            .Select((attribute CustomAttributeData) -> cast[string](attribute.ConstructorArguments[1].Value))
            .ToArray()
        Assert.NotEmpty(markers)
        Assert.Contains(slice.MetadataToken.ToString() + "|<Items>k__BackingField:slice", markers)
        Assert.Contains(fixedType.MetadataToken.ToString() + "|<Items>k__BackingField:arr3", markers)
        let dll = fixture.Compile(`import CollectionLiteral5419
let sliceValue = SliceBox[int32]{Items: []int32{}}
System.Console.WriteLine(sliceValue.Items.Length)
let fixedValue = FixedBox[int32]{Items: [3]int32{}}
System.Console.WriteLine(fixedValue.Items.Length)
System.Console.WriteLine(fixedValue.Items[2])
let genericSlice = GenericSliceBox[int32]{Items: []int32{}}
System.Console.WriteLine(genericSlice.Items.Length)
let genericFixed = GenericFixedBox[int32]{Items: [3]int32{}}
System.Console.WriteLine(genericFixed.Items.Length)
System.Console.WriteLine(genericFixed.Items[2])
let argumentSlice = ArgumentBox[[]int32]{}
System.Console.WriteLine(argumentSlice.Items.Length)
let argumentFixed = ArgumentBox[[3]int32]{}
System.Console.WriteLine(argumentFixed.Items.Length)
System.Console.WriteLine(argumentFixed.Items[2])
let omittedSlice = SliceBox[int32]{}
let omittedFixed = FixedBox[int32]{}
System.Console.WriteLine(omittedSlice.Items.Length)
System.Console.WriteLine(omittedFixed.Items.Length)
System.Console.WriteLine(omittedFixed.Items[2])
let second = FixedBox[int32]{}
omittedFixed.Items[0] = 7
System.Console.WriteLine(second.Items[0])
System.Console.WriteLine(System.Object.ReferenceEquals(omittedFixed.Items, second.Items))
let rectangular = RectBox[int32]{}
System.Console.WriteLine(rectangular.Items.Length)
`, "CollectionOmission", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("0\n3\n0\n0\n3\n0\n0\n3\n0\n0\n3\n0\n0\nFalse\n0\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_PrimaryShapeDoesNotChangeConstructorOwnership(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "OwnedShape5425.ref.dll")
        let source = `package OwnedShape5425
public class Effects {
    shared {
        public var Trace string = ""
        public func Input(label string) int32 { Trace += label return 7 }
        public func Construct(length int32) int32 { Trace += "C" return length }
    }
}
public data class Box[T](Items [3]T, Value int32 = 9) {
    public let Seen int32 = Effects.Construct(Items.Length)
    public var Tail int32
    public var Body []int32
}
public class BodyOnly { public var Items []int32 }
`
        let contract = fixture.Compile(source, "OwnedShape5425", false, "/refout:" + reference)
        let implementationBytes = System.IO.File.ReadAllBytes(contract)
        let referenceBytes = System.IO.File.ReadAllBytes(reference)
        fixture.Compile(source, "OwnedShape5425", false, "/refout:" + reference)
        Assert.Equal(implementationBytes, System.IO.File.ReadAllBytes(contract))
        Assert.Equal(referenceBytes, System.IO.File.ReadAllBytes(reference))
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        using let context = MetadataLoadContext(
            PathAssemblyResolver(
                (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                    .Split(System.IO.Path.PathSeparator)
                    .Concat([]string{selected})
            )
        )
        let metadata = context.LoadFromAssemblyPath(selected)
        let marker = Assert.Single(
            metadata
                .GetCustomAttributesData()
                .Where(
                    (attribute CustomAttributeData) ->
                    attribute.AttributeType.FullName == "System.Reflection.AssemblyMetadataAttribute" &&
                        cast[string](attribute.ConstructorArguments[0].Value) == "GSharp.MagicCollectionFields"
                )
        )
        Assert.Equal(
            metadata.GetType("OwnedShape5425.Box`1", throwOnError: true)!!.MetadataToken.ToString() +
                "|<Items>k__BackingField:arr3",
            cast[string](marker.ConstructorArguments[1].Value)
        )
        let dll = fixture.Compile(`import OwnedShape5425
let omitted = Box[int32]{}
System.Console.WriteLine(omitted.Items.Length)
System.Console.WriteLine(omitted.Seen)
System.Console.WriteLine(omitted.Value)
System.Console.WriteLine(Effects.Trace)
Effects.Trace = ""
let explicitValue = Box[int32]{Value: Effects.Input("A"), Items: [3]int32{7, 8, 9}, Tail: Effects.Input("T")}
System.Console.WriteLine(explicitValue.Items[0])
System.Console.WriteLine(explicitValue.Value)
System.Console.WriteLine(explicitValue.Tail)
System.Console.WriteLine(Effects.Trace)
Effects.Trace = ""
let call = Box[int32]([3]int32{})
System.Console.WriteLine(call.Value)
System.Console.WriteLine(call.Seen)
System.Console.WriteLine(Effects.Trace)
`, "OwnedShapeConsumer", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("3\n3\n0\nC\n7\n7\n7\nACT\n9\n3\nC\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(false, "arrbroken", false)
    @InlineData(true, "arrbroken", false)
    @InlineData(false, "arr-1", false)
    @InlineData(true, "arr-1", false)
    @InlineData(false, "rect1", false)
    @InlineData(true, "rect1", false)
    @InlineData(false, "arr3", true)
    @InlineData(true, "slice", true)
    func ImportedGenericDataClassLiteral_MissingOrUnusableShapeFailsClosed(
        referenceAssembly bool,
        unusableKind string,
        rectangular bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        for kind in[]string{"", unusableKind} {
            let reference = System.IO.Path.Combine(fixture.Directory, "Unavailable5425.ref.dll")
            let marker = if kind.Length == 0 {
                ""
            } else {
                "[assembly: AssemblyMetadata(\"GSharp.MagicCollectionFields\", \"33554434|Items:" + kind + "\")]"
            }
            let contract = fixture.CompileCSharpWithReference((`using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|class|1|Items:67108865")]
MARKER
namespace Unavailable5425;
public class Box<T> {
    public readonly CARRIER Items;
    public Box(CARRIER Items) { this.Items = Items; }
}
`).Replace(
                        "MARKER",
                        marker,
                        StringComparison.Ordinal
                    ).Replace(
                        "CARRIER",
                        if rectangular {
                            "int[,]"
                        } else {
                            "int[]"
                        },
                        StringComparison.Ordinal
                    ), "Unavailable5425", reference)
            VerifyPrimaryShapeIl(contract)
            VerifyPrimaryShapeIl(reference)
            let selected = if referenceAssembly {
                reference
            } else {
                contract
            }
            let explicitValue = fixture.Compile(
                if rectangular {
                    `import Unavailable5425
let value = Box[int32]{Items: [0,0]int32}
System.Console.WriteLine(value.Items.Length)
`
                } else {
                    `import Unavailable5425
let value = Box[int32]{Items: []int32{7}}
System.Console.WriteLine(value.Items[0])
`
                },
                "UnavailableExplicit",
                true,
                "/r:" + selected
            )
            VerifyPrimaryShapeIl(explicitValue, []string{contract})
            Assert.Equal(
                if rectangular {
                    "0\n"
                } else {
                    "7\n"
                },
                fixture.Run(explicitValue)
            )
            let rejectedReference = System.IO.Path.Combine(fixture.Directory, "UnavailableOmission.ref.dll")
            let pdb = System.IO.Path.Combine(fixture.Directory, "UnavailableOmission.pdb")
            let (code, output) = fixture.TryCompile(
                "import Unavailable5425\nlet value = Box[int32]{}",
                "UnavailableOmission",
                true,
                "/r:" + selected,
                "/refout:" + rejectedReference,
                "/debug:portable",
                "/pdb:" + pdb
            )
            Assert.Equal(1, code)
            Assert.True(
                output.Contains("UnavailableOmission.gs(2,13,2,16): error GS0267", StringComparison.Ordinal),
                output
            )
            Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "UnavailableOmission.dll")))
            Assert.False(System.IO.File.Exists(rejectedReference))
            Assert.False(System.IO.File.Exists(pdb))
        }
    }

    @Fact
    func ImportedGenericDataClassLiteral_UnknownNonnullableArrayOmissionIsDiagnosed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace ImportedLiteral5419;
public record Box<T>(int[] Items);
public record NullableBox<T>(int[]? Items);`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import ImportedLiteral5419
let value = NullableBox[int32]{}
System.Console.WriteLine(value.Items == nil)
let provided = Box[int32]{Items: []int32{7}}
System.Console.WriteLine(provided.Items[0])
`, "NullableArray", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("True\n7\n", fixture.Run(dll))
        let (code, output) = fixture.TryCompile(
            "import ImportedLiteral5419\nlet value = Box[int32]{}",
            "MissingShape",
            true,
            "/r:" + contract
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains("MissingShape.gs(2,13,2,16): error GS0267", StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "MissingShape.dll")))
    }

    @Theory
    @InlineData("GenericSliceBox", false)
    @InlineData("GenericFixedBox", false)
    @InlineData("GenericSliceBox", true)
    @InlineData("GenericFixedBox", true)
    func ImportedGenericDataClassLiteral_SymbolicArrayOmissionPreservesShape(name string, inGenericFunction bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producerReference = System.IO.Path.Combine(fixture.Directory, "SymbolicCollection5419.ref.dll")
        let contract = fixture.Compile(`package SymbolicCollection5419
public data class GenericSliceBox[T](Items []T)
public data class GenericFixedBox[T](Items [3]T)
public data class NullableBox[T](Items []?T)
public data class ArgumentBox[T](Items T)
`, "SymbolicCollection5419", false, "/refout:" + producerReference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(producerReference)
        let selected = if inGenericFunction {
            producerReference
        } else {
            contract
        }
        let dll = fixture.Compile(`import SymbolicCollection5419
struct Point { public var Value int32 }
func Shapes[U]() {
    let slice = ArgumentBox[[]U]{}
    System.Console.WriteLine(slice.Items.Length)
    let fixedValue = ArgumentBox[[3]U]{}
    System.Console.WriteLine(fixedValue.Items.Length)
    let explicitSlice = GenericSliceBox[U]{Items: []U{}}
    System.Console.WriteLine(explicitSlice.Items.Length)
    let explicitFixed = GenericFixedBox[U]{Items: [3]U{}}
    System.Console.WriteLine(explicitFixed.Items.Length)
    let nullableValue = NullableBox[U]{}
    System.Console.WriteLine(nullableValue.Items == nil)
}
Shapes[Point]()
let directSlice = ArgumentBox[[]Point]{}
System.Console.WriteLine(directSlice.Items.Length)
let directFixed = ArgumentBox[[3]Point]{}
System.Console.WriteLine(directFixed.Items.Length)
`, "KnownSymbolicShapes", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("0\n3\n0\n3\nTrue\n0\n3\n", fixture.Run(dll))
        let source = "import SymbolicCollection5419\nstruct Point { public var Value int32 }\n" + if inGenericFunction {
            "func Make[U]() {\n    let value = " +
                name +
                "[U]{}\n    System.Console.WriteLine(value.Items.Length)\n}\nMake[Point]()\n"
        } else {
            "let value = " + name + "[Point]{}\nSystem.Console.WriteLine(value.Items.Length)\n"
        }
        let referenceDirectory = System.IO.Path.Combine(fixture.Directory, "ref")
        System.IO.Directory.CreateDirectory(referenceDirectory)
        let reference = System.IO.Path.Combine(referenceDirectory, "MissingSymbolicShape.dll")
        let pdb = System.IO.Path.Combine(fixture.Directory, "MissingSymbolicShape.pdb")
        let omitted = fixture.Compile(
            source,
            "MissingSymbolicShape",
            true,
            "/r:" + selected,
            "/refout:" + reference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        VerifyPrimaryShapeIl(omitted, []string{contract})
        VerifyPrimaryShapeIl(reference, []string{contract})
        Assert.Equal(
            if name == "GenericFixedBox" {
                "3\n"
            } else {
                "0\n"
            },
            fixture.Run(omitted)
        )
    }

    @Fact
    func ImportedGenericDataClassLiteral_SpreadTypeProbePreservesExplicitCollectionInputs() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.Compile(`package SpreadLiteral5419
public data class Box[T](Items []int32, Value T)
`, "SpreadLiteral5419", false)
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import SpreadLiteral5419
let source = Box[string?]([]int32{1}, nil)
let value Box[string?] = Box[string?]{...source, Items: []int32{7}}
System.Console.WriteLine(value.Items[0])
System.Console.WriteLine(source.Items[0])
System.Console.WriteLine(value.Value == nil)
`, "SpreadConsumer", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("7\n1\nTrue\n", fixture.Run(dll))
    }

    @Theory
    @InlineData("MapBox", "int32", false)
    @InlineData("SequenceBox", "int32", false)
    @InlineData("MapBox", "Point", false)
    @InlineData("SequenceBox", "Point", false)
    @InlineData("MapBox", "U", true)
    @InlineData("SequenceBox", "U", true)
    func ImportedGenericDataClassLiteral_DeclaredMapOrSequenceOmissionPreservesShape(
        name string,
        element string,
        inGenericFunction bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producerReference = System.IO.Path.Combine(fixture.Directory, "ReferenceCollection5419.ref.dll")
        let contract = fixture.Compile(`package ReferenceCollection5419
public data class MapBox[T](Items map[string,T])
public data class SequenceBox[T](Items sequence[T])
public data class NullableMapBox[T](Items map[string,T]?)
public data class NullableSequenceBox[T](Items (sequence[T])?)
public data class ArgumentBox[T](Items T)
`, "ReferenceCollection5419", false, "/refout:" + producerReference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(producerReference)
        let selected = if inGenericFunction {
            producerReference
        } else {
            contract
        }
        let dll = fixture.Compile(`import ReferenceCollection5419
struct Point { public var Value int32 }
func Shapes[U](item U) {
    let mapValue = ArgumentBox[map[string,U]]{}
    System.Console.WriteLine(mapValue.Items.Count)
    let sequenceValue = ArgumentBox[sequence[U]]{}
    System.Console.WriteLine(System.Linq.Enumerable.Count[U](sequenceValue.Items))
    let explicitMap = MapBox[U]{Items: map[string,U]{"key": item}}
    System.Console.WriteLine(explicitMap.Items.Count)
    let explicitSequence = SequenceBox[U]{Items: []U{item}}
    System.Console.WriteLine(System.Linq.Enumerable.Count[U](explicitSequence.Items))
    let nullableMap = NullableMapBox[U]{}
    System.Console.WriteLine(nullableMap.Items == nil)
    let nullableSequence = NullableSequenceBox[U]{}
    System.Console.WriteLine(nullableSequence.Items == nil)
}
Shapes[int32](7)
Shapes[Point](Point{Value: 7})
let call = MapBox[int32](map[string,int32]{})
System.Console.WriteLine(call.Items.Count)
`, "KnownReferenceShapes", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("0\n0\n1\n1\nTrue\nTrue\n0\n0\n1\n1\nTrue\nTrue\n0\n", fixture.Run(dll))
        let count = if name == "MapBox" {
            "value.Items.Count"
        } else {
            "System.Linq.Enumerable.Count[" + element + "](value.Items)"
        }
        let source = "import ReferenceCollection5419\nstruct Point { public var Value int32 }\n" +
            if inGenericFunction {
                "func Make[U]() {\n    let value = " +
                    name +
                    "[" +
                    element +
                    "]{}\n    System.Console.WriteLine(" +
                    count +
                    ")\n}\nMake[Point]()\n"
            } else {
                "let value = " + name + "[" + element + "]{}\nSystem.Console.WriteLine(" + count + ")\n"
            }
        let referenceDirectory = System.IO.Path.Combine(fixture.Directory, "ref")
        System.IO.Directory.CreateDirectory(referenceDirectory)
        let reference = System.IO.Path.Combine(referenceDirectory, "MissingReferenceShape.dll")
        let pdb = System.IO.Path.Combine(fixture.Directory, "MissingReferenceShape.pdb")
        let omitted = fixture.Compile(
            source,
            "MissingReferenceShape",
            true,
            "/r:" + selected,
            "/refout:" + reference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        VerifyPrimaryShapeIl(omitted, []string{contract})
        VerifyPrimaryShapeIl(reference, []string{contract})
        Assert.Equal("0\n", fixture.Run(omitted))
    }

    @Fact
    func ImportedGenericDataClassLiteral_ExpressionTreePreservesSelectedPropertyIdentity() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace ImportedLiteral5419;
public record Box<T>(T Value) {
    public int Extra { get; set; }
    public int extra { get; set; }
    public int Mark;
    public int mark;
}`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import System.Linq.Expressions
import ImportedLiteral5419
func Deferred[T](value T) Expression[Func[Box[T]]] -> () -> Box[T]{Value: value, Extra: 2, Mark: 4}
let simple Expression[Func[Box[int32]]] = () -> Box[int32]{Value: 7, Extra: 2, Mark: 4}
let value = simple.Compile()()
Console.WriteLine(value.Value)
Console.WriteLine(value.Extra)
Console.WriteLine(value.extra)
Console.WriteLine(value.Mark)
Console.WriteLine(value.mark)
let generic = Deferred[string?](nil).Compile()()
Console.WriteLine(generic.Value == nil)
Console.WriteLine(generic.Extra)
Console.WriteLine(generic.extra)
Console.WriteLine(generic.Mark)
Console.WriteLine(generic.mark)
let lower Expression[Func[Box[int32]]] = () -> Box[int32]{Value: 9, extra: 3, mark: 5}
let lowerValue = lower.Compile()()
Console.WriteLine(lowerValue.Extra)
Console.WriteLine(lowerValue.extra)
Console.WriteLine(lowerValue.Mark)
Console.WriteLine(lowerValue.mark)
`, "PropertyIdentity", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("7\n2\n0\n4\n0\nTrue\n2\n0\n4\n0\n0\n3\n0\n5\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_ExpressionTreePreservesSymbolicCollectionAccessorOwner() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.Compile(`package MapTree5419
import System
import System.Collections.Generic
import System.Linq.Expressions
public class Reader {
    shared {
        public func Read[K,V](value map[K,V]) Expression[Func[int32]] -> () -> value.Count
        public func Closed(value map[string,int32]) Expression[Func[int32]] -> () -> value.Count
        public func DictionaryRead[K,V](value Dictionary[K,V]) Expression[Func[int32]] -> () -> value.Count
        public func Ordinary[K,V](value map[K,V]) int32 -> value.Count
    }
}
`, "MapTree5419", false)
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import MapTree5419
struct Point { public var Value int32 }
let values = map[string,int32]{"key": 7}
System.Console.WriteLine(Reader.Closed(values).Compile()())
System.Console.WriteLine(Reader.DictionaryRead[string,int32](values).Compile()())
System.Console.WriteLine(Reader.Ordinary[string,int32](values))
let read = Reader.Read[string,int32](values).Compile()
System.Console.WriteLine(read())
values["second"] = 8
System.Console.WriteLine(read())
System.Console.WriteLine(Reader.Read[string,Point](map[string,Point]{"key": Point{Value: 7}}).Compile()())
System.Console.WriteLine(Reader.Read[string,string?](map[string,string?]{"key": nil}).Compile()())
`, "MapTreeConsumer", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("1\n1\n1\n1\n2\n1\n1\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_ExpressionTreePreservesConstrainedReceiverOwner() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.Compile(`package ConstrainedTree5419
import System.Collections.Generic
import System.Linq.Expressions
import System
public class Reader {
    shared {
        public func Read[A, R ICollection[A]]() Expression[Func[R, int32]] -> value -> value.Count
    }
}
`, "ConstrainedTree5419", false)
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import ConstrainedTree5419
let values = List[int32](){4, 7}
let tree = Reader.Read[int32, List[int32]]()
Console.WriteLine(tree.Compile()(values))
values.Add(11)
Console.WriteLine(tree.Compile()(values))
`, "ConstrainedTree", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal("2\n3\n", fixture.Run(dll))
    }

    @Theory
    @InlineData("int32", "", "7", "", "7")
    @InlineData("Point", "struct Point { var X int32 }", "Point{X: 9}", ".X", "9")
    @InlineData("Color", "enum Color { Red, Green }", "Color.Green", " == Color.Green", "True")
    func ImportedGenericDataClassLiteral_ExpressionTreePreservesNullableAccessorOwners(
        typeName string,
        declaration string,
        value string,
        member string,
        expected string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Linq.Expressions
` + declaration + `
func Has[T struct]() Expression[Func[T?, bool]] -> value -> value.HasValue
func ReadValue[T struct]() Expression[Func[T?, T]] -> value -> value.Value
let has = Has[` + typeName + `]().Compile()
let read = ReadValue[` + typeName + `]().Compile()
Console.WriteLine(has(nil))
Console.WriteLine(has(` + value + `))
Console.WriteLine(read(` + value + `)` + member + `)
let directHas Expression[Func[` + typeName + `?, bool]] = value -> value.HasValue
let directRead Expression[Func[` + typeName + `?, ` + typeName + `]] = value -> value.Value
Console.WriteLine(directHas.Compile()(nil))
Console.WriteLine(directHas.Compile()(` + value + `))
Console.WriteLine(directRead.Compile()(` + value + `)` + member + `)
`, "NullableOwner", true)
        IlVerifier.Verify(dll)
        Assert.Equal("False\nTrue\n" + expected + "\nFalse\nTrue\n" + expected + "\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_NestedExpressionTreeRetainsMetadataOnlyTypeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace ImportedLiteral5419;
public static class Probe<T> {
    public static int Count => typeof(T) == typeof(int) ? 7 : 9;
    public static int Mark = typeof(T) == typeof(int) ? 17 : 19;
}`, "Contract")
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import System.Linq.Expressions
import ImportedLiteral5419
func Make[T]() Func[Expression[Func[int32]]] -> () -> () -> Probe[T].Count
func MakeField[T]() Func[Expression[Func[int32]]] -> () -> () -> Probe[T].Mark
Console.WriteLine(Make[int32]()().Compile()())
Console.WriteLine(Make[string]()().Compile()())
Console.WriteLine(MakeField[int32]()().Compile()())
Console.WriteLine(MakeField[string]()().Compile()())
`, "NestedTree", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        using let stream = System.IO.File.OpenRead(dll)
        using let pe = PEReader(stream)
        let metadata = pe.GetMetadataReader()
        var lambdas = 0
        for handle in metadata.MethodDefinitions {
            let method = metadata.GetMethodDefinition(handle)
            let name = metadata.GetString(method.Name)
            if name.StartsWith("<lambda", StringComparison.Ordinal) {
                lambdas += 1
                let owner = metadata.GetTypeDefinition(method.GetDeclaringType())
                Assert.True(
                    method.GetGenericParameters().Count + owner.GetGenericParameters().Count > 0,
                    name + " must retain its metadata-only enclosing type parameter"
                )
            }
        }
        Assert.True(lambdas > 0)
        Assert.Equal("7\n9\n17\n19\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericDataClassLiteral_ExpressionTreeDefersArgumentsAndConstruction() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const contractSource = `package TreeLiteral5419
public class Trace {
    shared {
        public var Count int32
        public func Input(label string) string? {
            System.Console.WriteLine(label)
            return nil
        }
        public func Construct() int32 {
            System.Console.WriteLine("constructor")
            Count += 1
            return Count
        }
    }
}
public data class Box[T](Value T) {
    public var Extra int32
}
public data class Pair[T](First T, Second T) {
    public var Extra T?
    public let Stamp int32 = Trace.Construct()
}`
        Issue6040GenericNullableReturnDriverTests.CheckRejectedAnnotations(
            contractSource,
            []string{"T"},
            1,
            isLibrary: true
        )
        let contract = fixture.Compile(contractSource.Replace("Pair[T]", "Pair[T class?]"), "TreeLiteral5419", false)
        IlVerifier.Verify(contract)
        let dll = fixture.Compile(`import System
import System.Linq.Expressions
import TreeLiteral5419
let simple Expression[Func[Box[int32]]] = () -> Box[int32]{Value: 7, Extra: 2}
let simpleValue = simple.Compile()()
Console.WriteLine(simpleValue.Value)
Console.WriteLine(simpleValue.Extra)
let tree Expression[Func[Pair[string?]]] = () -> Pair[string?]{
    Second: Trace.Input("second"),
    First: Trace.Input("first"),
    Extra: Trace.Input("extra")
}
Console.WriteLine(Trace.Count)
let invoke = tree.Compile()
Console.WriteLine(Trace.Count)
let first = invoke()
Console.WriteLine(first.First == nil && first.Second == nil && first.Extra == nil)
Console.WriteLine(first.Stamp)
let second = invoke()
Console.WriteLine(second.Stamp)
Console.WriteLine(Trace.Count)
`, "TreeConsumer", true, "/r:" + contract)
        IlVerifier.Verify(dll, additionalReferences: []string{contract})
        Assert.Equal(
            "7\n2\n0\n0\nsecond\nfirst\nconstructor\nextra\nTrue\n1\nsecond\nfirst\nconstructor\nextra\n2\n2\n",
            fixture.Run(dll)
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedDataClassAlias_CompilesAndRejectsTypeArgumentsInDriver(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "Shapes5425Alias.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|class|1|Value:67108865")]
namespace Shapes5425Alias;
public class Box {
    public int Value;
    public Box(int Value) { this.Value = Value; }
}`, "Shapes5425Alias", reference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import Shapes5425Alias
type A = Box
let v = Box{Value: 2}
let viaAlias = A{Value: 5}
System.Console.WriteLine(v.Value)
System.Console.WriteLine(viaAlias.Value)
`, "AliasConsumer5528", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("2\n5\n", fixture.Run(dll))

        let rejectedReference = System.IO.Path.Combine(fixture.Directory, "AliasRejected5528.ref.dll")
        let pdb = System.IO.Path.Combine(fixture.Directory, "AliasRejected5528.pdb")
        let (code, output) = fixture.TryCompile(
            "import Shapes5425Alias\ntype A = Box\nlet v = A[int32]{Value: 2}\n",
            "AliasRejected5528",
            true,
            "/r:" + selected,
            "/refout:" + rejectedReference,
            "/debug:portable",
            "/pdb:" + pdb
        )
        Assert.Equal(1, code)
        Assert.True(output.Contains("AliasRejected5528.gs(3,10,3,17): error GS0643", StringComparison.Ordinal), output)
        Assert.False(System.IO.File.Exists(System.IO.Path.Combine(fixture.Directory, "AliasRejected5528.dll")))
        Assert.False(System.IO.File.Exists(rejectedReference))
        Assert.False(System.IO.File.Exists(pdb))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedGenericDataClassLiteral_OptionalNullDefaultPreservesNullableSubstitutionAndMarkerSynthesis(
        referenceAssembly bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = System.IO.Path.Combine(fixture.Directory, "OptionalDefault5419.ref.dll")
        let contract = fixture.CompileCSharpWithReference(`#nullable enable
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.TypeSemantics", "33554434|class|1|Value:67108865,Items:67108866")]
[assembly: AssemblyMetadata("GSharp.MagicCollectionFields", "33554434|Items:arr3")]
namespace OptionalDefault5419;
public class MarkedBox<T> {
    public readonly int Value;
    public readonly T[] Items;
    public MarkedBox(int Value = 5, T[] Items = null!) {
        this.Value = Value;
        this.Items = Items;
    }
}
public record Box<T>(T Items = default!);
public record SpreadBox<T>(int Value, T Items = default!);`, "OptionalDefault5419", reference)
        VerifyPrimaryShapeIl(contract)
        VerifyPrimaryShapeIl(reference)
        let selected = if referenceAssembly {
            reference
        } else {
            contract
        }
        let dll = fixture.Compile(`import OptionalDefault5419
struct Source { public var Value int32 }
let source = Source{Value: 7}
let nullableDirect = Box[[]?int32]{}
System.Console.WriteLine(nullableDirect.Items == nil)
let nonNullDirect = Box[[]int32]{}
System.Console.WriteLine(nonNullDirect.Items.Length)
let nullableSpread = SpreadBox[[]?int32]{...source}
System.Console.WriteLine(nullableSpread.Value)
System.Console.WriteLine(nullableSpread.Items == nil)
let nonNullSpread = SpreadBox[[]int32]{...source}
System.Console.WriteLine(nonNullSpread.Value)
System.Console.WriteLine(nonNullSpread.Items.Length)
let markedDirect = MarkedBox[int32]{}
System.Console.WriteLine(markedDirect.Value)
System.Console.WriteLine(markedDirect.Items.Length)
let markedSpread = MarkedBox[int32]{...source}
System.Console.WriteLine(markedSpread.Value)
System.Console.WriteLine(markedSpread.Items.Length)
let markedCall = MarkedBox[int32]()
System.Console.WriteLine(markedCall.Value)
System.Console.WriteLine(System.Object.ReferenceEquals(markedCall.Items, nil))
`, "OptionalDefaultConsumer5419", true, "/r:" + selected)
        VerifyPrimaryShapeIl(dll, []string{contract})
        Assert.Equal("True\n0\n7\nTrue\n7\n0\n0\n3\n7\n3\n5\nTrue\n", fixture.Run(dll))
    }
}
