// <copyright file="Issue6335ExtensionBlockMetadataTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata.Ecma335
import System.Text
import Xunit

/// Issue #6335 (Part of #5765): verifies C# 14/15 extension-block metadata import across both
/// reflection (`MetadataLoadContext`) and handle-backed (ADR-0209) readers, synthetic nested-type
/// hiding, and `SemanticModel.LookupMembers` exposure.
class Issue6335ExtensionBlockMetadataTests {
    @Fact
    func ReflectionAndHandleReaders_DiscoverAllExtensionBlockMembersWithZeroDisagreements() {
        let dir = CreateWorkDir("meta")
        try {
            let assemblyPath = CompileCSharp15(dir, "ExtMeta6335", LibrarySource)
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ExtMeta6335")!!

            // ADR-0209 parity: reflection and handle-backed models must agree with zero disagreements.
            let disagreements = MetadataModelComparison.CompareFixture(resolver, set)
            Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

            // Verify reflection reader discovers all properties, indexers, and static methods deterministically.
            Assert.True(resolver.TryResolveType("ExtMeta6335.BasicExtensions", out var basicType))
            let basicMembers = resolver.GetExtensionBlockMembers(basicType)
            let instPropNames = basicMembers
                .AllInstanceProperties
                .Select((p ImportedExtensionProperty) -> p.Name)
                .ToArray()
            Assert.Contains("Doubled", instPropNames)
            Assert.Contains("MutableValue", instPropNames)
            Assert.Contains("WriteOnly", instPropNames)
            Assert.Contains("IsEmpty", instPropNames)
            Assert.Contains("Sum", instPropNames)
            Assert.Contains("FirstStructOrNull", instPropNames)

            let staticPropNames = basicMembers
                .AllStaticProperties
                .Select((p ImportedExtensionProperty) -> p.Name)
                .ToArray()
            Assert.Contains("DefaultSeed", staticPropNames)
            Assert.Contains("EmptyList", staticPropNames)

            Assert.True(basicMembers.InstanceIndexers.Length >= 3)
            Assert.Contains(
                basicMembers.InstanceIndexers,
                (idx ImportedExtensionIndexer) -> idx.Name == "Item" && idx.IndexParameterCount == 1 && idx.Getter !=
                nil && idx.Setter != nil
            )
            Assert.Contains(
                basicMembers.InstanceIndexers,
                (idx ImportedExtensionIndexer) -> idx.Name == "Item" && idx.IndexParameterCount == 2 && idx.Getter !=
                nil && idx.Setter != nil
            )
            Assert.Contains(basicMembers.AllStaticMethods, (m ImportedStaticExtensionMethod) -> m.Name == "StaticAdder")

            // Verify custom DefaultMemberAttribute indexer name.
            Assert.True(resolver.TryResolveType("ExtMeta6335.CustomIndexerExtensions", out var customType))
            let customMembers = resolver.GetExtensionBlockMembers(customType)
            Assert.Single(customMembers.InstanceIndexers)
            Assert.Equal("CustomAt", customMembers.InstanceIndexers[0].Name)
            Assert.NotNull(customMembers.InstanceIndexers[0].Getter)
            Assert.NotNull(customMembers.InstanceIndexers[0].Setter)

            // Verify handle-backed reader directly on the same holder.
            Assert.True(module.TryGetDefinition("ExtMeta6335.BasicExtensions", out var basicHandle))
            let basicSymbol = module.GetTypeSymbol(basicHandle)
            let handleMembers = set.GetExtensionBlockMembers(basicSymbol)
            Assert.Equal(
                ImportedExtensionBlockMetadata.Describe(basicMembers),
                ImportedExtensionBlockMetadata.Describe(handleMembers)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func SyntheticGroupingAndMarkerNestedTypes_NeverLeakThroughTypeLookup() {
        let dir = CreateWorkDir("hide")
        try {
            let assemblyPath = CompileCSharp15(dir, "ExtHide6335", LibrarySource)
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            Assert.True(resolver.TryResolveType("ExtMeta6335.BasicExtensions", out var holderType))
            let rawNested = holderType.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic)
            Assert.NotEmpty(rawNested)
            for nested in rawNested {
                Assert.True(ImportedExtensionBlockMetadata.IsSyntheticExtensionType(nested))
                Assert.False(resolver.TryResolveNestedType(holderType, nested.Name, out _))
                Assert.False(resolver.TryResolveNestedType(holderType, nested.Name, out _, out _))
                Assert.False(resolver.TryResolveType(nested.FullName ?? nested.Name, out _))
                Assert.True(
                    resolver.TryResolveType(
                        nested.FullName ?? nested.Name,
                        requireExternalVisibility: false,
                        out var rawNested
                    )
                )
                Assert.Equal(nested.FullName, rawNested.FullName)
                let nestedMarkers = nested.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic)
                Assert.NotEmpty(nestedMarkers)
                for marker in nestedMarkers {
                    Assert.True(ImportedExtensionBlockMetadata.IsSyntheticExtensionType(marker))
                    Assert.False(resolver.TryResolveNestedType(nested, marker.Name, out _))
                    Assert.False(resolver.TryResolveType(marker.FullName ?? marker.Name, out _))
                    Assert.True(
                        resolver.TryResolveType(
                            marker.FullName ?? marker.Name,
                            requireExternalVisibility: false,
                            out var rawMarker
                        )
                    )
                    Assert.Equal(marker.FullName, rawMarker.FullName)
                }
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func SemanticModel_LookupMembers_IncludesImportedExtensionPropertiesWithNullability() {
        let dir = CreateWorkDir("sem")
        try {
            let assemblyPath = CompileCSharp15(dir, "ExtSem6335", LibrarySource)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{assemblyPath})
            const source = `package SemTest6335
import System
import System.Collections.Generic
import ExtMeta6335

class MyGsItem { }

struct MyGsVal {
    public let X int32
}

func MakeBox() Box -> Box()

func Inspect(b Box) {
    let itemCell = Cell[MyGsItem]()
    let _ = itemCell
    let valList = List[MyGsVal]()
    let _ = valList
    let clsList = List[MyGsItem]()
    let _ = clsList
    let v = b.Doubled
    b.MutableValue = v
    Box.StaticWriteOnly = v
    b.PrivateGetProp = v
    b["a", "b"] = v
    let refVal = b[cast[byte](0)]
    b[cast[byte](0)] = 42
    let blockRefVal = MakeBox()[cast[byte](0)]
    MakeBox()[cast[byte](0)] = 43
    b.RefFirst += 1
    b.RefFirst++
    b[cast[byte](0)] += 2
    let opt int32? = 7
    let uod = opt.UnwrappedOrDefault
    var pt = Point{ X: 1, Y: 2 }
    let rx = pt.RefX
    pt.RefX = rx + 1
    let n int32 = 5
    let lp = n.LongProp
    n.LongProp = lp + 1
    let sum1 = Box.StaticAdder(1, 2)
    let sum2 = Box.StaticAdder(3, 4)
    let elem = List[string].DefaultElem()
    Console.WriteLine(v + refVal + blockRefVal + sum1 + sum2 + uod)
    Console.WriteLine(elem)
}`
            let tree = SyntaxTree.Parse(SourceText.From(source, "SemTest6335.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("b.Doubled", StringComparison.Ordinal) + 2
            Assert.True(resolver.TryResolveType("ExtMeta6335.Box", out var boxClr))
            let boxSymbol = ImportedTypeSymbol.GetWithoutNullability(boxClr, NullabilityFreeReason.TypeStructure)
            let members = model.LookupMembers(offset, boxSymbol)
            Assert.NotEmpty(members)
            let doubled = Assert.Single(
                members.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "Doubled")
            )
            Assert.Equal(TypeSymbol.Int32, doubled.Type)
            Assert.True(doubled.HasGetter)
            Assert.False(doubled.HasSetter)

            // Round-13 Finding 1: LookupMembers must enumerate applicable static extension properties and methods.
            let defaultSeed = Assert.Single(
                members.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "DefaultSeed")
            )
            Assert.True(defaultSeed.IsStatic)
            Assert.Equal(TypeSymbol.Int32, defaultSeed.Type)
            Assert.True(defaultSeed.HasGetter)
            Assert.False(defaultSeed.HasSetter)
            let staticAdder = Assert.Single(
                members.OfType[ImportedFunctionSymbol]().Where((f ImportedFunctionSymbol) -> f.Name == "StaticAdder")
            )
            Assert.Equal(TypeSymbol.Int32, staticAdder.Type)
            let defaultSeedByName = Assert.Single(
                model.LookupMembers(offset, boxSymbol, "DefaultSeed").OfType[PropertySymbol]()
            )
            let staticAdderByName = Assert.Single(
                model.LookupMembers(offset, boxSymbol, "StaticAdder").OfType[ImportedFunctionSymbol]()
            )

            // Round-14 Finding 1: repeated LookupMembers and GetSymbolInfo queries must intern symbols so
            // SymbolEqualityComparer.Default correlates properties, static methods, and indexers.
            Assert.True(SymbolEqualityComparer.Default.Equals(defaultSeed, defaultSeedByName))
            Assert.True(SymbolEqualityComparer.Default.Equals(staticAdder, staticAdderByName))

            // Finding 3: GetSymbolInfo on `b.Doubled` and the `Doubled` token must return PropertySymbol, not get_Doubled.
            let doubledToken = tree.Root.FindToken(offset)!!
            Assert.Equal("Doubled", doubledToken.ValueText)
            let tokenSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(doubledToken).Symbol)
            Assert.Equal("Doubled", tokenSym.Name)
            Assert.Equal(TypeSymbol.Int32, tokenSym.Type)
            let accessorExpr = Assert.IsType[AccessorExpressionSyntax](doubledToken.Parent?.Parent)
            let exprSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(accessorExpr).Symbol)
            Assert.Equal("Doubled", exprSym.Name)
            Assert.Equal(TypeSymbol.Int32, exprSym.Type)
            Assert.True(SymbolEqualityComparer.Default.Equals(doubled, tokenSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(doubled, exprSym))
            let mutableOffset = source.IndexOf("b.MutableValue", StringComparison.Ordinal) + 2
            let mutableToken = tree.Root.FindToken(mutableOffset)!!
            let mutableSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(mutableToken).Symbol)
            Assert.Equal("MutableValue", mutableSym.Name)
            Assert.True(mutableSym.HasSetter)

            // Round-8 Finding 6: write-only static extension property has 1-param lowered setter and must expose int32, not Error.
            let staticWriteOffset = source.IndexOf("Box.StaticWriteOnly", StringComparison.Ordinal) + 4
            let staticWriteToken = tree.Root.FindToken(staticWriteOffset)!!
            let staticWriteSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(staticWriteToken).Symbol)
            Assert.Equal("StaticWriteOnly", staticWriteSym.Name)
            Assert.Equal(TypeSymbol.Int32, staticWriteSym.Type)
            Assert.False(staticWriteSym.HasGetter)
            Assert.True(staticWriteSym.HasSetter)

            // Round-11 Finding 3: public property/indexer with `private get; set;` reports Public declared accessibility.
            let privGetPropOffset = source.IndexOf("b.PrivateGetProp", StringComparison.Ordinal) + 2
            let privGetPropToken = tree.Root.FindToken(privGetPropOffset)!!
            let privGetPropSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(privGetPropToken).Symbol)
            Assert.Equal("PrivateGetProp", privGetPropSym.Name)
            Assert.Equal(Accessibility.Public, privGetPropSym.Accessibility)
            Assert.Equal(Accessibility.Private, privGetPropSym.GetterAccessibility)
            Assert.Equal(Accessibility.Public, privGetPropSym.SetterAccessibility)

            let privGetIdxOffset = source.IndexOf("b[\"a\", \"b\"] = v", StringComparison.Ordinal)
            var privGetIdxNode SyntaxNode? = tree.Root.FindToken(privGetIdxOffset)?.Parent
            while privGetIdxNode != nil && !(privGetIdxNode is IndexAssignmentExpressionSyntax) {
                privGetIdxNode = privGetIdxNode.Parent
            }
            Assert.NotNull(privGetIdxNode)
            let privGetIdxSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(privGetIdxNode!!).Symbol)
            Assert.Equal(Accessibility.Public, privGetIdxSym.Accessibility)
            Assert.Equal(Accessibility.Private, privGetIdxSym.GetterAccessibility)
            Assert.Equal(Accessibility.Public, privGetIdxSym.SetterAccessibility)

