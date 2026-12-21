// <copyright file="Issue5144CorpusTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.InteropServices
import Xunit

/// ADR-0209 PR 2d (#5144): section 19 generated corpus differential suite.
/// Covers overloaded generic owners, constructed method identity with unused type parameters,
/// struct-constrained `Nullable<T>`, duplicate simple-name references (table 7b row Q1),
/// `StructLayout` fixture rows (`Sequential`, `Explicit` with `[FieldOffset]`, `Auto`, `Pack`,
/// `Size`, `CharSet`), and full `Core` + `Core.Tests` closure comparisons.
open class Issue5144CorpusTests {
    @Fact
    func OverloadedGenericOwners_KeepDistinctIdentitiesTypeParametersNestedTypesAndMembers() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144Corpus {",
                    "    public class Outer<T> {",
                    "        public class Inner { public T Value = default!; }",
                    "        public void Work(T item) { }",
                    "        public void Overloaded<M>(M x) { }",
                    "        public void Overloaded<M>(M x, int y) { }",
                    "    }",
                    "    public class Outer<T, U> {",
                    "        public class Inner { public T First = default!; public U Second = default!; }",
                    "        public void Work(T first, U second) { }",
                    "        public void Overloaded<M>(M x) { }",
                    "        public void Overloaded<M>(M x, int y) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "OverloadedOwners5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("OverloadedOwners5144")!!

        let outer1 = TypeOf(module, "N5144Corpus.Outer`1")
        let outer2 = TypeOf(module, "N5144Corpus.Outer`2")
        let inner1 = TypeOf(module, "N5144Corpus.Outer`1+Inner")
        let inner2 = TypeOf(module, "N5144Corpus.Outer`2+Inner")

        Assert.NotSame(outer1, outer2)
        Assert.NotSame(inner1, inner2)
        Assert.Same(outer1, inner1.EnclosingType)
        Assert.Same(outer2, inner2.EnclosingType)
        Assert.NotSame(outer1.TypeParameters[0], outer2.TypeParameters[0])
        Assert.Equal(1, inner1.TypeParameters.Length)
        Assert.Equal(2, inner2.TypeParameters.Length)

        Assert.Equal("OverloadedOwners5144!N5144Corpus.Outer`1", MetadataTypeKeys.Of(outer1))
        Assert.Equal("OverloadedOwners5144!N5144Corpus.Outer`2", MetadataTypeKeys.Of(outer2))
        Assert.Equal("OverloadedOwners5144!N5144Corpus.Outer`1+Inner", MetadataTypeKeys.Of(inner1))
        Assert.Equal("OverloadedOwners5144!N5144Corpus.Outer`2+Inner", MetadataTypeKeys.Of(inner2))

        // Same-named generic overloads on the same owner have distinct member rows and keys.
        let overloads1 = outer1.Methods.Where((m MetadataMethodSymbol) -> m.Name == "Overloaded").ToArray()
        let overloads2 = outer2.Methods.Where((m MetadataMethodSymbol) -> m.Name == "Overloaded").ToArray()
        Assert.Equal(2, overloads1.Length)
        Assert.Equal(2, overloads2.Length)
        let closedOuter1 = set.GetConstructed(outer1, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let closedOuter2 = set.GetConstructed(
            outer2,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        let key1A = MetadataMemberComparison.DescribeConstructedMethod(
            closedOuter1,
            overloads1[0],
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let key1B = MetadataMemberComparison.DescribeConstructedMethod(
            closedOuter1,
            overloads1[1],
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let key2A = MetadataMemberComparison.DescribeConstructedMethod(
            closedOuter2,
            overloads2[0],
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.NotEqual(key1A, key1B)
        Assert.NotEqual(key1A, key2A)

        // Reflection and handle models produce zero disagreements across all overloaded generic owners.
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func ConstructedMethodWithUnusedTypeParameter_DistinguishesMOfIntFromMOfString_OnBothModels() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Corpus {",
                    "    public class Marker {",
                    "        public void M<T>() { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ConstructedMethod5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ConstructedMethod5144")!!

        let markerSymbol = TypeOf(module, "N5144Corpus.Marker")
        let methodSymbol = markerSymbol.Methods.Single((m MetadataMethodSymbol) -> m.Name == "M")
        Assert.Empty(methodSymbol.Signature.Parameters)
        Assert.Equal("System.Void", MetadataTypeKeys.Of(methodSymbol.Signature.ReturnType))

        let handleIntKey = MetadataMemberComparison.DescribeConstructedMethod(
            markerSymbol,
            methodSymbol,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let handleStringKey = MetadataMemberComparison.DescribeConstructedMethod(
            markerSymbol,
            methodSymbol,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.NotEqual(handleIntKey, handleStringKey)
        Assert.EndsWith("<System.Int32>", handleIntKey)
        Assert.EndsWith("<System.String>", handleStringKey)

        // Reflection side produces the exact same normalized keys for M<int>() and M<string>().
        let markerType = resolver.FindTypeForComparison("ConstructedMethod5144", "N5144Corpus.Marker")!!
        let methodInfo = markerType.GetMethod("M")!!
        let intType = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Int32")!!
        let stringType = resolver.FindTypeForComparison("System.Private.CoreLib", "System.String")!!
        let reflectionIntKey = MetadataMemberComparison.DescribeConstructedMethod(
            markerType,
            methodInfo,
            []Type{intType}
        )
        let reflectionStringKey = MetadataMemberComparison.DescribeConstructedMethod(
            markerType,
            methodInfo,
            []Type{stringType}
        )
        Assert.Equal(reflectionIntKey, handleIntKey)
        Assert.Equal(reflectionStringKey, handleStringKey)
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func ConstructedMethodOnClosedGenericOwner_NormalizesDeclaringTypeToOpenDefinition_OnBothModels() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Corpus {",
                    "    public class GenericOwner<T> {",
                    "        public void M<U>() { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ClosedOwnerMethod5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ClosedOwnerMethod5144")!!

        let ownerDef = TypeOf(module, "N5144Corpus.GenericOwner`1")
        let closedOwnerSymbol = set.GetConstructed(ownerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let methodSymbol = ownerDef.Methods.Single((m MetadataMethodSymbol) -> m.Name == "M")
        let handleKey = MetadataMemberComparison.DescribeConstructedMethod(
            closedOwnerSymbol,
            methodSymbol,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )

        let ownerType = resolver.FindTypeForComparison("ClosedOwnerMethod5144", "N5144Corpus.GenericOwner`1")!!
        let intType = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Int32")!!
        let stringType = resolver.FindTypeForComparison("System.Private.CoreLib", "System.String")!!
        let closedOwnerType = ownerType.MakeGenericType(intType)
        let closedMethodInfo = closedOwnerType.GetMethod("M")!!.MakeGenericMethod(stringType)
        let reflectionKey = MetadataMemberComparison.DescribeConstructedMethod(
            closedOwnerType,
            closedMethodInfo,
            []Type{stringType}
        )

        Assert.Equal(reflectionKey, handleKey)
        Assert.StartsWith(
            "ClosedOwnerMethod5144!N5144Corpus.GenericOwner`1<System.Int32>::ClosedOwnerMethod5144!N5144Corpus.GenericOwner`1.M#",
            handleKey
        )
        Assert.EndsWith("<System.String>", handleKey)
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func StructConstrainedNullableTypeParameter_DecodesToCanonicalNullableTypeSymbol_AndAgreesWithOracle() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144Corpus {",
                    "    public class NullableCarrier<T> where T : struct {",
                    "        public T? Maybe;",
                    "        public T? Echo(T? input) => input;",
                    "    }",
                    "    public class MethodNullable {",
                    "        public U? Wrap<U>(U? value) where U : struct => value;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "StructNullable5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("StructNullable5144")!!

        let carrier = TypeOf(module, "N5144Corpus.NullableCarrier`1")
        Assert.True(carrier.TypeParameters[0].HasValueTypeConstraint)
        let maybeField = carrier.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Maybe")
        let maybeType = Assert.IsType[NullableTypeSymbol](maybeField.FieldType)
        Assert.Same(carrier.TypeParameters[0], maybeType.UnderlyingType)
        Assert.Equal("System.Nullable`1<!0>", MetadataTypeKeys.Of(maybeField.FieldType))
        Assert.Equal(ReferenceNullabilityKind.NotApplicable, maybeField.FieldType.ReferenceNullability)
        Assert.True(maybeField.FieldType.IsStatedNullable)
        Assert.Equal(
            "?",
            MetadataNullability.Mark(maybeField.NullableFieldType.Type, maybeField.NullableFieldType.IsDeferred)
        )

        let methodHolder = TypeOf(module, "N5144Corpus.MethodNullable")
        let wrap = methodHolder.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Wrap")
        Assert.True(wrap.GenericParameters.Parameters[0].HasValueTypeConstraint)
        let wrapReturn = Assert.IsType[NullableTypeSymbol](wrap.Signature.ReturnType)
        Assert.Same(wrap.GenericParameters.Parameters[0], wrapReturn.UnderlyingType)
        Assert.Equal("System.Nullable`1<!!0>", MetadataTypeKeys.Of(wrap.Signature.ReturnType))

        // Substituting NullableCarrier<int32> produces the canonical NullableTypeSymbol(int32).
        let importContext = CompilationImportContext(set)
        let substitutedInt = importContext.SubstituteType(
            maybeField.FieldType,
            carrier,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.Same(NullableTypeSymbol.Get(TypeSymbol.Int32), substitutedInt)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func DuplicateSimpleNameReferences_UseFirstWriterWinsInReferenceOrder() {
        using let first = CSharpFixture(
            "namespace N5144Dup { public class Shared { public int FromFirst; } public class OnlyInFirst { } }",
            assemblyName: "DupName5144"
        )
        using let second = CSharpFixture(
            "namespace N5144Dup { public class Shared { public string FromSecond; } public class OnlyInSecond { } }",
            assemblyName: "DupName5144"
        )
        let firstBytes = File.ReadAllBytes(first.AssemblyPath)
        let secondBytes = File.ReadAllBytes(second.AssemblyPath)

        // Order [first, second]: first owns the assembly simple name and the overlapping type name.
        let forwardSet = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(firstBytes, first.AssemblyPath, true),
                ReferenceImage(secondBytes, second.AssemblyPath, true)
            )
        )
        Assert.Same(forwardSet.Modules[0], forwardSet.FindModule("DupName5144"))
        let forwardShared = forwardSet.TryResolveName("N5144Dup.Shared")!!
        Assert.True(forwardShared.IsResolved)
        Assert.Same(forwardSet.Modules[0], forwardShared.Module)
        Assert.Contains(
            forwardSet.GetTypeSymbol(forwardShared)!!.Fields,
            (f MetadataFieldSymbol) -> f.Name == "FromFirst"
        )
        Assert.Same(forwardSet.Modules[0], forwardSet.TryResolveName("N5144Dup.OnlyInFirst")!!.Module)
        Assert.Same(forwardSet.Modules[1], forwardSet.TryResolveName("N5144Dup.OnlyInSecond")!!.Module)

        // Reversed order [second, first]: second now wins both the assembly name and overlapping type.
        let reverseSet = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(secondBytes, second.AssemblyPath, true),
                ReferenceImage(firstBytes, first.AssemblyPath, true)
            )
        )
        Assert.Same(reverseSet.Modules[0], reverseSet.FindModule("DupName5144"))
        let reverseShared = reverseSet.TryResolveName("N5144Dup.Shared")!!
        Assert.True(reverseShared.IsResolved)
        Assert.Same(reverseSet.Modules[0], reverseShared.Module)
        Assert.Contains(
            reverseSet.GetTypeSymbol(reverseShared)!!.Fields,
            (f MetadataFieldSymbol) -> f.Name == "FromSecond"
        )
        Assert.Same(reverseSet.Modules[0], reverseSet.TryResolveName("N5144Dup.OnlyInSecond")!!.Module)
        Assert.Same(reverseSet.Modules[1], reverseSet.TryResolveName("N5144Dup.OnlyInFirst")!!.Module)
    }

    @Fact
    func StructLayoutFixtures_MatchOracleOnKindPackSizeCharSetFieldOffsets_AndLayoutHostTypes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.InteropServices;",
                    "namespace N5144LayoutCorpus {",
                    "    [StructLayout(LayoutKind.Sequential, Pack = 1, Size = 12, CharSet = CharSet.Ansi)]",
                    "    public struct SeqAnsi { public byte A; public int B; }",
                    "    [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Unicode)]",
                    "    public struct SeqUnicode { public int A; public long B; }",
                    "    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]",
                    "    public struct SeqAuto { public short A; public short B; }",
                    "    [StructLayout(LayoutKind.Explicit, Size = 16, CharSet = CharSet.Unicode)]",
                    "    public struct ExplicitUnion {",
                    "        [FieldOffset(0)] public int Low;",
                    "        [FieldOffset(4)] public int High;",
                    "        [FieldOffset(0)] public long All;",
                    "    }",
                    "    [StructLayout(LayoutKind.Auto)]",
                    "    public struct AutoStruct { public int X; public byte Y; }",
                    "}"
                }
            ),
            assemblyName: "LayoutCorpus5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("LayoutCorpus5144")!!

        let seqAnsi = TypeOf(module, "N5144LayoutCorpus.SeqAnsi")
        let seqAnsiLayout = seqAnsi.Layout!!
        Assert.Equal(LayoutKind.Sequential, seqAnsiLayout.Kind)
        Assert.Equal(1, seqAnsiLayout.PackingSize)
        Assert.Equal(12, seqAnsiLayout.Size)
        Assert.Equal(CharSet.Ansi, seqAnsiLayout.CharSet)

        let seqUnicodeLayout = TypeOf(module, "N5144LayoutCorpus.SeqUnicode").Layout!!
        Assert.Equal(LayoutKind.Sequential, seqUnicodeLayout.Kind)
        Assert.Equal(4, seqUnicodeLayout.PackingSize)
        Assert.Equal(0, seqUnicodeLayout.Size)
        Assert.Equal(CharSet.Unicode, seqUnicodeLayout.CharSet)

        let seqAutoLayout = TypeOf(module, "N5144LayoutCorpus.SeqAuto").Layout!!
        Assert.Equal(LayoutKind.Sequential, seqAutoLayout.Kind)
        Assert.Equal(CharSet.Auto, seqAutoLayout.CharSet)

        let explicitUnion = TypeOf(module, "N5144LayoutCorpus.ExplicitUnion")
        let explicitLayout = explicitUnion.Layout!!
        Assert.Equal(LayoutKind.Explicit, explicitLayout.Kind)
        Assert.Equal(16, explicitLayout.Size)
        Assert.Equal(CharSet.Unicode, explicitLayout.CharSet)
        Assert.Equal(0, explicitUnion.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Low").FieldOffset)
        Assert.Equal(4, explicitUnion.Fields.Single((f MetadataFieldSymbol) -> f.Name == "High").FieldOffset)
        Assert.Equal(0, explicitUnion.Fields.Single((f MetadataFieldSymbol) -> f.Name == "All").FieldOffset)

        let autoLayout = TypeOf(module, "N5144LayoutCorpus.AutoStruct").Layout!!
        Assert.Equal(LayoutKind.Auto, autoLayout.Kind)

        // LayoutHostTypes falls back to typeof(object) for non-host fixture structs and preserves false on Marshal.SizeOf.
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(seqAnsi))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(explicitUnion))
        Assert.False(StructLayoutBinder.TryGetStorageSize(seqAnsi, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(explicitUnion, out _))

        // Full Q20 comparison (Kind, Pack, Size, CharSet, FieldOffset) agrees with MLC with zero disagreements.
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func CoreAndCoreTestsClosures_HaveZeroModelDisagreements() {
        let assemblies = []string{
            typeof(ReferenceResolver).Assembly.Location,
            typeof(Issue5144CorpusTests).Assembly.Location
        }
        using let resolver = HandleResolver(assemblies)
        let set = resolver.ImageSet!!
        var checkedTypes = 0
        for var m = 0; m < set.SearchedCount; m++ {
            checkedTypes += set.Modules[m].DefinedNames.Count
        }
        Assert.True(checkedTypes > 10000, "expected Core + Core.Tests closures to define > 10000 types")
        let disagreements = MetadataModelComparison.Compare(resolver, set)
        Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))
    }

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), fullName)
            return module.GetTypeSymbol(handle)
        }
    }
}
