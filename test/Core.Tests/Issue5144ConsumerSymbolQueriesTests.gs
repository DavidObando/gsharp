// <copyright file="Issue5144ConsumerSymbolQueriesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// ADR-0209 PR 6b (#5144) regressions covering handle-backed `SemanticModel.LookupMembers`,
/// `MetadataNullability` funnel application, receiver specialization, override suppression,
/// dual generic interface instantiations, `MetadataArrayTypeSymbol` lookup & positional display,
/// and `ImportedSymbolQueries.GetImportedMethodReturnType`.
open class Issue5144ConsumerSymbolQueriesTests {
    @Fact
    func LookupMembers_OnMetadataArrayTypeSymbol_ExposesSystemArrayMembers() {
        using let fixture = CSharpFixture("namespace Demo { public class Widget { } }")
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Widget", out var widgetType))
        let set = resolver.ImageSet!!
        let widgetArray = set.GetArray(widgetType)
        Assert.Null(widgetArray.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let members = compilation.GetSemanticModel(tree).LookupMembers(0, widgetArray)
        Assert.NotEmpty(members)
        Assert.Contains(members, (m Symbol) -> m is PropertySymbol && m.Name == "Length")
        Assert.Contains(members, (m Symbol) -> m is PropertySymbol && m.Name == "Rank")
        Assert.Contains(members, (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "CopyTo")
    }

    @Fact
    func LookupMembers_OnDualGenericInterfaceInstantiation_RetainsBothConstructedInterfaces() {
        using let fixture = CSharpFixture(`#nullable enable
namespace Demo
{
    public interface IValue<T>
    {
        T Get();
    }

    public interface IDual : IValue<int>, IValue<string>
    {
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.IDual", out var dualType))
        Assert.Null(dualType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let gets = compilation.GetSemanticModel(tree).LookupMembers(0, dualType, "Get")
        Assert.Equal(2, gets.Length)
        let displays = gets
            .Select((m Symbol) -> SymbolDisplay.ToImportedDisplayString(m, SymbolDisplayFormat.Hover, compilation))
            .OrderBy((s string) -> s, StringComparer.Ordinal)
            .ToArray()
        Assert.Equal(
            []string{"func (Demo.IValue[int32]) Get() int32", "func (Demo.IValue[string]) Get() string"},
            displays
        )
    }

    @Fact
    func LookupMembers_ClassHierarchy_SuppressesOverriddenVirtualMethodsAndHiddenMembers() {
        using let fixture = CSharpFixture(`#nullable enable
using System;
namespace Demo
{
    public class BaseHolder
    {
        public virtual string Describe() => "base";
        public virtual string Title => "base";
        public virtual event EventHandler? Changed;
    }

    public class DerivedHolder : BaseHolder
    {
        public override string Describe() => "derived";
        public override string Title => "derived";
        public override event EventHandler? Changed;
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.DerivedHolder", out var derivedType))
        Assert.True(resolver.TryResolveTypeSymbol("System.Text.StringBuilder", out var sbType))
        Assert.Null(derivedType.ClrType)
        Assert.Null(sbType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        let describes = model.LookupMembers(0, derivedType, "Describe")
        let describe = Assert.Single(describes)
        Assert.Equal(
            "func (Demo.DerivedHolder) Describe() string",
            SymbolDisplay.ToImportedDisplayString(describe, SymbolDisplayFormat.Hover, compilation)
        )

        let titles = model.LookupMembers(0, derivedType, "Title")
        let title = Assert.Single(titles)
        Assert.Equal(
            "Demo.DerivedHolder.Title string { get; }",
            SymbolDisplay.ToImportedDisplayString(title, SymbolDisplayFormat.Hover, compilation)
        )

        let events = model.LookupMembers(0, derivedType, "Changed")
        let ev = Assert.Single(events)
        Assert.Equal(
            "event Demo.DerivedHolder.Changed System.EventHandler?",
            SymbolDisplay.ToImportedDisplayString(ev, SymbolDisplayFormat.Hover, compilation)
        )

        let sbToStrings = model.LookupMembers(0, sbType, "ToString")
        Assert.Equal(2, sbToStrings.Length)
        Assert.Single(
            sbToStrings,
            (m Symbol) -> SymbolDisplay.ToImportedDisplayString(m, SymbolDisplayFormat.Hover, compilation) ==
            "func (System.Text.StringBuilder) ToString() string"
        )
    }

    @Fact
    func MetadataNullability_PreservesAnnotatedAndObliviousContractsAcrossPropertiesFieldsEventsAndMethods() {
        using let annotatedFixture = CSharpFixture(`#nullable enable
using System;
namespace Annotated
{
    public class Api
    {
        public string? MaybeName { get; set; }
        public string? MaybeField;
        public event EventHandler? MaybeEvent;
        public string? GetMaybe() => null;
    }
}
`)
        using let obliviousFixture = CSharpFixture(`#nullable disable
using System;
namespace Oblivious
{
    public class LegacyApi
    {
        public string Name { get; set; }
        public string Field;
        public event EventHandler Happened;
        public string GetName() => null;
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{annotatedFixture.AssemblyPath, obliviousFixture.AssemblyPath}
        )
        Assert.True(resolver.TryResolveTypeSymbol("Annotated.Api", out var annotatedType))
        Assert.True(resolver.TryResolveTypeSymbol("Oblivious.LegacyApi", out var obliviousType))
        let annotatedDef = Assert.IsType[MetadataTypeSymbol](annotatedType)
        let obliviousDef = Assert.IsType[MetadataTypeSymbol](obliviousType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        // Annotated (#nullable enable): string? and EventHandler?
        let maybeProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, annotatedDef, "MaybeName")))
        Assert.Equal(ReferenceNullabilityKind.Nullable, maybeProp.Type.ReferenceNullability)
        Assert.Equal(
            "Annotated.Api.MaybeName string? { get; set; }",
            SymbolDisplay.ToImportedDisplayString(maybeProp, SymbolDisplayFormat.Hover, compilation)
        )
        let maybeField = Assert.IsType[FieldSymbol](Assert.Single(model.LookupMembers(0, annotatedDef, "MaybeField")))
        Assert.Equal(ReferenceNullabilityKind.Nullable, maybeField.Type.ReferenceNullability)
        let maybeEvent = Assert.IsType[EventSymbol](Assert.Single(model.LookupMembers(0, annotatedDef, "MaybeEvent")))
        Assert.Equal(ReferenceNullabilityKind.Nullable, maybeEvent.Type.ReferenceNullability)
        let maybeMethod = Assert.Single(model.LookupMembers(0, annotatedDef, "GetMaybe"))
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            ImportedSymbolQueries.GetImportedMethodReturnType(maybeMethod)?.ReferenceNullability
        )
        let rawMaybeMethod = annotatedDef.GetMethods("GetMaybe").Single()
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            ImportedSymbolQueries.GetImportedMethodReturnType(rawMaybeMethod)?.ReferenceNullability
        )

        // Oblivious (#nullable disable): string! and EventHandler!
        let legacyProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, obliviousDef, "Name")))
        Assert.Equal(ReferenceNullabilityKind.Platform, legacyProp.Type.ReferenceNullability)
        Assert.Equal(
            "Oblivious.LegacyApi.Name string! { get; set; }",
            SymbolDisplay.ToImportedDisplayString(legacyProp, SymbolDisplayFormat.Hover, compilation)
        )
        let legacyField = Assert.IsType[FieldSymbol](Assert.Single(model.LookupMembers(0, obliviousDef, "Field")))
        Assert.Equal(ReferenceNullabilityKind.Platform, legacyField.Type.ReferenceNullability)
        let legacyEvent = Assert.IsType[EventSymbol](Assert.Single(model.LookupMembers(0, obliviousDef, "Happened")))
        Assert.Equal(ReferenceNullabilityKind.Platform, legacyEvent.Type.ReferenceNullability)
        let legacyMethod = Assert.Single(model.LookupMembers(0, obliviousDef, "GetName"))
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            ImportedSymbolQueries.GetImportedMethodReturnType(legacyMethod)?.ReferenceNullability
        )
        let rawLegacyMethod = obliviousDef.GetMethods("GetName").Single()
        Assert.Equal(
            ReferenceNullabilityKind.Platform,
            ImportedSymbolQueries.GetImportedMethodReturnType(rawLegacyMethod)?.ReferenceNullability
        )
    }

    @Fact
    func ConstructedReceiver_SpecializesMembersAndDisplayWhileRetainingMetadataIdentity() {
        using let fixture = CSharpFixture(`#nullable enable
using System;
namespace Demo
{
    public class Widget { }

    public class Box<T>
    {
        public T Value { get; }
        public T FieldValue;
        public event Action<T>? Updated;
        public T? Find(Predicate<T> match) => default;
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Widget", out var widgetSym))
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Box`1", out var boxSym))
        Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listSym))
        let widgetDef = Assert.IsType[MetadataTypeSymbol](widgetSym)
        let boxDef = Assert.IsType[MetadataTypeSymbol](boxSym)
        let listDef = Assert.IsType[MetadataTypeSymbol](listSym)

        let boxOfInt = ConstructedMetadataTypeSymbol(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let boxOfWidget = ConstructedMetadataTypeSymbol(boxDef, ImmutableArray.Create[TypeSymbol](widgetDef))
        let listOfWidget = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](widgetDef))

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        // Box[int32].Value renders specialized declaring type & int32, not Box[T].Value T.
        let valueProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, boxOfInt, "Value")))
        Assert.Same(TypeSymbol.Int32, valueProp.Type)
        Assert.Equal(
            "Demo.Box[int32].Value int32 { get; }",
            SymbolDisplay.ToImportedDisplayString(valueProp, SymbolDisplayFormat.Hover, compilation)
        )
        Assert.True(ImportedSymbolQueries.TryGetMemberMetadata(valueProp, out var propMeta))
        Assert.Equal("Demo.Box`1", propMeta.DeclaringType?.MetadataFullName)

        let fieldVal = Assert.IsType[FieldSymbol](Assert.Single(model.LookupMembers(0, boxOfInt, "FieldValue")))
        Assert.Equal(
            "Demo.Box[int32].FieldValue int32",
            SymbolDisplay.ToImportedDisplayString(fieldVal, SymbolDisplayFormat.Hover, compilation)
        )

        let updatedEv = Assert.IsType[EventSymbol](Assert.Single(model.LookupMembers(0, boxOfInt, "Updated")))
        Assert.Equal(
            "event Demo.Box[int32].Updated System.Action[int32]?",
            SymbolDisplay.ToImportedDisplayString(updatedEv, SymbolDisplayFormat.Hover, compilation)
        )

        // Box[Widget].Find and List[Widget].Find return receiver-specialized method symbols with Widget? return.
        let boxFind = Assert.Single(model.LookupMembers(0, boxOfWidget, "Find"))
        Assert.Equal(
            "func (Demo.Box[Demo.Widget]) Find(match System.Predicate[Demo.Widget]) Demo.Widget?",
            SymbolDisplay.ToImportedDisplayString(boxFind, SymbolDisplayFormat.Hover, compilation)
        )
        Assert.True(ImportedSymbolQueries.TryGetMemberMetadata(boxFind, out var boxFindMeta))
        Assert.Equal("Demo.Box`1", boxFindMeta.DeclaringType?.MetadataFullName)

        let listFind = Assert.Single(model.LookupMembers(0, listOfWidget, "Find"))
        Assert.Equal(
            "func (System.Collections.Generic.List[Demo.Widget]) Find(match System.Predicate[Demo.Widget]) Demo.Widget?",
            SymbolDisplay.ToImportedDisplayString(listFind, SymbolDisplayFormat.Hover, compilation)
        )
        Assert.Equal(
            ReferenceNullabilityKind.Nullable,
            ImportedSymbolQueries.GetImportedMethodReturnType(listFind)?.ReferenceNullability
        )
        Assert.True(ImportedSymbolQueries.TryGetMemberMetadata(listFind, out var listFindMeta))
        Assert.Equal("System.Collections.Generic.List`1", listFindMeta.DeclaringType?.MetadataFullName)

        // Positional display for nullable and platform MetadataArrayTypeSymbol (ADR-0132 / ADR-0186).
        let widgetVector = set.GetArray(widgetDef)
        let widgetNonVector = set.GetNonVectorArray(widgetDef)
        Assert.Equal("[]?Demo.Widget", SymbolDisplay.ToTypeDisplayString(NullableTypeSymbol.Get(widgetVector)))
        Assert.Equal("[]!Demo.Widget", SymbolDisplay.ToTypeDisplayString(PlatformTypeSymbol.Get(widgetVector)))
        Assert.Equal("[*]?Demo.Widget", SymbolDisplay.ToTypeDisplayString(NullableTypeSymbol.Get(widgetNonVector)))
        Assert.Equal("[*]!Demo.Widget", SymbolDisplay.ToTypeDisplayString(PlatformTypeSymbol.Get(widgetNonVector)))
    }

    @Fact
    func LookupMembers_OnHandleBackedConstructedList_IncludesLinqExtensions() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listSym))
        let listDef = Assert.IsType[MetadataTypeSymbol](listSym)
        let listOfInt = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(listOfInt.ClrType)

        let tree = SyntaxTree.Parse(
            SourceText.From("package Consumer\nimport System.Linq\nfunc Main() {}\n", "Consumer.gs")
        )
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)
        let selectMembers = model.LookupMembers(0, listOfInt, "Select")
        Assert.NotEmpty(selectMembers)
        Assert.Contains(selectMembers, (m Symbol) -> ImportedSymbolQueries.IsExtensionMember(m) && m.Name == "Select")
        let whereMembers = model.LookupMembers(0, listOfInt, "Where")
        Assert.NotEmpty(whereMembers)
        Assert.Contains(whereMembers, (m Symbol) -> ImportedSymbolQueries.IsExtensionMember(m) && m.Name == "Where")
    }

    @Fact
    func LookupMembers_OnRectangularArrayOfMetadataType_ExposesSystemArrayMembers() {
        using let fixture = CSharpFixture("namespace Demo { public class Widget { } }")
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Widget", out var widgetType))
        Assert.Null(widgetType.ClrType)
        let widgetRect = RectangularArrayTypeSymbol.Get(widgetType, 2)
        Assert.Null(widgetRect.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let members = compilation.GetSemanticModel(tree).LookupMembers(0, widgetRect)
        Assert.NotEmpty(members)
        Assert.Contains(members, (m Symbol) -> m is PropertySymbol && m.Name == "Length")
        Assert.Contains(members, (m Symbol) -> m is PropertySymbol && m.Name == "Rank")
        Assert.Contains(members, (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "CopyTo")
    }

    @Fact
    func LookupMembers_OnHandleBackedPropertyWithPrivateSetter_PreservesAccessorAccessibilities() {
        using let fixture = CSharpFixture(`#nullable enable
namespace Demo
{
    public class Account
    {
        public string Name { get; private set; } = "";
        public string Secret { private get; set; } = "";
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Account", out var accountType))
        Assert.Null(accountType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        let nameProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, accountType, "Name")))
        Assert.True(nameProp.HasGetter)
        Assert.True(nameProp.HasSetter)
        Assert.Equal(Accessibility.Public, nameProp.GetterAccessibility)
        Assert.Equal(Accessibility.Private, nameProp.SetterAccessibility)

        let secretProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, accountType, "Secret")))
        Assert.True(secretProp.HasGetter)
        Assert.True(secretProp.HasSetter)
        Assert.Equal(Accessibility.Private, secretProp.GetterAccessibility)
        Assert.Equal(Accessibility.Public, secretProp.SetterAccessibility)
    }

    @Fact
    func LookupMembers_OnHandleBackedDecimalConstantField_ReportsConstAndValue() {
        using let fixture = CSharpFixture(`namespace Demo
{
    public class Pricing
    {
        public const decimal Rate = 1.5m;
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Pricing", out var pricingType))
        Assert.Null(pricingType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let rateField = Assert.IsType[FieldSymbol](
            Assert.Single(compilation.GetSemanticModel(tree).LookupMembers(0, pricingType, "Rate"))
        )
        Assert.True(rateField.IsConst)
        Assert.True(rateField.IsStatic)
        Assert.Equal(decimal(1.5), rateField.ConstantValue)
    }

    @Fact
    func LookupMembers_RepeatedQueriesOnHandleBackedReceiver_ReuseCachedSymbolInstances() {
        using let fixture = CSharpFixture(`#nullable enable
using System;
namespace Demo
{
    public class Sample
    {
        public string Prop { get; set; } = "";
        public int Field;
        public event EventHandler? Changed;
        public void Ping() { }
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Sample", out var sampleType))
        Assert.Null(sampleType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        let allMembers = model.LookupMembers(0, sampleType)
        let prop1 = Assert.Single(allMembers, (m Symbol) -> m is PropertySymbol && m.Name == "Prop")
        let prop2 = Assert.Single(model.LookupMembers(0, sampleType, "Prop"))
        let propNullable = Assert.Single(model.LookupMembers(0, NullableTypeSymbol.Get(sampleType), "Prop"))
        Assert.Same(prop1, prop2)
        Assert.Same(prop1, propNullable)

        let field1 = Assert.Single(allMembers, (m Symbol) -> m is FieldSymbol && m.Name == "Field")
        let field2 = Assert.Single(model.LookupMembers(0, PlatformTypeSymbol.Get(sampleType), "Field"))
        Assert.Same(field1, field2)

        let event1 = Assert.Single(allMembers, (m Symbol) -> m is EventSymbol && m.Name == "Changed")
        let event2 = Assert.Single(model.LookupMembers(0, sampleType, "Changed"))
        Assert.Same(event1, event2)

        let method1 = Assert.Single(
            allMembers,
            (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "Ping"
        )
        let method2 = Assert.Single(model.LookupMembers(0, sampleType, "Ping"))
        let methodNullable = Assert.Single(model.LookupMembers(0, NullableTypeSymbol.Get(sampleType), "Ping"))
        Assert.Same(method1, method2)
        Assert.Same(method1, methodNullable)
    }

    @Fact
    func MetadataNullability_AdvancesPlaceholderBytesForStructConstrainedTypeParameterAndGenericValueType() {
        using let fixture = CSharpFixture(`#nullable enable
using System.Collections.Generic;
namespace Demo
{
    public class Holder<T> where T : struct
    {
        public Dictionary<T, string?> Map { get; } = new();
        public KeyValuePair<string, string?> Pair { get; }
        public KeyValuePair<string?, string>? NullablePair { get; }
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Holder`1", out var holderSym))
        let holderDef = Assert.IsType[MetadataTypeSymbol](holderSym)
        let holderOfInt = ConstructedMetadataTypeSymbol(holderDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let tree = SyntaxTree.Parse(SourceText.From("package Consumer\nfunc Main() {}\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        // Dictionary<T, string?> with T : struct has flags [1, 0, 2]: value arg must stay string? (not string!).
        let mapProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, holderOfInt, "Map")))
        let mapType = Assert.IsType[ConstructedMetadataTypeSymbol](mapProp.Type)
        Assert.Same(TypeSymbol.Int32, mapType.TypeArguments[0])
        Assert.Equal(ReferenceNullabilityKind.Nullable, mapType.TypeArguments[1].ReferenceNullability)
        Assert.Equal(
            "Demo.Holder[int32].Map System.Collections.Generic.Dictionary[int32, string?] { get; }",
            SymbolDisplay.ToImportedDisplayString(mapProp, SymbolDisplayFormat.Hover, compilation)
        )

        // KeyValuePair<string, string?> has flags [0, 1, 2]: arg 0 is NotNull string, arg 1 is Nullable string?.
        let pairProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, holderOfInt, "Pair")))
        let pairType = Assert.IsType[ConstructedMetadataTypeSymbol](pairProp.Type)
        Assert.Equal(ReferenceNullabilityKind.NotNull, pairType.TypeArguments[0].ReferenceNullability)
        Assert.Equal(ReferenceNullabilityKind.Nullable, pairType.TypeArguments[1].ReferenceNullability)
        Assert.Equal(
            "Demo.Holder[int32].Pair System.Collections.Generic.KeyValuePair[string, string?] { get; }",
            SymbolDisplay.ToImportedDisplayString(pairProp, SymbolDisplayFormat.Hover, compilation)
        )

        // Nullable<KeyValuePair<string?, string>> keeps Nullable<T> transparent while advancing KVP's leading 0 byte.
        let nullablePairProp = Assert.IsType[PropertySymbol](
            Assert.Single(model.LookupMembers(0, holderOfInt, "NullablePair"))
        )
        Assert.True(nullablePairProp.Type.TryGetValueNullableUnderlying(out var innerPair))
        let innerPairType = Assert.IsType[ConstructedMetadataTypeSymbol](innerPair)
        Assert.Equal(ReferenceNullabilityKind.Nullable, innerPairType.TypeArguments[0].ReferenceNullability)
        Assert.Equal(ReferenceNullabilityKind.NotNull, innerPairType.TypeArguments[1].ReferenceNullability)
    }

    @Fact
    func LookupMembers_OnHandleBackedNullableValueElementReceivers_PreservesValueNullableForExtensions() {
        using let fixture = CSharpFixture(`using System.Collections.Generic;
namespace DemoExt
{
    public static class SeqExtensions
    {
        public static int OnlyNullableInts(this IEnumerable<int?> items) => 1;
        public static int OnlyNonNullInts(this IEnumerable<int> items) => 2;
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listSym))
        let listDef = Assert.IsType[MetadataTypeSymbol](listSym)
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let listOfNullableInt = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](nullableInt))
        let arrayOfNullableInt = set.GetArray(nullableInt)
        Assert.Null(listOfNullableInt.ClrType)
        Assert.Null(arrayOfNullableInt.ClrType)

        let tree = SyntaxTree.Parse(
            SourceText.From("package Consumer\nimport DemoExt\nfunc Main() {}\n", "Consumer.gs")
        )
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        // List[int32?] must offer OnlyNullableInts and reject OnlyNonNullInts.
        let listNullableExt = model.LookupMembers(0, listOfNullableInt, "OnlyNullableInts")
        Assert.Single(listNullableExt)
        Assert.Empty(model.LookupMembers(0, listOfNullableInt, "OnlyNonNullInts"))

        // int32?[] (MetadataArrayTypeSymbol) must offer OnlyNullableInts and reject OnlyNonNullInts.
        let arrayNullableExt = model.LookupMembers(0, arrayOfNullableInt, "OnlyNullableInts")
        Assert.Single(arrayNullableExt)
        Assert.Empty(model.LookupMembers(0, arrayOfNullableInt, "OnlyNonNullInts"))
    }

    @Fact
    func LookupMembers_OnHandleBackedGenericOverSourceType_UsesCompilationImportContextWithoutThrowing() {
        using let fixture = CSharpFixture(`#nullable enable
using System.Collections.Generic;
namespace DemoSourceArg
{
    public class GenericCopyableBase<T>
    {
        protected GenericCopyableBase(GenericCopyableBase<T> original) { }
    }
}
`)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listSym))
        Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.IList`1", out var ilistSym))
        Assert.True(resolver.TryResolveTypeSymbol("DemoSourceArg.GenericCopyableBase`1", out var copyableDefSym))
        let listDef = Assert.IsType[MetadataTypeSymbol](listSym)
        let ilistDef = Assert.IsType[MetadataTypeSymbol](ilistSym)
        let copyableDef = Assert.IsType[MetadataTypeSymbol](copyableDefSym)

        const source = `package Consumer
class SourceItem {
    var Id int32
}
func Main() {}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let sourceItem = Assert.Single(compilation.GlobalScope.Structs, (s StructSymbol) -> s.Name == "SourceItem")
        let importContext = compilation.GetImportContext()!!
        let listOfSource = importContext.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        let ilistOfSource = importContext.GetConstructed(ilistDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        let copyableOfSource = importContext.GetConstructed(copyableDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        Assert.Null(listOfSource.ClrType)
        Assert.True(listOfSource.IsCompilationOwned)

        let model = compilation.GetSemanticModel(tree)

        // Unfiltered LookupMembers on List[SourceItem] must not throw ownership-guard exceptions.
        let allListMembers = model.LookupMembers(0, listOfSource)
        Assert.NotEmpty(allListMembers)
        let findMethod = Assert.Single(model.LookupMembers(0, listOfSource, "Find"))
        Assert.Equal(
            "func (System.Collections.Generic.List[SourceItem]) Find(match System.Predicate[SourceItem]) SourceItem?",
            SymbolDisplay.ToImportedDisplayString(findMethod, SymbolDisplayFormat.Hover, compilation)
        )
        let getEnumerator = Assert.Single(model.LookupMembers(0, listOfSource, "GetEnumerator"))
        Assert.Equal(
            "func (System.Collections.Generic.List[SourceItem]) GetEnumerator() System.Collections.Generic.List[SourceItem].Enumerator",
            SymbolDisplay.ToImportedDisplayString(getEnumerator, SymbolDisplayFormat.Hover, compilation)
        )

        // Interface hierarchy walk on IList[SourceItem] -> ICollection[SourceItem] -> IEnumerable[SourceItem].
        let ilistMembers = model.LookupMembers(0, ilistOfSource)
        Assert.NotEmpty(ilistMembers)
        Assert.Contains(
            ilistMembers,
            (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) &&
                m.Name == "GetEnumerator" &&
                SymbolDisplay.ToImportedDisplayString(m, SymbolDisplayFormat.Hover, compilation).Contains(
                "IEnumerator[SourceItem]",
                StringComparison.Ordinal
            )
        )

        // HasAccessibleCopyConstructor on GenericCopyableBase[SourceItem] must also use a compilation context.
        Assert.True(ImportedSymbolQueries.HasAccessibleCopyConstructor(copyableOfSource))
    }

    @Fact
    func SameImportedMethod_DistinguishesIdenticalTypeAndTokenAcrossDistinctModules() {
        const apiSource = `namespace Demo
{
    public class Api
    {
        public static int M() => 1;
    }
}
`
        using let fixtureA = CSharpFixture(apiSource, assemblyName: "ModuleA")
        using let fixtureB = CSharpFixture(apiSource, assemblyName: "ModuleB")
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        Assert.True(resolverA.TryResolveTypeSymbol("Demo.Api", out var handleTypeA))
        let handleMethodA = Assert.IsType[MetadataTypeSymbol](handleTypeA).GetMethods("M").Single()

        Assert.True(resolverA.TryResolveType("Demo.Api", out var clrTypeA))
        let clrMethodA = clrTypeA.GetMethod("M")!!
        let legacyMethodA = ImportedFunctionSymbol(
            "M",
            ImportedClassSymbol(clrTypeA, declaration: nil),
            clrMethodA,
            declaration: nil
        )

        Assert.True(resolverB.TryResolveType("Demo.Api", out var clrTypeB))
        let clrMethodB = clrTypeB.GetMethod("M")!!
        let legacyMethodB = ImportedFunctionSymbol(
            "M",
            ImportedClassSymbol(clrTypeB, declaration: nil),
            clrMethodB,
            declaration: nil
        )

        // Confirm both assemblies assigned the exact same MethodDef token for Demo.Api.M.
        Assert.Equal(clrMethodA.MetadataToken, clrMethodB.MetadataToken)
        Assert.NotEqual(clrMethodA.Module.ModuleVersionId, clrMethodB.Module.ModuleVersionId)

        // Same module (A.dll handle-backed vs A.dll legacy): true.
        Assert.True(ImportedSymbolQueries.SameImportedMethod(handleMethodA, legacyMethodA))
        Assert.True(ImportedSymbolQueries.SameImportedMethod(legacyMethodA, handleMethodA))

        // Different modules (A.dll handle-backed vs B.dll legacy with identical token): false.
        Assert.False(ImportedSymbolQueries.SameImportedMethod(handleMethodA, legacyMethodB))
        Assert.False(ImportedSymbolQueries.SameImportedMethod(legacyMethodB, handleMethodA))
    }
}
