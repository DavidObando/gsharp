// <copyright file="Adr0193NullabilityQueryApiTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// ADR-0193 Phase 3 (#5133): unit and end-to-end tests for the TypeSymbol
/// nullability query API (`AdmitsNil`, `IsStatedNullable`, `TryGetValueNullableUnderlying`,
/// `StripReferenceNullability`, `JoinReferenceNullability`, `CoalesceReferenceNullability`),
/// and for symbolic-projection platform peeling.
class Adr0193NullabilityQueryApiTests {
    @Fact
    func AdmitsNil_Classifies_All_Nullability_Shapes() {
        let nonNullRef = TypeSymbol.String
        let nullableRef = NullableTypeSymbol.Get(TypeSymbol.String)
        let platformRef = PlatformTypeSymbol.Get(TypeSymbol.String)
        let nonNullValue = TypeSymbol.Int32
        let nullableValue = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let annotatedList = NullabilityAnnotatedTypeSymbol(
            ImportedTypeSymbol.GetWithoutNullability(
                typeof(System.Collections.Generic.List[string]),
                NullabilityFreeReason.TypeStructure
            ),
            ImmutableArray.Create[uint8](NullableFlagsBuilder.NotAnnotated, NullableFlagsBuilder.Annotated)
        )
        let unconstrainedTp = MakeTypeParameter("T", 0)
        let refConstrainedTp = MakeTypeParameter("TRef", 1){HasReferenceTypeConstraint = true}
        let notNullConstrainedTp = MakeTypeParameter("TNotNull", 2){HasNotNullConstraint = true}
        let valueConstrainedTp = MakeTypeParameter("TVal", 3){HasValueTypeConstraint = true}

        Assert.False(nonNullRef.AdmitsNil)
        Assert.True(nullableRef.AdmitsNil)
        Assert.True(platformRef.AdmitsNil)
        Assert.False(nonNullValue.AdmitsNil)
        Assert.True(nullableValue.AdmitsNil)
        Assert.True(TypeSymbol.Null.AdmitsNil)
        Assert.False(annotatedList.AdmitsNil)
        Assert.True(NullableTypeSymbol.Get(annotatedList).AdmitsNil)
        Assert.True(PlatformTypeSymbol.Get(annotatedList).AdmitsNil)
        Assert.False(unconstrainedTp.AdmitsNil)
        Assert.True(NullableTypeSymbol.Get(unconstrainedTp).AdmitsNil)
        Assert.False(refConstrainedTp.AdmitsNil)
        Assert.False(notNullConstrainedTp.AdmitsNil)
        Assert.False(valueConstrainedTp.AdmitsNil)
    }

    @Fact
    func IsStatedNullable_Distinguishes_Stated_From_Platform_And_Null_Literal() {
        Assert.False(TypeSymbol.String.IsStatedNullable)
        Assert.True(NullableTypeSymbol.Get(TypeSymbol.String).IsStatedNullable)
        Assert.False(PlatformTypeSymbol.Get(TypeSymbol.String).IsStatedNullable)
        Assert.False(TypeSymbol.Int32.IsStatedNullable)
        Assert.True(NullableTypeSymbol.Get(TypeSymbol.Int32).IsStatedNullable)
        Assert.False(TypeSymbol.Null.IsStatedNullable)
    }

    @Fact
    func TryGetValueNullableUnderlying_Unwraps_Only_Value_Nullables() {
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.True(nullableInt.TryGetValueNullableUnderlying(out var intUnderlying))
        Assert.Same(TypeSymbol.Int32, intUnderlying)

        let userStruct = MakeStruct("Point", isClass: false)
        let nullableUserStruct = NullableTypeSymbol.Get(userStruct)
        Assert.True(nullableUserStruct.TryGetValueNullableUnderlying(out var structUnderlying))
        Assert.Same(userStruct, structUnderlying)

        let valueTp = MakeTypeParameter("V", 0){HasValueTypeConstraint = true}
        let nullableValueTp = NullableTypeSymbol.Get(valueTp)
        Assert.True(nullableValueTp.TryGetValueNullableUnderlying(out var tpUnderlying))
        Assert.Same(valueTp, tpUnderlying)

        Assert.False(TypeSymbol.Int32.TryGetValueNullableUnderlying(out _))
        Assert.False(NullableTypeSymbol.Get(TypeSymbol.String).TryGetValueNullableUnderlying(out _))
        Assert.False(PlatformTypeSymbol.Get(TypeSymbol.String).TryGetValueNullableUnderlying(out _))

        let userClass = MakeStruct("Node", isClass: true)
        Assert.False(NullableTypeSymbol.Get(userClass).TryGetValueNullableUnderlying(out _))

        let unconstrainedTp = MakeTypeParameter("T", 0)
        Assert.False(NullableTypeSymbol.Get(unconstrainedTp).TryGetValueNullableUnderlying(out _))
    }

