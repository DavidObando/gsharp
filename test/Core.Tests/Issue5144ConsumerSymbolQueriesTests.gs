// <copyright file="Issue5144ConsumerSymbolQueriesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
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
        let title = Assert.IsType[PropertySymbol](Assert.Single(titles))
        Assert.True(title.IsVirtual)
        Assert.True(title.IsOverride)
        Assert.Equal(
            "Demo.DerivedHolder.Title string { get; }",
            SymbolDisplay.ToImportedDisplayString(title, SymbolDisplayFormat.Hover, compilation)
        )

        let events = model.LookupMembers(0, derivedType, "Changed")
        let ev = Assert.IsType[EventSymbol](Assert.Single(events))
        Assert.True(ev.IsVirtual)
        Assert.True(ev.IsOverride)
        Assert.Equal(
            "event Demo.DerivedHolder.Changed System.EventHandler?",
            SymbolDisplay.ToImportedDisplayString(ev, SymbolDisplayFormat.Hover, compilation)
        )

        // BaseHolder's new virtual property and event must report IsOverride == false.
        Assert.True(resolver.TryResolveTypeSymbol("Demo.BaseHolder", out var baseType))
        let baseTitle = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, baseType, "Title")))
        Assert.True(baseTitle.IsVirtual)
        Assert.False(baseTitle.IsOverride)
        let baseEvent = Assert.IsType[EventSymbol](Assert.Single(model.LookupMembers(0, baseType, "Changed")))
        Assert.True(baseEvent.IsVirtual)
        Assert.False(baseEvent.IsOverride)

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
                SymbolDisplay
                    .ToImportedDisplayString(m, SymbolDisplayFormat.Hover, compilation)
                    .Contains("IEnumerator[SourceItem]", StringComparison.Ordinal)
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

    @Fact
    func LookupMembers_DuplicateFullNameAcrossAssemblies_ResolvesExtensionByDeclaringModuleIdentity() {
        const sourceA = `namespace Demo
{
    public interface IA { }
    public interface IBoxA<T> { }
    public class Widget : IA { }
    public class GenericBox<T> : IBoxA<T> { }
    internal class SecretArg { }
    public static class AExtensions
    {
        public static int OnlyOnA(this IA w) => 1;
        public static int OnlyOnBoxA(this IBoxA<int> b) => 2;
    }
}
`
        const sourceB = `namespace Demo
{
    public interface IB { }
    public interface IBoxB<T> { }
    public class Widget : IB { }
    public class GenericBox<T> : IBoxB<T> { }
    internal class SecretArg { }
    public static class BExtensions
    {
        public static int OnlyOnB(this IB w) => 10;
        public static int OnlyOnBoxB(this IBoxB<int> b) => 20;
    }
}
`
        using let fixtureA = CSharpFixture(sourceA, assemblyName: "DupExtA")
        using let fixtureB = CSharpFixture(sourceB, assemblyName: "DupExtB")
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath, fixtureB.AssemblyPath})
        let set = resolver.ImageSet!!

        let widgetBRef = set.TryResolveNameInAssembly("DupExtB", "Demo.Widget")!!
        let widgetB = set.GetTypeSymbol(widgetBRef)!!
        let boxBRef = set.TryResolveNameInAssembly("DupExtB", "Demo.GenericBox`1")!!
        let boxBDef = set.GetTypeSymbol(boxBRef)!!
        let boxBOfInt = set.GetConstructed(boxBDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let secretBRef = set.TryResolveNameInAssembly("DupExtB", "Demo.SecretArg")!!
        let secretB = set.GetTypeSymbol(secretBRef)!!

        // Non-public signature type resolves to DupExtB's own CLR type, not DupExtA's.
        Assert.True(resolver.TryResolveMetadataType(secretB, out var secretBClr))
        Assert.Equal("DupExtB", secretBClr.Assembly.GetName().Name)

        let tree = SyntaxTree.Parse(SourceText.From("import Demo\nlet x = 1\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        let widgetBMembers = model.LookupMembers(14, widgetB)
        Assert.Contains(widgetBMembers, (m Symbol) -> m.Name == "OnlyOnB")
        Assert.DoesNotContain(widgetBMembers, (m Symbol) -> m.Name == "OnlyOnA")

        let boxBMembers = model.LookupMembers(14, boxBOfInt)
        Assert.Contains(boxBMembers, (m Symbol) -> m.Name == "OnlyOnBoxB")
        Assert.DoesNotContain(boxBMembers, (m Symbol) -> m.Name == "OnlyOnBoxA")
    }

    @Fact
    func LookupMembers_OnHandleBackedRefAndInitOnlyProperties_PreservesReturnRefKindAndIsInitOnly() {
        const source = `namespace Demo
{
    public class PropHost
    {
        private int _value;
        public ref int MutableRef => ref _value;
        public ref readonly int ReadOnlyRef => ref _value;
        public int Plain => _value;
        public string Name { get; init; } = "";
        public string Writable { get; set; } = "";
    }
}
`
        using let fixture = CSharpFixture(source)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.PropHost", out var hostType))
        Assert.Null(hostType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("let x = 1\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        let mutableRef = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "MutableRef")))
        Assert.Equal(RefKind.Ref, mutableRef.ReturnRefKind)
        Assert.False(mutableRef.IsInitOnly)
        Assert.Equal(
            "Demo.PropHost.MutableRef int32@ { get; }",
            SymbolDisplay.ToImportedDisplayString(mutableRef, SymbolDisplayFormat.Hover, compilation)
        )

        let readOnlyRef = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "ReadOnlyRef")))
        Assert.Equal(RefKind.RefReadOnly, readOnlyRef.ReturnRefKind)
        Assert.False(readOnlyRef.IsInitOnly)
        Assert.Equal(
            "Demo.PropHost.ReadOnlyRef int32@ { get; }",
            SymbolDisplay.ToImportedDisplayString(readOnlyRef, SymbolDisplayFormat.Hover, compilation)
        )

        let plain = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "Plain")))
        Assert.Equal(RefKind.None, plain.ReturnRefKind)
        Assert.False(plain.IsInitOnly)

        let initOnly = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "Name")))
        Assert.True(initOnly.HasSetter)
        Assert.True(initOnly.IsInitOnly)

        let writable = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "Writable")))
        Assert.True(writable.HasSetter)
        Assert.False(writable.IsInitOnly)
    }

    @Fact
    func MetadataNullabilityAndDisplay_HandleBackedFunctionPointerFields_SubstituteNullabilityAndFormatSignatures() {
        const source = `#nullable enable
namespace Demo
{
    public unsafe class Managed<T> where T : class
    {
        public delegate*<T?, T?> ManagedPtr;
        public delegate* unmanaged[Cdecl]<int, T?> UnmanagedCdeclPtr;
        public delegate* unmanaged[Cdecl, SuppressGCTransition]<int, T?> UnmanagedExtendedPtr;
        public delegate* unmanaged<int, void> UnmanagedDefaultPtr;
    }
}
`
        using let fixture = CSharpFixture(source, allowUnsafe: true)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.Managed`1", out var managedOpen))
        let managedDef = Assert.IsType[MetadataTypeSymbol](managedOpen)
        let set = resolver.ImageSet!!
        let managedOfString = set.GetConstructed(managedDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        let tree = SyntaxTree.Parse(SourceText.From("class SourceItem {}\nlet x = 1\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let sourceItem = Assert.Single(compilation.GlobalScope.Structs, (s StructSymbol) -> s.Name == "SourceItem")
        let importContext = compilation.GetImportContext()!!
        let managedOfSource = importContext.GetConstructed(managedDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        let model = compilation.GetSemanticModel(tree)

        let managedPtrField = Assert.IsType[FieldSymbol](
            Assert.Single(model.LookupMembers(0, managedOfString, "ManagedPtr"))
        )
        let managedFp = Assert.IsType[MetadataFunctionPointerTypeSymbol](managedPtrField.Type)
        Assert.Equal(ReferenceNullabilityKind.Nullable, managedFp.ReturnType.ReferenceNullability)
        Assert.Single(managedFp.ParameterTypes)
        Assert.Equal(ReferenceNullabilityKind.Nullable, managedFp.ParameterTypes[0].ReferenceNullability)
        Assert.Equal(
            "Demo.Managed[string].ManagedPtr *func(string?) string?",
            SymbolDisplay.ToImportedDisplayString(managedPtrField, SymbolDisplayFormat.Hover, compilation)
        )

        let cdeclField = Assert.IsType[FieldSymbol](
            Assert.Single(model.LookupMembers(0, managedOfString, "UnmanagedCdeclPtr"))
        )
        Assert.Equal(
            "Demo.Managed[string].UnmanagedCdeclPtr unmanaged[Cdecl] (int32) -> string?",
            SymbolDisplay.ToImportedDisplayString(cdeclField, SymbolDisplayFormat.Hover, compilation)
        )

        let extendedField = Assert.IsType[FieldSymbol](
            Assert.Single(model.LookupMembers(0, managedOfString, "UnmanagedExtendedPtr"))
        )
        let extendedFp = Assert.IsType[MetadataFunctionPointerTypeSymbol](extendedField.Type)
        Assert.Equal(2, extendedFp.UnmanagedConventions.Length)
        Assert.Equal(
            "Demo.Managed[string].UnmanagedExtendedPtr unmanaged[Cdecl, SuppressGCTransition] (int32) -> string?",
            SymbolDisplay.ToImportedDisplayString(extendedField, SymbolDisplayFormat.Hover, compilation)
        )

        let defaultUnmanagedField = Assert.IsType[FieldSymbol](
            Assert.Single(model.LookupMembers(0, managedOfString, "UnmanagedDefaultPtr"))
        )
        Assert.Equal(
            "Demo.Managed[string].UnmanagedDefaultPtr unmanaged (int32) -> void",
            SymbolDisplay.ToImportedDisplayString(defaultUnmanagedField, SymbolDisplayFormat.Hover, compilation)
        )

        // Compilation-owned type argument interns function pointers in CompilationImportContext cleanly.
        let sourcePtrField = Assert.IsType[FieldSymbol](
            Assert.Single(model.LookupMembers(0, managedOfSource, "ManagedPtr"))
        )
        let sourceFp = Assert.IsType[MetadataFunctionPointerTypeSymbol](sourcePtrField.Type)
        Assert.True(sourceFp.IsCompilationOwned)
        Assert.Equal(
            "Demo.Managed[SourceItem].ManagedPtr *func(SourceItem?) SourceItem?",
            SymbolDisplay.ToImportedDisplayString(sourcePtrField, SymbolDisplayFormat.Hover, compilation)
        )
    }

    @Fact
    func SymbolDisplay_HandleBackedMetadataMethods_HidesSuspendingContextAndFormatsByRefReturn() {
        // 1. Emit a real G# assembly with a suspending method carrying the hidden `<>ctx` (default null -> Context?).
        let emitDir = Path.Combine(AppContext.BaseDirectory, "issue5144-suspend-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(emitDir)
        try {
            let suspendPath = Path.Combine(emitDir, "SuspendContract.dll")
            let suspendSource = `package SuspendDemo
public class Worker {
    public suspend func Step(x int32) int32 {
        return x + 1
    }
}
`
            let suspendTree = SyntaxTree.Parse(SourceText.From(suspendSource, "SuspendContract.gs"))
            let suspendCompilation = Compilation(suspendTree)
            using let peStream = MemoryStream()
            let emitResult = suspendCompilation.Emit(
                peStream: peStream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "SuspendContract",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                emitResult.Success,
                string.Join("; ", emitResult.Diagnostics.Select((d Diagnostic) -> d.Message))
            )
            File.WriteAllBytes(suspendPath, peStream.ToArray())

            // 2. Also compile a C# assembly with an explicitly declared `ctx` on a [Suspending] method and ref returns.
            let runtimePath = typeof(Gsharp.Concurrency.SuspendingAttribute).Assembly.Location
            const csharpSource = `#nullable enable
using Gsharp.Concurrency;
namespace Demo
{
    public class RefAndContextApi
    {
        private int _v;
        public ref int GetMutableRef() => ref _v;
        public ref readonly int GetReadOnlyRef() => ref _v;
        [Suspending]
        public static int ExplicitContext(int x, Context? ctx = null) => x;
    }
}
`
            using let csharpFixture = CSharpFixture(
                csharpSource,
                additionalReferences: []Microsoft
                    .CodeAnalysis
                    .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(runtimePath)}
            )
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences(
                []string{suspendPath, csharpFixture.AssemblyPath, runtimePath}
            )
            let consumerTree = SyntaxTree.Parse(SourceText.From("let x = 1\n", "Consumer.gs"))
            let compilation = Compilation(resolver, consumerTree)
            let model = compilation.GetSemanticModel(consumerTree)

            Assert.True(resolver.TryResolveTypeSymbol("SuspendDemo.Worker", out var workerType))
            let stepMethod = Assert.Single(model.LookupMembers(0, workerType, "Step"))
            let stepDisplay = SymbolDisplay.ToImportedDisplayString(stepMethod, SymbolDisplayFormat.Hover, compilation)
            Assert.DoesNotContain(FunctionSymbol.HiddenContextParameterName, stepDisplay, StringComparison.Ordinal)
            Assert.DoesNotContain("Gsharp.Concurrency.Context", stepDisplay, StringComparison.Ordinal)
            Assert.Contains("Step(x int32)", stepDisplay, StringComparison.Ordinal)

            Assert.True(resolver.TryResolveTypeSymbol("Demo.RefAndContextApi", out var apiType))
            let explicitMethod = Assert.Single(model.LookupMembers(0, apiType, "ExplicitContext"))
            let explicitDisplay = SymbolDisplay.ToImportedDisplayString(
                explicitMethod,
                SymbolDisplayFormat.Hover,
                compilation
            )
            Assert.Equal(
                "func (Demo.RefAndContextApi) ExplicitContext(x int32, ctx Gsharp.Concurrency.Context?) int32",
                explicitDisplay
            )

            let mutableRefMethod = Assert.Single(model.LookupMembers(0, apiType, "GetMutableRef"))
            Assert.Equal(
                "func (Demo.RefAndContextApi) GetMutableRef() int32@",
                SymbolDisplay.ToImportedDisplayString(mutableRefMethod, SymbolDisplayFormat.Hover, compilation)
            )

            let readOnlyRefMethod = Assert.Single(model.LookupMembers(0, apiType, "GetReadOnlyRef"))
            Assert.Equal(
                "func (Demo.RefAndContextApi) GetReadOnlyRef() int32@",
                SymbolDisplay.ToImportedDisplayString(readOnlyRefMethod, SymbolDisplayFormat.Hover, compilation)
            )
        } finally {
            if Directory.Exists(emitDir) {
                Directory.Delete(emitDir, recursive: true)
            }
        }
    }

    @Fact
    func MetadataNullability_ApplyPositionSubstituted_PreservesOuterAndPointeeCustomModifiers() {
        const source = `#nullable enable
namespace Demo
{
    public class ModHost<T> where T : class
    {
        public volatile T? VolatileItem;
        private T? _slot;
        public ref readonly T? GetReadOnlyRef() => ref _slot;
    }
    public class OuterTag { }
    public class InnerTag { }
}
`
        using let fixture = CSharpFixture(source)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!

        Assert.True(resolver.TryResolveTypeSymbol("Demo.ModHost`1", out var modHostOpen))
        let modHostDef = Assert.IsType[MetadataTypeSymbol](modHostOpen)
        Assert.True(resolver.TryResolveTypeSymbol("Demo.OuterTag", out var outerTag))
        Assert.True(resolver.TryResolveTypeSymbol("Demo.InnerTag", out var innerTag))

        let tree = SyntaxTree.Parse(SourceText.From("class SourceItem {}\nlet x = 1\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let sourceItem = Assert.Single(compilation.GlobalScope.Structs, (s StructSymbol) -> s.Name == "SourceItem")
        let importContext = compilation.GetImportContext()!!

        // 1. Volatile field retains modreq(IsVolatile) around substituted nullable string?.
        let volatileField = modHostDef.Fields.Single((f MetadataFieldSymbol) -> f.Name == "VolatileItem")
        let appliedVolatile = MetadataNullability.ApplyFieldType(
            volatileField,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            importContext
        )
        let volatileMods = MetadataModifiers.Of(appliedVolatile)
        Assert.Contains(
            volatileMods,
            (m MetadataCustomModifier) -> m.IsRequired &&
                m.Type is MetadataTypeSymbol md &&
                md.FullName == "System.Runtime.CompilerServices.IsVolatile"
        )
        Assert.Equal(ReferenceNullabilityKind.Nullable, MetadataModifiers.Strip(appliedVolatile).ReferenceNullability)

        // 2. Both outer and pointee custom modifiers survive substitution + nullability + liftNullDefault
        //    in exact blob order for both consumer-independent and compilation-owned arguments.
        let tp = modHostDef.TypeParameters[0]
        let innerMods = ImmutableArray.Create(MetadataCustomModifier(innerTag, isRequired: true))
        let outerMods = ImmutableArray.Create(MetadataCustomModifier(outerTag, isRequired: false))
        let modifiedStructure = set.GetModified(ByRefTypeSymbol.Get(set.GetModified(tp, innerMods)), outerMods)

        let stringMap = MetadataTypeMap.ForType(modHostDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let appliedString = MetadataNullability.ApplyPositionSubstituted(
            set,
            modifiedStructure,
            ImmutableArray.Create[uint8](1),
            stringMap,
            liftNullDefault: true,
            importContext
        )
        let appliedStringOuter = Assert.IsType[MetadataModifiedTypeSymbol](appliedString)
        Assert.Same(set, appliedStringOuter.OwnerImageSet)
        Assert.False(appliedStringOuter.IsCompilationOwned)
        Assert.Single(appliedStringOuter.Modifiers)
        Assert.Same(outerTag, appliedStringOuter.Modifiers[0].Type)
        Assert.False(appliedStringOuter.Modifiers[0].IsRequired)
        let appliedStringByRef = Assert.IsType[ByRefTypeSymbol](appliedStringOuter.Unmodified)
        let appliedStringInner = Assert.IsType[MetadataModifiedTypeSymbol](appliedStringByRef.PointeeType)
        Assert.Single(appliedStringInner.Modifiers)
        Assert.Same(innerTag, appliedStringInner.Modifiers[0].Type)
        Assert.True(appliedStringInner.Modifiers[0].IsRequired)
        Assert.Equal(ReferenceNullabilityKind.Nullable, appliedStringInner.Unmodified.ReferenceNullability)

        // Compilation-owned argument interns modifiers in CompilationImportContext (never ReferenceImageSet).
        let sourceMap = MetadataTypeMap.ForType(modHostDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        let appliedSource = MetadataNullability.ApplyPositionSubstituted(
            set,
            modifiedStructure,
            ImmutableArray.Create[uint8](2),
            sourceMap,
            liftNullDefault: false,
            importContext
        )
        let appliedSourceOuter = Assert.IsType[MetadataModifiedTypeSymbol](appliedSource)
        Assert.True(appliedSourceOuter.IsCompilationOwned)
        Assert.Null(appliedSourceOuter.OwnerImageSet)
        let appliedSourceByRef = Assert.IsType[ByRefTypeSymbol](appliedSourceOuter.Unmodified)
        let appliedSourceInner = Assert.IsType[MetadataModifiedTypeSymbol](appliedSourceByRef.PointeeType)
        Assert.True(appliedSourceInner.IsCompilationOwned)
        Assert.Equal(ReferenceNullabilityKind.Nullable, appliedSourceInner.Unmodified.ReferenceNullability)
    }

    @Fact
    func LookupMembers_OnMetadataTypeWithKeywordMemberNames_MatchesCollisionAwareEmittedSpellings() {
        const source = `using System;
namespace Demo
{
    public class KeywordHost
    {
        public int @if() => 1;
        public int @for { get; set; }
        public int for_ { get; set; }
        public int @let;
        public event EventHandler? @func;
    }

    public class NonInheritedCollisionBase
    {
        private int if_;
        public static int let_;
    }

    public class DerivedKeywordHost : NonInheritedCollisionBase
    {
        public int @if() => 2;
        public int @let => 3;
    }
}
`
        using let fixture = CSharpFixture(source)
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveTypeSymbol("Demo.KeywordHost", out var hostType))
        Assert.True(resolver.TryResolveTypeSymbol("Demo.DerivedKeywordHost", out var derivedHostType))
        Assert.Null(hostType.ClrType)
        Assert.Null(derivedHostType.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("let x = 1\n", "Consumer.gs"))
        let compilation = Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)

        // Keyword member names match both raw metadata names and G# collision-aware emitted spellings.
        let ifMethod = Assert.Single(model.LookupMembers(0, hostType, "if_"))
        Assert.Equal("if", ifMethod.Name)

        // `for_` already exists on KeywordHost, so `@for` collides to `for__`.
        let forProp = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, hostType, "for__")))
        Assert.Equal("for", forProp.Name)

        let letField = Assert.IsType[FieldSymbol](Assert.Single(model.LookupMembers(0, hostType, "let_")))
        Assert.Equal("let", letField.Name)

        let funcEvent = Assert.IsType[EventSymbol](Assert.Single(model.LookupMembers(0, hostType, "func_")))
        Assert.Equal("func", funcEvent.Name)

        // Private and static ancestor fields are not inherited, so DerivedKeywordHost's `@if` and `@let`
        // keep their binding spellings (`if_` and `let_`) rather than colliding to `if__`/`let__`.
        let derivedIf = Assert.Single(model.LookupMembers(0, derivedHostType, "if_"))
        Assert.Equal("if", derivedIf.Name)
        Assert.Empty(model.LookupMembers(0, derivedHostType, "if__"))

        let derivedLet = Assert.IsType[PropertySymbol](Assert.Single(model.LookupMembers(0, derivedHostType, "let_")))
        Assert.Equal("let", derivedLet.Name)
        Assert.Empty(model.LookupMembers(0, derivedHostType, "let__"))
    }

    @Fact
    func LookupMembers_OnMetadataTypeWithTruncatedPropertySignature_SkipsUnreadableAndReturnsValidMembers() {
        let dir = Path.Combine(AppContext.BaseDirectory, "issue5144-trunc-prop-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Path.Combine(dir, "TruncPropConsumer5144.dll")
            File.WriteAllBytes(assemblyPath, BuildTruncatedPropertyAssembly("TruncPropConsumer5144"))

            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            Assert.True(resolver.TryResolveTypeSymbol("TruncDemo.Host", out var hostType))
            Assert.Null(hostType.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("let x = 1\n", "Consumer.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)

            // Filtered and unfiltered lookup must skip the truncated private/public property signatures without throwing.
            let ping = Assert.Single(model.LookupMembers(0, hostType, "Ping"))
            Assert.Equal("Ping", ping.Name)

            let allMembers = model.LookupMembers(0, hostType)
            Assert.Contains(allMembers, (m Symbol) -> m.Name == "Count")
            Assert.Contains(allMembers, (m Symbol) -> m.Name == "Ping")
            Assert.DoesNotContain(allMembers, (m Symbol) -> m.Name == "BrokenPrivate")
            Assert.DoesNotContain(allMembers, (m Symbol) -> m.Name == "BrokenPublic")
        } finally {
            if Directory.Exists(dir) {
                Directory.Delete(dir, recursive: true)
            }
        }
    }

    private func BuildTruncatedPropertyAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let countField = metadata.AddFieldDefinition(
            FieldAttributes.Public,
            metadata.GetOrAddString("Count"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        let pingMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let brokenPublicGetter = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_BrokenPublic"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let host = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            metadata.GetOrAddString("TruncDemo"),
            metadata.GetOrAddString("Host"),
            objectRef,
            countField,
            pingMethod
        )
        // Private property (no public accessors) with truncated 1-byte signature blob (0x28).
        let brokenPrivate = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("BrokenPrivate"),
            metadata.GetOrAddBlob([]uint8{0x28})
        )
        // Public property with truncated 1-byte signature blob (0x28).
        let brokenPublic = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("BrokenPublic"),
            metadata.GetOrAddBlob([]uint8{0x28})
        )
        metadata.AddMethodSemantics(brokenPublic, MethodSemanticsAttributes.Getter, brokenPublicGetter)
        metadata.AddPropertyMap(host, brokenPrivate)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }
}
