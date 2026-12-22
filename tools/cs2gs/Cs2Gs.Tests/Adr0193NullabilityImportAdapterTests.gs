// <copyright file="Adr0193NullabilityImportAdapterTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.Translator
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// ADR-0193 Phase 5: unit tests covering every spelling operation, semantic
/// predicate, and Roslyn symbol helper on (cref:NullabilityImportAdapter).
class Adr0193NullabilityImportAdapterTests {
    @Fact
    func ApplyToDeclaration_RoutesConcreteAndTypeParameterPositionsThroughImportRule() {
        const EnabledSource = `#nullable enable
public class C<TUnconstrained, TRef, TVal>
    where TRef : class
    where TVal : struct
{
    public string? NullableRef = null;
    public string NonNullRef = "";
    public int ValueField = 0;
    public int? NullableValueField = null;
    public TRef? NullableRefTp = null;
    public TRef NonNullRefTp = default!;
    public TUnconstrained? UnconstrainedAnnotatedTp = default;
    public TVal ValueTp = default;
}
#nullable disable
public class ObliviousC
{
    public string ObliviousRef = null;
}
`
        let compilation = CompileCSharp(EnabledSource)
        let enabledType = compilation.GetTypeByMetadataName("C`3")!!
        let obliviousType = compilation.GetTypeByMetadataName("ObliviousC")!!

        let nullableRef = FieldType(enabledType, "NullableRef")
        let nonNullRef = FieldType(enabledType, "NonNullRef")
        let valueField = FieldType(enabledType, "ValueField")
        let nullableValueField = FieldType(enabledType, "NullableValueField")
        let nullableRefTp = FieldType(enabledType, "NullableRefTp")
        let nonNullRefTp = FieldType(enabledType, "NonNullRefTp")
        let unconstrainedAnnotatedTp = FieldType(enabledType, "UnconstrainedAnnotatedTp")
        let valueTp = FieldType(enabledType, "ValueTp")
        let obliviousRef = FieldType(obliviousType, "ObliviousRef")

        Assert.True(NullabilityImportAdapter.ApplyToDeclaration(NamedTypeReference("string"), nullableRef).IsNullable)
        Assert.False(
            NullabilityImportAdapter
                .ApplyToDeclaration(NamedTypeReference("string"){IsNullable = true}, nonNullRef)
                .IsNullable
        )
        Assert.False(
            NullabilityImportAdapter
                .ApplyToDeclaration(NamedTypeReference("string"){IsNullable = true}, obliviousRef)
                .IsNullable
        )
        Assert.False(NullabilityImportAdapter.ApplyToDeclaration(NamedTypeReference("int32"), valueField).IsNullable)
        Assert.True(
            NullabilityImportAdapter
                .ApplyToDeclaration(NamedTypeReference("int32"){IsNullable = true}, nullableValueField)
                .IsNullable
        )
        Assert.True(NullabilityImportAdapter.ApplyToDeclaration(NamedTypeReference("TRef"), nullableRefTp).IsNullable)
        Assert.False(
            NullabilityImportAdapter
                .ApplyToDeclaration(NamedTypeReference("TRef"){IsNullable = true}, nonNullRefTp)
                .IsNullable
        )
        // ADR-0224: unconstrained source `T?` lowers to bare `T` in G#.
        Assert.False(
            NullabilityImportAdapter
                .ApplyToDeclaration(NamedTypeReference("TUnconstrained"), unconstrainedAnnotatedTp)
                .IsNullable
        )
        Assert.False(NullabilityImportAdapter.ApplyToDeclaration(NamedTypeReference("TVal"), valueTp).IsNullable)
    }