            // Round-12 Findings 5 & 6: GetSymbolInfo on ref-returning extension indexer read and write returns PropertySymbol.
            let refIdxReadOffset = source.IndexOf("b[cast[byte](0)]", StringComparison.Ordinal)
            var refIdxReadNode SyntaxNode? = tree.Root.FindToken(refIdxReadOffset)?.Parent
            while refIdxReadNode != nil && !(refIdxReadNode is IndexExpressionSyntax) {
                refIdxReadNode = refIdxReadNode.Parent
            }
            Assert.NotNull(refIdxReadNode)
            let refIdxReadSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refIdxReadNode!!).Symbol)
            Assert.Equal(TypeSymbol.Int32, refIdxReadSym.Type)
            Assert.Equal(RefKind.Ref, refIdxReadSym.ReturnRefKind)

            let refIdxWriteOffset = source.IndexOf("b[cast[byte](0)] = 42", StringComparison.Ordinal)
            var refIdxWriteNode SyntaxNode? = tree.Root.FindToken(refIdxWriteOffset)?.Parent
            while refIdxWriteNode != nil && !(refIdxWriteNode is IndexAssignmentExpressionSyntax) {
                refIdxWriteNode = refIdxWriteNode.Parent
            }
            Assert.NotNull(refIdxWriteNode)
            let refIdxWriteSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refIdxWriteNode!!).Symbol)
            Assert.Equal(TypeSymbol.Int32, refIdxWriteSym.Type)
            Assert.Equal(RefKind.Ref, refIdxWriteSym.ReturnRefKind)

            // Round-16 Finding 2: LookupMembers exposes applicable extension indexers with correlated symbol identity.
            let boxItemIndexers = model
                .LookupMembers(offset, boxSymbol, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.NotEmpty(boxItemIndexers)
            Assert.Contains(
                boxItemIndexers,
                (p PropertySymbol) -> SymbolEqualityComparer.Default.Equals(p, refIdxReadSym)
            )
            Assert.Contains(
                boxItemIndexers,
                (p PropertySymbol) -> SymbolEqualityComparer.Default.Equals(p, privGetIdxSym)
            )
            let allBoxIndexers = members.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.IsIndexer).ToArray()
            Assert.Contains(
                allBoxIndexers,
                (p PropertySymbol) -> SymbolEqualityComparer.Default.Equals(p, refIdxReadSym)
            )
            Assert.Contains(allBoxIndexers, (p PropertySymbol) -> p.Name == "CustomAt")
            let customAtLookup = Assert.Single(
                model.LookupMembers(offset, boxSymbol, "CustomAt").OfType[PropertySymbol]()
            )
            Assert.True(customAtLookup.IsIndexer)

            let blockRefReadOffset = source.IndexOf("MakeBox()[cast[byte](0)]", StringComparison.Ordinal)
            var blockRefReadNode SyntaxNode? = tree.Root.FindToken(blockRefReadOffset)?.Parent
            while blockRefReadNode != nil && !(blockRefReadNode is IndexExpressionSyntax) {
                blockRefReadNode = blockRefReadNode.Parent
            }
            Assert.NotNull(blockRefReadNode)
            let blockRefReadSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(blockRefReadNode!!).Symbol)
            Assert.Equal(TypeSymbol.Int32, blockRefReadSym.Type)
            Assert.Equal(RefKind.Ref, blockRefReadSym.ReturnRefKind)

            let blockRefWriteOffset = source.IndexOf("MakeBox()[cast[byte](0)] = 43", StringComparison.Ordinal)
            var blockRefWriteNode SyntaxNode? = tree.Root.FindToken(blockRefWriteOffset)?.Parent
            while blockRefWriteNode != nil &&
                !(blockRefWriteNode is IndexAssignmentExpressionSyntax or MemberIndexAssignmentExpressionSyntax) {
                blockRefWriteNode = blockRefWriteNode.Parent
            }
            Assert.NotNull(blockRefWriteNode)
            let blockRefWriteSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(blockRefWriteNode!!).Symbol)
            Assert.Equal(TypeSymbol.Int32, blockRefWriteSym.Type)
            Assert.Equal(RefKind.Ref, blockRefWriteSym.ReturnRefKind)
            Assert.True(SymbolEqualityComparer.Default.Equals(refIdxReadSym, refIdxWriteSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(refIdxReadSym, blockRefReadSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(refIdxReadSym, blockRefWriteSym))

            let nullableLabel = Assert.Single(
                members.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "NullableLabel")
            )
            Assert.IsType[NullableTypeSymbol](nullableLabel.Type)

            // Generic extension-block properties must substitute method type parameters from the receiver (#6335).
            Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openListClr))
            let strClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")
            let listOfString = ImportedTypeSymbol.GetConstructed(
                openListClr.MakeGenericType([]Type{strClr}),
                openListClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let stringListMembers = model.LookupMembers(offset, listOfString)
            let firstOrNullString = Assert.Single(
                stringListMembers.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "FirstOrNull")
            )
            let nullableStr = Assert.IsType[NullableTypeSymbol](firstOrNullString.Type)
            Assert.Equal(TypeSymbol.String, nullableStr.UnderlyingType)

            // Generic static extension properties and methods must substitute extension-block type arguments (#6335).
            let emptyListProp = Assert.Single(
                stringListMembers.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "EmptyList")
            )
            Assert.True(emptyListProp.IsStatic)
            let emptyListType = Assert.IsType[ImportedTypeSymbol](emptyListProp.Type)
            Assert.Equal(TypeSymbol.String, Assert.Single(emptyListType.TypeArguments))
            let defaultElemMethod = Assert.Single(
                stringListMembers.OfType[ImportedFunctionSymbol]().Where(
                    (f ImportedFunctionSymbol) -> f.Name == "DefaultElem"
                )
            )
            Assert.Equal(TypeSymbol.String, defaultElemMethod.Type)
            let emptyListByName = Assert.Single(
                model.LookupMembers(offset, listOfString, "EmptyList").OfType[PropertySymbol]()
            )
            let defaultElemByName = Assert.Single(
                model.LookupMembers(offset, listOfString, "DefaultElem").OfType[ImportedFunctionSymbol]()
            )
            Assert.True(SymbolEqualityComparer.Default.Equals(emptyListProp, emptyListByName))
            Assert.True(SymbolEqualityComparer.Default.Equals(defaultElemMethod, defaultElemByName))
            Assert.DoesNotContain(stringListMembers, (m Symbol) -> m.Name == "DefaultSeed" || m.Name == "StaticAdder")

            // Round-15 Finding 3: ref receiver and converted by-value receiver share symbol identity across read, write, and LookupMembers.
            Assert.True(resolver.TryResolveType("ExtMeta6335.Point", out var pointClr))
            let pointSymbol = ImportedTypeSymbol.GetWithoutNullability(pointClr, NullabilityFreeReason.TypeStructure)
            let refXLookup = Assert.Single(model.LookupMembers(offset, pointSymbol, "RefX").OfType[PropertySymbol]())
            let refXReadTok = tree.Root.FindToken(source.IndexOf("pt.RefX", StringComparison.Ordinal) + 3)!!
            let refXWriteTok = tree.Root.FindToken(source.IndexOf("pt.RefX =", StringComparison.Ordinal) + 3)!!
            let refXReadSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refXReadTok).Symbol)
            let refXWriteSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refXWriteTok).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(refXLookup, refXReadSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(refXLookup, refXWriteSym))

            let longPropLookup = Assert.Single(
                model.LookupMembers(offset, TypeSymbol.Int32, "LongProp").OfType[PropertySymbol]()
            )
            let longPropReadTok = tree.Root.FindToken(source.IndexOf("n.LongProp", StringComparison.Ordinal) + 2)!!
            let longPropWriteTok = tree.Root.FindToken(source.IndexOf("n.LongProp =", StringComparison.Ordinal) + 2)!!
            let longPropReadSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(longPropReadTok).Symbol)
            let longPropWriteSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(longPropWriteTok).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(longPropLookup, longPropReadSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(longPropLookup, longPropWriteSym))

            // Round-15 Finding 4: GetSymbolInfo on static extension calls correlates with LookupMembers and other call sites.
            let adder1Tok = tree.Root.FindToken(source.IndexOf("Box.StaticAdder(1, 2)", StringComparison.Ordinal) + 4)!!
            let adder2Tok = tree.Root.FindToken(source.IndexOf("Box.StaticAdder(3, 4)", StringComparison.Ordinal) + 4)!!
            let adder1Sym = Assert.IsType[ImportedFunctionSymbol](model.GetSymbolInfo(adder1Tok).Symbol)
            let adder2Sym = Assert.IsType[ImportedFunctionSymbol](model.GetSymbolInfo(adder2Tok).Symbol)
            var adder1CallNode SyntaxNode? = adder1Tok.Parent
            while adder1CallNode != nil && !(adder1CallNode is CallExpressionSyntax) {
                adder1CallNode = adder1CallNode.Parent
            }
            Assert.NotNull(adder1CallNode)
            let adder1CallSym = Assert.IsType[ImportedFunctionSymbol](model.GetSymbolInfo(adder1CallNode!!).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(staticAdder, adder1Sym))
            Assert.True(SymbolEqualityComparer.Default.Equals(staticAdder, adder1CallSym))
            Assert.True(SymbolEqualityComparer.Default.Equals(adder1Sym, adder2Sym))

            let defElemTok = tree.Root.FindToken(
                source.IndexOf("List[string].DefaultElem()", StringComparison.Ordinal) + 13
            )!!
            let defElemCallSym = Assert.IsType[ImportedFunctionSymbol](model.GetSymbolInfo(defElemTok).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(defaultElemMethod, defElemCallSym))

            let listOfInt = ImportedTypeSymbol.GetConstructed(
                openListClr.MakeGenericType([]Type{intClr}),
                openListClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            let intListMembers = model.LookupMembers(offset, listOfInt)
            let firstOrNullInt = Assert.Single(
                intListMembers.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "FirstOrNull")
            )
            Assert.Equal(TypeSymbol.Int32, firstOrNullInt.Type)

            // Round-18 Finding 3: LookupMembers on value-nullable `int32?` finds `extension<T>(T? value) where T : struct`
            // properties with substituted type `int32` and correlates with GetSymbolInfo.
            let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
            let nullableIntMembers = model.LookupMembers(offset, nullableInt)
            let unwrappedProp = Assert.Single(
                nullableIntMembers.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "UnwrappedOrDefault")
            )
            Assert.Equal(TypeSymbol.Int32, unwrappedProp.Type)
            let unwrappedByName = Assert.Single(
                model.LookupMembers(offset, nullableInt, "UnwrappedOrDefault").OfType[PropertySymbol]()
            )
            Assert.True(SymbolEqualityComparer.Default.Equals(unwrappedProp, unwrappedByName))
            let uodTok = tree.Root.FindToken(source.IndexOf("opt.UnwrappedOrDefault", StringComparison.Ordinal) + 4)!!
            let uodSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(uodTok).Symbol)
            Assert.Equal(TypeSymbol.Int32, uodSym.Type)
            Assert.True(SymbolEqualityComparer.Default.Equals(unwrappedProp, uodSym))

            // Round-18 Finding 4: GetSymbolInfo on ref-returning extension property/indexer compound assignments
            // (`b.RefFirst += 1`, `b.RefFirst++`, `b[cast[byte](0)] += 2`) recovers the PropertySymbol.
            let refFirstLookup = Assert.Single(
                model.LookupMembers(offset, boxSymbol, "RefFirst").OfType[PropertySymbol]()
            )
            let refCompoundOffset = source.IndexOf("b.RefFirst += 1", StringComparison.Ordinal)
            var refCompoundNode SyntaxNode? = tree.Root.FindToken(refCompoundOffset)?.Parent
            while refCompoundNode != nil && !(refCompoundNode.Parent is ExpressionStatementSyntax) {
                refCompoundNode = refCompoundNode.Parent
            }
            Assert.NotNull(refCompoundNode)
            let refCompoundSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refCompoundNode!!).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(refFirstLookup, refCompoundSym))
            let refCompoundTok = tree.Root.FindToken(refCompoundOffset + 2)!!
            let refCompoundTokSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refCompoundTok).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(refFirstLookup, refCompoundTokSym))

            let refPostOffset = source.IndexOf("b.RefFirst++", StringComparison.Ordinal)
            var refPostNode SyntaxNode? = tree.Root.FindToken(refPostOffset)?.Parent
            while refPostNode != nil && !(refPostNode.Parent is ExpressionStatementSyntax) {
                refPostNode = refPostNode.Parent
            }
            Assert.NotNull(refPostNode)
            let refPostSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refPostNode!!).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(refFirstLookup, refPostSym))

            let refIdxCompoundOffset = source.IndexOf("b[cast[byte](0)] += 2", StringComparison.Ordinal)
            var refIdxCompoundNode SyntaxNode? = tree.Root.FindToken(refIdxCompoundOffset)?.Parent
            while refIdxCompoundNode != nil && !(refIdxCompoundNode.Parent is ExpressionStatementSyntax) {
                refIdxCompoundNode = refIdxCompoundNode.Parent
            }
            Assert.NotNull(refIdxCompoundNode)
            let refIdxCompoundSym = Assert.IsType[PropertySymbol](model.GetSymbolInfo(refIdxCompoundNode!!).Symbol)
            Assert.True(SymbolEqualityComparer.Default.Equals(refIdxReadSym, refIdxCompoundSym))

            // Round-21 Finding 1: LookupMembers validates the original symbolic receiver so `Cell[MyGsItem]`
            // (erased to `Cell<object>`) omits properties and indexers from `extension(ref Cell<object>)`,
            // while `Cell[object]` still exposes them.
            let itemCellTok = tree.Root.FindToken(source.IndexOf("let _ = itemCell", StringComparison.Ordinal) + 8)!!
            let itemCellVar = Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(itemCellTok).Symbol)
            let itemCellMembers = model.LookupMembers(offset, itemCellVar.Type)
            Assert.DoesNotContain(itemCellMembers, (m Symbol) -> m.Name == "RefObjWriteOnly")
            Assert.DoesNotContain(
                itemCellMembers.OfType[PropertySymbol](),
                (p PropertySymbol) -> p.IsIndexer && p.Name == "Item"
            )
            Assert.True(resolver.TryResolveType("ExtMeta6335.Cell`1", out var openCellClr))
            let objClr = resolver.GetCoreType("System.Object")
            let cellOfObject = ImportedTypeSymbol.GetConstructed(
                openCellClr.MakeGenericType([]Type{objClr}),
                openCellClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Object)
            )
            let objCellMembers = model.LookupMembers(offset, cellOfObject)
            Assert.Contains(objCellMembers.OfType[PropertySymbol](), (p PropertySymbol) -> p.Name == "RefObjWriteOnly")
            Assert.Contains(
                objCellMembers.OfType[PropertySymbol](),
                (p PropertySymbol) -> p.IsIndexer && p.Name == "Item"
            )

            // Round-22 Finding 1: LookupMembers validates generic constraints on recovered symbolic type arguments,
            // so `List[MyGsVal]` (struct) omits `where T : class` properties/indexers while `List[MyGsItem]` includes them.
            let valListTok = tree.Root.FindToken(source.IndexOf("let _ = valList", StringComparison.Ordinal) + 8)!!
            let valListVar = Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(valListTok).Symbol)
            let valListMembers = model.LookupMembers(offset, valListVar.Type)
            Assert.DoesNotContain(valListMembers, (m Symbol) -> m.Name == "FirstClassOrNull")
            Assert.DoesNotContain(
                valListMembers.OfType[PropertySymbol](),
                (p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == 1 && p.Parameters[0].Type == TypeSymbol.Bool
            )
            let clsListTok = tree.Root.FindToken(source.IndexOf("let _ = clsList", StringComparison.Ordinal) + 8)!!
            let clsListVar = Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(clsListTok).Symbol)
            let clsListMembers = model.LookupMembers(offset, clsListVar.Type)
            Assert.Contains(clsListMembers.OfType[PropertySymbol](), (p PropertySymbol) -> p.Name == "FirstClassOrNull")
            Assert.Contains(
                clsListMembers.OfType[PropertySymbol](),
                (p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == 1 && p.Parameters[0].Type == TypeSymbol.Bool
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func GenericFunctionPointerExtensionMembers_DiscoveredByReflectionAndHandleReaders() {
        let dir = CreateWorkDir("fnptr")
        try {
            const fnPtrSrc = `#nullable enable
using System.Collections.Generic;

namespace ExtFnPtr6335;

public static class FnPtrExtensions
{
    extension<T>(List<T> xs)
    {
        public static unsafe T ApplyManaged(delegate*<T, T> fn, T value) => fn(value);
        public static unsafe T ApplyCdecl(delegate* unmanaged[Cdecl]<T, T> fn, T value) => fn(value);
        public static unsafe int OverloadRefConv(ref delegate* unmanaged[Cdecl]<T, T> fn) => 1;
        public static unsafe int OverloadRefConv(ref delegate* unmanaged[Stdcall]<T, T> fn) => 2;
        public static unsafe int OverloadPtrConv(delegate* unmanaged[Cdecl]<T, T>* fn) => 3;
        public static unsafe int OverloadPtrConv(delegate* unmanaged[Stdcall]<T, T>* fn) => 4;
        public static unsafe int OverloadArrConv(delegate* unmanaged[Cdecl]<T, T>[] fns) => 5;
        public static unsafe int OverloadArrConv(delegate* unmanaged[Stdcall]<T, T>[] fns) => 6;
        public static unsafe int ApplyIn(delegate*<in T, T> fn) => 7;
        public static unsafe int ApplyRef(delegate*<ref T, T> fn) => 8;
        public unsafe delegate*<T, T> ManagedFnProp => null;
        public unsafe T this[delegate*<T, T> fn] => xs[0];
    }
}
`
            let assemblyPath = CompileCSharp15(dir, "ExtFnPtr6335", fnPtrSrc, allowUnsafe: true)
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ExtFnPtr6335")!!

            let disagreements = MetadataModelComparison.CompareFixture(resolver, set)
            Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

            Assert.True(resolver.TryResolveType("ExtFnPtr6335.FnPtrExtensions", out var holderType))
            let reflMembers = resolver.GetExtensionBlockMembers(holderType)
            Assert.Contains(reflMembers.AllStaticMethods, (m ImportedStaticExtensionMethod) -> m.Name == "ApplyManaged")
            Assert.Contains(reflMembers.AllStaticMethods, (m ImportedStaticExtensionMethod) -> m.Name == "ApplyCdecl")
            Assert.Contains(reflMembers.AllStaticMethods, (m ImportedStaticExtensionMethod) -> m.Name == "ApplyIn")
            Assert.Contains(reflMembers.AllStaticMethods, (m ImportedStaticExtensionMethod) -> m.Name == "ApplyRef")
            Assert.Contains(
                reflMembers.AllInstanceProperties,
                (p ImportedExtensionProperty) -> p.Name == "ManagedFnProp"
            )
            Assert.Single(reflMembers.InstanceIndexers)

            // Round-17 Finding 1: overloaded function-pointer signatures differing only by calling convention
            // under ref/pointer/array wrappers must map to distinct lowered implementation methods in BOTH readers.
            for overloadName in[]string{"OverloadRefConv", "OverloadPtrConv", "OverloadArrConv"} {
                let reflTokens = reflMembers
                    .AllStaticMethods
                    .Where((m ImportedStaticExtensionMethod) -> m.Name == overloadName)
                    .Select((m ImportedStaticExtensionMethod) -> m.Implementation.MetadataToken)
                    .Distinct()
                    .ToArray()
                Assert.Equal(2, reflTokens.Length)
            }

            Assert.True(module.TryGetDefinition("ExtFnPtr6335.FnPtrExtensions", out var holderHandle))
            let holderSymbol = module.GetTypeSymbol(holderHandle)
            let handleMembers = set.GetExtensionBlockMembers(holderSymbol)
            for overloadName in[]string{"OverloadRefConv", "OverloadPtrConv", "OverloadArrConv"} {
                let handleTokens = handleMembers
                    .StaticMethods
                    .Where((m MetadataStaticExtensionMethod) -> m.Name == overloadName)
                    .Select((m MetadataStaticExtensionMethod) -> MetadataTokens.GetToken(m.Implementation.Handle))
                    .Distinct()
                    .ToArray()
                Assert.Equal(2, handleTokens.Length)
            }
            Assert.Equal(
                ImportedExtensionBlockMetadata.Describe(reflMembers),
                ImportedExtensionBlockMetadata.Describe(handleMembers)
            )

            // Round-17 Finding 2: `delegate*<in T, T>` and `delegate*<ref T, T>` differ only by `modreq(InAttribute)`
            // inside the function-pointer parameter and must NOT match each other in either reader.
            let reflApplyIn = Assert.Single(
                reflMembers.AllStaticMethods,
                (m ImportedStaticExtensionMethod) -> m.Name == "ApplyIn"
            )
            let reflApplyRef = Assert.Single(
                reflMembers.AllStaticMethods,
                (m ImportedStaticExtensionMethod) -> m.Name == "ApplyRef"
            )
            let reflSkelInParam = ClrNullability.GetSignatureType(reflApplyIn.SkeletonMethod.GetParameters()[0])
            let reflImplInParam = ClrNullability.GetSignatureType(reflApplyIn.Implementation.GetParameters()[0])
            let reflImplRefParam = ClrNullability.GetSignatureType(reflApplyRef.Implementation.GetParameters()[0])
            Assert.True(
                ImportedExtensionBlockMetadata.ReflectionSignatureTypesMatch(reflSkelInParam, reflImplInParam, 1)
            )
            Assert.False(
                ImportedExtensionBlockMetadata.ReflectionSignatureTypesMatch(reflSkelInParam, reflImplRefParam, 1)
            )

            let metaApplyIn = Assert.Single(
                handleMembers.StaticMethods,
                (m MetadataStaticExtensionMethod) -> m.Name == "ApplyIn"
            )
            let metaApplyRef = Assert.Single(
                handleMembers.StaticMethods,
                (m MetadataStaticExtensionMethod) -> m.Name == "ApplyRef"
            )
            let metaSkelInParam = metaApplyIn.SkeletonMethod.Signature.Parameters[0].Type
            let metaImplInParam = metaApplyIn.Implementation.Signature.Parameters[0].Type
            let metaImplRefParam = metaApplyRef.Implementation.Signature.Parameters[0].Type
            Assert.True(ImportedExtensionBlockMetadata.MetadataSignatureTypesMatch(metaSkelInParam, metaImplInParam, 1))
            Assert.False(
                ImportedExtensionBlockMetadata.MetadataSignatureTypesMatch(metaSkelInParam, metaImplRefParam, 1)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_LookupMembers_ArgumentDependentGenericExtensionIndexers_PreservesOpenParamsAndChecksReceiverConstraints() {
        let dir = CreateWorkDir("issue6388-open-idx")
        try {
            const openIdxSrc = `#nullable enable
using System.Collections.Generic;

namespace ExtOpenIdx6388;

public class Box { }

public static class OpenIndexerExtensions
{
    extension<T>(Box b)
    {
        public T this[T key] => key;
    }

    extension<TKey>(Box b) where TKey : struct
    {
        public TKey this[TKey key, int tag] => key;
    }

    extension<TItem, TKey>(List<TItem> list) where TItem : class
    {
        public TItem this[TKey key] => list[0];
    }

    extension<TItem, TKey>(List<TItem> list) where TItem : struct
    {
        public TItem this[TKey key, bool flag] => list[0];
    }

    extension<TItem, TKey>(List<TItem> list) where TItem : IEnumerable<TKey>
    {
        public TItem this[TKey key, long marker] => list[0];
    }
}
`
            let assemblyPath = CompileCSharp15(dir, "ExtOpenIdx6388", openIdxSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{assemblyPath})
            const source = `package OpenIdxTest6388
import System.Collections.Generic
import ExtOpenIdx6388

func Inspect(b Box) {
    let _ = b
}`
            let tree = SyntaxTree.Parse(SourceText.From(source, "OpenIdxTest6388.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = b", StringComparison.Ordinal)

            Assert.True(resolver.TryResolveType("ExtOpenIdx6388.Box", out var boxClr))
            let boxSymbol = ImportedTypeSymbol.GetWithoutNullability(boxClr, NullabilityFreeReason.TypeStructure)
            let boxIndexers = model
                .LookupMembers(offset, boxSymbol, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.Equal(2, boxIndexers.Length)

            let singleParamIdx = Assert.Single(boxIndexers, (p PropertySymbol) -> p.Parameters.Length == 1)
            Assert.True(singleParamIdx.Type.ClrType?.IsGenericParameter == true)
            Assert.Equal("T", singleParamIdx.Type.Name)
            Assert.True(singleParamIdx.Parameters[0].Type.ClrType?.IsGenericParameter == true)
            Assert.Equal("T", singleParamIdx.Parameters[0].Type.Name)

            let constrainedArgIdx = Assert.Single(boxIndexers, (p PropertySymbol) -> p.Parameters.Length == 2)
            Assert.True(constrainedArgIdx.Type.ClrType?.IsGenericParameter == true)
            Assert.Equal("TKey", constrainedArgIdx.Type.Name)
            Assert.Equal(TypeSymbol.Int32, constrainedArgIdx.Parameters[1].Type)

            // Verify SymbolDisplay handles open argument-inferred indexers cleanly.
            for idx in boxIndexers {
                Assert.False(
                    string.IsNullOrEmpty(
                        GSharp
                            .Core
                            .CodeAnalysis
                            .Symbols
                            .Display
                            .SymbolDisplay
                            .ToDisplayString(idx, GSharp.Core.CodeAnalysis.Symbols.Display.SymbolDisplayFormat.Hover)
                    )
                )
            }

            // Receiver-derived constraint validation: List[string] surfaces class-constrained indexer only;
            // List[int32] surfaces struct-constrained indexer only.
            Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openListClr))
            let strClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")
            let listOfString = ImportedTypeSymbol.GetConstructed(
                openListClr.MakeGenericType([]Type{strClr}),
                openListClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let strListIndexers = model
                .LookupMembers(offset, listOfString, "Item")
                .OfType[PropertySymbol]()
                .Where(
                (p PropertySymbol) -> p.IsIndexer && p.Parameters.Any(
                    (param ParameterSymbol) -> param.Type.ClrType?.IsGenericParameter == true
                )
            )
                .ToArray()
            Assert.Equal(2, strListIndexers.Length)
            let strListIdx = Assert.Single(strListIndexers, (p PropertySymbol) -> p.Parameters.Length == 1)
            Assert.Equal(TypeSymbol.String, strListIdx.Type)
            Assert.Equal("TKey", strListIdx.Parameters[0].Type.Name)
            let strSeqIdx = Assert.Single(strListIndexers, (p PropertySymbol) -> p.Parameters.Length == 2)
            Assert.Equal(TypeSymbol.String, strSeqIdx.Type)
            Assert.Equal(TypeSymbol.Int64, strSeqIdx.Parameters[1].Type)

            let listOfInt = ImportedTypeSymbol.GetConstructed(
                openListClr.MakeGenericType([]Type{intClr}),
                openListClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            let intListIndexers = model
                .LookupMembers(offset, listOfInt, "Item")
                .OfType[PropertySymbol]()
                .Where(
                (p PropertySymbol) -> p.IsIndexer && p.Parameters.Any(
                    (param ParameterSymbol) -> param.Type.ClrType?.IsGenericParameter == true
                )
            )
                .ToArray()
            let intListIdx = Assert.Single(intListIndexers)
            Assert.Equal(TypeSymbol.Int32, intListIdx.Type)
            Assert.Equal(2, intListIdx.Parameters.Length)
            Assert.Equal("TKey", intListIdx.Parameters[0].Type.Name)
            Assert.Equal(TypeSymbol.Bool, intListIdx.Parameters[1].Type)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_LookupMembers_NullableValueTypeStaticExtensions_PreservesValueNullableIdentity() {
        let dir = CreateWorkDir("issue6388-nullable-static")
        try {
            const nullableStaticSrc = `#nullable enable
namespace ExtNullableStatic6388;

public struct Point
{
    public int X;
}

public static class NullableStaticExtensions
{
    extension(int?)
    {
        public static int NullableIntSeed => 42;
        public static int AddNullableSeed(int x) => 42 + x;
    }

    extension(int)
    {
        public static int PlainIntSeed => 7;
        public static int AddPlainSeed(int x) => 7 + x;
    }

    extension<T>(T?) where T : struct
    {
        public static T? GenericNullableEmpty => null;
        public static T GenericNullableOr(T fallback) => fallback;
    }

    extension(Point?)
    {
        public static Point NullablePointOrigin => default;
    }
}
`
            let assemblyPath = CompileCSharp15(dir, "ExtNullableStatic6388", nullableStaticSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{assemblyPath})
            const source = `package NullableStaticTest6388
import ExtNullableStatic6388

func Inspect(n int32?) {
    let _ = n
}`
            let tree = SyntaxTree.Parse(SourceText.From(source, "NullableStaticTest6388.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = n", StringComparison.Ordinal)

            let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
            let allNullableInt = model.LookupMembers(offset, nullableInt)
            let seedByAll = Assert.Single(
                allNullableInt.OfType[PropertySymbol]().Where((p PropertySymbol) -> p.Name == "NullableIntSeed")
            )
            Assert.True(seedByAll.IsStatic)
            Assert.Equal(TypeSymbol.Int32, seedByAll.Type)
            let seedByName = Assert.Single(
                model.LookupMembers(offset, nullableInt, "NullableIntSeed").OfType[PropertySymbol]()
            )
            Assert.True(SymbolEqualityComparer.Default.Equals(seedByAll, seedByName))

            let addByAll = Assert.Single(
                allNullableInt.OfType[ImportedFunctionSymbol]().Where(
                    (f ImportedFunctionSymbol) -> f.Name == "AddNullableSeed"
                )
            )
            Assert.Equal(TypeSymbol.Int32, addByAll.Type)
            let addByName = Assert.Single(
                model.LookupMembers(offset, nullableInt, "AddNullableSeed").OfType[ImportedFunctionSymbol]()
            )
            Assert.True(SymbolEqualityComparer.Default.Equals(addByAll, addByName))

            let genericEmpty = Assert.Single(
                model.LookupMembers(offset, nullableInt, "GenericNullableEmpty").OfType[PropertySymbol]()
            )
            Assert.True(genericEmpty.IsStatic)
            let genericEmptyType = Assert.IsType[NullableTypeSymbol](genericEmpty.Type)
            Assert.Equal(TypeSymbol.Int32, genericEmptyType.UnderlyingType)

            let genericOr = Assert.Single(
                model.LookupMembers(offset, nullableInt, "GenericNullableOr").OfType[ImportedFunctionSymbol]()
            )
            Assert.Equal(TypeSymbol.Int32, genericOr.Type)

            Assert.True(resolver.TryResolveType("ExtNullableStatic6388.Point", out var pointClr))
            let pointSymbol = ImportedTypeSymbol.GetWithoutNullability(pointClr, NullabilityFreeReason.TypeStructure)
            let nullablePoint = NullableTypeSymbol.Get(pointSymbol)
            let originProp = Assert.Single(
                model.LookupMembers(offset, nullablePoint, "NullablePointOrigin").OfType[PropertySymbol]()
            )
            Assert.True(originProp.IsStatic)
            Assert.Equal(pointSymbol, originProp.Type)

            // Negative isolation: Nullable<T> and T must NOT cross-surface each other's static extension members.
            Assert.Empty(model.LookupMembers(offset, TypeSymbol.Int32, "NullableIntSeed"))
            Assert.Empty(model.LookupMembers(offset, TypeSymbol.Int32, "AddNullableSeed"))
            Assert.Empty(model.LookupMembers(offset, TypeSymbol.Int32, "GenericNullableEmpty"))
            Assert.Empty(model.LookupMembers(offset, pointSymbol, "NullablePointOrigin"))
            Assert.Empty(model.LookupMembers(offset, nullableInt, "PlainIntSeed"))
            Assert.Empty(model.LookupMembers(offset, nullableInt, "AddPlainSeed"))

            let plainSeed = Assert.Single(
                model.LookupMembers(offset, TypeSymbol.Int32, "PlainIntSeed").OfType[PropertySymbol]()
            )
            Assert.True(plainSeed.IsStatic)
            Assert.Equal(TypeSymbol.Int32, plainSeed.Type)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R13_LookupMembers_ClosedInvariantNullableLeaf_RejectsNonNullReceiver() {
        let dir = CreateWorkDir("r13_closed_leaf")
        try {
            let libSrc = `#nullable enable
namespace ExtClosedLeaf13;

public interface IBox13<A, B> { }
public class DualBoxNonNull13 : IBox13<string, int>, IBox13<string, long> { }
public class DualBoxNullable13 : IBox13<string?, int>, IBox13<string?, long> { }

public static class ClosedLeafExt13
{
    extension<T, U>(T box) where T : IBox13<string?, U>
    {
        public U this[U key] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtClosedLeaf13", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtClosedLeaf13

class SrcBoxNonNull13 : IBox13[string, int32] { }
class SrcBoxNullable13 : IBox13[string?, int32] { }

func Probe(a DualBoxNonNull13, b DualBoxNullable13, sa SrcBoxNonNull13, sb SrcBoxNullable13) {
    let _ = a
    let _ = b
    let _ = sa
    let _ = sb
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "ClosedLeaf13.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = a", StringComparison.Ordinal)

            Assert.True(resolver.TryResolveType("ExtClosedLeaf13.DualBoxNonNull13", out var nonNullClr))
            Assert.True(resolver.TryResolveType("ExtClosedLeaf13.DualBoxNullable13", out var nullableClr))
            let nonNullSym = ImportedTypeSymbol.GetWithoutNullability(nonNullClr, NullabilityFreeReason.TypeStructure)
            let nullableSym = ImportedTypeSymbol.GetWithoutNullability(nullableClr, NullabilityFreeReason.TypeStructure)

            // Invariant IBox13<string, int>/IBox13<string, long> must NOT satisfy IBox13<string?, U> while U is open.
            let nonNullIndexers = model
                .LookupMembers(offset, nonNullSym, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.Empty(nonNullIndexers)

            // Invariant IBox13<string?, int>/IBox13<string?, long> MUST satisfy IBox13<string?, U> while U is open.
            let nullableIndexers = model
                .LookupMembers(offset, nullableSym, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.Single(nullableIndexers)

            // Constructed IBox13[string, int32] vs IBox13[string?, int32] directly exercise
            // MaySatisfyOpenTypeArgument closed-leaf validation while U stays open.
            Assert.True(resolver.TryResolveType("ExtClosedLeaf13.IBox13`2", out var openBoxClr))
            let stringClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")
            let closedBoxClr = openBoxClr.MakeGenericType([]Type{stringClr, intClr})
            let boxNonNullSym = ImportedTypeSymbol.GetConstructed(
                closedBoxClr,
                openBoxClr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
            )
            let boxNullableSym = ImportedTypeSymbol.GetConstructed(
                closedBoxClr,
                openBoxClr,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String), TypeSymbol.Int32)
            )
            let boxNonNullIndexers = model
                .LookupMembers(offset, boxNonNullSym, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.Empty(boxNonNullIndexers)
            let boxNullableIndexers = model
                .LookupMembers(offset, boxNullableSym, "Item")
                .OfType[PropertySymbol]()
                .Where((p PropertySymbol) -> p.IsIndexer)
                .ToArray()
            Assert.Single(boxNullableIndexers)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R14_LookupMembers_OpenGenericAndArrayNodeNullability_EnforcesVariance() {
        let dir = CreateWorkDir("r14_open_node_null")
        try {
            let libSrc = `#nullable enable
using System.Collections.Generic;

namespace ExtOpenNode14;

public interface IBox14<A, B> { }
public interface IProd14<out A> { }
public interface ICons14<in A> { }

public class NonNullListBox14 : IBox14<List<string>, int>, IBox14<List<long>, int> { }
public class NullableListBox14 : IBox14<List<string>?, int>, IBox14<List<long>?, int> { }

public class NonNullArrBox14 : IBox14<string[], int>, IBox14<long[], int> { }
public class NullableArrBox14 : IBox14<string[]?, int>, IBox14<long[]?, int> { }

public class NullableListProd14 : IProd14<List<string>?>, IProd14<List<long>?> { }
public class NonNullListProd14 : IProd14<List<string>>, IProd14<List<long>> { }

public class NonNullListCons14 : ICons14<List<string>>, ICons14<List<long>> { }
public class NullableListCons14 : ICons14<List<string>?>, ICons14<List<long>?> { }

public static class OpenNodeExt14
{
    extension<T, U>(T box) where T : IBox14<List<U>?, int>
    {
        public U this[U key] => key;
    }

    extension<T, U>(T box) where T : IBox14<U[]?, int>
    {
        public U this[U key, int tag] => key;
    }

    extension<T, U>(T prod) where T : IProd14<List<U>>
    {
        public U this[U key, long tag] => key;
    }

    extension<T, U>(T cons) where T : ICons14<List<U>?>
    {
        public U this[U key, bool tag] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtOpenNode14", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtOpenNode14

func Probe(a NonNullListBox14) {
    let _ = a
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "OpenNode14.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = a", StringComparison.Ordinal)

            let LookupItemCount = func (fullName string) int32 {
                Assert.True(resolver.TryResolveType(fullName, out var clr))
                let sym = ImportedTypeSymbol.GetWithoutNullability(clr, NullabilityFreeReason.TypeStructure)
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer)
                    .Count()
            }

            // Invariant open generic node `List<U>?`: rejects `List<string>`, accepts `List<string>?`.
            Assert.Equal(0, LookupItemCount("ExtOpenNode14.NonNullListBox14"))
            Assert.Equal(1, LookupItemCount("ExtOpenNode14.NullableListBox14"))

            // Invariant open array node `U[]?`: rejects `string[]`, accepts `string[]?`.
            Assert.Equal(0, LookupItemCount("ExtOpenNode14.NonNullArrBox14"))
            Assert.Equal(1, LookupItemCount("ExtOpenNode14.NullableArrBox14"))

            // Covariant open generic node `IProd<List<U>>`: rejects `IProd<List<string>?>`, accepts `IProd<List<string>>`.
            Assert.Equal(0, LookupItemCount("ExtOpenNode14.NullableListProd14"))
            Assert.Equal(1, LookupItemCount("ExtOpenNode14.NonNullListProd14"))

            // Contravariant open generic node `ICons<List<U>?>`: rejects `ICons<List<string>>`, accepts `ICons<List<string>?>`.
            Assert.Equal(0, LookupItemCount("ExtOpenNode14.NonNullListCons14"))
            Assert.Equal(1, LookupItemCount("ExtOpenNode14.NullableListCons14"))

            // Constructed generic receivers directly exercise `MaySatisfyOpenTypeArgument` open-node
            // variance-aware nullability while `U` remains open (no CLR-only prefilter shortcut).
            Assert.True(resolver.TryResolveType("ExtOpenNode14.IBox14`2", out var openBox14))
            Assert.True(resolver.TryResolveType("ExtOpenNode14.IProd14`1", out var openProd14))
            Assert.True(resolver.TryResolveType("ExtOpenNode14.ICons14`1", out var openCons14))
            Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openList14))
            let strClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")
            let listStrClr = openList14.MakeGenericType([]Type{strClr})
            let arrStrClr = strClr.MakeArrayType()
            let listStrSym = ImportedTypeSymbol.GetConstructed(
                listStrClr,
                openList14,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let nullableListStrSym = NullableTypeSymbol.Get(listStrSym)
            let arrStrSym = SliceTypeSymbol.Get(TypeSymbol.String)
            let nullableArrStrSym = NullableTypeSymbol.Get(arrStrSym)

            let LookupSymCount = func (sym TypeSymbol) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer)
                    .Count()
            }

            let boxListNonNull = ImportedTypeSymbol.GetConstructed(
                openBox14.MakeGenericType([]Type{listStrClr, intClr}),
                openBox14,
                ImmutableArray.Create[TypeSymbol](listStrSym, TypeSymbol.Int32)
            )
            let boxListNullable = ImportedTypeSymbol.GetConstructed(
                openBox14.MakeGenericType([]Type{listStrClr, intClr}),
                openBox14,
                ImmutableArray.Create[TypeSymbol](nullableListStrSym, TypeSymbol.Int32)
            )
            Assert.Equal(0, LookupSymCount(boxListNonNull))
            Assert.Equal(1, LookupSymCount(boxListNullable))

            let boxArrNonNull = ImportedTypeSymbol.GetConstructed(
                openBox14.MakeGenericType([]Type{arrStrClr, intClr}),
                openBox14,
                ImmutableArray.Create[TypeSymbol](arrStrSym, TypeSymbol.Int32)
            )
            let boxArrNullable = ImportedTypeSymbol.GetConstructed(
                openBox14.MakeGenericType([]Type{arrStrClr, intClr}),
                openBox14,
                ImmutableArray.Create[TypeSymbol](nullableArrStrSym, TypeSymbol.Int32)
            )
            Assert.Equal(0, LookupSymCount(boxArrNonNull))
            Assert.Equal(1, LookupSymCount(boxArrNullable))

            let prodNullable = ImportedTypeSymbol.GetConstructed(
                openProd14.MakeGenericType([]Type{listStrClr}),
                openProd14,
                ImmutableArray.Create[TypeSymbol](nullableListStrSym)
            )
            let prodNonNull = ImportedTypeSymbol.GetConstructed(
                openProd14.MakeGenericType([]Type{listStrClr}),
                openProd14,
                ImmutableArray.Create[TypeSymbol](listStrSym)
            )
            Assert.Equal(0, LookupSymCount(prodNullable))
            Assert.Equal(1, LookupSymCount(prodNonNull))

            let consNonNull = ImportedTypeSymbol.GetConstructed(
                openCons14.MakeGenericType([]Type{listStrClr}),
                openCons14,
                ImmutableArray.Create[TypeSymbol](listStrSym)
            )
            let consNullable = ImportedTypeSymbol.GetConstructed(
                openCons14.MakeGenericType([]Type{listStrClr}),
                openCons14,
                ImmutableArray.Create[TypeSymbol](nullableListStrSym)
            )
            Assert.Equal(0, LookupSymCount(consNonNull))
            Assert.Equal(1, LookupSymCount(consNullable))

            // Directional platform nullability (`List<string>!` oblivious node):
            // must NOT satisfy covariant non-null `IProd14<List<U>>` or invariant `IBox14<List<U>?, int>`.
            let platformListStrSym = PlatformTypeSymbol.Get(listStrSym)
            let prodPlatform = ImportedTypeSymbol.GetConstructed(
                openProd14.MakeGenericType([]Type{listStrClr}),
                openProd14,
                ImmutableArray.Create[TypeSymbol](platformListStrSym)
            )
            Assert.Equal(0, LookupSymCount(prodPlatform))
            let boxPlatform = ImportedTypeSymbol.GetConstructed(
                openBox14.MakeGenericType([]Type{listStrClr, intClr}),
                openBox14,
                ImmutableArray.Create[TypeSymbol](platformListStrSym, TypeSymbol.Int32)
            )
            Assert.Equal(0, LookupSymCount(boxPlatform))
            let consPlatform = ImportedTypeSymbol.GetConstructed(
                openCons14.MakeGenericType([]Type{listStrClr}),
                openCons14,
                ImmutableArray.Create[TypeSymbol](platformListStrSym)
            )
            Assert.Equal(1, LookupSymCount(consPlatform))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R16_LookupMembers_PlatformLeafAndBoundParamAndInvariantOpenNode_StrictlyRejected() {
        let dir = CreateWorkDir("r16_platform_strict")
        try {
            let libSrc = `#nullable enable
using System.Collections.Generic;

namespace ExtPlatform16;

public interface IBox16<A, B> { }
public interface IWrap16<T, W> { }

public static class PlatformLeafExt16
{
    extension<T, U>(T box) where T : IBox16<string, U>
    {
        public U this[U key] => key;
    }

    extension<T, W, U>(IWrap16<T, W> wrap) where T : IBox16<W, U>
    {
        public U this[U key, int tag] => key;
    }
}

#nullable disable
public static class ObliviousOpenNodeExt16
{
    extension<T, U>(T box) where T : IBox16<List<U>, int>
    {
        public U this[U key, long tag] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtPlatform16", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtPlatform16

func Probe() {
    let _ = 1
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "Platform16.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = 1", StringComparison.Ordinal)

            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }

            Assert.True(resolver.TryResolveType("ExtPlatform16.IBox16`2", out var openBox16))
            Assert.True(resolver.TryResolveType("ExtPlatform16.IWrap16`2", out var openWrap16))
            Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openList16))
            let strClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")
            let listStrClr = openList16.MakeGenericType([]Type{strClr})
            let platStr = PlatformTypeSymbol.Get(TypeSymbol.String)

            // 1. Closed invariant leaf `IBox16<string, U>`: must reject `IBox16[string!, int32]`, accept `IBox16[string, int32]`.
            let boxStrIntClr = openBox16.MakeGenericType([]Type{strClr, intClr})
            let boxPlatStr = ImportedTypeSymbol.GetConstructed(
                boxStrIntClr,
                openBox16,
                ImmutableArray.Create[TypeSymbol](platStr, TypeSymbol.Int32)
            )
            let boxExactStr = ImportedTypeSymbol.GetConstructed(
                boxStrIntClr,
                openBox16,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
            )
            Assert.Equal(0, LookupCount(boxPlatStr, 1))
            Assert.Equal(1, LookupCount(boxExactStr, 1))

            // 2. Bound generic parameter `IBox16<W, U>` with `W = string`: must reject `IWrap16[IBox16[string!, int32], string]`, accept `IWrap16[IBox16[string, int32], string]`.
            let wrapClr = openWrap16.MakeGenericType([]Type{boxStrIntClr, strClr})
            let wrapPlatStr = ImportedTypeSymbol.GetConstructed(
                wrapClr,
                openWrap16,
                ImmutableArray.Create[TypeSymbol](boxPlatStr, TypeSymbol.String)
            )
            let wrapExactStr = ImportedTypeSymbol.GetConstructed(
                wrapClr,
                openWrap16,
                ImmutableArray.Create[TypeSymbol](boxExactStr, TypeSymbol.String)
            )
            Assert.Equal(0, LookupCount(wrapPlatStr, 2))
            Assert.Equal(1, LookupCount(wrapExactStr, 2))

            // 3. Invariant open node `IBox16<List<U>!, int>` (#nullable disable): strictly rejects non-platform `List[string]`, accepts `List[string]!`.
            let listStrSym = ImportedTypeSymbol.GetConstructed(
                listStrClr,
                openList16,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let platListStrSym = PlatformTypeSymbol.Get(listStrSym)
            let boxNonPlatList = ImportedTypeSymbol.GetConstructed(
                openBox16.MakeGenericType([]Type{listStrClr, intClr}),
                openBox16,
                ImmutableArray.Create[TypeSymbol](listStrSym, TypeSymbol.Int32)
            )
            let boxPlatList = ImportedTypeSymbol.GetConstructed(
                openBox16.MakeGenericType([]Type{listStrClr, intClr}),
                openBox16,
                ImmutableArray.Create[TypeSymbol](platListStrSym, TypeSymbol.Int32)
            )
            Assert.Equal(0, LookupCount(boxNonPlatList, 2))
            Assert.Equal(1, LookupCount(boxPlatList, 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R17_LookupMembers_ContravariantOpenGenericSupertype_AndCovariantBoundArray() {
        let dir = CreateWorkDir("r17_contra_array")
        try {
            let libSrc = `#nullable enable
using System.Collections.Generic;

namespace ExtContraArr17;

public interface ICons17<in A> { }
public sealed class ClrStrCons17 : ICons17<string> { }
public interface IProd17<out A, out B> { }
public interface IWrap17<T, W> { }

public static class ContraArrExt17
{
    extension<T, U>(T c) where T : ICons17<List<U>>
    {
        public U this[U key] => key;
    }

    extension<T, W, U>(IWrap17<T, W> w) where T : IProd17<W, U>
    {
        public U this[U key, int tag] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtContraArr17", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtContraArr17

class MyGsItem17 { }
class GsStrCons17 : ICons17[string] { }
class GsCustomCons17 : ICons17[MyGsItem17] { }
class GsObjCons17 : ICons17[object] { }

func Probe() {
    let s = GsStrCons17()
    let c = GsCustomCons17()
    let o = GsObjCons17()
    let _ = s
    let _ = c
    let _ = o
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "ContraArr17.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = s", StringComparison.Ordinal)
            let gsStrType = Assert.IsType[StructSymbol](Assert.Single(model.LookupSymbols(offset, "GsStrCons17")))
            let gsCustomType = Assert.IsType[StructSymbol](Assert.Single(model.LookupSymbols(offset, "GsCustomCons17")))
            let gsObjType = Assert.IsType[StructSymbol](Assert.Single(model.LookupSymbols(offset, "GsObjCons17")))

            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }

            Assert.True(resolver.TryResolveType("ExtContraArr17.ICons17`1", out var openCons17))
            Assert.True(resolver.TryResolveType("ExtContraArr17.ClrStrCons17", out var clrStrCons17))
            Assert.True(resolver.TryResolveType("ExtContraArr17.IProd17`2", out var openProd17))
            Assert.True(resolver.TryResolveType("ExtContraArr17.IWrap17`2", out var openWrap17))
            Assert.True(resolver.TryResolveType("System.Collections.Generic.IEnumerable`1", out var openEnum))
            Assert.True(resolver.TryResolveType("System.Collections.Generic.IDictionary`2", out var openDict))
            let strClr = resolver.GetCoreType("System.String")
            let objClr = resolver.GetCoreType("System.Object")
            let intClr = resolver.GetCoreType("System.Int32")

            // 1. Contravariant `ICons17<List<U>>`: rejects sealed `string` and unrelated `IDictionary<string, int>`,
            // accepts `object` and `IEnumerable<object>`.
            let consStr = ImportedTypeSymbol.GetConstructed(
                openCons17.MakeGenericType([]Type{strClr}),
                openCons17,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let consObj = ImportedTypeSymbol.GetConstructed(
                openCons17.MakeGenericType([]Type{objClr}),
                openCons17,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Object)
            )
            let enumObjClr = openEnum.MakeGenericType([]Type{objClr})
            let enumObjSym = ImportedTypeSymbol.GetConstructed(
                enumObjClr,
                openEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Object)
            )
            let consEnumObj = ImportedTypeSymbol.GetConstructed(
                openCons17.MakeGenericType([]Type{enumObjClr}),
                openCons17,
                ImmutableArray.Create[TypeSymbol](enumObjSym)
            )
            let dictClr = openDict.MakeGenericType([]Type{strClr, intClr})
            let dictSym = ImportedTypeSymbol.GetConstructed(
                dictClr,
                openDict,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
            )
            let consDict = ImportedTypeSymbol.GetConstructed(
                openCons17.MakeGenericType([]Type{dictClr}),
                openCons17,
                ImmutableArray.Create[TypeSymbol](dictSym)
            )
            let clrStrConsSym = ImportedTypeSymbol.GetWithoutNullability(
                clrStrCons17,
                NullabilityFreeReason.TypeStructure
            )
            Assert.Equal(0, LookupCount(clrStrConsSym, 1))
            Assert.Equal(0, LookupCount(gsCustomType, 1))
            Assert.Equal(0, LookupCount(gsStrType, 1))
            Assert.Equal(1, LookupCount(gsObjType, 1))
            Assert.Equal(0, LookupCount(consStr, 1))
            Assert.Equal(0, LookupCount(consDict, 1))
            Assert.Equal(1, LookupCount(consObj, 1))
            Assert.Equal(1, LookupCount(consEnumObj, 1))

            // 2. Covariant bound array `IProd17<W, U>` with `W = []object` and open `U`:
            // accepts `IProd17<[]string, int>`, rejects `IProd17<[]string?, int>` (element nullability mismatch).
            let strArrClr = strClr.MakeArrayType()
            let objArrClr = objClr.MakeArrayType()
            let prodStrArr = ImportedTypeSymbol.GetConstructed(
                openProd17.MakeGenericType([]Type{strArrClr, intClr}),
                openProd17,
                ImmutableArray.Create[TypeSymbol](SliceTypeSymbol.Get(TypeSymbol.String), TypeSymbol.Int32)
            )
            let prodNullStrArr = ImportedTypeSymbol.GetConstructed(
                openProd17.MakeGenericType([]Type{strArrClr, intClr}),
                openProd17,
                ImmutableArray.Create[TypeSymbol](
                    SliceTypeSymbol.Get(NullableTypeSymbol.Get(TypeSymbol.String)),
                    TypeSymbol.Int32
                )
            )
            let objArrSym = SliceTypeSymbol.Get(TypeSymbol.Object)
            let wrapOk = ImportedTypeSymbol.GetConstructed(
                openWrap17.MakeGenericType([]Type{openProd17.MakeGenericType([]Type{strArrClr, intClr}), objArrClr}),
                openWrap17,
                ImmutableArray.Create[TypeSymbol](prodStrArr, objArrSym)
            )
            let wrapBadNull = ImportedTypeSymbol.GetConstructed(
                openWrap17.MakeGenericType([]Type{openProd17.MakeGenericType([]Type{strArrClr, intClr}), objArrClr}),
                openWrap17,
                ImmutableArray.Create[TypeSymbol](prodNullStrArr, objArrSym)
            )
            Assert.Equal(1, LookupCount(wrapOk, 2))
            Assert.Equal(0, LookupCount(wrapBadNull, 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R18_LookupMembers_OpenArrayRankAndBoundElem_InheritedNullability_AndStructConstraint() {
        let dir = CreateWorkDir("r18_open_contra")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR18Meta;

public interface ICons18<in A> { }
public interface IConsPair18<in A, out B> { }
public interface IWrap18<T, W> { }

public sealed class ClrArr2DCons18 : ICons18<object[,]> { }
public sealed class ClrArr3DCons18 : ICons18<object[,,]> { }
public sealed class ClrArraySuperCons18 : ICons18<Array> { }
public sealed class ClrObjArrPairCons18 : IConsPair18<object[], int> { }

public class DerivedNullList18<U> : List<string?> { }
public sealed class ClrNonNullEnumCons18 : ICons18<IEnumerable<string>> { }
public sealed class ClrNullableEnumCons18 : ICons18<IEnumerable<string?>> { }

public sealed class ClrObjEnumCons18 : ICons18<IEnumerable<object>> { }
public sealed class ClrIntEnumCons18 : ICons18<IEnumerable<int>> { }
public sealed class ClrObjSuperCons18 : ICons18<object> { }

public static class R18MetaExt
{
    // 1. Open rank-3 array: rejects rank-2 object[,], accepts rank-3 object[,,] and System.Array.
    extension<T, U>(T c) where T : ICons18<U[,,]>
    {
        public U this[U key] => key;
    }

    // 2. Contravariant bound-element array W[] with open U: rejects W = int against object[], accepts W = string.
    extension<T, W, U>(IWrap18<T, W> w) where T : IConsPair18<W[], U>
    {
        public U this[U key, int tag] => key;
    }

    // 3. Inherited nullability on DerivedNullList18<U> : List<string?> -> IEnumerable<string?>:
    // rejects IEnumerable<string>, accepts IEnumerable<string?>.
    extension<T, U>(T c) where T : ICons18<DerivedNullList18<U>>
    {
        public U this[U key, int a, int b] => key;
    }

    // 4. Open U : struct cannot satisfy IEnumerable<object> via covariance; accepts IEnumerable<int> and object.
    extension<T, U>(T c) where T : ICons18<List<U>> where U : struct
    {
        public U this[U key, int a, int b, int d] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR18Meta", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtR18Meta

func Probe() {
    let _ = 1
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "Meta18.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = 1", StringComparison.Ordinal)

            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // 1. Open array rank mismatch: rank-2 object[,] rejected, rank-3 object[,,] and Array accepted.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR18Meta.ClrArr2DCons18"), 1))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR18Meta.ClrArr3DCons18"), 1))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR18Meta.ClrArraySuperCons18"), 1))

            // 2. Contravariant bound-element array W[] vs object[]: W = int rejected, W = object accepted.
            Assert.True(resolver.TryResolveType("ExtR18Meta.IWrap18`2", out var openWrap18))
            Assert.True(resolver.TryResolveType("ExtR18Meta.ClrObjArrPairCons18", out var objArrPairClr))
            let objArrPairSym = ImportedTypeSymbol.GetWithoutNullability(
                objArrPairClr,
                NullabilityFreeReason.TypeStructure
            )
            let intClr = resolver.GetCoreType("System.Int32")
            let objClr = resolver.GetCoreType("System.Object")
            let wrapBadIntArr = ImportedTypeSymbol.GetConstructed(
                openWrap18.MakeGenericType([]Type{objArrPairClr, intClr}),
                openWrap18,
                ImmutableArray.Create[TypeSymbol](objArrPairSym, TypeSymbol.Int32)
            )
            let wrapOkObjArr = ImportedTypeSymbol.GetConstructed(
                openWrap18.MakeGenericType([]Type{objArrPairClr, objClr}),
                openWrap18,
                ImmutableArray.Create[TypeSymbol](objArrPairSym, TypeSymbol.Object)
            )
            Assert.Equal(0, LookupCount(wrapBadIntArr, 2))
            Assert.Equal(1, LookupCount(wrapOkObjArr, 2))

            // 3. Inherited nullability preserved: DerivedNullList18<U> : List<string?> rejects IEnumerable<string>.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR18Meta.ClrNonNullEnumCons18"), 3))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR18Meta.ClrNullableEnumCons18"), 3))

            // 4. U : struct rejects covariant IEnumerable<object>, accepts IEnumerable<int> and object.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR18Meta.ClrObjEnumCons18"), 4))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR18Meta.ClrIntEnumCons18"), 4))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR18Meta.ClrObjSuperCons18"), 4))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R19_LookupMembers_OpenParamBoundsAndNullability_AndActualTypeParamConflict() {
        let dir = CreateWorkDir("r19_open_bounds")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR19Meta;

public interface IBox19<A> { }

public static class R19MetaExt
{
    // 1. Open U : Exception (non-null): rejects string & Exception?, accepts ArgumentException.
    extension<T, U>(T b) where T : IBox19<U> where U : Exception
    {
        public U this[U key] => key;
    }

    // 2. Open U : class (non-null): rejects string? & XStruct, accepts string & XClass.
    extension<T, U>(T b) where T : IBox19<U> where U : class
    {
        public U this[U key, int tag] => key;
    }

    // 3. Open U : class? (nullable): accepts string?.
    extension<T, U>(T b) where T : IBox19<U> where U : class?
    {
        public U this[U key, int a, int b2] => key;
    }

    // 4. Open U : struct: rejects XClass, accepts XStruct.
    extension<T, U>(T b) where T : IBox19<U> where U : struct
    {
        public U this[U key, int a, int b2, int c] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR19Meta", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import ExtR19Meta

class GsBox19[A] : IBox19[A] { }

func Probe[XClass class, XStruct struct](a GsBox19[XClass], b GsBox19[XStruct]) {
    let _ = a
    let _ = b
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "Meta19.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = a", StringComparison.Ordinal)

            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }

            Assert.True(resolver.TryResolveType("ExtR19Meta.IBox19`1", out var openBox19))
            let strClr = resolver.GetCoreType("System.String")
            let exClr = resolver.GetCoreType("System.Exception")
            let argExClr = resolver.GetCoreType("System.ArgumentException")

            let boxStr = ImportedTypeSymbol.GetConstructed(
                openBox19.MakeGenericType([]Type{strClr}),
                openBox19,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            let boxNullStr = ImportedTypeSymbol.GetConstructed(
                openBox19.MakeGenericType([]Type{strClr}),
                openBox19,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
            )
            let boxNullEx = ImportedTypeSymbol.GetConstructed(
                openBox19.MakeGenericType([]Type{exClr}),
                openBox19,
                ImmutableArray.Create[TypeSymbol](
                    NullableTypeSymbol.Get(
                        ImportedTypeSymbol.GetWithoutNullability(exClr, NullabilityFreeReason.TypeStructure)
                    )
                )
            )
            let boxArgEx = ImportedTypeSymbol.GetConstructed(
                openBox19.MakeGenericType([]Type{argExClr}),
                openBox19,
                ImmutableArray.Create[TypeSymbol](
                    ImportedTypeSymbol.GetWithoutNullability(argExClr, NullabilityFreeReason.TypeStructure)
                )
            )

            // 1. Open U : Exception: rejects string and Exception?, accepts ArgumentException.
            Assert.Equal(0, LookupCount(boxStr, 1))
            Assert.Equal(0, LookupCount(boxNullEx, 1))
            Assert.Equal(1, LookupCount(boxArgEx, 1))

            // 2. Open U : class (non-null) vs U : class? (nullable).
            Assert.Equal(0, LookupCount(boxNullStr, 2))
            Assert.Equal(1, LookupCount(boxStr, 2))
            Assert.Equal(1, LookupCount(boxNullStr, 3))

            // 3. Actual symbolic TypeParameterSymbol conflict: XStruct vs U : class (0), XClass vs U : class (1) / U : struct (0), int32 vs U : struct (1).
            let intClr = resolver.GetCoreType("System.Int32")
            let boxInt = ImportedTypeSymbol.GetConstructed(
                openBox19.MakeGenericType([]Type{intClr}),
                openBox19,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            let aParam = Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, "a")))
            let bParam = Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, "b")))
            Assert.Equal(0, LookupCount(aParam.Type, 4))
            Assert.Equal(1, LookupCount(boxInt, 4))
            Assert.Equal(1, LookupCount(aParam.Type, 2))
            Assert.Equal(0, LookupCount(bParam.Type, 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R20_LookupMembers_ProvisionalBindings_NewConstraint_TpNullabilityAndBounds_SelfRef_AndSealedContra() {
        let dir = CreateWorkDir("r20_provisional_bounds")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;

namespace ExtR20Meta;

public interface IPair20<A, B> { }
public interface IBox20<A> { }
public interface ICons20<in A> { }

public sealed class NoDefault20 { public NoDefault20(int x) { } }
public sealed class HasDefault20 { public HasDefault20() { } }

public sealed class SelfSeq20 : IEnumerable<SelfSeq20>
{
    public IEnumerator<SelfSeq20> GetEnumerator() { yield break; }
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}

public sealed class MultiPair20 : IPair20<string, string?>, IPair20<int, int> { }
public sealed class ClrStrCons20 : ICons20<string> { }
public sealed class ClrObjCons20 : ICons20<object> { }

public static class R20MetaExt
{
    // 1. Repeated open U in IPair20<U, U> requires consistent invariant binding per projection.
    extension<T, U>(T p) where T : IPair20<U, U>
    {
        public U this[U key] => key;
    }

    // 2. Open U : new() requires accessible parameterless constructor.
    extension<T, U>(T b) where T : IBox20<U> where U : new()
    {
        public U this[U key, int a] => key;
    }

    // 3. Open U : class (non-null) rejects X : class?; U : Exception rejects X : Stream.
    extension<T, U>(T b) where T : IBox20<U> where U : class
    {
        public U this[U key, int a, int b2] => key;
    }
    extension<T, U>(T b) where T : IBox20<U> where U : Exception
    {
        public U this[U key, int a, int b2, int c] => key;
    }

    // 4. Self-referential U : IEnumerable<U> rejects int, accepts SelfSeq20.
    extension<T, U>(T b) where T : IBox20<U> where U : IEnumerable<U>
    {
        public U this[U key, int a, int b2, int c, int d] => key;
    }

    // 5. Sealed contravariant ICons20<string> rejects U : IDisposable, accepts U : IComparable<string>.
    extension<T, U>(T c) where T : ICons20<U> where U : IDisposable
    {
        public U this[U key, int a, int b2, int c2, int d, int e] => key;
    }
    extension<T, U>(T c) where T : ICons20<U> where U : IComparable<string>
    {
        public U this[U key, int a, int b2, int c2, int d, int e, int f] => key;
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR20Meta", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const source = `package main
import System
import ExtR20Meta

class GsBox20[A] : IBox20[A] { }

func Probe[XNullClass class?, XNoNew class, XHasNew class init()](
    n GsBox20[XNullClass],
    noNew GsBox20[XNoNew],
    hasNew GsBox20[XHasNew]
) {
    let _ = n
    let _ = noNew
    let _ = hasNew
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "Meta20.gs"))
            let compilation = Compilation(resolver, tree)
            let model = compilation.GetSemanticModel(tree)
            let offset = source.IndexOf("let _ = n", StringComparison.Ordinal)

            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            Assert.True(resolver.TryResolveType("ExtR20Meta.IPair20`2", out var openPair20))
            Assert.True(resolver.TryResolveType("ExtR20Meta.IBox20`1", out var openBox20))
            Assert.True(resolver.TryResolveType("ExtR20Meta.NoDefault20", out var noDefClr))
            Assert.True(resolver.TryResolveType("ExtR20Meta.HasDefault20", out var hasDefClr))
            Assert.True(resolver.TryResolveType("ExtR20Meta.SelfSeq20", out var selfSeqClr))
            let strClr = resolver.GetCoreType("System.String")
            let intClr = resolver.GetCoreType("System.Int32")

            // 1. IPair20<U, U>: rejects IPair20<string, string?>, accepts IPair20<string, string> & MultiPair20.
            let pairMismatch = ImportedTypeSymbol.GetConstructed(
                openPair20.MakeGenericType([]Type{strClr, strClr}),
                openPair20,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, NullableTypeSymbol.Get(TypeSymbol.String))
            )
            let pairMatch = ImportedTypeSymbol.GetConstructed(
                openPair20.MakeGenericType([]Type{strClr, strClr}),
                openPair20,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.String)
            )
            Assert.Equal(0, LookupCount(pairMismatch, 1))
            Assert.Equal(1, LookupCount(pairMatch, 1))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR20Meta.MultiPair20"), 1))

            // 2. U : new(): rejects NoDefault20, accepts HasDefault20.
            let boxNoDef = ImportedTypeSymbol.GetConstructed(
                openBox20.MakeGenericType([]Type{noDefClr}),
                openBox20,
                ImmutableArray.Create[TypeSymbol](
                    ImportedTypeSymbol.GetWithoutNullability(noDefClr, NullabilityFreeReason.TypeStructure)
                )
            )
            let boxHasDef = ImportedTypeSymbol.GetConstructed(
                openBox20.MakeGenericType([]Type{hasDefClr}),
                openBox20,
                ImmutableArray.Create[TypeSymbol](
                    ImportedTypeSymbol.GetWithoutNullability(hasDefClr, NullabilityFreeReason.TypeStructure)
                )
            )
            Assert.Equal(0, LookupCount(boxNoDef, 2))
            Assert.Equal(1, LookupCount(boxHasDef, 2))

            // 3. Symbolic TypeParameterSymbol nullability & new() constraint: XNullClass vs U : class (0),
            // XNoNew vs U : class (1) and U : new() (0), XHasNew vs U : new() (1).
            let nParam = Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, "n")))
            let noNewParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "noNew"))
            )
            let hasNewParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "hasNew"))
            )
            Assert.Equal(0, LookupCount(nParam.Type, 3))
            Assert.Equal(1, LookupCount(noNewParam.Type, 3))
            Assert.Equal(0, LookupCount(noNewParam.Type, 2))
            Assert.Equal(1, LookupCount(hasNewParam.Type, 2))

            // 4. Self-referential U : IEnumerable<U>: rejects int32, accepts SelfSeq20.
            let boxInt = ImportedTypeSymbol.GetConstructed(
                openBox20.MakeGenericType([]Type{intClr}),
                openBox20,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            let boxSelfSeq = ImportedTypeSymbol.GetConstructed(
                openBox20.MakeGenericType([]Type{selfSeqClr}),
                openBox20,
                ImmutableArray.Create[TypeSymbol](
                    ImportedTypeSymbol.GetWithoutNullability(selfSeqClr, NullabilityFreeReason.TypeStructure)
                )
            )
            Assert.Equal(0, LookupCount(boxInt, 5))
            Assert.Equal(1, LookupCount(boxSelfSeq, 5))

            // 5. Sealed contravariant ICons20<string>: rejects U : IDisposable, accepts U : IComparable<string>;
            // unsealed ICons20<object> accepts U : IDisposable.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR20Meta.ClrStrCons20"), 6))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR20Meta.ClrObjCons20"), 6))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR20Meta.ClrStrCons20"), 7))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R21_LookupMembers_CrossBoundConstraints_NullableInvariantOpen_VariantBoundsAndPinch_AndForwardedNew() {
        let dir = CreateWorkDir("issue6388-r21-open-constraints")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR21Meta
{
    public interface IBox21<A> { }
    public interface ITag21<B> { }
    public interface IPair21<A, B> { }
    public interface IMixed21<in A, out B> { }
    public interface ICov21<out A> { }
    public abstract class AbstractBase21
    {
        public AbstractBase21() { }
    }
    public sealed class ConcreteDerived21 : AbstractBase21
    {
        public ConcreteDerived21() { }
    }
    public sealed class BadCross21 : IBox21<int>, ITag21<string> { }
    public sealed class GoodCross21 : IBox21<string>, ITag21<object> { }
    public sealed class MultiCross21 : IBox21<int>, IBox21<string>, ITag21<string> { }
    public sealed class BadMixed21 : IMixed21<Exception, object> { }
    public sealed class GoodMixed21 : IMixed21<object, Exception> { }
    public sealed class BadPinch21 : ICov21<AbstractBase21> { }
    public sealed class GoodUnpinched21 : ICov21<ConcreteDerived21> { }
    public static class CrossExt21
    {
        extension<T, U, V>(T self) where T : IBox21<U>, ITag21<V> where U : V
        {
            public int this[U k1, V k2] => 1;
        }
    }
    public static class NullablePairExt21A
    {
        extension<T, U>(T self) where T : IPair21<U, U?> where U : class?
        {
            public int this[U k1, U? k2, int a] => 2;
        }
    }
    public static class NullablePairExt21B
    {
        extension<T, U>(T self) where T : IPair21<U?, U> where U : class?
        {
            public int this[U? k1, U k2, int a, int b] => 3;
        }
    }
    public static class NonNullPairExt21B
    {
        extension<T, U>(T self) where T : IPair21<U?, U> where U : class
        {
            public int this[U? k1, U k2, int a, int b, int c] => 4;
        }
    }
    public static class BothNullableNonNullPairExt21
    {
        extension<T, U>(T self) where T : IPair21<U?, U?> where U : class
        {
            public int this[U? k1, U? k2, int a, int b, int c, int d] => 5;
        }
    }
    public static class MixedExt21
    {
        extension<T, U>(T self) where T : IMixed21<U, U>
        {
            public int this[U k, int a, int b, int c, int d, int e, int f] => 6;
        }
    }
    public static class PinchNewExt21
    {
        extension<T, U>(T self) where T : ICov21<U> where U : AbstractBase21, new()
        {
            public int this[U k, int a, int b, int c, int d, int e, int f, int g] => 7;
        }
    }
    public static class ForwardedNewExt21
    {
        extension<T, U>(T self) where T : IBox21<U> where U : new()
        {
            public int this[U k, int a, int b, int c, int d, int e, int f, int g, int h] => 8;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR21Meta", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const gsSource = `package main
import System
import ExtR21Meta
class GsBox21[A] : IBox21[A] { }
func Probe[TBaseStruct struct, TDerivedStruct TBaseStruct, TBaseClass class, TDerivedClass TBaseClass](
    goodFwd GsBox21[TDerivedStruct],
    badFwd GsBox21[TDerivedClass]
) {
    let _ = goodFwd
    let _ = badFwd
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta21.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = goodFwd", StringComparison.Ordinal)
            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }
            Assert.True(resolver.TryResolveType("ExtR21Meta.IPair21`2", out var openPair21))
            let strClr = resolver.GetCoreType("System.String")
            let strNull = NullableTypeSymbol.Get(TypeSymbol.String)

            // 1. Cross-bound `where T : IBox21<U>, ITag21<V> where U : V`:
            // rejects BadCross21 (int : string false), accepts GoodCross21 and MultiCross21 (backtracking).
            Assert.Equal(0, LookupCount(ResolveSym("ExtR21Meta.BadCross21"), 2))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR21Meta.GoodCross21"), 2))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR21Meta.MultiCross21"), 2))

            // 2. Invariant `U?` reconciliation:
            // `IPair21<string?, string?>` satisfies BOTH `IPair21<U, U?>` and `IPair21<U?, U>` when `U : class?`,
            // fails `IPair21<U?, U>` when `U : class` (non-null), passes `IPair21<U?, U>` on `<string?, string>`,
            // and passes `IPair21<U?, U?>` on `<string?, string?>` with `U : class` (picks `U = string`).
            let pairNullNull = ImportedTypeSymbol.GetConstructed(
                openPair21.MakeGenericType([]Type{strClr, strClr}),
                openPair21,
                ImmutableArray.Create[TypeSymbol](strNull, strNull)
            )
            let pairNullNonNull = ImportedTypeSymbol.GetConstructed(
                openPair21.MakeGenericType([]Type{strClr, strClr}),
                openPair21,
                ImmutableArray.Create[TypeSymbol](strNull, TypeSymbol.String)
            )
            Assert.Equal(1, LookupCount(pairNullNull, 3))
            Assert.Equal(1, LookupCount(pairNullNull, 4))
            Assert.Equal(0, LookupCount(pairNullNull, 5))
            Assert.Equal(1, LookupCount(pairNullNonNull, 5))
            Assert.Equal(1, LookupCount(pairNullNull, 6))

            // 3. Variant `(lower, upper)` bounds & pinch check:
            // `IMixed21<Exception, object>` rejected for `IMixed21<U, U>`, `IMixed21<object, Exception>` accepted;
            // `ICov21<AbstractBase21>` rejected for `U : AbstractBase21, new()`, `ICov21<ConcreteDerived21>` accepted.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR21Meta.BadMixed21"), 7))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR21Meta.GoodMixed21"), 7))
            Assert.Equal(0, LookupCount(ResolveSym("ExtR21Meta.BadPinch21"), 8))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR21Meta.GoodUnpinched21"), 8))

            // 4. Forwarded `new()` through `TypeParameterBound` chain:
            // `TDerivedStruct : TBaseStruct : struct` satisfies `U : new()` (1),
            // while `TDerivedClass : TBaseClass : class` does not (0).
            let goodFwdParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "goodFwd"))
            )
            let badFwdParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "badFwd"))
            )
            Assert.Equal(1, LookupCount(goodFwdParam.Type, 9))
            Assert.Equal(0, LookupCount(badFwdParam.Type, 9))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R22_LookupMembers_ForwardedNewClassVsStruct_NestedBacktracking_ValueInVariant_NestedRefVariance_ClassUppers_AndNullableContra() {
        let dir = CreateWorkDir("issue6388-r22-open-constraints")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR22Meta
{
    public interface IBox22<A> { }
    public interface ITag22<B> { }
    public interface IProd22<out A> { }
    public interface ICons22<in A> { }
    public class ClassA22 { }
    public class ClassB22 { }
    public class DerivedA22 : ClassA22 { }
    public sealed class Both22 : IBox22<int>, IBox22<string> { }
    public sealed class NestedBacktrackOk22 : IProd22<Both22>, ITag22<string> { }
    public sealed class NestedBacktrackBad22 : IProd22<Both22>, ITag22<Guid> { }
    public sealed class IntProd22 : IProd22<int> { }
    public sealed class IntProdTagComp22 : IProd22<int>, ITag22<IComparable> { }
    public sealed class OuterSeqStr22 : IProd22<IEnumerable<string>> { }
    public sealed class OuterListStr22 : IProd22<List<string>> { }
    public sealed class BadClassUpper22 : ICons22<ClassB22> { }
    public sealed class GoodClassUpper22 : ICons22<DerivedA22> { }
    public sealed class ObjCons22 : ICons22<object> { }
    public sealed class ObjNullCons22 : ICons22<object?> { }
    public interface IOctet22<A1, A2, A3, A4, A5, A6, A7, A8> { }
    public sealed class BadOctet22 : IOctet22<string?, string?, string?, string?, string?, string?, string?, string?> { }

    public static class Ext22
    {
        // 1. Forwarded new(): TDerived : TBase with TBase : class, new() must NOT satisfy U : new().
        extension<T, U>(T self) where T : IBox22<U> where U : new()
        {
            public int this[U k] => 1;
        }
        // 2. Nested projection backtracking: IProd22<IBox22<U>>, ITag22<V> where U : V.
        extension<T, U, V>(T self) where T : IProd22<IBox22<U>>, ITag22<V> where U : V
        {
            public int this[U k1, V k2] => 2;
        }
        // 3a. Value type in covariant slot: IProd22<int> satisfies U : IComparable.
        extension<T, U>(T self) where T : IProd22<U> where U : IComparable
        {
            public int this[U k, int a, int b] => 3;
        }
        // 3b. Value type in covariant slot negative: IProd22<int> fails U : IDisposable.
        extension<T, U>(T self) where T : IProd22<U> where U : IDisposable
        {
            public int this[U k, int a, int b, int c] => 4;
        }
        // 3c. Value type in covariant slot + cross-bound U : V (IProd22<int>, ITag22<IComparable>).
        extension<T, U, V>(T self) where T : IProd22<U>, ITag22<V> where U : V
        {
            public int this[U k1, V k2, int a, int b, int c] => 5;
        }
        // 4a. Nested covariant reference generic: IProd22<IEnumerable<string>> satisfies U : new() via U = object.
        extension<T, U>(T self) where T : IProd22<IEnumerable<U>> where U : new()
        {
            public int this[U k, int a, int b, int c, int d, int e] => 6;
        }
        // 4b. Nested invariant reference generic: IProd22<List<string>> still fixes U = string and fails U : new().
        extension<T, U>(T self) where T : IProd22<List<U>> where U : new()
        {
            public int this[U k, int a, int b, int c, int d, int e, int f] => 7;
        }
        // 6. Pairwise incompatible non-sealed class upper bounds.
        extension<T, U>(T self) where T : ICons22<U> where U : ClassA22
        {
            public int this[U k, int a, int b, int c, int d, int e, int f, int g] => 8;
        }
        // 7. Nullable contravariant slot ICons22<U?> rejects non-null ICons22<object>, accepts ICons22<object?>.
        extension<T, U>(T self) where T : ICons22<U?> where U : class
        {
            public int this[U k, int a, int b, int c, int d, int e, int f, int g, int h] => 9;
        }
        // 8. Independent nullable open params pruned without 2^N blowup.
        extension<T, U1, U2, U3, U4, U5, U6, U7, U8>(T self)
            where T : IOctet22<U1?, U2?, U3?, U4?, U5?, U6?, U7?, U8?>
            where U1 : class? where U2 : class? where U3 : class? where U4 : class?
            where U5 : class? where U6 : class? where U7 : class? where U8 : IDisposable
        {
            public int this[U1 k1, U2 k2, U3 k3, U4 k4, U5 k5, U6 k6, U7 k7, U8 k8, int a, int b] => 10;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR22Meta", libSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            const gsSource = `package main
import System
import ExtR22Meta
class GsBox22[A] : IBox22[A] { }
func Probe[
    TBaseClassNew class init(),
    TDerivedClassNew TBaseClassNew,
    TBaseStruct struct,
    TDerivedStruct TBaseStruct
](
    badClassNew GsBox22[TDerivedClassNew],
    goodStructNew GsBox22[TDerivedStruct]
) {
    let _ = badClassNew
    let _ = goodStructNew
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta22.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = badClassNew", StringComparison.Ordinal)
            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // 1. Forwarded new(): class new() NOT forwarded (0), struct IS forwarded (1).
            let badClassNewParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "badClassNew"))
            )
            let goodStructNewParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "goodStructNew"))
            )
            Assert.Equal(0, LookupCount(badClassNewParam.Type, 1))
            Assert.Equal(1, LookupCount(goodStructNewParam.Type, 1))

            // 2. Nested projection backtracking across `IProd22<Both22>, ITag22<string>`.
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.NestedBacktrackOk22"), 2))
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.NestedBacktrackBad22"), 2))

            // 3. Value type in covariant slot: `IProd22<int>` satisfies `U : IComparable` and `U : V` (`V = IComparable`).
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.IntProd22"), 3))
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.IntProd22"), 4))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.IntProdTagComp22"), 5))

            // 4. Nested covariant reference generic `IProd22<IEnumerable<string>>` satisfies `U : new()` (via `object`),
            // while invariant `IProd22<List<string>>` fixes `U = string` and fails `U : new()`.
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.OuterSeqStr22"), 6))
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.OuterListStr22"), 7))

            // 6. Pairwise incompatible non-sealed class upper bounds (`ClassB22` vs `ClassA22` -> 0; `DerivedA22` -> 1).
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.BadClassUpper22"), 8))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.GoodClassUpper22"), 8))

            // 7. Nullable contravariant slot `ICons22<U?>` rejects `ICons22<object>`, accepts `ICons22<object?>`.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.ObjCons22"), 9))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR22Meta.ObjNullCons22"), 9))

            // 8. Incremental pruning rejects BadOctet22 cleanly without 2^8 blowup.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR22Meta.BadOctet22"), 10))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R23_LookupMembers_BoundCrossParam_TransitiveVariantBounds_TransitiveValueTypeParam_InvariantNullable_AndDepPruning() {
        let dir = CreateWorkDir("issue6388-r23-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR23Meta
{
    public interface IBox23<T> { }
    public interface IWrap23<TV, TT> { }
    public interface IProd23<out T> { }
    public interface ICons23<in T> { }
    public interface IShape23<TA, out TB> { }
    public interface IChain23<T1, T2, T3, T4, T5, T6, T7, T8, TV> { }

    public sealed class GoodWrap23 : IWrap23<string?, IBox23<string?>> { }
    public sealed class BadWrap23 : IWrap23<Uri?, IBox23<string?>> { }
    public sealed class BadTransVariant23 : IProd23<IBox23<string?>>, ICons23<IBox23<string>> { }
    public sealed class GoodTransVariant23 : IProd23<IBox23<string>>, ICons23<IBox23<string>> { }
    public sealed class BadNonNullShape23 : IShape23<string, object> { }
    public sealed class GoodNullableShape23 : IShape23<string?, object> { }
    public sealed class GoodValueShape23 : IShape23<int, object> { }
    public sealed class BadChain23 : IChain23<string?, string?, string?, string?, string?, string?, string?, string?, Uri?> { }
    public sealed class GoodChain23 : IChain23<string?, string?, string?, string?, string?, string?, string?, string?, object?> { }

    public static class Ext23
    {
        // 1-arg: bound-param cross-constraint V : U with invariant U?
        extension<V, T, U>(IWrap23<V, T> self) where T : IBox23<U?> where V : U where U : class?
        {
            public int this[U key] => 1;
        }
        // 2-arg: transitive variant bounds U : V (IProd<U>, ICons<V>)
        extension<T, U, V>(T self) where T : IProd23<U>, ICons23<V> where U : V
        {
            public int this[U a, V b] => 2;
        }
        // 3-arg: contravariant List<U> shape (must reject X : struct and transitive X : B, B : struct)
        extension<T, U>(T self) where T : ICons23<List<U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        // 4-arg: contravariant U : class (must reject X : struct and transitive X : B, B : struct)
        extension<T, U>(T self) where T : ICons23<U> where U : class
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        // 5-arg: invariant U? with open covariant V (must reject non-null string, accept string? and int)
        extension<T, U, V>(T self) where T : IShape23<U?, V>
        {
            public int this[U a, V b, int c, int d, int e] => 5;
        }
        // 9-arg: chained U1..U8 : V with arc-consistency + dependency-first ordering
        extension<T, U1, U2, U3, U4, U5, U6, U7, U8, V>(T self)
            where T : IChain23<U1?, U2?, U3?, U4?, U5?, U6?, U7?, U8?, V?>
            where U1 : class?, V
            where U2 : class?, V
            where U3 : class?, V
            where U4 : class?, V
            where U5 : class?, V
            where U6 : class?, V
            where U7 : class?, V
            where U8 : class?, V
            where V : class?
        {
            public int this[U1 a, U2 b, U3 c, U4 d, U5 e, U6 f, U7 g, U8 h, V v] => 6;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR23Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import ExtR23Meta
class GsCons23[X] : ICons23[X] { }
func Probe[B struct, X B, S struct, Y class](
    directStruct GsCons23[S],
    transStruct GsCons23[X],
    refParam GsCons23[Y]
) {
    let _ = directStruct
    let _ = transStruct
    let _ = refParam
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta23.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = directStruct", StringComparison.Ordinal)
            let LookupCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // 2. Bound-param cross-constraint V : U with U? preserves U = string? solution.
            Assert.Equal(1, LookupCount(ResolveSym("ExtR23Meta.GoodWrap23"), 1))
            Assert.Equal(0, LookupCount(ResolveSym("ExtR23Meta.BadWrap23"), 1))

            // 3. Transitive variant bounds U : V reject IProd<IBox<string?>>, ICons<IBox<string>>.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR23Meta.BadTransVariant23"), 2))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR23Meta.GoodTransVariant23"), 2))

            // 4. Direct and transitive value-type parameters rejected for List<U> and U : class.
            let directStructParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "directStruct"))
            )
            let transStructParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "transStruct"))
            )
            let refParam = Assert.IsAssignableFrom[ParameterSymbol](
                Assert.Single(model.LookupSymbols(offset, "refParam"))
            )
            Assert.Equal(0, LookupCount(directStructParam.Type, 3))
            Assert.Equal(0, LookupCount(transStructParam.Type, 3))
            Assert.Equal(1, LookupCount(refParam.Type, 3))
            Assert.Equal(0, LookupCount(directStructParam.Type, 4))
            Assert.Equal(0, LookupCount(transStructParam.Type, 4))
            Assert.Equal(1, LookupCount(refParam.Type, 4))

            // 6. Invariant U? rejects non-null string while accepting string? and value type int.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR23Meta.BadNonNullShape23"), 5))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR23Meta.GoodNullableShape23"), 5))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR23Meta.GoodValueShape23"), 5))

            // 5. Arc-consistency + dependency-first ordering prunes chained U1..U8 : V cleanly.
            Assert.Equal(0, LookupCount(ResolveSym("ExtR23Meta.BadChain23"), 9))
            Assert.Equal(1, LookupCount(ResolveSym("ExtR23Meta.GoodChain23"), 9))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R24_LookupMembers_NullableSourceValueTypes_PropagatedBounds_GenericUpper_SymbolicInvariant_AndPlatformInvariant() {
        let dir = CreateWorkDir("issue6388-r24-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR24Meta
{
    public interface IBox24<T> { }
    public interface IProd24<out T> { }
    public interface ICons24<in T> { }
    public interface IShape24<TA, out TB> { }
    public interface IBoundPair24<TW, T> { }

    public sealed class BadExactToPropUpper24 : IBox24<IBox24<string?>>, ICons24<IBox24<string>> { }
    public sealed class GoodExactToPropUpper24 : IBox24<IBox24<string>>, ICons24<IBox24<string>> { }
    public sealed class BadPropLowerToExact24 : IProd24<IBox24<string?>>, IBox24<IBox24<string>> { }
    public sealed class GoodPropLowerToExact24 : IProd24<IBox24<string>>, IBox24<IBox24<string>> { }
    public sealed class BadSelfListStr24 : IProd24<string> { }
    public sealed class BadSelfListListStr24 : IProd24<List<string>> { }
    public sealed class GoodSelfCompStr24 : IProd24<string> { }

    public static class Ext24
    {
        // Static extension on generic T? where T : struct (Item 2)
        extension<T>(T?) where T : struct
        {
            public static T? GenericNullableEmpty24 => null;
        }
        extension(int?)
        {
            public static int? ConcreteIntNullableOnly24 => null;
        }
        extension<T>(T?) where T : struct, IDisposable
        {
            public static T? DispNullableOnly24 => null;
        }

        // 2-arg: exact U vs propagated upper from V (U : V, ICons<V>)
        extension<T, U, V>(T self) where T : IBox24<U>, ICons24<V> where U : V
        {
            public int this[U a, V b] => 1;
        }
        // 3-arg: propagated lower from U -> V -> exact W (U : V, V : W)
        extension<T, U, V, W>(T self) where T : IProd24<U>, IBox24<W> where U : V where V : W
        {
            public int this[U a, V b, W c] => 2;
        }
        // 4-arg: generic declared upper bound U : List<U> on covariant IProd<U>
        extension<T, U>(T self) where T : IProd24<U> where U : List<U>
        {
            public int this[U a, int b, int c, int d] => 3;
        }
        // 5-arg: generic declared upper bound U : IComparable<U> (positive control for string)
        extension<T, U>(T self) where T : IProd24<U> where U : IComparable<U>
        {
            public int this[U a, int b, int c, int d, int e] => 4;
        }
        // 6-arg: invariant closed object slot with open U (must reject X : Exception)
        extension<T, U>(T self) where T : IShape24<object, U>
        {
            public int this[U a, int b, int c, int d, int e, int f] => 5;
        }
        // 7-arg: invariant bound W slot with open U (must reject Y : class vs W = int)
        extension<W, T, U>(IBoundPair24<W, T> self) where T : IShape24<W, U>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 6;
        }
        // 8-arg: invariant U? with open covariant V (must reject platform string! as well as non-null string)
        extension<T, U, V>(T self) where T : IShape24<U?, V>
        {
            public int this[U a, V b, int c, int d, int e, int f, int g, int h] => 7;
        }
    }
}
#nullable disable
namespace ExtR24Meta
{
    public sealed class PlatformShape24 : IShape24<string, object> { }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR24Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import System
import ExtR24Meta

struct MyVal24 { public let X int32 }
struct MyDispVal24 : IDisposable {
    public func Dispose() { }
}
enum MyEnum24 { A, B }
class GsShape24[A] : IShape24[A, object] { }
class GsBoundPair24[W, T] : IBoundPair24[W, T] { }

func Probe[T struct, S struct, X Exception, Y class, Z](
    valNull MyVal24?,
    dispNull MyDispVal24?,
    enumNull MyEnum24?,
    tpNull T?,
    excShape GsShape24[X],
    unconstrainedShape GsShape24[Z],
    classVsStructValPair IBoundPair24[MyVal24, IShape24[Y, object]],
    structVsStructValPair IBoundPair24[MyVal24, IShape24[T, object]],
    classVsStructTpPair IBoundPair24[S, IShape24[Y, object]],
    structVsStructTpPair IBoundPair24[S, IShape24[T, object]]
) {
    let _ = valNull
    let _ = dispNull
    let _ = enumNull
    let _ = tpNull
    let _ = excShape
    let _ = unconstrainedShape
    let _ = classVsStructValPair
    let _ = structVsStructValPair
    let _ = classVsStructTpPair
    let _ = structVsStructTpPair
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta24.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = valNull", StringComparison.Ordinal)
            let LookupIdxCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let LookupPropNames = func (sym TypeSymbol) HashSet[string] {
                return HashSet[string](
                    model.LookupMembers(offset, sym).OfType[PropertySymbol]().Select((p PropertySymbol) -> p.Name),
                    StringComparer.Ordinal
                )
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // 2. LookupMembers on nullable source struct, source enum, and T? (T : struct)
            let valNullProps = LookupPropNames(ParamType("valNull"))
            Assert.Contains("GenericNullableEmpty24", valNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly24", valNullProps)
            Assert.DoesNotContain("DispNullableOnly24", valNullProps)

            let dispNullProps = LookupPropNames(ParamType("dispNull"))
            Assert.Contains("GenericNullableEmpty24", dispNullProps)
            Assert.Contains("DispNullableOnly24", dispNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly24", dispNullProps)

            let enumNullProps = LookupPropNames(ParamType("enumNull"))
            Assert.Contains("GenericNullableEmpty24", enumNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly24", enumNullProps)

            let tpNullProps = LookupPropNames(ParamType("tpNull"))
            Assert.Contains("GenericNullableEmpty24", tpNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly24", tpNullProps)

            // 3a. Exact U vs propagated upper from V (U : V, ICons<V>)
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR24Meta.BadExactToPropUpper24"), 2))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR24Meta.GoodExactToPropUpper24"), 2))

            // 3b. Propagated lower from U -> V -> exact W (U : V, V : W)
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR24Meta.BadPropLowerToExact24"), 3))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR24Meta.GoodPropLowerToExact24"), 3))

            // 3c. Generic declared upper bound U : List<U> rejected for IProd<string> and IProd<List<string>>,
            // while U : IComparable<U> still accepted for IProd<string>.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR24Meta.BadSelfListStr24"), 4))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR24Meta.BadSelfListListStr24"), 4))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR24Meta.GoodSelfCompStr24"), 5))

            // 4. Symbolic X invariant conflicts:
            // - X : Exception cannot equal invariant object (0), while unconstrained Z can (1).
            Assert.Equal(0, LookupIdxCount(ParamType("excShape"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("unconstrainedShape"), 6))
            // - Y : class cannot equal bound value struct W = MyVal24 or W = S : struct (0), while T : struct can (1).
            Assert.Equal(0, LookupIdxCount(ParamType("classVsStructValPair"), 7))
            Assert.Equal(1, LookupIdxCount(ParamType("structVsStructValPair"), 7))
            Assert.Equal(0, LookupIdxCount(ParamType("classVsStructTpPair"), 7))
            Assert.Equal(1, LookupIdxCount(ParamType("structVsStructTpPair"), 7))

            // 5. Platform string! rejected against invariant U? (IShape24<U?, V>).
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR24Meta.PlatformShape24"), 8))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R25_LookupMembers_OpenGenericDeclaredUpper_ValueStructAnnotatedUpper_NullableDepBound_SymbolicClassBounds_AndUnmanagedNullable() {
        let dir = CreateWorkDir("issue6388-r25-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
namespace ExtR25Meta
{
    public class Base25 { }
    public sealed class Derived25 : Base25 { }
    public interface IBox25<T> { }
    public interface IProd25<out T> { }
    public interface ICons25<in T> { }
    public interface IWrap25<TT, TV> { }
    public interface IShape25<TA, out TB> { }
    public interface IBoundPair25<TW, TT> { }

    public struct BadStructBox25 : IBox25<string?> { }
    public struct GoodStructBox25 : IBox25<string> { }

    public sealed class BadWrapListNull25 : IWrap25<IProd25<List<string?>>, string> { }
    public sealed class GoodWrapListNonNull25 : IWrap25<IProd25<List<string>>, string> { }
    public sealed class BadExactPropOpenGen25 : IBox25<IBox25<string?>> { }
    public sealed class GoodExactPropOpenGen25 : IBox25<IBox25<string>> { }
    public sealed class BadStructPropUpper25 : IProd25<BadStructBox25>, ICons25<IBox25<string>> { }
    public sealed class GoodStructPropUpper25 : IProd25<GoodStructBox25>, ICons25<IBox25<string>> { }
    public sealed class GoodNullableDepDerived25 : IBox25<Derived25> { }
    public sealed class GoodNullableDepDerivedNull25 : IBox25<Derived25?> { }
    public sealed class BadNullableDepString25 : IBox25<string> { }

    public static class Ext25
    {
        // Item 5: unmanaged static extension on T?
        extension<T>(T?) where T : unmanaged
        {
            public static T? UnmanagedNullableOnly25 => null;
        }
        extension<T>(T?) where T : struct
        {
            public static T? StructNullableAny25 => null;
        }

        // 1-arg: Item 2a - bound V in open generic declared upper U : List<V>
        extension<TT, TV, U>(IWrap25<TT, TV> self) where TT : IProd25<U> where U : List<TV>
        {
            public int this[U a] => 1;
        }
        // 3-arg: Item 2b - exact U vs propagated open generic declared upper V : IBox<W> (W : class)
        extension<T, U, V, W>(T self) where T : IBox25<U> where U : V where V : IBox25<W> where W : class
        {
            public int this[U a, V b, W c] => 2;
        }
        // 4-arg: Item 2c - value struct implementing IBox<string?> vs propagated IBox<string>
        extension<T, U, V>(T self) where T : IProd25<U>, ICons25<V> where U : V
        {
            public int this[U a, V b, int c, int d] => 3;
        }
        // 5-arg: Item 3 - nullable dependent bound U : V? with V : Base25 must accept U = Derived25
        extension<T, U, V>(T self) where T : IBox25<U> where U : V? where V : Base25
        {
            public int this[U a, V b, int c, int d, int e] => 4;
        }
        // 6-arg: Item 4a - two symbolic type params with incompatible class bounds (X : Exception vs Y : Stream)
        extension<W, T, U>(IBoundPair25<W, T> self) where T : IShape25<W, U>
        {
            public int this[U a, int b, int c, int d, int e, int f] => 5;
        }
        // 7-arg: Item 4b - contravariant open class target ICons25<List<U>> must reject X : Exception
        extension<T, U>(T self) where T : ICons25<List<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 6;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR25Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import System
import System.IO
import ExtR25Meta

struct BadRefStruct25 { public let S string }
struct GoodUnmanaged25 { public let N int32 }
class GsCons25[A] : ICons25[A] { }

func Probe[TStruct struct, TUnman unmanaged, X Exception, Y Stream, ZArg ArgumentException, ZUncon](
    badRefNull BadRefStruct25?,
    goodUnmanNull GoodUnmanaged25?,
    structTpNull TStruct?,
    unmanTpNull TUnman?,
    incompatClassPair IBoundPair25[Y, IShape25[X, object]],
    compatClassPair IBoundPair25[X, IShape25[ZArg, object]],
    excCons GsCons25[X],
    unconCons GsCons25[ZUncon]
) {
    let _ = badRefNull
    let _ = goodUnmanNull
    let _ = structTpNull
    let _ = unmanTpNull
    let _ = incompatClassPair
    let _ = compatClassPair
    let _ = excCons
    let _ = unconCons
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta25.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = badRefNull", StringComparison.Ordinal)
            let LookupIdxCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let LookupPropNames = func (sym TypeSymbol) HashSet[string] {
                return HashSet[string](
                    model.LookupMembers(offset, sym).OfType[PropertySymbol]().Select((p PropertySymbol) -> p.Name),
                    StringComparer.Ordinal
                )
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 2a: bound V in open generic declared upper `U : List<V>` rejects string? vs string.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR25Meta.BadWrapListNull25"), 1))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR25Meta.GoodWrapListNonNull25"), 1))

            // Item 2b: exact U vs propagated open generic declared upper `V : IBox<W>` (`W : class`).
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR25Meta.BadExactPropOpenGen25"), 3))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR25Meta.GoodExactPropOpenGen25"), 3))

            // Item 2c: value struct implementing IBox<string?> rejected for propagated IBox<string>.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR25Meta.BadStructPropUpper25"), 4))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR25Meta.GoodStructPropUpper25"), 4))

            // Item 3: nullable dependent bound `U : V?` with `V : Base25` accepts Derived25 & Derived25?, rejects string.
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR25Meta.GoodNullableDepDerived25"), 5))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR25Meta.GoodNullableDepDerivedNull25"), 5))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR25Meta.BadNullableDepString25"), 5))

            // Item 4a: two symbolic params with incompatible class bounds (`Exception` vs `Stream`) rejected; compatible accepted.
            Assert.Equal(0, LookupIdxCount(ParamType("incompatClassPair"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("compatClassPair"), 6))

            // Item 4b: contravariant open class target `ICons25<List<U>>` rejects `X : Exception`, accepts unconstrained `ZUncon`.
            Assert.Equal(0, LookupIdxCount(ParamType("excCons"), 7))
            Assert.Equal(1, LookupIdxCount(ParamType("unconCons"), 7))

            // Item 5: unmanaged constraint on nullable source structs and type parameters.
            let badRefProps = LookupPropNames(ParamType("badRefNull"))
            Assert.Contains("StructNullableAny25", badRefProps)
            Assert.DoesNotContain("UnmanagedNullableOnly25", badRefProps)

            let goodUnmanProps = LookupPropNames(ParamType("goodUnmanNull"))
            Assert.Contains("StructNullableAny25", goodUnmanProps)
            Assert.Contains("UnmanagedNullableOnly25", goodUnmanProps)

            let structTpProps = LookupPropNames(ParamType("structTpNull"))
            Assert.Contains("StructNullableAny25", structTpProps)
            Assert.DoesNotContain("UnmanagedNullableOnly25", structTpProps)

            let unmanTpProps = LookupPropNames(ParamType("unmanTpNull"))
            Assert.Contains("StructNullableAny25", unmanTpProps)
            Assert.Contains("UnmanagedNullableOnly25", unmanTpProps)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R26_LookupMembers_StructInterfaceBound_SharedOpenUpperBacktracking_NullableDepLeaf_GenericClassNullability_AndContraIface() {
        let dir = CreateWorkDir("issue6388-r26-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
namespace ExtR26Meta
{
    public class Base26 { }
    public sealed class Derived26 : Base26 { }
    public interface IBox26<T> { }
    public interface IPair26<T1, T2> { }
    public interface IProd26<out T> { }
    public interface ICons26<in T> { }
    public interface ITag26<T> { }
    public interface IWrap26<TT, TV> { }
    public interface IShape26<TA, out TB> { }
    public interface IBoundPair26<TW, TT> { }

    public sealed class BoxStr26 : IBox26<string> { }
    public sealed class BoxNullStr26 : IBox26<string?> { }
    public sealed class BadSharedW26 : IPair26<BoxStr26, BoxNullStr26> { }
    public sealed class GoodSharedW26 : IPair26<BoxStr26, BoxStr26> { }
    public sealed class BadNestedOpen26 : IBox26<List<string?>> { }
    public sealed class GoodNestedOpen26 : IBox26<List<string>> { }
    public sealed class BadRepeatedW26 : IPair26<string?, string> { }
    public sealed class GoodRepeatedW26 : IPair26<string, string> { }
    public sealed class ProdDerivedNullTagBase26 : IProd26<Derived26?>, ITag26<Base26> { }
    public sealed class ConsListNullStr26 : ICons26<List<string?>> { }
    public sealed class ConsListStr26 : ICons26<List<string>> { }

    public static class Ext26
    {
        // 1-arg: Item 2 - struct type param implementing IComparable<X> matches U : IComparable<U>
        extension<T, U>(T self) where T : IBox26<U> where U : IComparable<U>
        {
            public int this[U a] => 1;
        }
        // 3-arg: Item 3a - shared W across U : IBox26<W> and V : IBox26<W>
        extension<T, U, V, W>(T self) where T : IPair26<U, V> where U : IBox26<W> where V : IBox26<W>
        {
            public int this[U a, V b, W c] => 2;
        }
        // 2-arg: Item 3b - nested open IBox26<List<W>> with W : class (non-null)
        extension<T, U, W>(T self) where T : IProd26<U> where U : IBox26<List<W>> where W : class
        {
            public int this[U a, W b] => 3;
        }
        // 4-arg: Item 3c - repeated W in IPair26<W, W>
        extension<T, U, W>(T self) where T : IProd26<U> where U : IPair26<W, W>
        {
            public int this[U a, W b, int c, int d] => 4;
        }
        // 5-arg: Item 3d - symbolic List<X> vs List<V> where V = Y
        extension<TT, TV, U>(IWrap26<TT, TV> self) where TT : IProd26<U> where U : List<TV>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        // 6-arg: Item 4 - nullable dependent leaf U : V? with V : Base26 on IProd<Derived?>, ITag<Base>
        extension<T, U, V>(T self) where T : IProd26<U>, ITag26<V> where U : V? where V : Base26
        {
            public int this[U a, V b, int c, int d, int e, int f] => 6;
        }
        // 7-arg: Item 4 negative control - non-null dependent leaf U : V with V : Base26
        extension<T, U, V>(T self) where T : IProd26<U>, ITag26<V> where U : V where V : Base26
        {
            public int this[U a, V b, int c, int d, int e, int f, int g] => 7;
        }
        // 8-arg: Item 6 - class upper bound List<string> vs ICons<List<string?>> (nested nullability preserved)
        extension<T, U>(T self) where T : ICons26<U> where U : List<string>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g, int h] => 8;
        }
        // 9-arg: Item 7 - contravariant open class target ICons26<List<U>> checks interface bounds on X
        extension<T, U>(T self) where T : ICons26<List<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g, int h, int i] => 9;
        }
    }
    public sealed class ProdBadNestedOpen26 : IProd26<BadNestedOpen26> { }
    public sealed class ProdGoodNestedOpen26 : IProd26<GoodNestedOpen26> { }
    public sealed class ProdBadRepeatedW26 : IProd26<BadRepeatedW26> { }
    public sealed class ProdGoodRepeatedW26 : IProd26<GoodRepeatedW26> { }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR26Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import System
