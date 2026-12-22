// <copyright file="Issue5144NullabilityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import Xunit

/// ADR-0209 PR 2c-ii-b1 (#5144): nullability of the positions that have no inner position, read from the attribute blobs
/// through the funnel. The expected marks are written out, not computed by the product: `?` is a stated nullable, `!` a
/// platform type, empty a non-null or a value type, `~` a position that a later stage reads.
open class Issue5144NullabilityTests {
    @Fact
    func TheMarksOfAnAnnotatedAssembly_AreTheDeclaredOnes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144N {",
                    "    public class Annotated {",
                    "        public string NotNull = \"\";",
                    "        public string? Maybe;",
                    "        public int Plain;",
                    "        public int? Boxed;",
                    "        public System.Collections.Generic.List<string> Inner = null!;",
                    "        public string Echo(string a, string? b, ref string c) { return a; }",
                    "        public string? Mixed(string? a, string b, string? c) { return a; }",
                    "    }",
                    "    public class Generic<T> {",
                    "        public T Value = default!;",
                    "        public T? Maybe;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Nullable5144A"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Nullable5144A")!!
        let annotated = TypeOf(module, "N5144N.Annotated")
        Assert.Equal("", FieldMark(annotated, "NotNull"))
        Assert.Equal("?", FieldMark(annotated, "Maybe"))
        Assert.Equal("", FieldMark(annotated, "Plain"))
        // Nullable<int> is a stated nullable by structure.
        Assert.Equal("?", FieldMark(annotated, "Boxed"))
        // A position with type arguments is read by a later stage.
        Assert.Equal("~", FieldMark(annotated, "Inner"))
        Assert.Equal("r;;?;", MethodMarks(annotated, "Echo"))
        // The method's own context (2) holds for the positions that state nothing, and [Nullable(1)] wins on `b`.
        Assert.Equal("r?;?;;?", MethodMarks(annotated, "Mixed"))
        let generic = TypeOf(module, "N5144N.Generic`1")
        Assert.Equal("", FieldMark(generic, "Value"))
        Assert.Equal("?", FieldMark(generic, "Maybe"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func AnObliviousAssembly_IsPlatformTypesExceptForValueTypes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable disable",
                    "namespace N5144O {",
                    "    public enum Color { Red }",
                    "    public struct Point { public int X; }",
                    "    public class Oblivious {",
                    "        public string Text;",
                    "        public Color Tint;",
                    "        public Point Where;",
                    "        public int Count;",
                    "        public object Echo(string a, int b) { return a; }",
                    "        public void Fill(ref string s, out Point p) { p = default; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Nullable5144O"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let oblivious = TypeOf(set.FindModule("Nullable5144O")!!, "N5144O.Oblivious")
        Assert.Equal("!", FieldMark(oblivious, "Text"))
        // A value type never becomes a platform type, whichever assembly it comes from.
        Assert.Equal("", FieldMark(oblivious, "Tint"))
        Assert.Equal("", FieldMark(oblivious, "Where"))
        Assert.Equal("", FieldMark(oblivious, "Count"))
        Assert.Equal("r!;!;", MethodMarks(oblivious, "Echo"))
        // A by-ref position has the mark of its referent.
        Assert.Equal("r;!;", MethodMarks(oblivious, "Fill"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func TheDeclaredState_IsReadFromTheOwnBytesFirstThenTheContextChain() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144C {",
                    "    public class Outer {",
                    "        public string OuterField = \"\";",
                    "        public class Inner {",
                    "            public string? InnerField;",
                    "            public string Plain = \"\";",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Nullable5144C"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Nullable5144C")!!
        let inner = TypeOf(module, "N5144C.Outer+Inner")
        Assert.Equal("?", FieldMark(inner, "InnerField"))
        Assert.Equal("", FieldMark(inner, "Plain"))
        Assert.Equal("", FieldMark(TypeOf(module, "N5144C.Outer"), "OuterField"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func APositionWithNoBytesAtAll_IsOblivious_AndAnExplicitBlobIsRead() {
        // An assembly with no nullable metadata reads as oblivious; one with `[Nullable(2)]` and `[NullableContext(1)]`
        // on the same type reads each position by its own bytes first.
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144B { public class Both { public string? A; public string B = \"\"; public string? C; } }"
                }
            ),
            assemblyName: "Nullable5144B"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let both = TypeOf(resolver.ImageSet!!.FindModule("Nullable5144B")!!, "N5144B.Both")
        Assert.Equal("?", FieldMark(both, "A"))
        Assert.Equal("", FieldMark(both, "B"))
        Assert.Equal("?", FieldMark(both, "C"))
        let state = both.Fields.First((f MetadataFieldSymbol) -> f.Name == "A").NullableFieldType.State
        Assert.Equal(ClrNullabilityState.Annotated, state)
        Assert.Equal(
            ClrNullabilityState.NotAnnotated,
            both.Fields.First((f MetadataFieldSymbol) -> f.Name == "B").NullableFieldType.State
        )
    }

    @Fact
    func TheContextOfOnlyTheOuterType_ReachesAMemberOfANestedType() {
        // Every member of every type is non-null, so the compiler states the context once, on the outermost type.
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144D {",
                    "    public class Top {",
                    "        public string TopField = \"\";",
                    "        public class Middle {",
                    "            public string MiddleField = \"\";",
                    "            public class Deep { public string DeepField = \"\"; public string Echo(string a) { return a; } }",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Nullable5144D"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let deep = TypeOf(set.FindModule("Nullable5144D")!!, "N5144D.Top+Middle+Deep")
        Assert.Equal("", FieldMark(deep, "DeepField"))
        Assert.Equal("r;", MethodMarks(deep, "Echo"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func AnUnreadableOracle_HidesOnlyTheNullabilityOfTheLine() {
        let unread = "method|1|Echo|150|0///this:False/False/vararg:False/n:n/a|System.String(a:0:System.String)"
        let read = "method|1|Echo|150|0///this:False/False/vararg:False/n:r;?|System.String(a:0:System.String)"
        Assert.True(MetadataMemberComparison.SameWhereTheOracleCannotRead(unread, read))
        // A different name, signature or row still disagrees.
        Assert.False(MetadataMemberComparison.SameWhereTheOracleCannotRead(unread, read.Replace("Echo", "Other")))
        Assert.False(MetadataMemberComparison.SameWhereTheOracleCannotRead(unread, read.Replace("a:0:", "b:0:")))
        // A readable oracle is never excused, and the symbol side saying `n/a` does not excuse a readable oracle.
        Assert.False(MetadataMemberComparison.SameWhereTheOracleCannotRead(read, read.Replace("r;?", "r;")))
        Assert.False(MetadataMemberComparison.SameWhereTheOracleCannotRead(read, unread))
        // A field's whole shape is its nullability.
        Assert.True(
            MetadataMemberComparison.SameWhereTheOracleCannotRead(
                "field|2|F|6|n:n/a|System.String",
                "field|2|F|6|n:?|System.String"
            )
        )
        Assert.False(
            MetadataMemberComparison.SameWhereTheOracleCannotRead(
                "field|2|F|6|n:n/a|System.String",
                "field|2|F|6|n:?|System.Int32"
            )
        )
    }

    @Fact
    func ThePayloadOfANullableBlob_IsDecodedByTheConstructorShape_NotByItsLength() {
        // (byte) followed by one named argument (count 1, an 0x54 Boolean property): the first byte is the flag.
        let scalarWithNamed = []uint8{2, 1, 0, 0x54, 4, 0x45, 0x78, 0x74, 0x72, 1}
        Assert.Equal([]uint8{2}, MetadataNullability.DecodePayload(scalarWithNamed, false).ToArray())
        // (byte[]) with a named argument after the array.
        let arrayWithNamed = []uint8{3, 0, 0, 0, 1, 2, 2, 1, 0, 0x54, 1}
        Assert.Equal([]uint8{1, 2, 2}, MetadataNullability.DecodePayload(arrayWithNamed, true).ToArray())
        // A scalar blob read as an array would ask for 1,409,286,402 bytes; the length must fit the payload.
        Assert.True(MetadataNullability.DecodePayload([]uint8{2, 1, 0, 0x54, 1}, true).IsDefault)
        Assert.True(MetadataNullability.DecodePayload([]uint8{255, 255, 255, 255}, true).IsDefault)
        Assert.True(MetadataNullability.DecodePayload([]uint8{5, 0, 0, 0, 1}, true).IsDefault)
        Assert.True(MetadataNullability.DecodePayload([]uint8{}, false).IsDefault)
        Assert.Equal(0, MetadataNullability.DecodePayload([]uint8{0, 0, 0, 0}, true).Length)
    }

    @Fact
    func ABlobShorterThanItsPrologOrWithAnotherProlog_IsNotADeclaration() {
        Assert.True(MetadataNullability.DecodeBlob([]uint8{}, false).IsDefault)
        Assert.True(MetadataNullability.DecodeBlob([]uint8{1}, false).IsDefault)
        Assert.True(MetadataNullability.DecodeBlob([]uint8{2, 0, 1}, false).IsDefault)
        Assert.True(MetadataNullability.DecodeBlob([]uint8{1, 0}, false).IsDefault)
        Assert.Equal([]uint8{2}, MetadataNullability.DecodeBlob([]uint8{1, 0, 2, 0, 0}, false).ToArray())
        Assert.Equal(
            []uint8{2, 1},
            MetadataNullability.DecodeBlob([]uint8{1, 0, 2, 0, 0, 0, 2, 1, 0, 0}, true).ToArray()
        )
    }

    @Fact
    func TheConstructorShape_IsReadPastCustomModifiers() {
        // calling convention (has-this), parameter count, return (void), then the first parameter.
        Assert.True(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x1D, 0x05}))
        Assert.False(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x05}))
        // modopt/modreq in front of the parameter, in front of the return, and with a two-byte encoded handle.
        Assert.True(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x20, 0x49, 0x1D, 0x05}))
        Assert.True(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x20, 0x49, 0x01, 0x1D, 0x05}))
        Assert.True(
            MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x1F, 0x80, 0x49, 0x20, 0x49, 0x1D, 0x05})
        )
        // A modified scalar is still a scalar, whatever bytes the modifier handle holds.
        Assert.False(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x20, 0x1D, 0x05}))
        Assert.False(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x1F, 0x1D, 0x05}))
        // Truncated or empty signatures take nothing.
        Assert.False(MetadataNullability.TakesByteArray([]uint8{0x20, 1, 0x01, 0x20}))
        Assert.False(MetadataNullability.TakesByteArray([]uint8{0x20, 0, 0x01}))
        Assert.False(MetadataNullability.TakesByteArray([]uint8{}))
    }

    @Fact
    func AConstructorReferenceWithATypeDefinitionParent_IsTheAttributeByNamespaceAndName() {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString("Module5144"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let assembly = metadata.AddAssembly(
            metadata.GetOrAddString("Module5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let attributeType = metadata.AddTypeDefinition(
            TypeAttributes.Public,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("NullableContextAttribute"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let constructor = metadata.AddMemberReference(
            attributeType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 1, 0x01, 0x05})
        )
        metadata.AddCustomAttribute(assembly, constructor, metadata.GetOrAddBlob([]uint8{1, 0, 1, 0, 0}))
        let image = BlobBuilder()
        MetadataRootBuilder(metadata).Serialize(image, 0, 0)
        using let provider = MetadataReaderProvider.FromMetadataImage(image.ToImmutableArray())
        let reader = provider.GetMetadataReader()
        let attribute = reader.GetCustomAttribute(reader.GetCustomAttributes(Handle.AssemblyDefinition).First())
        Assert.True(MetadataNullability.IsAttribute(reader, attribute, "NullableContextAttribute"))
        Assert.False(MetadataNullability.IsAttribute(reader, attribute, "NullableAttribute"))
    }

    @Fact
    func ACustomModifierBeneathANullable_AddsNoPosition() {
        using let fixture = CSharpFixture("namespace N5144M { public class C { } }", assemblyName: "Nullable5144M")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let modifiedInt = set.GetModified(
            TypeSymbol.Int32,
            ImmutableArray.Create(MetadataCustomModifier(TypeSymbol.String, true))
        )
        let nullable = NullableTypeSymbol.Get(modifiedInt)
        Assert.True(MetadataNullability.IsSinglePosition(nullable))
        Assert.True(MetadataNullability.IsSinglePosition(modifiedInt))
        let position = MetadataNullability.ApplyPosition(set, nullable, ImmutableArray[uint8].Empty)
        Assert.False(position.IsDeferred)
        Assert.Equal("?", MetadataNullability.Mark(position.Type, position.IsDeferred))
    }

    @Fact
    func OnlyTheCoreLibrarysNullable_IsAStatedNullablePosition() {
        Assert.True(MetadataNullability.IsSinglePosition(typeof(int?)))
        Assert.False(MetadataNullability.IsSinglePosition(typeof(System.Collections.Generic.List[int])))
        let assembly = System
            .Reflection
            .Emit
            .AssemblyBuilder
            .DefineDynamicAssembly(
                System.Reflection.AssemblyName("Namesake5144"),
                System.Reflection.Emit.AssemblyBuilderAccess.Run
            )
        let builder = assembly
            .DefineDynamicModule("Namesake5144")
            .DefineType(
                "System.Nullable`1",
                System.Reflection.TypeAttributes.Public | System.Reflection.TypeAttributes.Sealed,
                typeof(ValueType)
            )
        builder.DefineGenericParameters([]string{"T"})
        let namesake = builder.CreateType().MakeGenericType(typeof(int))
        Assert.Equal("System.Nullable`1", namesake.GetGenericTypeDefinition().FullName)
        Assert.False(MetadataNullability.IsSinglePosition(namesake))
    }

    @Fact
    func Events_ReadSinglePositionNullability_AndDeferGenericHandlers() {
        using let annotatedFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "using System;",
                    "namespace N5144E {",
                    "    public class Publisher {",
                    "        public event EventHandler NonNull = delegate { };",
                    "        public event EventHandler? Nullable;",
                    "        public event EventHandler<string>? GenericDeferred;",
                    "        public class Nested {",
                    "            public event EventHandler InheritedNonNull = delegate { };",
                    "            public event EventHandler? NestedNullable;",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Events5144A"
        )
        using let annotatedResolver = HandleResolver([]string{annotatedFixture.AssemblyPath})
        let annotatedSet = annotatedResolver.ImageSet!!
        let annotatedModule = annotatedSet.FindModule("Events5144A")!!
        let publisher = TypeOf(annotatedModule, "N5144E.Publisher")
        Assert.Equal("", EventMark(publisher, "NonNull"))
        Assert.Equal("?", EventMark(publisher, "Nullable"))
        Assert.Equal("~", EventMark(publisher, "GenericDeferred"))
        let nested = TypeOf(annotatedModule, "N5144E.Publisher+Nested")
        Assert.Equal("", EventMark(nested, "InheritedNonNull"))
        Assert.Equal("?", EventMark(nested, "NestedNullable"))
        Assert.Empty(MetadataModelComparison.CompareFixture(annotatedResolver, annotatedSet))

        using let obliviousFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable disable",
                    "using System;",
                    "namespace N5144EO {",
                    "    public class ObliviousPublisher {",
                    "        public event EventHandler Changed;",
                    "        public event EventHandler<int> GenericChanged;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Events5144O"
        )
        using let obliviousResolver = HandleResolver([]string{obliviousFixture.AssemblyPath})
        let obliviousSet = obliviousResolver.ImageSet!!
        let oblivious = TypeOf(obliviousSet.FindModule("Events5144O")!!, "N5144EO.ObliviousPublisher")
        Assert.Equal("!", EventMark(oblivious, "Changed"))
        Assert.Equal("~", EventMark(oblivious, "GenericChanged"))
        Assert.Empty(MetadataModelComparison.CompareFixture(obliviousResolver, obliviousSet))
    }

    @Fact
    func IndexerParameters_ReadNullabilityAcrossGetOnlySetOnlyGetSetAndOuterContext() {
        using let annotatedFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "using System.Collections.Generic;",
                    "namespace N5144I {",
                    "    public class GetOnly {",
                    "        public string this[string? a, string? b] => a ?? b ?? \"\";",
                    "    }",
                    "    public class SetOnly {",
                    "        public string this[string? key, int index] { set { } }",
                    "    }",
                    "    public class GetSet {",
                    "        public string? this[string first, string? second = null, string third = null!] { get => first; set { } }",
                    "    }",
                    "    public class DeferredParam {",
                    "        public string this[List<string> keys] => \"\";",
                    "    }",
                    "    public class OuterOnly {",
                    "        public string Top = \"\";",
                    "        public class Inner {",
                    "            public string this[string key] => key;",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Indexers5144A"
        )
        using let annotatedResolver = HandleResolver([]string{annotatedFixture.AssemblyPath})
        let annotatedSet = annotatedResolver.ImageSet!!
        let module = annotatedSet.FindModule("Indexers5144A")!!

        let getOnly = TypeOf(module, "N5144I.GetOnly").Properties[0]
        Assert.Equal([]string{"a", "b"}, getOnly.Signature.Parameters.Select((p MetadataParameter) -> p.Name).ToArray())
        Assert.Equal("r;?;?", PropertyMarks(getOnly))

        let setOnly = TypeOf(module, "N5144I.SetOnly").Properties[0]
        // The setter's trailing `value` parameter is excluded from index parameters.
        Assert.Equal(
            []string{"key", "index"},
            setOnly.Signature.Parameters.Select((p MetadataParameter) -> p.Name).ToArray()
        )
        Assert.Equal("r;?;", PropertyMarks(setOnly))

        let getSet = TypeOf(module, "N5144I.GetSet").Properties[0]
        Assert.Equal("r?;;?;?", PropertyMarks(getSet))
        // `third = null!` is declared NotAnnotated and lifted to stated nullable by Q9.
        Assert.Equal(ClrNullabilityState.NotAnnotated, getSet.NullableIndexParameters[2].State)
        Assert.True(getSet.NullableIndexParameters[2].Type.IsStatedNullable)

        let deferred = TypeOf(module, "N5144I.DeferredParam").Properties[0]
        Assert.Equal("r;~", PropertyMarks(deferred))

        let inner = TypeOf(module, "N5144I.OuterOnly+Inner").Properties[0]
        Assert.Equal("r;", PropertyMarks(inner))
        Assert.Empty(MetadataModelComparison.CompareFixture(annotatedResolver, annotatedSet))

        using let obliviousFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable disable",
                    "namespace N5144IO {",
                    "    public class ObliviousIndexer {",
                    "        public string this[string a, int b, string c = null] { get => a; set { } }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Indexers5144O"
        )
        using let obliviousResolver = HandleResolver([]string{obliviousFixture.AssemblyPath})
        let obliviousSet = obliviousResolver.ImageSet!!
        let obliviousProp = TypeOf(obliviousSet.FindModule("Indexers5144O")!!, "N5144IO.ObliviousIndexer").Properties[0]
        Assert.Equal("r!;!;;?", PropertyMarks(obliviousProp))
        Assert.Equal(ClrNullabilityState.Oblivious, obliviousProp.NullableIndexParameters[2].State)
        Assert.Empty(MetadataModelComparison.CompareFixture(obliviousResolver, obliviousSet))
    }

    @Fact
    func NullDefaultParameters_LiftReferencePositionsOnly_AndKeepDeclaredState() {
        using let annotatedFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "using System.Runtime.InteropServices;",
                    "namespace N5144Q9 {",
                    "    public struct Point { public int X; }",
                    "    public enum Mode { Fast, Slow }",
                    "    public class Lift {",
                    "        public void Positive(",
                    "            [Optional] string optMissing,",
                    "            [Optional, DefaultParameterValue(null)] string attrNull,",
                    "            string nullNonNull = null!,",
                    "            string? nullAnnotated = null",
                    "        ) { }",
                    "        public void Negative(",
                    "            string required,",
                    "            [Optional, DateTimeConstant(0)] DateTime stamp,",
                    "            [Optional, DefaultParameterValue(Mode.Fast)] object complexEnum,",
                    "            string nonNullText = \"abc\",",
                    "            int num = 0,",
                    "            Point point = default,",
                    "            decimal amount = 0m",
                    "        ) { }",
                    "        public void ClassGeneric<T>(T value = null!) where T : class { }",
                    "        public void UnconstrainedGeneric<T>(T value = default!) { }",
                    "        public void StructGeneric<T>(T value = default) where T : struct { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "NullDefault5144A"
        )
        using let annotatedResolver = HandleResolver([]string{annotatedFixture.AssemblyPath})
        let annotatedSet = annotatedResolver.ImageSet!!
        let lift = TypeOf(annotatedSet.FindModule("NullDefault5144A")!!, "N5144Q9.Lift")
        Assert.Equal("r;?;?;?;?", MethodMarks(lift, "Positive"))
        let positiveSig = lift.Methods.First((m MetadataMethodSymbol) -> m.Name == "Positive").NullableSignature
        Assert.Equal(ClrNullabilityState.NotAnnotated, positiveSig.Parameters[2].State)
        Assert.Equal(ClrNullabilityState.Annotated, positiveSig.Parameters[3].State)
        Assert.Equal("r;;;;;;;", MethodMarks(lift, "Negative"))
        Assert.Equal("r;?", MethodMarks(lift, "ClassGeneric"))
        Assert.Equal("r;", MethodMarks(lift, "UnconstrainedGeneric"))
        Assert.Equal("r;", MethodMarks(lift, "StructGeneric"))
        Assert.Empty(MetadataModelComparison.CompareFixture(annotatedResolver, annotatedSet))

        using let obliviousFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable disable",
                    "using System;",
                    "using System.Runtime.InteropServices;",
                    "namespace N5144Q9O {",
                    "    public struct Point { public int X; }",
                    "    public enum Mode { Fast, Slow }",
                    "    public class ObliviousLift {",
                    "        public void Mix(",
                    "            string required,",
                    "            [Optional] string optMissing,",
                    "            [Optional, DefaultParameterValue(Mode.Fast)] object complexEnum,",
                    "            string nonNullText = \"abc\",",
                    "            string nullDef = null,",
                    "            Point point = default,",
                    "            decimal amount = 0m",
                    "        ) { }",
                    "        public void ClassGeneric<T>(T value = null) where T : class { }",
                    "        public void UnconstrainedGeneric<T>(T value = default) { }",
                    "        public void StructGeneric<T>(T value = default) where T : struct { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "NullDefault5144O"
        )
        using let obliviousResolver = HandleResolver([]string{obliviousFixture.AssemblyPath})
        let obliviousSet = obliviousResolver.ImageSet!!
        let obLift = TypeOf(obliviousSet.FindModule("NullDefault5144O")!!, "N5144Q9O.ObliviousLift")
        Assert.Equal("r;!;?;!;!;?;;", MethodMarks(obLift, "Mix"))
        let mixSig = obLift.Methods.First((m MetadataMethodSymbol) -> m.Name == "Mix").NullableSignature
        Assert.Equal(ClrNullabilityState.Oblivious, mixSig.Parameters[4].State)
        Assert.Equal("r;?", MethodMarks(obLift, "ClassGeneric"))
        // Unconstrained oblivious T keeps `!` and is never widened to `?`.
        Assert.Equal("r;!", MethodMarks(obLift, "UnconstrainedGeneric"))
        Assert.Equal("r;", MethodMarks(obLift, "StructGeneric"))
        Assert.Empty(MetadataModelComparison.CompareFixture(obliviousResolver, obliviousSet))
    }

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, name string) MetadataTypeSymbol {
            module.TryGetDefinition(name, out var handle)
            return module.GetTypeSymbol(handle)
        }

        private func FieldMark(type MetadataTypeSymbol, name string) string {
            let position = type.Fields.First((f MetadataFieldSymbol) -> f.Name == name).NullableFieldType
            return MetadataNullability.Mark(position.Type, position.IsDeferred)
        }

        private func EventMark(type MetadataTypeSymbol, name string) string {
            let position = type.Events.First((e MetadataEventSymbol) -> e.Name == name).NullableHandlerType
            return MetadataNullability.Mark(position.Type, position.IsDeferred)
        }

        private func PropertyMarks(property MetadataPropertySymbol) string {
            let signature = property.NullableSignature
            return "r" +
                MetadataNullability.Mark(signature.Return.Type, signature.Return.IsDeferred) +
                string.Concat(
                    signature.Parameters.Select(
                        (p MetadataNullablePosition) -> ";" + MetadataNullability.Mark(p.Type, p.IsDeferred)
                    )
                )
        }

        private func MethodMarks(type MetadataTypeSymbol, name string) string {
            let signature = type.Methods.First((m MetadataMethodSymbol) -> m.Name == name).NullableSignature
            return "r" +
                MetadataNullability.Mark(signature.Return.Type, signature.Return.IsDeferred) +
                string.Concat(
                    signature.Parameters.Select(
                        (p MetadataNullablePosition) -> ";" + MetadataNullability.Mark(p.Type, p.IsDeferred)
                    )
                )
        }
    }
}