    @Fact
    func ApplyToOpenSlot_MatchesNullabilityImportRuleAndPreservesNullableStringArgument() {
        const Source = `#nullable enable
public class OpenSlots<T>
{
    public T? AnnotatedSlot = default;
    public T NonNullSlot = default!;
}
public class Args<UUnconstrained, URef> where URef : class
{
    public string? NullableString = null;
    public string NonNullString = "";
    public int ValueInt = 0;
    public UUnconstrained UnconstrainedArg = default!;
    public URef RefConstrainedArg = default!;
}
#nullable disable
public class ObliviousOpenSlots<T>
{
    public T ObliviousSlot = default;
}
`
        let compilation = CompileCSharp(Source)
        let enabledSlots = compilation.GetTypeByMetadataName("OpenSlots`1")!!
        let obliviousSlots = compilation.GetTypeByMetadataName("ObliviousOpenSlots`1")!!
        let argsType = compilation.GetTypeByMetadataName("Args`2")!!

        let annotatedSlot = cast[ITypeParameterSymbol](FieldType(enabledSlots, "AnnotatedSlot"))
        let nonNullSlot = cast[ITypeParameterSymbol](FieldType(enabledSlots, "NonNullSlot"))
        let obliviousSlot = cast[ITypeParameterSymbol](FieldType(obliviousSlots, "ObliviousSlot"))

        let nullableString = FieldType(argsType, "NullableString")
        let nonNullString = FieldType(argsType, "NonNullString")
        let valueInt = FieldType(argsType, "ValueInt")
        let unconstrainedArg = FieldType(argsType, "UnconstrainedArg")
        let refConstrainedArg = FieldType(argsType, "RefConstrainedArg")

        // ADR-0193 §1 required witness: `string?` substituted into Annotated,
        // NotAnnotated, and Oblivious open slots stays `string?` in all three.
        let nullableStringRef = NamedTypeReference("string"){IsNullable = true}
        Assert.True(
            NullabilityImportAdapter.ApplyToOpenSlot(nullableStringRef, annotatedSlot, nullableString).IsNullable
        )
        Assert.True(NullabilityImportAdapter.ApplyToOpenSlot(nullableStringRef, nonNullSlot, nullableString).IsNullable)
        Assert.True(
            NullabilityImportAdapter.ApplyToOpenSlot(nullableStringRef, obliviousSlot, nullableString).IsNullable
        )

        // Non-null `string` widens only at an explicit Annotated open slot.
        let stringRef = NamedTypeReference("string")
        Assert.True(NullabilityImportAdapter.ApplyToOpenSlot(stringRef, annotatedSlot, nonNullString).IsNullable)
        Assert.False(NullabilityImportAdapter.ApplyToOpenSlot(stringRef, nonNullSlot, nonNullString).IsNullable)
        Assert.False(NullabilityImportAdapter.ApplyToOpenSlot(stringRef, obliviousSlot, nonNullString).IsNullable)

        // Value type and unconstrained type parameter stay Unchanged even at Annotated slot.
        Assert.False(
            NullabilityImportAdapter.ApplyToOpenSlot(NamedTypeReference("int32"), annotatedSlot, valueInt).IsNullable
        )
        Assert.False(
            NullabilityImportAdapter
                .ApplyToOpenSlot(NamedTypeReference("UUnconstrained"), annotatedSlot, unconstrainedArg)
                .IsNullable
        )
        // Reference-constrained type parameter widens at Annotated slot.
        Assert.True(
            NullabilityImportAdapter
                .ApplyToOpenSlot(NamedTypeReference("URef"), annotatedSlot, refConstrainedArg)
                .IsNullable
        )
    }

    @Fact
    func DeclaredElementAndFlowPredicates_ClassifyEveryRoslynStateAccurately() {
        const Source = `#nullable enable
public class Predicates
{
    public string? NullableField;
    public string NonNullField = "";
    public string?[] NullableElemArr = new string?[0];
    public string[] NonNullElemArr = new string[0];

    public void FlowSample(string? maybe, string sure)
    {
        var a = maybe;
        if (maybe != null)
        {
            var b = maybe;
        }
        string c = sure;
    }
}
#nullable disable
public class ObliviousPredicates
{
    public string ObliviousField;
    public string[] ObliviousElemArr;

    public void ObliviousFlow(string x)
    {
        var d = x;
    }
}
`
        let compilation = CompileCSharp(Source)
        let tree = compilation.SyntaxTrees[0]
        let model = compilation.GetSemanticModel(tree)
        let enabledType = compilation.GetTypeByMetadataName("Predicates")!!
        let obliviousType = compilation.GetTypeByMetadataName("ObliviousPredicates")!!

        let nullableField = FieldType(enabledType, "NullableField")
        let nonNullField = FieldType(enabledType, "NonNullField")
        let obliviousField = FieldType(obliviousType, "ObliviousField")

        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(nullableField))
        Assert.False(NullabilityImportAdapter.IsDeclaredNonNull(nullableField))
        Assert.False(NullabilityImportAdapter.IsDeclaredOblivious(nullableField))

