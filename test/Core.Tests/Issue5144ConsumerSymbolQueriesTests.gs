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
}