    @Fact
    func StripReferenceNullability_Shallow_And_Deep_Preserve_Value_Nullables() {
        let bareString = TypeSymbol.String
        let nullableString = NullableTypeSymbol.Get(bareString)
        let platformString = PlatformTypeSymbol.Get(bareString)
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)

        Assert.Same(bareString, nullableString.StripReferenceNullability(deep: false))
        Assert.Same(bareString, platformString.StripReferenceNullability(deep: false))
        Assert.Same(nullableInt, nullableInt.StripReferenceNullability(deep: false))
        Assert.Same(nullableInt, nullableInt.StripReferenceNullability(deep: true))

        // Shallow strips top-level ref wrapper and annotation carrier, leaving nested positions.
        let nestedSlice = NullableTypeSymbol.Get(SliceTypeSymbol.Get(nullableString))
        let shallowSlice = nestedSlice.StripReferenceNullability(deep: false)
        Assert.IsType[SliceTypeSymbol](shallowSlice)
        Assert.True((cast[SliceTypeSymbol](shallowSlice)).ElementType.IsStatedNullable)

        // Deep recurses into slices, tuples, and Nullable<ValueTuple<string?, int32?>>.
        let deepSlice = nestedSlice.StripReferenceNullability(deep: true)
        Assert.Same(bareString, (cast[SliceTypeSymbol](deepSlice)).ElementType)