        Assert.True(NullabilityImportAdapter.IsDeclaredNonNull(nonNullField))
        Assert.False(NullabilityImportAdapter.IsDeclaredNullable(nonNullField))
        Assert.False(NullabilityImportAdapter.IsDeclaredOblivious(nonNullField))

        Assert.True(NullabilityImportAdapter.IsDeclaredOblivious(obliviousField))
        Assert.False(NullabilityImportAdapter.IsDeclaredNullable(obliviousField))
        Assert.False(NullabilityImportAdapter.IsDeclaredNonNull(obliviousField))

        Assert.False(NullabilityImportAdapter.IsDeclaredNullable(default(ITypeSymbol?)))
        Assert.False(NullabilityImportAdapter.IsDeclaredNonNull(default(ITypeSymbol?)))
        Assert.False(NullabilityImportAdapter.IsDeclaredOblivious(default(ITypeSymbol?)))

        Assert.True(NullabilityImportAdapter.HasSameDeclaredNullability(nullableField, nullableField))
        Assert.False(NullabilityImportAdapter.HasSameDeclaredNullability(nullableField, nonNullField))
        Assert.False(NullabilityImportAdapter.HasSameDeclaredNullability(nil, nonNullField))

        let nullableElemArr = cast[IArrayTypeSymbol](FieldType(enabledType, "NullableElemArr"))
        let nonNullElemArr = cast[IArrayTypeSymbol](FieldType(enabledType, "NonNullElemArr"))
        let obliviousElemArr = cast[IArrayTypeSymbol](FieldType(obliviousType, "ObliviousElemArr"))

        Assert.True(NullabilityImportAdapter.IsElementDeclaredNullable(nullableElemArr))
        Assert.False(NullabilityImportAdapter.IsElementDeclaredNonNull(nullableElemArr))
        Assert.False(NullabilityImportAdapter.IsElementDeclaredOblivious(nullableElemArr))

        Assert.True(NullabilityImportAdapter.IsElementDeclaredNonNull(nonNullElemArr))
        Assert.False(NullabilityImportAdapter.IsElementDeclaredNullable(nonNullElemArr))

        Assert.True(NullabilityImportAdapter.IsElementDeclaredOblivious(obliviousElemArr))
        Assert.False(NullabilityImportAdapter.IsElementDeclaredNullable(obliviousElemArr))

        let declarators = tree
            .GetRoot()
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .ToDictionary((d VariableDeclaratorSyntax) -> d.Identifier.ValueText)

        let infoA = model.GetTypeInfo(declarators["a"].Initializer!!.Value)
        let infoB = model.GetTypeInfo(declarators["b"].Initializer!!.Value)
        let infoC = model.GetTypeInfo(declarators["c"].Initializer!!.Value)
        let infoD = model.GetTypeInfo(declarators["d"].Initializer!!.Value)

        Assert.True(NullabilityImportAdapter.IsFlowNullable(infoA))
        Assert.True(NullabilityImportAdapter.IsFlowMaybeNull(infoA))
        Assert.True(NullabilityImportAdapter.HasFlowState(infoA))
        Assert.False(NullabilityImportAdapter.IsFlowNonNull(infoA))

        Assert.True(NullabilityImportAdapter.IsFlowNonNull(infoB))
        Assert.False(NullabilityImportAdapter.IsFlowMaybeNull(infoB))
        Assert.True(NullabilityImportAdapter.HasFlowState(infoB))

