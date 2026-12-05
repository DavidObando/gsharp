// <copyright file="Issue6394VariantTupleArgumentNullabilityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import Xunit

/// Issue #6394: a value tuple in a variant interface slot relates by the
/// tuple widening rule that a top-level tuple conversion uses. CLR variance
/// does not apply to a value-type argument, but tuples that differ only in
/// element reference nullability are one runtime type, so an `out` slot accepts
/// `(int32, string) -> (int32, string?)` and an `in` slot accepts the reverse.
/// Narrowing, a nested invariant container, a platform element that needs a
/// check, and an invariant generic stay rejected.
class Issue6394VariantTupleArgumentNullabilityTests {
    @Fact
    func CovariantSlot_AcceptsTupleElementWidening() {
        Assert.True(Conversion.Classify(Enumerable(StatedRow()), Enumerable(NullableRow())).IsImplicit)
        Assert.True(Conversion.Classify(ReadOnlyList(StatedRow()), ReadOnlyList(NullableRow())).IsImplicit)
    }

    @Fact
    func CovariantSlot_AcceptsTupleElementWidening_ThroughASupertypeView() {
        Assert.True(Conversion.Classify(List(StatedRow()), Enumerable(NullableRow())).IsImplicit)
    }

    @Fact
    func ContravariantSlot_AcceptsTupleElementWidening_InTheWriteDirection() {
        Assert.True(Conversion.Classify(Comparer(NullableRow()), Comparer(StatedRow())).IsImplicit)
    }

    @Fact
    func CovariantSlot_RejectsTupleElementNarrowing() {
        Assert.False(Conversion.Classify(Enumerable(NullableRow()), Enumerable(StatedRow())).IsImplicit)
        Assert.False(Conversion.Classify(List(NullableRow()), Enumerable(StatedRow())).IsImplicit)
    }

    @Fact
    func ContravariantSlot_RejectsTupleElementWidening_InTheReadDirection() {
        Assert.False(Conversion.Classify(Comparer(StatedRow()), Comparer(NullableRow())).IsImplicit)
    }

    @Fact
    func CovariantSlot_KeepsNestedContainersInvariant() {
        let statedList = Row(List(TypeSymbol.String))
        let nullableList = Row(List(NullableTypeSymbol.Get(TypeSymbol.String)))
        Assert.False(Conversion.Classify(Enumerable(statedList), Enumerable(nullableList)).IsImplicit)
        Assert.False(Conversion.Classify(List(statedList), Enumerable(nullableList)).IsImplicit)
    }

    @Fact
    func CovariantSlot_KeepsThePlatformCheckOnATupleElement() {
        let platformRow = Row(PlatformTypeSymbol.Get(TypeSymbol.String))
        Assert.False(Conversion.Classify(Enumerable(platformRow), Enumerable(StatedRow())).IsImplicit)
        Assert.True(Conversion.Classify(Enumerable(platformRow), Enumerable(NullableRow())).IsImplicit)
    }

    @Fact
    func InvariantGeneric_StillRejectsTupleElementWidening() {
        Assert.False(Conversion.Classify(List(StatedRow()), List(NullableRow())).Exists)
    }

    private func Row(element TypeSymbol) TypeSymbol -> TupleTypeSymbol.Get(
        ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, element)
    )

    private func StatedRow() TypeSymbol -> Row(TypeSymbol.String)

    private func NullableRow() TypeSymbol -> Row(NullableTypeSymbol.Get(TypeSymbol.String))

    private func Enumerable(argument TypeSymbol) TypeSymbol -> Constructed(typeof(IEnumerable[_]), argument)

    private func ReadOnlyList(argument TypeSymbol) TypeSymbol -> Constructed(typeof(IReadOnlyList[_]), argument)

    private func Comparer(argument TypeSymbol) TypeSymbol -> Constructed(typeof(IComparer[_]), argument)

    private func List(argument TypeSymbol) TypeSymbol -> Constructed(typeof(List[_]), argument)

    private func Constructed(definition Type, argument TypeSymbol) TypeSymbol {
        let erased = definition.MakeGenericType(argument.ClrType ?? typeof(object))
        return ImportedTypeSymbol.GetConstructed(erased, definition, ImmutableArray.Create(argument))
    }
}