import System.Collections
import System.Collections.Generic
import System.IO
import ExtR26Meta

class GsBox26[A] : IBox26[A] { }
class GsCons26[A] : ICons26[A] { }

func Probe[
    XCompStruct IComparable[XCompStruct] struct,
    SPlain struct,
    XUncon,
    YUncon,
    XExc Exception,
    YStrm Stream,
    XComp IComparable,
    XEnum IEnumerable
](
    compStructBox GsBox26[XCompStruct],
    plainStructBox GsBox26[SPlain],
    compatListWrap IWrap26[IProd26[List[XUncon]], YUncon],
    incompatListWrap IWrap26[IProd26[List[XExc]], YStrm],
    compCons GsCons26[XComp],
    enumCons GsCons26[XEnum]
) {
    let _ = compStructBox
    let _ = plainStructBox
    let _ = compatListWrap
    let _ = incompatListWrap
    let _ = compCons
    let _ = enumCons
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta26.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = compStructBox", StringComparison.Ordinal)
            let LookupIdxCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 2: struct type param implementing IComparable<X> matches U : IComparable<U>.
            Assert.Equal(1, LookupIdxCount(ParamType("compStructBox"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("plainStructBox"), 1))

            // Item 3a: shared W across U : IBox26<W> and V : IBox26<W>.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR26Meta.BadSharedW26"), 3))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR26Meta.GoodSharedW26"), 3))

            // Item 3b: nested open IBox26<List<W>> with W : class (non-null).
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR26Meta.ProdBadNestedOpen26"), 2))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR26Meta.ProdGoodNestedOpen26"), 2))

            // Item 3c: repeated W in IPair26<W, W>.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR26Meta.ProdBadRepeatedW26"), 4))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR26Meta.ProdGoodRepeatedW26"), 4))

            // Item 3d: symbolic List<X> vs List<Y> feasibility.
            Assert.Equal(1, LookupIdxCount(ParamType("compatListWrap"), 5))
            Assert.Equal(0, LookupIdxCount(ParamType("incompatListWrap"), 5))

            // Item 4: nullable dependent leaf U : V? accepts IProd<Derived?>, ITag<Base>; non-null U : V rejects.
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR26Meta.ProdDerivedNullTagBase26"), 6))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR26Meta.ProdDerivedNullTagBase26"), 7))

            // Item 6: nested nullability on class bounds (List<string?> vs List<string> rejected, List<string> accepted).
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR26Meta.ConsListNullStr26"), 8))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR26Meta.ConsListStr26"), 8))

            // Item 7: interface bounds on contravariant open class target ICons26<List<U>>.
            Assert.Equal(0, LookupIdxCount(ParamType("compCons"), 9))
            Assert.Equal(1, LookupIdxCount(ParamType("enumCons"), 9))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R27_LookupMembers_Over32Bounds_SymbolicOpenGenericBounds_SealedCovariant_ContraGenericIfaceArgs_ListXExcludesString_AndFastNullablePrune() {
        let dir = CreateWorkDir("issue6388-r27-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR27Meta
{
    public interface IBox27<T> { }
    public interface ITag27<T> { }
    public interface ICovShape27<out TA, out TB> { }
    public interface ICons27<in T> { }

    // 36-slot bundle for >32 correlated open-generic bounds (Item 3)
    public interface IBundle36<
        T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12,
        T13, T14, T15, T16, T17, T18, T19, T20, T21, T22, T23, T24,
        T25, T26, T27, T28, T29, T30, T31, T32, T33, T34, T35, T36> { }

    // 21-slot bundle for 20 nullable two-choice Ui? + 1 incompatible bound (Item 8)
    public interface IBundle21<
        T1, T2, T3, T4, T5, T6, T7, T8, T9, T10,
        T11, T12, T13, T14, T15, T16, T17, T18, T19, T20, T21> { }

    public sealed class BoxStr27 : IBox27<string> { }
    public sealed class BoxNullStr27 : IBox27<string?> { }

    public sealed class BadBundle36 : IBundle36<
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27,
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27,
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxNullStr27> { }

    public sealed class GoodBundle36 : IBundle36<
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27,
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27,
        BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27, BoxStr27> { }

    public sealed class BadBundle21 : IBundle21<
        BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?,
        BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxStr27?, BoxNullStr27> { }

    public static class Ext27
    {
        // Item 7: string-only extension method (must NOT appear on List[X])
        extension(string self)
        {
            public int StringOnlyExt27() => self.Length;
        }
        // 1-arg: Item 4a - direct receiver T : List<U> (reject X : Exception, accept X : List<string>)
        extension<T, U>(T self) where T : List<U>
        {
            public int this[U a] => 1;
        }
        // 2-arg: Item 4b - U : ITag27<W> (reject SPlain : struct without ITag27, accept STag : struct, ITag27<int>)
        extension<T, U, W>(T self) where T : IBox27<U> where U : ITag27<W>
        {
            public int this[U a, W b] => 2;
        }
        // 3-arg: Item 5 - covariant sealed target string (reject X : IDisposable, accept X : IComparable)
        extension<T, U>(T self) where T : ICovShape27<string, U>
        {
            public int this[U a, int b, int c] => 3;
        }
        // 4-arg: Item 6 - contravariant List<U> with U : struct (reject GsCons[X] where X : IEnumerable<string>)
        extension<T, U>(T self) where T : ICons27<List<U>> where U : struct
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        // 5-arg: Item 6 positive - contravariant List<U> with U : class (accept GsCons[X] where X : IEnumerable<string>)
        extension<T, U>(T self) where T : ICons27<List<U>> where U : class
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        // 37-arg: Item 3 - >32 correlated open-generic bounds sharing W
        extension<T,
            U1, U2, U3, U4, U5, U6, U7, U8, U9, U10, U11, U12,
            U13, U14, U15, U16, U17, U18, U19, U20, U21, U22, U23, U24,
            U25, U26, U27, U28, U29, U30, U31, U32, U33, U34, U35, U36, W>(T self)
            where T : IBundle36<
                U1, U2, U3, U4, U5, U6, U7, U8, U9, U10, U11, U12,
                U13, U14, U15, U16, U17, U18, U19, U20, U21, U22, U23, U24,
                U25, U26, U27, U28, U29, U30, U31, U32, U33, U34, U35, U36>
            where U1 : IBox27<W> where U2 : IBox27<W> where U3 : IBox27<W> where U4 : IBox27<W>
            where U5 : IBox27<W> where U6 : IBox27<W> where U7 : IBox27<W> where U8 : IBox27<W>
            where U9 : IBox27<W> where U10 : IBox27<W> where U11 : IBox27<W> where U12 : IBox27<W>
            where U13 : IBox27<W> where U14 : IBox27<W> where U15 : IBox27<W> where U16 : IBox27<W>
            where U17 : IBox27<W> where U18 : IBox27<W> where U19 : IBox27<W> where U20 : IBox27<W>
            where U21 : IBox27<W> where U22 : IBox27<W> where U23 : IBox27<W> where U24 : IBox27<W>
            where U25 : IBox27<W> where U26 : IBox27<W> where U27 : IBox27<W> where U28 : IBox27<W>
            where U29 : IBox27<W> where U30 : IBox27<W> where U31 : IBox27<W> where U32 : IBox27<W>
            where U33 : IBox27<W> where U34 : IBox27<W> where U35 : IBox27<W> where U36 : IBox27<W>
        {
            public int this[
                U1 a1, U2 a2, U3 a3, U4 a4, U5 a5, U6 a6, U7 a7, U8 a8, U9 a9, U10 a10, U11 a11, U12 a12,
                U13 a13, U14 a14, U15 a15, U16 a16, U17 a17, U18 a18, U19 a19, U20 a20, U21 a21, U22 a22, U23 a23, U24 a24,
                U25 a25, U26 a26, U27 a27, U28 a28, U29 a29, U30 a30, U31 a31, U32 a32, U33 a33, U34 a34, U35 a35, U36 a36, W w] => 37;
        }
        // 23-arg: Item 8 - 20 two-choice nullable Ui? with open generic upper IBox27<Z> + 1 incompatible non-null W bound
        extension<T,
            U1, U2, U3, U4, U5, U6, U7, U8, U9, U10,
            U11, U12, U13, U14, U15, U16, U17, U18, U19, U20, U21, Z, W>(T self)
            where T : IBundle21<
                U1?, U2?, U3?, U4?, U5?, U6?, U7?, U8?, U9?, U10?,
                U11?, U12?, U13?, U14?, U15?, U16?, U17?, U18?, U19?, U20?, U21>
            where U1 : class?, IBox27<Z> where U2 : class?, IBox27<Z> where U3 : class?, IBox27<Z> where U4 : class?, IBox27<Z>
            where U5 : class?, IBox27<Z> where U6 : class?, IBox27<Z> where U7 : class?, IBox27<Z> where U8 : class?, IBox27<Z>
            where U9 : class?, IBox27<Z> where U10 : class?, IBox27<Z> where U11 : class?, IBox27<Z> where U12 : class?, IBox27<Z>
            where U13 : class?, IBox27<Z> where U14 : class?, IBox27<Z> where U15 : class?, IBox27<Z> where U16 : class?, IBox27<Z>
            where U17 : class?, IBox27<Z> where U18 : class?, IBox27<Z> where U19 : class?, IBox27<Z> where U20 : class?, IBox27<Z>
            where U21 : IBox27<W> where W : class
        {
            public int this[
                U1 a1, U2 a2, U3 a3, U4 a4, U5 a5, U6 a6, U7 a7, U8 a8, U9 a9, U10 a10,
                U11 a11, U12 a12, U13 a13, U14 a14, U15 a15, U16 a16, U17 a17, U18 a18, U19 a19, U20 a20, U21 a21, Z z, W w] => 23;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR27Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import System
import System.Collections.Generic
import ExtR27Meta

class GsBox27[A] : IBox27[A] { }
class GsCovShape27[A] : ICovShape27[A, object] { }
class GsCons27[A] : ICons27[A] { }

func Probe[
    XExc Exception,
    XList List[string],
    SPlain struct,
    STag ITag27[int32] struct,
    XDisp IDisposable,
    XComp IComparable,
    XEnumStr IEnumerable[string],
    XUncon
](
    excVal XExc,
    listVal XList,
    plainStructBox GsBox27[SPlain],
    tagStructBox GsBox27[STag],
    dispShape GsCovShape27[XDisp],
    compShape GsCovShape27[XComp],
    enumStrCons GsCons27[XEnumStr],
    listOfUncon List[XUncon],
    strVal string
) {
    let _ = excVal
    let _ = listVal
    let _ = plainStructBox
    let _ = tagStructBox
    let _ = dispShape
    let _ = compShape
    let _ = enumStrCons
    let _ = listOfUncon
    let _ = strVal
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta27.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSource.IndexOf("let _ = excVal", StringComparison.Ordinal)
            let LookupIdxCount = func (sym TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, sym, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 3: >32 correlated open-generic bounds (36th bound conflicts on W -> 0; all matching -> 1).
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR27Meta.BadBundle36"), 37))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR27Meta.GoodBundle36"), 37))

            // Item 4a: symbolic X : Exception rejected for T : List<U>, X : List<string> accepted.
            Assert.Equal(0, LookupIdxCount(ParamType("excVal"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("listVal"), 1))

            // Item 4b: SPlain : struct without ITag27 rejected for U : ITag27<W>, STag : ITag27[int32] struct accepted.
            Assert.Equal(0, LookupIdxCount(ParamType("plainStructBox"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("tagStructBox"), 2))

            // Item 5: covariant sealed target string rejects X : IDisposable, accepts X : IComparable.
            Assert.Equal(0, LookupIdxCount(ParamType("dispShape"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("compShape"), 3))

            // Item 6: contravariant ICons<List<U>> projects IEnumerable<U> against X : IEnumerable<string>.
            Assert.Equal(0, LookupIdxCount(ParamType("enumStrCons"), 4))
            Assert.Equal(1, LookupIdxCount(ParamType("enumStrCons"), 5))

            // Item 7: LookupMembers(List[X]) excludes string-only extension methods while string includes them.
            Assert.Empty(model.LookupMembers(offset, ParamType("listOfUncon"), "StringOnlyExt27"))
            Assert.Single(model.LookupMembers(offset, ParamType("strVal"), "StringOnlyExt27"))

            // Item 8: 20 nullable two-choice Ui? + 1 incompatible bound rejects cleanly without 2^20 blowup.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR27Meta.BadBundle21"), 23))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R28_LookupMembers_ConstructedClassBoundUnification_AndMultiInterfaceProjectionBacktracking() {
        let dir = CreateWorkDir("issue6388-r28-class-unify-and-multi-proj")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR28Meta
{
    public interface IInvBox28<A> { }
    public class SubList28<A> : List<A> { }
    public class Base28<A> { }
    public class Der28<A> : Base28<A> { }

    public interface IProd28<out A> { }
    public interface ICons28<in A> { }

    // Implements IProd28 twice: first projection constrains U via List<U>, second uses string[].
    public sealed class Choice28<U> : IProd28<List<U>>, IProd28<string[]> { }
    // Implements IProd28 twice: both projections constrain U via List<U> / HashSet<U>.
    public sealed class BadChoice28<U> : IProd28<List<U>>, IProd28<HashSet<U>> { }

    public static class Ext28
    {
        // Item 2: invariant IInvBox28<List<U>> with U : struct vs U : class
        extension<T, U>(T value) where T : IInvBox28<List<U>> where U : struct
        {
            public int this[U a, int tag1] => 1;
        }
        extension<T, U>(T value) where T : IInvBox28<List<U>> where U : class
        {
            public int this[U a, int tag1, int tag2] => 2;
        }
        // Item 2 (derived target): IInvBox28<Der28<U>> against X : Base28<string>
        extension<T, U>(T value) where T : IInvBox28<Der28<U>> where U : struct
        {
            public int this[U a, int t1, int t2, int t3] => 3;
        }
        extension<T, U>(T value) where T : IInvBox28<Der28<U>> where U : class
        {
            public int this[U a, int t1, int t2, int t3, int t4] => 4;
        }
        // Item 2 (array target): IInvBox28<U[]> against X : IEnumerable<string>
        extension<T, U>(T value) where T : IInvBox28<U[]> where U : struct
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5] => 5;
        }
        extension<T, U>(T value) where T : IInvBox28<U[]> where U : class
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5, int t6] => 6;
        }
        // Item 2 (covariant subclass): IProd28<List<U>> against X : SubList28<string>
        extension<T, U>(T value) where T : IProd28<List<U>> where U : struct
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5, int t6, int t7, int t8, int t9] => 9;
        }
        extension<T, U>(T value) where T : IProd28<List<U>> where U : class
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5, int t6, int t7, int t8, int t9, int t10] => 10;
        }
        // Item 3: multi-projection Choice28<U> must backtrack from IProd28<List<U>> to IProd28<string[]>
        extension<T, U>(T value) where T : ICons28<Choice28<U>> where U : struct
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5, int t6, int t7] => 7;
        }
        // Item 3 negative control: BadChoice28<U> fails U : struct on every projection
        extension<T, U>(T value) where T : ICons28<BadChoice28<U>> where U : struct
        {
            public int this[U a, int t1, int t2, int t3, int t4, int t5, int t6, int t7, int t8] => 8;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR28Meta", cs)
            let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR28Meta

class GsInvBox28[A] : IInvBox28[A] { }
class GsProd28[A] : IProd28[A] { }
class GsCons28[A] : ICons28[A] { }

func Probe[
    XListStr List[string],
    XSubListStr SubList28[string],
    XBaseStr Base28[string],
    XEnumStr IEnumerable[string],
    XProdEnumStr IProd28[IEnumerable[string]]
](
    listBox GsInvBox28[XListStr],
    subListBox GsInvBox28[XSubListStr],
    subListProd GsProd28[XSubListStr],
    baseBox GsInvBox28[XBaseStr],
    enumBox GsInvBox28[XEnumStr],
    prodCons GsCons28[XProdEnumStr]
) {
    let _ = listBox
    let _ = subListBox
    let _ = subListProd
    let _ = baseBox
    let _ = enumBox
    let _ = prodCons
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta28Unify.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = listBox", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, extraInts int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == 1 + extraInts)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Item 2: X : List<string> unifies U = string, rejecting U : struct and accepting U : class.
            Assert.Equal(0, LookupIdxCount(ParamType("listBox"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("listBox"), 2))

            // Item 2 (subclass): invariant IInvBox28<List<U>> cannot equal X : SubList28<string> (0/0),
            // while covariant IProd28<List<U>> projects List<string>, rejecting U : struct and accepting U : class.
            Assert.Equal(0, LookupIdxCount(ParamType("subListBox"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("subListBox"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("subListProd"), 9))
            Assert.Equal(1, LookupIdxCount(ParamType("subListProd"), 10))

            // Item 2 (derived open target): X : Base28<string> vs Der28<U> unifies U = string.
            Assert.Equal(0, LookupIdxCount(ParamType("baseBox"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("baseBox"), 4))

            // Item 2 (open array target): X : IEnumerable<string> vs U[] unifies U <= string.
            Assert.Equal(0, LookupIdxCount(ParamType("enumBox"), 5))
            Assert.Equal(1, LookupIdxCount(ParamType("enumBox"), 6))

            // Item 3: Choice28<U> backtracks past IProd28<List<U>> to IProd28<string[]>; BadChoice28<U> fails both.
            Assert.Equal(1, LookupIdxCount(ParamType("prodCons"), 7))
            Assert.Equal(0, LookupIdxCount(ParamType("prodCons"), 8))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R28_LookupMembers_ExpansiveRecursiveConstraintGrowth_TerminatesCleanly() {
        let dir = CreateWorkDir("issue6388-r28-expansive-growth")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR28Grow
{
    public interface IProdGrow28<out X> { }
    public interface IBoxGrow28<out X> { }

    public class Grow28<X> : IBoxGrow28<Grow28<Grow28<X>>> { }
    public sealed class GrowSealed28<X> : IBoxGrow28<GrowSealed28<GrowSealed28<X>>> { }
    public class Mut28<X> : IBoxGrow28<Mut28<List<X>>> { }

    public static class ExtGrow28
    {
        extension<T, U>(T value) where T : IProdGrow28<U> where U : IBoxGrow28<U>
        {
            public int this[U a, int t1] => 1;
        }
        extension<T, U>(T value) where T : IProdGrow28<U> where U : IBoxGrow28<U>, IDisposable
        {
            public int this[U a, int t1, int t2] => 2;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR28Grow", cs)
            let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            let gsSrc = `package main
import System
import ExtR28Grow

func Probe(
    g IProdGrow28[Grow28[int32]],
    gs IProdGrow28[GrowSealed28[int32]],
    m IProdGrow28[Mut28[int32]]
) {
    let _ = g
    let _ = gs
    let _ = m
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta28Grow.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = g", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, extraInts int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == 1 + extraInts)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Must terminate cleanly without stack overflow / OOM on expansive recursive types.
            let growMembers = LookupIdxCount(ParamType("g"), 1)
            let mutMembers = LookupIdxCount(ParamType("m"), 1)
            Assert.True(growMembers >= 0)
            Assert.True(mutMembers >= 0)
            // Independent constraint (IDisposable on sealed GrowSealed28) still rejects cleanly.
            Assert.Equal(0, LookupIdxCount(ParamType("gs"), 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    shared {
        private func CreateWorkDir(tag string) string {
            let dir = Path.Combine(AppContext.BaseDirectory, "ext-meta-6335", tag + "_" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(dir)
            return dir
        }

        internal func CompileCSharp15(dir string, assemblyName string, source string, allowUnsafe bool = false) string {
            let srcPath = Path.Combine(dir, assemblyName + ".cs")
            let outPath = Path.Combine(dir, assemblyName + ".dll")
            let rspPath = Path.Combine(dir, assemblyName + ".rsp")
            File.WriteAllText(srcPath, source)
            let rsp = StringBuilder()
            rsp.AppendLine("/nologo")
            rsp.AppendLine("/target:library")
            rsp.AppendLine("/langversion:15")
            rsp.AppendLine("/nullable:enable")
            rsp.AppendLine("/deterministic")
            if allowUnsafe {
                rsp.AppendLine("/unsafe")
            }
            rsp.AppendLine("/out:\"" + outPath + "\"")
            for reference in ReferenceResolver.HostTrustedPlatformAssemblyPaths() {
                rsp.AppendLine("/r:\"" + reference + "\"")
            }
            rsp.AppendLine("\"" + srcPath + "\"")
            File.WriteAllText(rspPath, rsp.ToString())
            let cscDll = FindCSharp15Compiler()
            let psi = ProcessStartInfo("dotnet", "\"" + cscDll + "\" @\"" + rspPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = dir
            }
            using let proc = Process.Start(psi)!!
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            Assert.True(proc.WaitForExit(30000), "csc.dll timed out")
            let output = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
            Assert.True(proc.ExitCode == 0 && File.Exists(outPath), "C# 15 fixture failed:\n" + output)
            return outPath
        }

        private func FindCSharp15Compiler() string {
            let psi = ProcessStartInfo("dotnet", "--list-sdks"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let proc = Process.Start(psi)!!
            let output = proc.StandardOutput.ReadToEnd()
            Assert.True(proc.WaitForExit(15000))
            var bestPath string? = nil
            for rawLine in output.Split('\n') {
                let line = rawLine.Trim()
                let bracket = line.IndexOf('[')
                let close = line.LastIndexOf(']')
                if bracket <= 0 || close <= bracket {
                    continue
                }
                let version = line.Substring(0, bracket).Trim()
                let sdkRoot = line.Substring(bracket + 1, close - bracket - 1).Trim()
                let candidate = Path.Combine(sdkRoot, version, "Roslyn", "bincore", "csc.dll")
                if File.Exists(candidate) {
                    if version.StartsWith("11.", StringComparison.Ordinal) {
                        return candidate
                    }
                    bestPath = candidate
                }
            }
            Assert.True(bestPath != nil, "Could not locate .NET 11 SDK csc.dll from `dotnet --list-sdks`:\n" + output)
            return bestPath!!
        }
        private const LibrarySource string = `#nullable enable
using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

namespace ExtMeta6335;

public class Box
{
    public int Value { get; set; }
    public int[] Items { get; } = new int[16];
    public static int StaticSink;
}

public struct Point
{
    public int X;
    public int Y;
}

public struct Cell<T>
{
    public T Value;
}

public static class BasicExtensions
{
    extension(Box b)
    {
        public int Doubled => b.Value * 2;
        public int MutableValue
        {
            get => b.Value;
            set => b.Value = value;
        }
        public int WriteOnly
        {
            set => b.Value = value;
        }
        public int PrivateGetProp
        {
            private get => b.Value;
            set => b.Value = value;
        }
        public int this[string a, string c]
        {
            private get => a.Length + c.Length;
            set => b.Value = value;
        }
        public ref int RefFirst => ref b.Items[0];
        public ref int this[byte slot] => ref b.Items[slot];
        public string? NullableLabel => b.Value > 0 ? b.Value.ToString() : null;
        public int this[int index]
        {
            get => b.Items[index];
            set => b.Items[index] = value;
        }
        public int this[int row, int col]
        {
            get => b.Items[row * 4 + col];
            set => b.Items[row * 4 + col] = value;
        }
        public static int DefaultSeed => 42;
        public static int StaticWriteOnly { set => Box.StaticSink = value; }
        public static int StaticAdder(int a, int c) => a + c;
    }

    extension<T>(List<T> list) where T : notnull
    {
        public bool IsEmpty => list.Count == 0;
        public T? FirstOrNull => list.Count > 0 ? list[0] : default;
        public T this[string tag]
        {
            get => list[int.Parse(tag)];
            set => list[int.Parse(tag)] = value;
        }
        public static List<T> EmptyList => new List<T>();
        public static T DefaultElem() => default!;
    }

    extension<T>(List<T> list) where T : struct
    {
        public T? FirstStructOrNull => list.Count > 0 ? list[0] : null;
    }

    extension<T>(List<T> list) where T : class
    {
        public T? FirstClassOrNull => list.Count > 0 ? list[0] : null;
        public T? this[bool classOnly] => list.Count > 0 ? list[0] : null;
    }

    extension(ref Point p)
    {
        public int Sum => p.X + p.Y;
        public int RefX
        {
            get => p.X;
            set => p.X = value;
        }
    }

    extension(ref Cell<object> c)
    {
        public object? RefObjWriteOnly { set => c.Value = value!; }
        public object? this[string key] { set => c.Value = value!; }
    }

    extension<T>(T? value) where T : struct
    {
        public T UnwrappedOrDefault => value ?? default;
    }

    extension(long n)
    {
        public int LongProp
        {
            get => (int)n;
            set { }
        }
    }
}

public static class CustomIndexerExtensions
{
    extension(Box b)
    {
        [IndexerName("CustomAt")]
        public int this[long index]
        {
            get => b.Items[(int)index];
            set => b.Items[(int)index] = value;
        }
    }
}
`
    }
}