        Assert.False(NullabilityImportAdapter.IsFlowNullable(infoC))
        Assert.True(NullabilityImportAdapter.IsFlowNonNull(infoC))
        Assert.False(NullabilityImportAdapter.HasFlowState(infoD))

        let localA = cast[ILocalSymbol](model.GetDeclaredSymbol(declarators["a"])!!)
        let localC = cast[ILocalSymbol](model.GetDeclaredSymbol(declarators["c"])!!)
        Assert.True(NullabilityImportAdapter.IsLocalDeclaredNullable(localA))
        Assert.False(NullabilityImportAdapter.IsLocalDeclaredNullable(localC))

        let flowMethod = enabledType.GetMembers("FlowSample").OfType[IMethodSymbol]().Single()
        Assert.True(NullabilityImportAdapter.IsParameterDeclaredNullable(flowMethod.Parameters[0]))
        Assert.False(NullabilityImportAdapter.IsParameterDeclaredNullable(flowMethod.Parameters[1]))
    }

    @Fact
    func GenericConstraintAndSymbolBuilders_PreserveExactRoslynAnnotations() {
        const Source = `#nullable enable
using System.Collections.Generic;
public interface IBase {}
public class Constraints<TClassNullable, TClassNonNull, TIfaceNullable, TIfaceNonNull>
    where TClassNullable : class?
    where TClassNonNull : class
    where TIfaceNullable : IBase?
    where TIfaceNonNull : IBase
{
    public List<string?> NullableList = new();
    public (string? First, string Second) Pair = (null, "");

    public T Pick<T>(T value) => value;
    public void CallSite()
    {
        _ = Pick<string?>(null);
        _ = Pick<string>("");
    }
}
`
        let compilation = CompileCSharp(Source)
        let tree = compilation.SyntaxTrees[0]
        let model = compilation.GetSemanticModel(tree)
        let type = compilation.GetTypeByMetadataName("Constraints`4")!!

        Assert.True(NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNullable(type.TypeParameters[0]))
        Assert.False(NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNonNull(type.TypeParameters[0]))
        Assert.False(NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNullable(type.TypeParameters[1]))
        Assert.True(NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNonNull(type.TypeParameters[1]))

        Assert.True(NullabilityImportAdapter.IsConstraintTypeDeclaredNullable(type.TypeParameters[2], 0))
        Assert.False(NullabilityImportAdapter.IsConstraintTypeDeclaredNullable(type.TypeParameters[3], 0))
        Assert.False(NullabilityImportAdapter.IsConstraintTypeDeclaredNullable(type.TypeParameters[2], 99))

        let calls = tree
            .GetRoot()
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Select((inv InvocationExpressionSyntax) -> cast[IMethodSymbol](model.GetSymbolInfo(inv).Symbol!!))
            .ToArray()
        Assert.Equal(2, calls.Length)
        Assert.True(NullabilityImportAdapter.IsMethodTypeArgumentDeclaredNullable(calls[0], 0))
        Assert.False(NullabilityImportAdapter.IsMethodTypeArgumentDeclaredNullable(calls[1], 0))

        let effectiveMethodArg = NullabilityImportAdapter.GetEffectiveMethodTypeArgument(calls[0], 0)
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(effectiveMethodArg))

        let nullableList = cast[INamedTypeSymbol](FieldType(type, "NullableList"))
        let effectiveTypeArg = NullabilityImportAdapter.GetEffectiveTypeArgument(nullableList, 0)
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(effectiveTypeArg))

        let pair = cast[INamedTypeSymbol](FieldType(type, "Pair"))
        let firstElem = NullabilityImportAdapter.GetEffectiveTupleElementType(pair, 0)
        let secondElem = NullabilityImportAdapter.GetEffectiveTupleElementType(pair, 1)
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(firstElem))
        Assert.True(NullabilityImportAdapter.IsDeclaredNonNull(secondElem))

        let stringSym = compilation.GetSpecialType(SpecialType.System_String)
        let asNullable = NullabilityImportAdapter.WithDeclaredNullable(stringSym)
        let asNonNull = NullabilityImportAdapter.WithDeclaredNonNull(asNullable)
        let asOblivious = NullabilityImportAdapter.WithDeclaredOblivious(asNullable)
        let copied = NullabilityImportAdapter.WithAnnotationFrom(asNonNull, asNullable)

        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(asNullable))
        Assert.True(NullabilityImportAdapter.IsDeclaredNonNull(asNonNull))
        Assert.True(NullabilityImportAdapter.IsDeclaredOblivious(asOblivious))
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(copied))
        Assert.Equal("Annotated", NullabilityImportAdapter.FormatDeclaredNullability(asNullable))
        Assert.Equal("NotAnnotated", NullabilityImportAdapter.FormatDeclaredNullability(asNonNull))
        Assert.Equal("None", NullabilityImportAdapter.FormatDeclaredNullability(asOblivious))

        let arrFromElem = NullabilityImportAdapter.CreateArrayTypeSymbol(compilation, asNullable, 1)
        Assert.True(NullabilityImportAdapter.IsElementDeclaredNullable(arrFromElem))

        let arrForcedElem = NullabilityImportAdapter.CreateArrayTypeSymbolWithNullableElement(compilation, asNonNull, 1)
        Assert.True(NullabilityImportAdapter.IsElementDeclaredNullable(arrForcedElem))

        let arrPreserved = NullabilityImportAdapter.CreateArrayTypeSymbolPreservingElementNullability(
            compilation,
            asNonNull,
            arrFromElem
        )
        Assert.True(NullabilityImportAdapter.IsElementDeclaredNullable(arrPreserved))

        let constructedType = NullabilityImportAdapter.ConstructWithArgumentNullability(
            nullableList.ConstructedFrom,
            ImmutableArray.Create[ITypeSymbol](asNullable)
        )
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(constructedType.TypeArguments[0]))

        let constructedPreserved = NullabilityImportAdapter.ConstructPreservingTypeArgumentNullability(
            nullableList.ConstructedFrom,
            ImmutableArray.Create[ITypeSymbol](asNonNull),
            nullableList
        )
        Assert.True(
            NullabilityImportAdapter.IsDeclaredNullable(
                NullabilityImportAdapter.GetEffectiveTypeArgument(constructedPreserved, 0)
            )
        )

        let constructedMethod = NullabilityImportAdapter.ConstructMethodWithArgumentNullability(
            calls[0].ConstructedFrom,
            ImmutableArray.Create[ITypeSymbol](asNullable)
        )
        Assert.True(NullabilityImportAdapter.IsMethodTypeArgumentDeclaredNullable(constructedMethod, 0))

        let builtTuple = NullabilityImportAdapter.CreateTupleTypeSymbol(
            compilation,
            ImmutableArray.Create[ITypeSymbol](asNullable, asNonNull),
            ImmutableArray.Create[string?]("A", "B")
        )
        Assert.True(NullabilityImportAdapter.IsDeclaredNullable(builtTuple.TupleElements[0].Type))
        Assert.True(NullabilityImportAdapter.IsDeclaredNonNull(builtTuple.TupleElements[1].Type))
    }

    shared {
        private func CompileCSharp(source string) CSharpCompilation {
            let tree = CSharpSyntaxTree.ParseText(source)
            let refs = []MetadataReference{
                MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
                MetadataReference.CreateFromFile(typeof(System.Collections.Generic.List[int32]).Assembly.Location),
                MetadataReference.CreateFromFile(typeof(ValueTuple[int32, int32]).Assembly.Location)
            }
            return CSharpCompilation.Create(
                "Adr0193AdapterTest",
                []SyntaxTree{tree},
                refs,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
        }

        private func FieldType(type INamedTypeSymbol, name string) ITypeSymbol -> cast[IFieldSymbol](
            type.GetMembers(name).Single()
        ).Type
    }
}