        let tupleWithBoth = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](nullableString, platformString, nullableInt)
        )
        let nullableTuple = NullableTypeSymbol.Get(tupleWithBoth)
        let deepNullableTuple = nullableTuple.StripReferenceNullability(deep: true)
        Assert.True(deepNullableTuple.TryGetValueNullableUnderlying(out var strippedTupleRaw))
        let strippedTuple = Assert.IsType[TupleTypeSymbol](strippedTupleRaw)
        Assert.Same(bareString, strippedTuple.ElementTypes[0])
        Assert.Same(bareString, strippedTuple.ElementTypes[1])
        Assert.Same(nullableInt, strippedTuple.ElementTypes[2])

        // StripTopLevelReferenceNullability preserves inner NullabilityAnnotatedTypeSymbol flags (#4321).
        let annotatedList = NullabilityAnnotatedTypeSymbol(
            ImportedTypeSymbol.GetWithoutNullability(
                typeof(System.Collections.Generic.List[string]),
                NullabilityFreeReason.TypeStructure
            ),
            ImmutableArray.Create[uint8](NullableFlagsBuilder.NotAnnotated, NullableFlagsBuilder.Annotated)
        )
        let nullableAnnotatedList = NullableTypeSymbol.Get(annotatedList)
        Assert.True(nullableAnnotatedList.StripTopLevelReferenceNullability().HasNullabilityAnnotation)
        Assert.False(nullableAnnotatedList.StripReferenceNullability(deep: false).HasNullabilityAnnotation)
    }

    @Fact
    func JoinReferenceNullability_Matches_Adr0186_Lattice() {
        let nonNull = TypeSymbol.String
        let nullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let platform = PlatformTypeSymbol.Get(TypeSymbol.String)

        Assert.Equal(
            ReferenceNullabilityKind.NotNull,
            TypeSymbol.JoinReferenceNullability(nonNull, nonNull, nonNull).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            TypeSymbol.JoinReferenceNullability(nonNull, nonNull, nullable).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            TypeSymbol.JoinReferenceNullability(nonNull, nullable, nonNull).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            TypeSymbol.JoinReferenceNullability(nonNull, platform, nullable).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            TypeSymbol.JoinReferenceNullability(nonNull, nonNull, platform).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            TypeSymbol.JoinReferenceNullability(nonNull, platform, nonNull).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            TypeSymbol.JoinReferenceNullability(nonNull, platform, platform).ReferenceNullability
        )
        // Multi-arm overload: Nullable dominates Platform dominates NotNull.
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            TypeSymbol.JoinReferenceNullability(nonNull, []TypeSymbol{nonNull, platform, nullable}).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            TypeSymbol.JoinReferenceNullability(nonNull, []TypeSymbol{nonNull, platform}).ReferenceNullability
        )
    }

    @Fact
    func CoalesceReferenceNullability_Preserves_Adr0186_And_Issue4364_Semantics() {
        let nonNull = TypeSymbol.String
        let nullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let platform = PlatformTypeSymbol.Get(TypeSymbol.String)
        let nonNullInt = TypeSymbol.Int32
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)

        // T? ?? T -> T; T? ?? T? -> T?; T? ?? T! -> T! (issues #4364 / #5955 Option B)
        Assert.Equal(
            ReferenceNullabilityKind.NotNull,
            TypeSymbol.CoalesceReferenceNullability(nonNull, nonNull).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            TypeSymbol.CoalesceReferenceNullability(nonNull, nullable).ReferenceNullability
        )
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            TypeSymbol.CoalesceReferenceNullability(nonNull, platform).ReferenceNullability
        )
        // Value nullables: int32? ?? int32 -> int32; int32? ?? int32? -> int32?;
        // a value-type common result is never wrapped in PlatformTypeSymbol.
        Assert.Same(nonNullInt, TypeSymbol.CoalesceReferenceNullability(nonNullInt, nonNullInt))
        Assert.Same(nullableInt, TypeSymbol.CoalesceReferenceNullability(nonNullInt, nullableInt))
        Assert.Same(nonNullInt, TypeSymbol.CoalesceReferenceNullability(nonNullInt, platform))
    }

    @Fact
    func TryProjectErasedClrType_Peels_TopLevel_PlatformTypeSymbol() {
        let platformSlice = PlatformTypeSymbol.Get(SliceTypeSymbol.Get(TypeSymbol.String))
        Assert.True(MemberLookup.TryProjectErasedClrType(platformSlice, out var projected))
        Assert.Equal(typeof([]string), projected)
    }

    @Fact
    func LambdaCommonType_Joins_DerivedPlatform_And_Base_To_BasePlatform() {
        let source = `
open class Base {}
class Derived : Base {}

@Oblivious
func MakeOblivious() Derived -> Derived()

func Main(flag bool) Base {
    let f = (b bool) -> {
        if b {
            return MakeOblivious()
        }
        return Base()
    }
    return f(flag)
}
`
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(SyntaxTree.Parse(SourceText.From(source))){
                IsLibrary = true,
                Nullability = NullabilityMode.PlatformTypes
            }
        Assert.DoesNotContain(compilation.GlobalScope.Diagnostics, (d Diagnostic) -> d.IsError)
        Assert.DoesNotContain(compilation.BoundProgram.Diagnostics, (d Diagnostic) -> d.IsError)
        // Verify the inferred lambda return type is Base! (Platform), not Base (NotNull).
        let mainFn = compilation.GlobalScope.Functions.First((fn FunctionSymbol) -> fn.Name == "Main")
        let body = compilation.BoundProgram.Functions[mainFn]
        let fDecl = Assert.IsType[BoundVariableDeclaration](body.Statements[0])
        let fnType = Assert.IsType[FunctionTypeSymbol](fDecl.Variable.Type)
        Assert.Equal(ReferenceNullabilityKind.Platform, fnType.ReturnType.ReferenceNullability)
    }

    shared {
        private func MakeTypeParameter(name string, ordinal int32) TypeParameterSymbol -> TypeParameterSymbol(
            name,
            ordinal: ordinal,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )

        private func MakeStruct(name string, isClass bool) StructSymbol -> StructSymbol(
            name,
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            string.Empty,
            isData: false,
            isInline: false,
            isClass: isClass,
            ImmutableArray[ParameterSymbol].Empty
        )
    }
}
