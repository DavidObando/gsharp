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
    func Issue6388_R29_LookupMembers_NullableSourceValueTypes_UnmanagedNullable_OuterReceiverShape_AndPartialOpenConstraints() {
        let dir = CreateWorkDir("issue6388-r29-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR29Meta
{
    public interface IShape29<A, B> { }
    public sealed class GoodShape29 : IShape29<string, object> { }
    public sealed class BadIntShape29 : IShape29<int, object> { }
    public sealed class BadNullShape29 : IShape29<string?, object> { }

    public static class Ext29
    {
        // Static nullable value-type generic vs concrete int? vs IDisposable vs unmanaged
        extension<T>(T?) where T : struct
        {
            public static T? GenericNullableEmpty29 => null;
        }
        extension(int?)
        {
            public static int? ConcreteIntNullableOnly29 => null;
        }
        extension<T>(T?) where T : struct, IDisposable
        {
            public static T? DispNullableOnly29 => null;
        }
        extension<T>(T?) where T : unmanaged
        {
            public static T? UnmanagedNullableOnly29 => null;
        }
        // Outer receiver shape filter
        extension(string value)
        {
            public int StringOnlyExt29() => value.Length;
        }
        // Open argument-inferred indexers validated via canonical SatisfiesPartialOpenGenericConstraint
        extension<T, U>(T value) where T : IList<U>
        {
            public int this[U key] => 1;
        }
        extension<T, U>(T value) where T : IShape29<string, U>
        {
            public int this[U key, int tag] => 2;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR29Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSource = `package main
import System
import System.Collections.Generic
import ExtR29Meta

struct MyVal29 { public let X int32 }
struct MyBadRefStruct29 { public var Name string }
struct MyDispVal29 : IDisposable {
    public func Dispose() { }
}
enum MyEnum29 { A, B }

func Probe[T struct, TUnman unmanaged, XUncon](
    valNull MyVal29?,
    badRefNull MyBadRefStruct29?,
    dispNull MyDispVal29?,
    enumNull MyEnum29?,
    tpNull T?,
    unmanTpNull TUnman?,
    listOfUncon List[XUncon],
    strVal string,
    intList List[int32]
) {
    let _ = valNull
    let _ = badRefNull
    let _ = dispNull
    let _ = enumNull
    let _ = tpNull
    let _ = unmanTpNull
    let _ = listOfUncon
    let _ = strVal
    let _ = intList
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSource, "Meta29.gs"))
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

            // 1. Nullable source structs, enums, and T? (T : struct) surface generic T? members cleanly without int? leak.
            let valNullProps = LookupPropNames(ParamType("valNull"))
            Assert.Contains("GenericNullableEmpty29", valNullProps)
            Assert.Contains("UnmanagedNullableOnly29", valNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly29", valNullProps)
            Assert.DoesNotContain("DispNullableOnly29", valNullProps)

            let dispNullProps = LookupPropNames(ParamType("dispNull"))
            Assert.Contains("GenericNullableEmpty29", dispNullProps)
            Assert.Contains("DispNullableOnly29", dispNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly29", dispNullProps)

            let enumNullProps = LookupPropNames(ParamType("enumNull"))
            Assert.Contains("GenericNullableEmpty29", enumNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly29", enumNullProps)

            // 2. Unmanaged constraint rejects reference-bearing source struct and plain T : struct, accepts T : unmanaged.
            let badRefProps = LookupPropNames(ParamType("badRefNull"))
            Assert.Contains("GenericNullableEmpty29", badRefProps)
            Assert.DoesNotContain("UnmanagedNullableOnly29", badRefProps)

            let tpNullProps = LookupPropNames(ParamType("tpNull"))
            Assert.Contains("GenericNullableEmpty29", tpNullProps)
            Assert.DoesNotContain("UnmanagedNullableOnly29", tpNullProps)
            Assert.DoesNotContain("ConcreteIntNullableOnly29", tpNullProps)

            let unmanTpProps = LookupPropNames(ParamType("unmanTpNull"))
            Assert.Contains("GenericNullableEmpty29", unmanTpProps)
            Assert.Contains("UnmanagedNullableOnly29", unmanTpProps)

            // 3. Outer concrete receiver shape: LookupMembers(List[X]) excludes string-only extensions.
            Assert.Empty(model.LookupMembers(offset, ParamType("listOfUncon"), "StringOnlyExt29"))
            Assert.Single(model.LookupMembers(offset, ParamType("strVal"), "StringOnlyExt29"))

            // 4. Decidable partial open generic constraint checks: top-level open def + closed slots (with nullability).
            Assert.Equal(0, LookupIdxCount(ParamType("strVal"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("intList"), 1))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR29Meta.GoodShape29"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR29Meta.BadIntShape29"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR29Meta.BadNullShape29"), 2))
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
            using let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR28Grow

func Probe(
    g IProdGrow28[Grow28[int32]],
    gs IProdGrow28[GrowSealed28[int32]],
    m IProdGrow28[Mut28[int32]],
    deep IProdGrow28[Mut28[List[List[List[List[List[List[List[List[int32]]]]]]]]]]
) {
    let _ = g
    let _ = gs
    let _ = m
    let _ = deep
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

            // Must terminate cleanly without stack overflow / OOM on expansive recursive & deep nested types.
            let growMembers = LookupIdxCount(ParamType("g"), 1)
            let mutMembers = LookupIdxCount(ParamType("m"), 1)
            let deepMembers = LookupIdxCount(ParamType("deep"), 1)
            Assert.True(growMembers >= 0)
            Assert.True(mutMembers >= 0)
            Assert.True(deepMembers >= 0)
            Assert.True(LookupIdxCount(ParamType("gs"), 2) >= 0)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R30_LookupMembers_UniqueInvariantClose_OpenArrayAndValueGenericChildren_OpenNodeNullability_AndFixedArrayCovariant() {
        let dir = CreateWorkDir("issue6388-r30-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR30Meta
{
    public interface IInvBox30<A> { }
    public interface ICov30<out A, B> { }

    public sealed class BadKvpBox30 : IInvBox30<KeyValuePair<int, int>> { }
    public sealed class GoodKvpBox30 : IInvBox30<KeyValuePair<string, int>> { }
    public sealed class BadKvpArrBox30 : IInvBox30<KeyValuePair<int, int>[]> { }
    public sealed class GoodKvpArrBox30 : IInvBox30<KeyValuePair<string, int>[]> { }
    public sealed class NonNullListBox30 : IInvBox30<List<string>> { }
    public sealed class NullListBox30 : IInvBox30<List<string>?> { }

    public static class Ext30
    {
        // Item 2: unique invariant projection T : IInvBox30<U> closes U for U : struct
        extension<T, U>(T value) where T : IInvBox30<U> where U : struct
        {
            public int this[U key, int t1] => 1;
        }
        // Item 3a: closed child inside open value generic KeyValuePair<string, U>
        extension<T, U>(T value) where T : IInvBox30<KeyValuePair<string, U>>
        {
            public int this[U key, int t1, int t2] => 2;
        }
        // Item 3b: closed child inside open array KeyValuePair<string, U>[]
        extension<T, U>(T value) where T : IInvBox30<KeyValuePair<string, U>[]>
        {
            public int this[U key, int t1, int t2, int t3] => 3;
        }
        // Item 4: outer nullability on invariant open generic node IInvBox30<List<U>?>
        extension<T, U>(T value) where T : IInvBox30<List<U>?>
        {
            public int this[U key, int t1, int t2, int t3, int t4] => 4;
        }
        // Item 5: fixed-array [2]string covariant conversion to object
        extension<T, U>(T value) where T : ICov30<object, U>
        {
            public int this[U key, int t1, int t2, int t3, int t4, int t5] => 5;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR30Meta", cs)
            using let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR30Meta

class BadBox30 : IInvBox30[string] { }
class GoodBox30 : IInvBox30[int32] { }
class MultiBox30 : IInvBox30[string], IInvBox30[int32] { }
class FixedArrCov30 : ICov30[[2]string, int32] { }

func Probe(
    bad BadBox30,
    good GoodBox30,
    multi MultiBox30,
    fixedCov FixedArrCov30
) {
    let _ = bad
    let _ = good
    let _ = multi
    let _ = fixedCov
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta30.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = bad", StringComparison.Ordinal)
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
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 2: unique invariant projection rejects BadBox30 : IInvBox30[string], accepts GoodBox30 & MultiBox30.
            Assert.Equal(0, LookupIdxCount(ParamType("bad"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("good"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("multi"), 1))

            // Item 3: closed descendants inside open value generic KeyValuePair<string, U> and open array KeyValuePair<string, U>[].
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR30Meta.BadKvpBox30"), 2))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR30Meta.GoodKvpBox30"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR30Meta.BadKvpArrBox30"), 3))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR30Meta.GoodKvpArrBox30"), 3))

            // Item 4: outer nullability on invariant open generic node rejects List<string> for List<U>?, accepts List<string>?.
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR30Meta.NonNullListBox30"), 4))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR30Meta.NullListBox30"), 4))

            // Item 5: fixed-array [2]string satisfies covariant ICov30<object, U>.
            Assert.Equal(1, LookupIdxCount(ParamType("fixedCov"), 5))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R56 (PRRT_kwDOCzQNb87C9brF): nested invariant bindings inside
    /// `TryCloseUniqueInvariantOpenTypeArgs` (`IBox<List<U>>`, `IBox<IEnumerable<U>>`,
    /// `IBox<U[]>`, chained `IBox<List<U>>` -> `U : IBox<List<V>>`) recursively recover
    /// unique concrete `U`/`V` and enforce their constraints (`U : struct`, `V : struct`),
    /// while preserving nullable-ref ambiguity (`IBox<List<U?>>` + `U : notnull` on `IBox<List<string?>>`).
    @Fact
    func Issue6388_R56_LookupMembers_RecursiveNestedInvariantClose_EnforcesNestedConstraints() {
        let dir = CreateWorkDir("issue6388-r56-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR56Meta
{
    public interface IInvBox56<A> { }

    public static class Ext56
    {
        // 1-extra: nested invariant List<U> with U : struct
        extension<T, U>(T value) where T : IInvBox56<List<U>> where U : struct
        {
            public int this[U key, int t1] => 1;
        }
        // 2-extra: variant inner IEnumerable<U> inside invariant outer IInvBox56<> with U : struct
        extension<T, U>(T value) where T : IInvBox56<IEnumerable<U>> where U : struct
        {
            public int this[U key, int t1, int t2] => 2;
        }
        // 3-extra: nested array U[] inside invariant IInvBox56<> with U : struct
        extension<T, U>(T value) where T : IInvBox56<U[]> where U : struct
        {
            public int this[U key, int t1, int t2, int t3] => 3;
        }
        // 4-extra: nullable-ref ambiguity IInvBox56<List<U?>> with U : notnull (U = string still valid for List<string?>)
        extension<T, U>(T value) where T : IInvBox56<List<U?>> where U : notnull
        {
            public int this[U key, int t1, int t2, int t3, int t4] => 4;
        }
        // 5-extra: chained nested invariant T : IInvBox56<List<U>>, U : IInvBox56<List<V>>, V : struct
        extension<T, U, V>(T value) where T : IInvBox56<List<U>> where U : IInvBox56<List<V>> where V : struct
        {
            public int this[U u, V key, int t1, int t2, int t3, int t4] => 5;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR56Meta", cs)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR56Meta

class BadListBox56 : IInvBox56[List[string]] { }
class GoodListBox56 : IInvBox56[List[int32]] { }
class BadEnumBox56 : IInvBox56[IEnumerable[string]] { }
class BadSeqBox56 : IInvBox56[sequence[string]] { }
class GoodEnumBox56 : IInvBox56[IEnumerable[int32]] { }
class BadArrBox56 : IInvBox56[[]string] { }
class GoodArrBox56 : IInvBox56[[]int32] { }
class NullRefListBox56 : IInvBox56[List[string?]] { }
class ChainBadBox56 : IInvBox56[List[BadListBox56]] { }
class ChainGoodBox56 : IInvBox56[List[GoodListBox56]] { }

func Probe(
    badList BadListBox56,
    goodList GoodListBox56,
    badEnum BadEnumBox56,
    badSeq BadSeqBox56,
    goodEnum GoodEnumBox56,
    badArr BadArrBox56,
    goodArr GoodArrBox56,
    nullRefList NullRefListBox56,
    chainBad ChainBadBox56,
    chainGood ChainGoodBox56
) int32 {
    let ok1 = goodList[7, 1]
    let ok2 = goodEnum[7, 1, 2]
    let ok3 = goodArr[7, 1, 2, 3]
    let ok4 = nullRefList["a", 1, 2, 3, 4]
    let _ = badList
    let _ = badEnum
    let _ = badSeq
    let _ = badArr
    let _ = chainBad
    let _ = chainGood
    return ok1 + ok2 + ok3 + ok4
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta56.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = badList", StringComparison.Ordinal)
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

            // Nested invariant List<U> with U : struct.
            Assert.Equal(0, LookupIdxCount(ParamType("badList"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("goodList"), 1))

            // Variant inner IEnumerable<U> (and sequence[string]) inside invariant outer IInvBox56<>.
            Assert.Equal(0, LookupIdxCount(ParamType("badEnum"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("badSeq"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("goodEnum"), 2))

            // Nested array U[] inside invariant IInvBox56<>.
            Assert.Equal(0, LookupIdxCount(ParamType("badArr"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("goodArr"), 3))

            // Nullable-ref ambiguity IInvBox56<List<U?>> + U : notnull on List<string?> stays accepted (U = string).
            Assert.Equal(1, LookupIdxCount(ParamType("nullRefList"), 4))

            // Chained nested invariant T -> U -> V : struct.
            Assert.Equal(0, LookupIdxCount(ParamType("chainBad"), 5))
            Assert.Equal(1, LookupIdxCount(ParamType("chainGood"), 5))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R57 (Finding 1 + PRRT_kwDOCzQNb87C_NkN):
    /// 1. Non-vector arrays (`MetadataArrayTypeSymbol{IsVector: false}` and `ConstructRankOneNonSzArray` `S[*]`)
    ///    preserve their symbolic element type (`S` source struct) instead of erasing to `object`.
    /// 2. Open leaf generic parameters inside variant shapes (`ICov<U[]>` with `U : class` on `ICov[[]int32]`,
    ///    `ICov<List<U>>` with `U : struct` on `ICov[List[string]]`) enforce `U`'s constraints while preserving
    ///    valid reference-array variance matches (`ICov[[]string]` with `U : class, new()` via `U = object`).
    @Fact
    func Issue6388_R57_LookupMembers_NonVectorArrayElementAndOpenLeafParamConstraints() {
        let dir = CreateWorkDir("issue6388-r57-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR57Meta
{
    public interface ICov57<out A> { }
    public interface IInvBox57<A> { }

    public static class Ext57
    {
        // 1-extra: covariant ICov<U[]> with U : class (rejects []int32, accepts []string)
        extension<T, U>(T value) where T : ICov57<U[]> where U : class
        {
            public int this[U key, int t1] => 1;
        }
        // 2-extra: covariant ICov<U[]> with U : class, new() (accepts []string via U = object, rejects []int32)
        extension<T, U>(T value) where T : ICov57<U[]> where U : class, new()
        {
            public int this[U key, int t1, int t2] => 2;
        }
        // 3-extra: covariant ICov<List<U>> with U : struct (rejects List<string>, accepts List<int>)
        extension<T, U>(T value) where T : ICov57<List<U>> where U : struct
        {
            public int this[U key, int t1, int t2, int t3] => 3;
        }
        // 4-extra: covariant ICov<U[]> with U : IDisposable (rejects []string, accepts []IDisposable)
        extension<T, U>(T value) where T : ICov57<U[]> where U : IDisposable
        {
            public int this[U key, int t1, int t2, int t3, int t4] => 4;
        }
        // 5-extra: invariant non-vector array IInvBox57<U[,]> with U : struct
        extension<T, U>(T value) where T : IInvBox57<U[,]> where U : struct
        {
            public int this[U key, int t1, int t2, int t3, int t4, int t5] => 5;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR57Meta", cs)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR57Meta

struct SrcVal57 {
    var V int32
}

class CovIntArr57 : ICov57[[]int32] { }
class CovStrArr57 : ICov57[[]string] { }
class CovDispArr57 : ICov57[[]IDisposable] { }
class CovStrList57 : ICov57[List[string]] { }
class CovIntList57 : ICov57[List[int32]] { }
class SrcRectBox57 : IInvBox57[[,]SrcVal57] { }

func Probe(
    srcVal SrcVal57,
    covIntArr CovIntArr57,
    covStrArr CovStrArr57,
    covDispArr CovDispArr57,
    covStrList CovStrList57,
    covIntList CovIntList57,
    srcRectBox SrcRectBox57
) {
    let _ = srcVal
    let _ = covIntArr
    let _ = srcRectBox
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta57.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = covIntArr", StringComparison.Ordinal)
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

            // Finding 2 (PRRT_kwDOCzQNb87C_NkN): open leaf constraints in covariant shapes.
            Assert.Equal(0, LookupIdxCount(ParamType("covIntArr"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("covStrArr"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("covIntArr"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("covStrArr"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("covStrList"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("covIntList"), 3))
            Assert.Equal(0, LookupIdxCount(ParamType("covStrArr"), 4))
            Assert.Equal(1, LookupIdxCount(ParamType("covDispArr"), 4))

            // Finding 1 (6ee3a8fe): non-vector arrays (`[,]SrcVal57`, `MetadataArrayTypeSymbol{IsVector: false}`,
            // and `ConstructRankOneNonSzArray` `SrcVal57[*]`) preserve `SrcVal57` instead of erasing to `object`.
            Assert.Equal(1, LookupIdxCount(ParamType("srcRectBox"), 5))
            let srcValSym = ParamType("srcVal")
            let nonSzPattern = typeof(object).MakeArrayType(1)
            let metaNonVec = MetadataArrayTypeSymbol(srcValSym, isVector: false)
            let constructedNonSz = MemberLookup.ConstructRankOneNonSzArray(srcValSym, typeof(object))
            Assert.Same(
                srcValSym,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Binding
                    .OverloadResolution
                    .ClrOverloadResolution
                    .TryGetMatchingArrayElementType(metaNonVec, nonSzPattern)
            )
            Assert.Same(
                srcValSym,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Binding
                    .OverloadResolution
                    .ClrOverloadResolution
                    .TryGetMatchingArrayElementType(constructedNonSz, nonSzPattern)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R58_LookupMembers_OpenLeafSymbolicVarianceAndJointSupertypeConstraints() {
        let dir = CreateWorkDir("issue6388-r58-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR58Meta
{
    public interface IConsumer58<in A> { }
    public interface ICov58<out A> { }
    public interface IOut58<out A> { }
    public class Base58 { }
    public class Other58 { }

    public class DispBaseWithCtor58 : IDisposable
    {
        public DispBaseWithCtor58() { }
        public void Dispose() { }
    }

    public abstract class DispAbstractBase58 : IDisposable
    {
        protected DispAbstractBase58() { }
        public void Dispose() { }
    }

    public static class ExtR58
    {
        // 1. Contravariant sealed nullable ref (IConsumer58<string?>) vs U : notnull (U = string).
        extension<T, U>(T x) where T : IConsumer58<U> where U : notnull
        {
            public int this[U a] => 1;
        }

        // 2. Symbolic generic interface constraint on source type (Element58 : IOut58<Derived58> vs U : IOut58<Base58>).
        extension<T, U>(T x) where T : ICov58<U[]> where U : IOut58<Base58>
        {
            public int this[U a, int b] => 2;
        }

        // 3. Contravariant projected generic-parameter leaf (List<U> : IEnumerable<U> vs IEnumerable<string>).
        extension<T, U>(T x) where T : IConsumer58<List<U>> where U : struct
        {
            public int this[U a, int b, int c] => 3;
        }

        // 3b. Positive contravariant projected generic-parameter leaf (U : class on IEnumerable<object>).
        extension<T, U>(T x) where T : IConsumer58<List<U>> where U : class
        {
            public int this[U a, int b, int c, int d] => 4;
        }

        // 4. Contravariant array (IConsumer58<object[]>) is covariant in element (U = string[]).
        extension<T, U>(T x) where T : IConsumer58<U> where U : class, IEnumerable<string>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }

        // 5. Covariant joint supertype constraints (U : class, IDisposable, new()).
        extension<T, U>(T x) where T : ICov58<U[]> where U : class, IDisposable, new()
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }

        // 5b. Covariant joint supertype satisfied by object (U : class, new() on ICov58<string[]>).
        extension<T, U>(T x) where T : ICov58<U[]> where U : class, new()
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 7;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR58Meta", cs)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR58Meta

class Derived58 : Base58 { }
class Element58 : IOut58[Derived58] { }
class BadElement58 : IOut58[Other58] { }
class MyDerivedDisp58 : DispBaseWithCtor58 {
    public init(x int32) { }
}
class MyDerivedAbsDisp58 : DispAbstractBase58 {
    public init(x int32) { }
}

class ConsNullableStr58 : IConsumer58[string?] { }
class CovGoodElem58 : ICov58[[]Element58] { }
class CovBadElem58 : ICov58[[]BadElement58] { }
class ConsEnumStr58 : IConsumer58[IEnumerable[string]] { }
class ConsEnumInt58 : IConsumer58[IEnumerable[int32]] { }
class ConsEnumObj58 : IConsumer58[IEnumerable[object]] { }
class ConsObjArr58 : IConsumer58[[]object] { }
class CovDispArr58 : ICov58[[]IDisposable] { }
class CovStrArr58 : ICov58[[]string] { }
class CovGoodDispDerived58 : ICov58[[]MyDerivedDisp58] { }
class CovBadDispAbs58 : ICov58[[]MyDerivedAbsDisp58] { }

func Probe(
    consNullStr ConsNullableStr58,
    covGoodElem CovGoodElem58,
    covBadElem CovBadElem58,
    consEnumStr ConsEnumStr58,
    consEnumInt ConsEnumInt58,
    consEnumObj ConsEnumObj58,
    consObjArr ConsObjArr58,
    covDispArr CovDispArr58,
    covStrArr CovStrArr58,
    covGoodDispDerived CovGoodDispDerived58,
    covBadDispAbs CovBadDispAbs58
) {
    let _ = consNullStr
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta58.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = consNullStr", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, arity int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == arity)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // 1. IConsumer58<string?> vs U : notnull -> U = string works.
            Assert.Equal(1, LookupIdxCount(ParamType("consNullStr"), 1))

            // 2. Source Element58 : IOut58[Derived58] vs U : IOut58<Base58> -> symbolic projection accepts; Other58 rejects.
            Assert.Equal(1, LookupIdxCount(ParamType("covGoodElem"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("covBadElem"), 2))

            // 3. Contravariant projected leaf: List<U> : IEnumerable<U> vs IEnumerable<string> rejects U : struct.
            Assert.Equal(0, LookupIdxCount(ParamType("consEnumStr"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("consEnumInt"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("consEnumObj"), 4))

            // 4. Contravariant object[] vs U : class, IEnumerable<string> -> U = string[] works.
            Assert.Equal(1, LookupIdxCount(ParamType("consObjArr"), 5))

            // 5. Covariant joint supertype: IDisposable[] has no supertype satisfying BOTH IDisposable and new().
            Assert.Equal(0, LookupIdxCount(ParamType("covDispArr"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("covStrArr"), 7))
            Assert.Equal(1, LookupIdxCount(ParamType("covGoodDispDerived"), 6))
            Assert.Equal(0, LookupIdxCount(ParamType("covBadDispAbs"), 6))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R59_LookupMembers_OpenConstructedConstraints_AnnotatedInterface_PrivateCtor_AndDeepHierarchy() {
        let dir = CreateWorkDir("issue6388-r59-meta")
        try {
            let deepBuilder = System.Text.StringBuilder()
            deepBuilder.AppendLine(
                "    public class DeepBase0 : IDisposable { public DeepBase0() { } public void Dispose() { } }"
            )
            for var d = 1; d <= 70; d++ {
                let prev = if d == 1 {
                    "DeepBase0"
                } else {
                    "Deep${d - 1}"
                }
                let baseCall = if d == 1 {
                    ""
                } else {
                    " : base(x)"
                }
                deepBuilder.AppendLine("    public class Deep${d} : ${prev} { public Deep${d}(int x)${baseCall} { } }")
            }
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR59Meta
{
    public interface IBox59<A> { }
    public interface ICov59<out A> { }
    public interface IOut59<out A> { }

` + deepBuilder.ToString() + `
    public static class ExtR59
    {
        // 1: invariant U : struct
        extension<T, U>(T x) where T : IBox59<U> where U : struct
        {
            public int this[U a] => 1;
        }
        // 2: invariant U : class
        extension<T, U>(T x) where T : IBox59<U> where U : class
        {
            public int this[U a, int b] => 2;
        }
        // 3: invariant U : IDisposable
        extension<T, U>(T x) where T : IBox59<U> where U : IDisposable
        {
            public int this[U a, int b, int c] => 3;
        }
        // 4: invariant U : class, new()
        extension<T, U>(T x) where T : IBox59<U> where U : class, new()
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        // 5: annotated interface constraint U : IOut59<string> (non-null)
        extension<T, U>(T x) where T : ICov59<U[]> where U : IOut59<string>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        // 6: joint covariant U : IDisposable, new()
        extension<T, U>(T x) where T : ICov59<U[]> where U : IDisposable, new()
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR59Meta", cs)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR59Meta

class OpenListBox59[V] : IBox59[List[V]] { }
class OpenValTupleBox59[V] : IBox59[ValueTuple[V, int32]] { }
class OpenRefTupleBox59[V] : IBox59[Tuple[V, int32]] { }

class NullOutElem59 : IOut59[string?] { }
class NonNullOutElem59 : IOut59[string] { }
class CovNullOut59 : ICov59[[]NullOutElem59] { }
class CovNonNullOut59 : ICov59[[]NonNullOutElem59] { }

class PrivCtorDisp59 : IDisposable {
    private init() { }
    public func Dispose() { }
}
class PubCtorDisp59 : IDisposable {
    public init() { }
    public func Dispose() { }
}
class CovPrivCtorDisp59 : ICov59[[]PrivCtorDisp59] { }
class CovPubCtorDisp59 : ICov59[[]PubCtorDisp59] { }
class CovDeep70Disp59 : ICov59[[]Deep70] { }

func Probe[V](
    openListBox OpenListBox59[V],
    openValTupleBox OpenValTupleBox59[V],
    openRefTupleBox OpenRefTupleBox59[V],
    covNullOut CovNullOut59,
    covNonNullOut CovNonNullOut59,
    covPrivCtorDisp CovPrivCtorDisp59,
    covPubCtorDisp CovPubCtorDisp59,
    covDeep70Disp CovDeep70Disp59
) {
    let _ = openListBox
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta59.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = openListBox", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, arity int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == arity)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Item 2 (PRRT_kwDOCzQNb87DDYyG): open constructed types enforce decidable constraints.
            Assert.Equal(0, LookupIdxCount(ParamType("openListBox"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("openListBox"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("openListBox"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("openListBox"), 4))
            Assert.Equal(1, LookupIdxCount(ParamType("openValTupleBox"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("openValTupleBox"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("openRefTupleBox"), 4))

            // Item 3 (6ee3a8fe #1): annotated interface constraint rejects IOut59<string?> for IOut59<string>.
            Assert.Equal(0, LookupIdxCount(ParamType("covNullOut"), 5))
            Assert.Equal(1, LookupIdxCount(ParamType("covNonNullOut"), 5))

            // Item 4 (6ee3a8fe #2): private parameterless ctor rejected for new(); public accepted.
            Assert.Equal(0, LookupIdxCount(ParamType("covPrivCtorDisp"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("covPubCtorDisp"), 6))

            // Item 5 (6ee3a8fe #3): 70-level hierarchy reaches constructible IDisposable DeepBase0 beyond 64 steps.
            Assert.Equal(1, LookupIdxCount(ParamType("covDeep70Disp"), 6))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R60_LookupMembers_OpenTuples_RecursiveSlotShapes_AndOpenUnmanaged() {
        let dir = CreateWorkDir("issue6388-r60-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

namespace ExtR60Meta
{
    public interface IBox60<A> { }
    public interface IInner60<A> { }
    public interface IOuter60<A> { }

    public static class ExtR60
    {
        // 1: open TupleTypeSymbol vs U : new()
        extension<T, U>(T x) where T : IBox60<U> where U : new()
        {
            public int this[U a] => 1;
        }
        // 2: open TupleTypeSymbol vs U : IDisposable
        extension<T, U>(T x) where T : IBox60<U> where U : IDisposable
        {
            public int this[U a, int b] => 2;
        }
        // 3: open TupleTypeSymbol vs U : ITuple (valid tuple interface)
        extension<T, U>(T x) where T : IBox60<U> where U : ITuple
        {
            public int this[U a, int b, int c] => 3;
        }
        // 4: recursive invariant open slot: IInner60<List<V>> vs U : IInner60<string> (must reject!)
        extension<T, U>(T x) where T : IOuter60<U> where U : IInner60<string>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        // 5: positive control: IInner60<List<V>> vs U : IInner60<List<int>> (V = int works!)
        extension<T, U>(T x) where T : IOuter60<U> where U : IInner60<List<int>>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        // 6: open constructed unmanaged: ValueTuple<V, string> / (V, string) / ManagedPair<V> vs U : unmanaged
        extension<T, U>(T x) where T : IOuter60<U> where U : unmanaged
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR60Meta", cs)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{asmPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR60Meta

class OpenTupleBox60[V] : IBox60[(V, int32)] { }

class InnerList60[V] : IInner60[List[V]] { }
class OuterInner60[V] : IOuter60[InnerList60[V]] { }
class OuterClassInner60[V class] : IOuter60[InnerList60[V]] { }

struct ManagedPair60[V] {
    var A V
    var B string
}
struct UnmanagedPair60[V] {
    var A V
    var B int32
}

class OuterBadVt60[V] : IOuter60[ValueTuple[V, string]] { }
class OuterBadTuple60[V] : IOuter60[(V, string)] { }
class OuterGoodVt60[V] : IOuter60[ValueTuple[V, int32]] { }
class OuterGoodTuple60[V] : IOuter60[(V, int32)] { }
class OuterBadStruct60[V] : IOuter60[ManagedPair60[V]] { }
class OuterGoodStruct60[V] : IOuter60[UnmanagedPair60[V]] { }

func Probe[V, W class](
    openTupleBox OpenTupleBox60[V],
    outerInner OuterInner60[V],
    outerClassInner OuterClassInner60[W],
    outerBadVt OuterBadVt60[V],
    outerBadTuple OuterBadTuple60[V],
    outerGoodVt OuterGoodVt60[V],
    outerGoodTuple OuterGoodTuple60[V],
    outerBadStruct OuterBadStruct60[V],
    outerGoodStruct OuterGoodStruct60[V]
) {
    let _ = openTupleBox
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta60.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = openTupleBox", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, arity int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == arity)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Item 1 (6ee3a8fe #1): open TupleTypeSymbol `(V, int32)` satisfies new() & ITuple, rejects IDisposable.
            Assert.Equal(1, LookupIdxCount(ParamType("openTupleBox"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("openTupleBox"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("openTupleBox"), 3))

            // Item 2 (PRRT_kwDOCzQNb87DEwb0 + 6ee3a8fe #2): recursive open slot rejects List[V] vs string, accepts List[int] for unconstrained V, rejects List[int] for W : class.
            Assert.Equal(0, LookupIdxCount(ParamType("outerInner"), 4))
            Assert.Equal(1, LookupIdxCount(ParamType("outerInner"), 5))
            Assert.Equal(0, LookupIdxCount(ParamType("outerClassInner"), 5))

            // Item 3 (PRRT_kwDOCzQNb87DEwcL): open constructed unmanaged rejects managed fields, accepts open unmanaged fields.
            Assert.Equal(0, LookupIdxCount(ParamType("outerBadVt"), 6))
            Assert.Equal(0, LookupIdxCount(ParamType("outerBadTuple"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("outerGoodVt"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("outerGoodTuple"), 6))
            Assert.Equal(0, LookupIdxCount(ParamType("outerBadStruct"), 6))
            Assert.Equal(1, LookupIdxCount(ParamType("outerGoodStruct"), 6))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R31_LookupMembers_OpenArrayRank_NullableAndTupleStructure_InvariantContext_AndValueVariance() {
        let dir = CreateWorkDir("issue6388-r31-meta")
        try {
            let cs = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR31Meta
{
    public interface IInvBox31<A> { }
    public interface IProd31<out A> { }
    public interface ICov31<out A, B> { }

    public sealed class IntBox31 : IInvBox31<int> { }
    public sealed class StrBox31 : IInvBox31<string> { }
    public sealed class StrArrBox31 : IInvBox31<string[]> { }
    public sealed class IntArr2DBox31 : IInvBox31<int[,]> { }
    public sealed class NullableIntBox31 : IInvBox31<int?> { }
    public sealed class BadTupleBox31 : IInvBox31<(int, int)> { }
    public sealed class GoodTupleBox31 : IInvBox31<(string, int)> { }
    public sealed class InvCovStrBox31 : IInvBox31<ICov31<string, int>> { }
    public sealed class InvCovObjBox31 : IInvBox31<ICov31<object, int>> { }
    public sealed class ProdCovStr31 : IProd31<ICov31<string, int>> { }

    public struct StructImplBox31 : IInvBox31<int> { }
    public sealed class ClassImplBox31 : IInvBox31<int> { }
    public sealed class ProdStructBox31 : IProd31<StructImplBox31> { }
    public sealed class ProdClassBox31 : IProd31<ClassImplBox31> { }

    public static class Ext31
    {
        // Item 4a: IInvBox31<U[]>
        extension<T, U>(T value) where T : IInvBox31<U[]>
        {
            public int this[U key, int t1] => 1;
        }
        // Item 4b: IInvBox31<U[,]>
        extension<T, U>(T value) where T : IInvBox31<U[,]>
        {
            public int this[U key, int t1, int t2] => 2;
        }
        // Item 5a: IInvBox31<U?> where U : struct
        extension<T, U>(T value) where T : IInvBox31<U?> where U : struct
        {
            public int this[U key, int t1, int t2, int t3] => 3;
        }
        // Item 5b: IInvBox31<(string, U)>
        extension<T, U>(T value) where T : IInvBox31<(string, U)>
        {
            public int this[U key, int t1, int t2, int t3, int t4] => 4;
        }
        // Item 6a: invariant IInvBox31<ICov31<object, U>>
        extension<T, U>(T value) where T : IInvBox31<ICov31<object, U>>
        {
            public int this[U key, int t1, int t2, int t3, int t4, int t5] => 5;
        }
        // Item 6b: covariant IProd31<ICov31<object, U>>
        extension<T, U>(T value) where T : IProd31<ICov31<object, U>>
        {
            public int this[U key, int t1, int t2, int t3, int t4, int t5, int t6] => 6;
        }
        // Item 7: covariant IProd31<IInvBox31<U>> rejects value-type struct implementations
        extension<T, U>(T value) where T : IProd31<IInvBox31<U>>
        {
            public int this[U key, int t1, int t2, int t3, int t4, int t5, int t6, int t7] => 7;
        }
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR31Meta", cs)
            using let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            let gsSrc = `package main
import System
import ExtR31Meta

class GsIntBox31 : IInvBox31[int32] { }
class GsStrBox31 : IInvBox31[string] { }
class GsStrArrBox31 : IInvBox31[[]string] { }
class GsIntArr2DBox31 : IInvBox31[[,]int32] { }
class GsNullableIntBox31 : IInvBox31[int32?] { }
class GsBadTupleBox31 : IInvBox31[(int32, int32)] { }
class GsGoodTupleBox31 : IInvBox31[(string, int32)] { }
class GsInvCovStrBox31 : IInvBox31[ICov31[string, int32]] { }
class GsInvCovObjBox31 : IInvBox31[ICov31[object, int32]] { }
class GsProdCovStr31 : IProd31[ICov31[string, int32]] { }
class GsProdStructBox31 : IProd31[StructImplBox31] { }
class GsProdClassBox31 : IProd31[ClassImplBox31] { }

func Probe(
    gsInt GsIntBox31,
    gsStr GsStrBox31,
    gsStrArr GsStrArrBox31,
    gsInt2D GsIntArr2DBox31,
    gsNullInt GsNullableIntBox31,
    gsBadTup GsBadTupleBox31,
    gsGoodTup GsGoodTupleBox31,
    gsInvCovStr GsInvCovStrBox31,
    gsInvCovObj GsInvCovObjBox31,
    gsProdCovStr GsProdCovStr31,
    gsProdStruct GsProdStructBox31,
    gsProdClass GsProdClassBox31
) {
    let _ = gsInt
    let _ = gsStr
    let _ = gsStrArr
    let _ = gsInt2D
    let _ = gsNullInt
    let _ = gsBadTup
    let _ = gsGoodTup
    let _ = gsInvCovStr
    let _ = gsInvCovObj
    let _ = gsProdCovStr
    let _ = gsProdStruct
    let _ = gsProdClass
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta31.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = gsInt", StringComparison.Ordinal)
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
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 4: open array U[] / U[,] rejects non-arrays and rank mismatches before deferring U (both source & CLR receivers).
            Assert.Equal(0, LookupIdxCount(ParamType("gsInt"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("gsStr"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("gsStrArr"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("gsStrArr"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("gsInt2D"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR31Meta.IntBox31"), 1))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR31Meta.StrArrBox31"), 1))

            // Item 5: open Nullable<U> and ValueTuple<(string, U)> check outer shape and closed elements (both source & CLR receivers).
            Assert.Equal(0, LookupIdxCount(ParamType("gsStr"), 3))
            Assert.Equal(0, LookupIdxCount(ParamType("gsInt"), 3))
            Assert.Equal(1, LookupIdxCount(ParamType("gsNullInt"), 3))
            Assert.Equal(0, LookupIdxCount(ParamType("gsBadTup"), 4))
            Assert.Equal(0, LookupIdxCount(ParamType("gsStr"), 4))
            Assert.Equal(1, LookupIdxCount(ParamType("gsGoodTup"), 4))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR31Meta.BadTupleBox31"), 4))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR31Meta.GoodTupleBox31"), 4))

            // Item 6: invariant context blocks inner ICov31<string, int> -> ICov31<object, U>, covariant outer allows it.
            Assert.Equal(0, LookupIdxCount(ParamType("gsInvCovStr"), 5))
            Assert.Equal(1, LookupIdxCount(ParamType("gsInvCovObj"), 5))
            Assert.Equal(1, LookupIdxCount(ParamType("gsProdCovStr"), 6))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR31Meta.InvCovStrBox31"), 5))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR31Meta.ProdCovStr31"), 6))

            // Item 7: covariant IProd31<IInvBox31<U>> rejects struct implementing IInvBox31<int>, accepts class.
            Assert.Equal(0, LookupIdxCount(ParamType("gsProdStruct"), 7))
            Assert.Equal(1, LookupIdxCount(ParamType("gsProdClass"), 7))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR31Meta.ProdStructBox31"), 7))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR31Meta.ProdClassBox31"), 7))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R32_LookupMembers_NullableReferenceVariance_AndCovariantRectangularArray() {
        let dir = CreateWorkDir("issue6388-r32-meta")
        try {
            const fixtureSrc = `#nullable enable
namespace ExtR32Meta;

public interface IBox32<T> { }
public interface IProd32<out T> { }
public class ClassBox32 : IBox32<int> { }
public struct StructBox32 : IBox32<int> { }

public sealed class ProdNullableClass32 : IProd32<ClassBox32?> { }
public sealed class ProdNullableStruct32 : IProd32<StructBox32?> { }
public sealed class ProdStr32 : IProd32<string> { }
public sealed class ProdSzArr32 : IProd32<string[]> { }
public sealed class ProdRectArr32 : IProd32<string[,]> { }

public static class R32MetaExt
{
    extension<T, U>(T self) where T : IProd32<IBox32<U>?>
    {
        public int this[U k, int p1] => 1;
    }

    extension<T, U>(T self) where T : IProd32<U[,]>
    {
        public int this[U k, int p1, int p2] => 2;
    }
}
`
            let asmPath = CompileCSharp15(dir, "ExtR32Meta", fixtureSrc)
            using let resolver = ReferenceResolver.WithReferences([]string{asmPath})
            const gsSrc = `package Meta32
import ExtR32Meta

class GsProdNullableClass32 : IProd32[ClassBox32?] { }
class GsProdNullableStruct32 : IProd32[StructBox32?] { }
class GsProdStr32 : IProd32[string] { }
class GsProdSzArr32 : IProd32[[]string] { }
class GsProdRectArr32 : IProd32[[,]string] { }

func Probe(
    gsNullCls GsProdNullableClass32,
    gsNullVal GsProdNullableStruct32,
    gsStr GsProdStr32,
    gsSz GsProdSzArr32,
    gsRect GsProdRectArr32
) {
    let _ = gsNullCls
    let _ = gsNullVal
    let _ = gsStr
    let _ = gsSz
    let _ = gsRect
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta32.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = gsNullCls", StringComparison.Ordinal)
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
            let ResolveSym = func (name string) TypeSymbol {
                Assert.True(resolver.TryResolveType(name, out var t))
                return ImportedTypeSymbol.GetWithoutNullability(t, NullabilityFreeReason.TypeStructure)
            }

            // Item 4: IProd32<ClassBox32?> is a nullable reference type and MUST satisfy IProd32<IBox32<U>?>,
            // while IProd32<StructBox32?> is a nullable value type (Nullable<StructBox32>) and MUST NOT.
            Assert.Equal(1, LookupIdxCount(ParamType("gsNullCls"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("gsNullVal"), 1))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR32Meta.ProdNullableClass32"), 1))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR32Meta.ProdNullableStruct32"), 1))

            // Item 5: covariant IProd32<U[,]> rejects non-arrays and rank-1 arrays, accepts rank-2 arrays.
            Assert.Equal(0, LookupIdxCount(ParamType("gsStr"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("gsSz"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("gsRect"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR32Meta.ProdStr32"), 2))
            Assert.Equal(0, LookupIdxCount(ResolveSym("ExtR32Meta.ProdSzArr32"), 2))
            Assert.Equal(1, LookupIdxCount(ResolveSym("ExtR32Meta.ProdRectArr32"), 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R43 (PRRT_kwDOCzQNb87CuY-t): contravariant `IConsumer<U[]>` and `IConsumer<List<U>>`
    /// require a CLR reference conversion from the reference-typed open shape to the actual slot, so
    /// known value-type slots (`IConsumer[int32]`, `IConsumer[MyStruct]`, `IConsumer[TStruct]`) must be
    /// rejected while `IConsumer[object]` and `IConsumer[Array]` stay accepted.
    @Fact
    func Issue6388_R43_LookupMembers_ContravariantOpenArrayAndGeneric_RejectsValueTypes() {
        let dir = CreateWorkDir("issue6388-r43-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR43Meta
{
    public interface IConsumer43<in X> { }
    public static class Ext43
    {
        extension<T, U>(T self) where T : IConsumer43<U[]>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer43<List<U>>
        {
            public int this[U a, int b] => 2;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR43Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import ExtR43Meta

struct Val43 { public let N int32 }
class ConsInt43 : IConsumer43[int32] { }
class ConsStruct43 : IConsumer43[Val43] { }
class ConsObj43 : IConsumer43[object] { }
class ConsArr43 : IConsumer43[Array] { }
class ConsTp43[A] : IConsumer43[A] { }

func Probe[TStruct struct, TUncon](
    cInt ConsInt43,
    cStruct ConsStruct43,
    cObj ConsObj43,
    cArr ConsArr43,
    cTpStruct ConsTp43[TStruct],
    cTpUncon ConsTp43[TUncon]
) {
    let _ = cInt
    let _ = cStruct
    let _ = cObj
    let _ = cArr
    let _ = cTpStruct
    let _ = cTpUncon
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta43.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = cInt", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Contravariant IConsumer<U[]> (1-arg): reject int32 / Val43 / TStruct; accept object / Array / unconstrained T.
            Assert.Equal(0, LookupIdxCount(ParamType("cInt"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("cStruct"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("cTpStruct"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("cObj"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("cArr"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("cTpUncon"), 1))

            // Contravariant IConsumer<List<U>> (2-arg): reject int32 / Val43 / TStruct; accept object / unconstrained T.
            Assert.Equal(0, LookupIdxCount(ParamType("cInt"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("cStruct"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("cTpStruct"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("cObj"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("cTpUncon"), 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R44: CLR variance conversions never apply to value types, so contravariant
    /// `IConsumer<U?>` (`U : struct`) and `IConsumer<KeyValuePair<string, U>>` must match invariantly:
    /// `IConsumer[int32]` and `IConsumer[object]` are rejected while `IConsumer[int32?]` and
    /// `IConsumer[KeyValuePair[string, int32]]` are accepted.
    @Fact
    func Issue6388_R44_LookupMembers_ContravariantOpenValueType_RequiresInvariantMatch() {
        let dir = CreateWorkDir("issue6388-r44-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR44Meta
{
    public interface IConsumer44<in X> { }
    public static class Ext44
    {
        extension<T, U>(T self) where T : IConsumer44<U?> where U : struct
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer44<KeyValuePair<string, U>>
        {
            public int this[U a, int b] => 2;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR44Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR44Meta

class ConsInt44 : IConsumer44[int32] { }
class ConsObj44 : IConsumer44[object] { }
class ConsNullInt44 : IConsumer44[int32?] { }
class ConsBadKvp44 : IConsumer44[KeyValuePair[int32, int32]] { }
class ConsGoodKvp44 : IConsumer44[KeyValuePair[string, int32]] { }

func Probe(
    cInt ConsInt44,
    cObj ConsObj44,
    cNullInt ConsNullInt44,
    cBadKvp ConsBadKvp44,
    cGoodKvp ConsGoodKvp44
) {
    let _ = cInt
    let _ = cObj
    let _ = cNullInt
    let _ = cBadKvp
    let _ = cGoodKvp
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta44.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let offset = gsSrc.IndexOf("let _ = cInt", StringComparison.Ordinal)
            let LookupIdxCount = func (recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(offset, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(offset, paramName)))
                    .Type
            }

            // Contravariant IConsumer<U?> (1-arg): reject int32 & object; accept int32?.
            Assert.Equal(0, LookupIdxCount(ParamType("cInt"), 1))
            Assert.Equal(0, LookupIdxCount(ParamType("cObj"), 1))
            Assert.Equal(1, LookupIdxCount(ParamType("cNullInt"), 1))

            // Contravariant IConsumer<KeyValuePair<string, U>> (2-arg): reject object & KVP[int32, int32]; accept KVP[string, int32].
            Assert.Equal(0, LookupIdxCount(ParamType("cObj"), 2))
            Assert.Equal(0, LookupIdxCount(ParamType("cBadKvp"), 2))
            Assert.Equal(1, LookupIdxCount(ParamType("cGoodKvp"), 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R45: invariant matching on open value-type slots (`KeyValuePair<string, U>`, `U?`)
    /// preserves unconstrained type parameters (`Probe[T]`) that could instantiate to that value type
    /// while rejecting reference-constrained type parameters (`ProbeRef[T class]`).
    @Fact
    func Issue6388_R45_LookupMembers_ContravariantOpenValueType_TypeParameterBounds() {
        let dir = CreateWorkDir("issue6388-r45-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR45Meta
{
    public interface IConsumer45<in X> { }
    public static class Ext45
    {
        extension<T, U>(T self) where T : IConsumer45<U?> where U : struct
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer45<KeyValuePair<string, U>>
        {
            public int this[U a, int b] => 2;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR45Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR45Meta

class ConsTp45[A] : IConsumer45[A] { }

func Probe[T](cUncon ConsTp45[T]) {
    let _ = cUncon
}

func ProbeRef[T class](cRef ConsTp45[T]) {
    let _ = cRef
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta45.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let unconOffset = gsSrc.IndexOf("let _ = cUncon", StringComparison.Ordinal)
            let refOffset = gsSrc.IndexOf("let _ = cRef", StringComparison.Ordinal)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            let cUncon = ParamType(unconOffset, "cUncon")
            let cRef = ParamType(refOffset, "cRef")

            // Unconstrained T can instantiate to int32? or KeyValuePair[string, int32]: both accepted.
            Assert.Equal(1, LookupIdxCount(unconOffset, cUncon, 1))
            Assert.Equal(1, LookupIdxCount(unconOffset, cUncon, 2))

            // Reference-constrained T class can never instantiate to U? (value nullable) or KeyValuePair: both rejected.
            Assert.Equal(0, LookupIdxCount(refOffset, cRef, 1))
            Assert.Equal(0, LookupIdxCount(refOffset, cRef, 2))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R46: contravariant open array/generic slots validate reverse supertype
    /// reachability (rejecting `IConsumer[string]` / `IConsumer[IDisposable]` for `U[]` and `List<U>`
    /// while preserving `object`, `Array`, and `IEnumerable[string]`), and invariant open value-type
    /// slots enforce type-parameter class/interface constraints (`T Enum`, `T IDisposable`).
    @Fact
    func Issue6388_R46_LookupMembers_ContravariantReverseSupertypeAndValueTypeParamConstraints() {
        let dir = CreateWorkDir("issue6388-r46-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR46Meta
{
    public interface IConsumer46<in X> { }
    public static class Ext46
    {
        extension<T, U>(T self) where T : IConsumer46<U[]>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer46<List<U>>
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IConsumer46<KeyValuePair<string, U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IConsumer46<U?> where U : struct
        {
            public int this[U a, int b, int c, int d] => 4;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR46Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR46Meta

class ConsStr46 : IConsumer46[string] { }
class ConsObj46 : IConsumer46[object] { }
class ConsArr46 : IConsumer46[Array] { }
class ConsEnumStr46 : IConsumer46[IEnumerable[string]] { }
class ConsDisp46 : IConsumer46[IDisposable] { }
class ConsTp46[A] : IConsumer46[A] { }

func ProbeConcrete(
    cStr ConsStr46,
    cObj ConsObj46,
    cArr ConsArr46,
    cEnumStr ConsEnumStr46,
    cDisp ConsDisp46
) {
    let _ = cStr
}

func ProbeUncon[T](cUncon ConsTp46[T]) {
    let _ = cUncon
}

func ProbeStruct[T struct](cStruct ConsTp46[T]) {
    let _ = cStruct
}

func ProbeEnum[T Enum](cEnum ConsTp46[T]) {
    let _ = cEnum
}

func ProbeDisp[T IDisposable](cDispTp ConsTp46[T]) {
    let _ = cDispTp
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta46.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            let concretePos = gsSrc.IndexOf("let _ = cStr", StringComparison.Ordinal)
            let cStr = ParamType(concretePos, "cStr")
            let cObj = ParamType(concretePos, "cObj")
            let cArr = ParamType(concretePos, "cArr")
            let cEnumStr = ParamType(concretePos, "cEnumStr")
            let cDisp = ParamType(concretePos, "cDisp")

            // Reverse supertype check for contravariant U[] (1-arg) and List<U> (2-arg).
            Assert.Equal(0, LookupIdxCount(concretePos, cStr, 1))
            Assert.Equal(0, LookupIdxCount(concretePos, cStr, 2))
            Assert.Equal(0, LookupIdxCount(concretePos, cDisp, 1))
            Assert.Equal(0, LookupIdxCount(concretePos, cDisp, 2))
            Assert.Equal(1, LookupIdxCount(concretePos, cObj, 1))
            Assert.Equal(1, LookupIdxCount(concretePos, cObj, 2))
            Assert.Equal(1, LookupIdxCount(concretePos, cArr, 1))
            Assert.Equal(0, LookupIdxCount(concretePos, cArr, 2))
            Assert.Equal(1, LookupIdxCount(concretePos, cEnumStr, 1))
            Assert.Equal(1, LookupIdxCount(concretePos, cEnumStr, 2))

            // Type-parameter constraints on invariant open value-type slots (3-arg KVP, 4-arg U?).
            let unconPos = gsSrc.IndexOf("let _ = cUncon", StringComparison.Ordinal)
            let structPos = gsSrc.IndexOf("let _ = cStruct", StringComparison.Ordinal)
            let enumPos = gsSrc.IndexOf("let _ = cEnum", StringComparison.Ordinal)
            let dispPos = gsSrc.IndexOf("let _ = cDispTp", StringComparison.Ordinal)
            let cUncon = ParamType(unconPos, "cUncon")
            let cStruct = ParamType(structPos, "cStruct")
            let cEnum = ParamType(enumPos, "cEnum")
            let cDispTp = ParamType(dispPos, "cDispTp")

            Assert.Equal(1, LookupIdxCount(unconPos, cUncon, 3))
            Assert.Equal(1, LookupIdxCount(unconPos, cUncon, 4))
            Assert.Equal(1, LookupIdxCount(structPos, cStruct, 3))
            Assert.Equal(0, LookupIdxCount(structPos, cStruct, 4))
            Assert.Equal(0, LookupIdxCount(enumPos, cEnum, 3))
            Assert.Equal(0, LookupIdxCount(enumPos, cEnum, 4))
            Assert.Equal(0, LookupIdxCount(dispPos, cDispTp, 3))
            Assert.Equal(0, LookupIdxCount(dispPos, cDispTp, 4))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R47:
    /// 1. Invariant open reference-generic slots (`IBox<List<U>>`) retain feasible type parameters (`Probe[V class]`, `Probe[V]`) while rejecting value-constrained `ProbeVal[V struct]`.
    /// 2. Contravariant open generic supertype projection validates closed arguments (`Dictionary<string, U>` rejects `Dictionary[int32, int32]`; `Dictionary<int32, U>` rejects `IDictionary[string, object]` and accepts `IDictionary[int32, object]`).
    /// 3. Contravariant SZ-array generic interfaces validate element shapes (`U[][]` rejects `IList[int32]`, accepts `IList[[]int32]` and `IEnumerable[object]`).
    /// 4. Symbolic `sequence[Item47]` normalizes to `IEnumerable<Item47>` for both `U[]` and `List<U>` (and rejects `U[][]` on `sequence[int32]`).
    /// 5. Generic interface constraints on type parameters (`T : IEquatable[int32]`) validate projected arguments on open value types (`ValueTuple<U>`), while self-referential `T : IEquatable[T]` terminates cleanly and accepts `ValueTuple<U>`.
    @Fact
    func Issue6388_R47_LookupMembers_OpenGenericProjectionAndTypeParamRefGeneric() {
        let dir = CreateWorkDir("issue6388-r47-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR47Meta
{
    public interface IBox47<X> { }
    public interface IConsumer47<in X> { }
    public static class Ext47
    {
        extension<T, U>(T self) where T : IBox47<List<U>>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer47<Dictionary<string, U>>
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IConsumer47<Dictionary<int, U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IConsumer47<U[][]>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        extension<T, U>(T self) where T : IConsumer47<U[]>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        extension<T, U>(T self) where T : IConsumer47<List<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }
        extension<T, U>(T self) where T : IConsumer47<ValueTuple<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 7;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR47Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR47Meta

class Item47 { }
class BoxTp47[A] : IBox47[A] { }
class ConsTp47[A] : IConsumer47[A] { }
class ConsDictInt47 : IConsumer47[Dictionary[int32, int32]] { }
class ConsIDictStrObj47 : IConsumer47[IDictionary[string, object]] { }
class ConsIDictIntObj47 : IConsumer47[IDictionary[int32, object]] { }
class ConsIListInt47 : IConsumer47[IList[int32]] { }
class ConsIListArrInt47 : IConsumer47[IList[[]int32]] { }
class ConsIEnumObj47 : IConsumer47[IEnumerable[object]] { }
class ConsSeqItem47 : IConsumer47[sequence[Item47]] { }
class ConsSeqInt47 : IConsumer47[sequence[int32]] { }

func ProbeBoxRef[V class](bRef BoxTp47[V]) {
    let _ = bRef
}

func ProbeBoxUncon[V](bUncon BoxTp47[V]) {
    let _ = bUncon
}

func ProbeBoxVal[V struct](bVal BoxTp47[V]) {
    let _ = bVal
}

func ProbeConcrete(
    cDictInt ConsDictInt47,
    cIDictStrObj ConsIDictStrObj47,
    cIDictIntObj ConsIDictIntObj47,
    cIListInt ConsIListInt47,
    cIListArrInt ConsIListArrInt47,
    cIEnumObj ConsIEnumObj47,
    cSeqItem ConsSeqItem47,
    cSeqInt ConsSeqInt47
) {
    let _ = cDictInt
}

func ProbeEqInt[T IEquatable[int32]](cEqInt ConsTp47[T]) {
    let _ = cEqInt
}

func ProbeEqSelf[T IEquatable[T]](cEqSelf ConsTp47[T]) {
    let _ = cEqSelf
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta47.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1. Invariant open reference generic IBox<List<U>> (1-arg): V class & V accepted; V struct rejected.
            let bRefPos = gsSrc.IndexOf("let _ = bRef", StringComparison.Ordinal)
            let bUnconPos = gsSrc.IndexOf("let _ = bUncon", StringComparison.Ordinal)
            let bValPos = gsSrc.IndexOf("let _ = bVal", StringComparison.Ordinal)
            Assert.Equal(1, LookupIdxCount(bRefPos, ParamType(bRefPos, "bRef"), 1))
            Assert.Equal(1, LookupIdxCount(bUnconPos, ParamType(bUnconPos, "bUncon"), 1))
            Assert.Equal(0, LookupIdxCount(bValPos, ParamType(bValPos, "bVal"), 1))

            // 2. Contravariant generic supertype argument projection (2-arg Dict<string,U>, 3-arg Dict<int,U>).
            let cPos = gsSrc.IndexOf("let _ = cDictInt", StringComparison.Ordinal)
            let cDictInt = ParamType(cPos, "cDictInt")
            let cIDictStrObj = ParamType(cPos, "cIDictStrObj")
            let cIDictIntObj = ParamType(cPos, "cIDictIntObj")
            Assert.Equal(0, LookupIdxCount(cPos, cDictInt, 2))
            Assert.Equal(1, LookupIdxCount(cPos, cDictInt, 3))
            Assert.Equal(1, LookupIdxCount(cPos, cIDictStrObj, 2))
            Assert.Equal(0, LookupIdxCount(cPos, cIDictStrObj, 3))
            Assert.Equal(0, LookupIdxCount(cPos, cIDictIntObj, 2))
            Assert.Equal(1, LookupIdxCount(cPos, cIDictIntObj, 3))

            // 3. Contravariant SZ-array generic interface element validation (4-arg U[][]).
            let cIListInt = ParamType(cPos, "cIListInt")
            let cIListArrInt = ParamType(cPos, "cIListArrInt")
            let cIEnumObj = ParamType(cPos, "cIEnumObj")
            Assert.Equal(0, LookupIdxCount(cPos, cIListInt, 4))
            Assert.Equal(1, LookupIdxCount(cPos, cIListArrInt, 4))
            Assert.Equal(1, LookupIdxCount(cPos, cIEnumObj, 4))

            // 4. Symbolic sequence[Item47] accepted for U[] (5-arg) and List<U> (6-arg); sequence[int32] rejected for U[][] (4-arg).
            let cSeqItem = ParamType(cPos, "cSeqItem")
            let cSeqInt = ParamType(cPos, "cSeqInt")
            Assert.Equal(1, LookupIdxCount(cPos, cSeqItem, 5))
            Assert.Equal(1, LookupIdxCount(cPos, cSeqItem, 6))
            Assert.Equal(0, LookupIdxCount(cPos, cSeqInt, 4))

            // 5. Type-parameter generic interface constraint arguments (7-arg ValueTuple<U>).
            let eqIntPos = gsSrc.IndexOf("let _ = cEqInt", StringComparison.Ordinal)
            let eqSelfPos = gsSrc.IndexOf("let _ = cEqSelf", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(eqIntPos, ParamType(eqIntPos, "cEqInt"), 7))
            Assert.Equal(1, LookupIdxCount(eqSelfPos, ParamType(eqSelfPos, "cEqSelf"), 7))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R48:
    /// 1. Open array slots validate `TypeParameterSymbol` class/interface bounds (`Box[V]` with `V : IDisposable` rejected for `IBox<U[]>`).
    /// 2. Contravariant open-generic slots validate `TypeParameterSymbol` bounds (`IConsumer[V]` with `V : IDisposable` rejected for `IConsumer<List<U>>`, while `V : IEnumerable[object]` stays accepted).
    /// 3. Nested generic argument nullability annotations survive supertype projection (`Wrap<string?, U> : IProd<KeyValuePair<string?, U>>` rejected for `IConsumer<IProd<KeyValuePair<string, int>>>`, `Wrap<string, U>` accepted).
    /// 4. Deep generic+array nesting (18-layer `IProd<IProd<...<U[]>...>>` vs `IProd<IProd<...<int32>...>>`) descends past depth 16 and rejects cleanly.
    /// 5. Recursive nested bounds (`Foo<X> : IEquatable<List<Foo<X>>>` with `V : IEquatable<List<V>>`, and `Node<X> : IEquatable<Node<Node<X>>>` with `V : IEquatable<Node<V>>`) thread `visitedTypeParams` through `MatchesPartialOpenSymbolicConstraint` and terminate without stack overflow.
    @Fact
    func Issue6388_R48_LookupMembers_RecursiveBoundsArrayTypeParamNestedNullabilityAndDeepArrays() {
        let dir = CreateWorkDir("issue6388-r48-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR48Meta
{
    public interface IBox48<X> { }
    public interface IConsumer48<in X> { }
    public interface IProd48<out X> { }
    public sealed class Wrap48<K, V> : IProd48<KeyValuePair<K, V>> { }
    public sealed class Foo48<X> : IEquatable<List<Foo48<X>>>
    {
        public bool Equals(List<Foo48<X>>? other) => false;
    }
    public sealed class ChainB48<Y> { }
    public sealed class Node48<X> : IEquatable<ChainB48<Node48<X>>>
    {
        public bool Equals(ChainB48<Node48<X>>? other) => false;
    }
    public static class Ext48
    {
        extension<T, U>(T self) where T : IBox48<U[]>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer48<List<U>>
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IConsumer48<Wrap48<string?, U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IConsumer48<Wrap48<string, U>>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        extension<T, U>(T self) where T : IConsumer48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<IProd48<U[]>>>>>>>>>>>>>>>>>>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        extension<T, U>(T self) where T : IBox48<Foo48<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }
        extension<T, U>(T self) where T : IBox48<Node48<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 7;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR48Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR48Meta

class BoxTp48[A] : IBox48[A] { }
class ConsTp48[A] : IConsumer48[A] { }
class ConsProdKvp48 : IConsumer48[IProd48[KeyValuePair[string, int32]]] { }
class ConsDeep18Int48 : IConsumer48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[IProd48[int32]]]]]]]]]]]]]]]]]] { }

func ProbeArrDisp[V IDisposable](bDisp BoxTp48[V]) {
    let _ = bDisp
}

func ProbeArrEnum[V IEnumerable[object]](bEnum BoxTp48[V]) {
    let _ = bEnum
}

func ProbeContraDisp[V IDisposable](cDisp ConsTp48[V]) {
    let _ = cDisp
}

func ProbeContraEnum[V IEnumerable[object]](cEnum ConsTp48[V]) {
    let _ = cEnum
}

func ProbeConcrete(cProdKvp ConsProdKvp48, cDeep18 ConsDeep18Int48) {
    let _ = cProdKvp
}

func ProbeFooRec[V IEquatable[List[V]]](bFoo BoxTp48[V]) {
    let _ = bFoo
}

func ProbeNodeRec[V IEquatable[ChainB48[V]]](bNode BoxTp48[V]) {
    let _ = bNode
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta48.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1. Open array type-parameter bounds (1-arg IBox<U[]>).
            let bDispPos = gsSrc.IndexOf("let _ = bDisp", StringComparison.Ordinal)
            let bEnumPos = gsSrc.IndexOf("let _ = bEnum", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(bDispPos, ParamType(bDispPos, "bDisp"), 1))
            Assert.Equal(1, LookupIdxCount(bEnumPos, ParamType(bEnumPos, "bEnum"), 1))

            // 2. Contravariant open generic type-parameter bounds (2-arg IConsumer<List<U>>).
            let cDispPos = gsSrc.IndexOf("let _ = cDisp", StringComparison.Ordinal)
            let cEnumPos = gsSrc.IndexOf("let _ = cEnum", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(cDispPos, ParamType(cDispPos, "cDisp"), 2))
            Assert.Equal(1, LookupIdxCount(cEnumPos, ParamType(cEnumPos, "cEnum"), 2))

            // 3. Nested generic argument nullability preserved across supertype projection (3-arg Wrap<string?,U>, 4-arg Wrap<string,U>).
            let cPos = gsSrc.IndexOf("let _ = cProdKvp", StringComparison.Ordinal)
            let cProdKvp = ParamType(cPos, "cProdKvp")
            Assert.Equal(0, LookupIdxCount(cPos, cProdKvp, 3))
            Assert.Equal(1, LookupIdxCount(cPos, cProdKvp, 4))

            // 4. Deep generic+array nesting (5-arg 18-layer IProd<...<U[]>> vs IProd<...<int32>>).
            let cDeep18 = ParamType(cPos, "cDeep18")
            Assert.Equal(0, LookupIdxCount(cPos, cDeep18, 5))

            // 5. Nested recursive bounds terminate cleanly without stack overflow (6-arg Foo48<U>, 7-arg Node48<U>).
            let bFooPos = gsSrc.IndexOf("let _ = bFoo", StringComparison.Ordinal)
            let bNodePos = gsSrc.IndexOf("let _ = bNode", StringComparison.Ordinal)
            Assert.Equal(1, LookupIdxCount(bFooPos, ParamType(bFooPos, "bFoo"), 6))
            Assert.Equal(1, LookupIdxCount(bNodePos, ParamType(bNodePos, "bNode"), 7))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R49:
    /// 1. Unconstrained `V` in `IBox[V]` accepts nullable open reference generic `IBox<List<U>?>`, while non-null-constrained `V class` rejects `IBox<List<U>?>`.
    /// 2. Multi-instantiated generic interfaces (`Wrap<U> : IProd<Tuple<string?, U>>, IProd<Tuple<int, U>>`) pair each open CLR projection with its own annotated supertype (accepting `Tuple<string?, int>` and `Tuple<int, int>`, rejecting nullability-mismatched `Tuple<string, int>`).
    /// 3. Invariant `V init()` rejects `NoCtor<U>` (lacking a public parameterless constructor) while accepting `List<U>`.
    @Fact
    func Issue6388_R49_LookupMembers_UnconstrainedNullableMultiInterfaceAndCtorConstraint() {
        let dir = CreateWorkDir("issue6388-r49-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR49Meta
{
    public interface IBox49<X> { }
    public interface IConsumer49<in X> { }
    public interface IProd49<out X> { }
    public sealed class Wrap49<U> : IProd49<Tuple<string?, U>>, IProd49<Tuple<int, U>> { }
    public sealed class NoCtor49<U>
    {
        public NoCtor49(int seed) { }
    }
    public static class Ext49
    {
        extension<T, U>(T self) where T : IBox49<List<U>?>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IConsumer49<Wrap49<U>>
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IBox49<NoCtor49<U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IBox49<List<U>>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR49Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR49Meta

class BoxTp49[A] : IBox49[A] { }
class ConsIntInt49 : IConsumer49[IProd49[Tuple[int32, int32]]] { }
class ConsStrNullInt49 : IConsumer49[IProd49[Tuple[string?, int32]]] { }
class ConsStrInt49 : IConsumer49[IProd49[Tuple[string, int32]]] { }

func ProbeUncon[V](bUncon BoxTp49[V]) {
    let _ = bUncon
}

func ProbeNotNullRef[V class](bRef BoxTp49[V]) {
    let _ = bRef
}

func ProbeInit[V init()](bInit BoxTp49[V]) {
    let _ = bInit
}

func ProbeConcrete(cIntInt ConsIntInt49, cStrNullInt ConsStrNullInt49, cStrInt ConsStrInt49) {
    let _ = cIntInt
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta49.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1. Unconstrained V accepts IBox<List<U>?> (1-arg); V class rejects IBox<List<U>?>.
            let unconPos = gsSrc.IndexOf("let _ = bUncon", StringComparison.Ordinal)
            let refPos = gsSrc.IndexOf("let _ = bRef", StringComparison.Ordinal)
            Assert.Equal(1, LookupIdxCount(unconPos, ParamType(unconPos, "bUncon"), 1))
            Assert.Equal(0, LookupIdxCount(refPos, ParamType(refPos, "bRef"), 1))

            // 2. Multi-interface Wrap49<U> (2-arg): Tuple<int,int> & Tuple<string?,int> accepted; Tuple<string,int> rejected.
            let cPos = gsSrc.IndexOf("let _ = cIntInt", StringComparison.Ordinal)
            Assert.Equal(1, LookupIdxCount(cPos, ParamType(cPos, "cIntInt"), 2))
            Assert.Equal(1, LookupIdxCount(cPos, ParamType(cPos, "cStrNullInt"), 2))
            Assert.Equal(0, LookupIdxCount(cPos, ParamType(cPos, "cStrInt"), 2))

            // 3. V init() rejects NoCtor49<U> (3-arg) and accepts List<U> (4-arg).
            let initPos = gsSrc.IndexOf("let _ = bInit", StringComparison.Ordinal)
            let bInit = ParamType(initPos, "bInit")
            Assert.Equal(0, LookupIdxCount(initPos, bInit, 3))
            Assert.Equal(1, LookupIdxCount(initPos, bInit, 4))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R50:
    /// 1. Indirect multi-interface hierarchy (`Wrap<U> : IMid<Tuple<string?, U>>, IMid<Tuple<int, U>>` with `IMid<X> : IProd<X>`) preserves both paths (`IProd<Tuple<int, int>>` accepted, `IProd<Tuple<string, int>>` rejected).
    /// 2. `Probe[V unmanaged]` rejects `IBox<KeyValuePair<string, U>>` (managed string field) while accepting `IBox<KeyValuePair<int, U>>`.
    /// 3. Forwarded `init()` is non-transitive (`Probe[B init(), V B]` accepts both `IBox<NoCtor50<U>>` and `IBox<U[]>`).
    /// 4. Value-type `Nullable<T>` arguments inside multi-instantiated interfaces (`WrapNull<U> : IProd<Tuple<int?, U>>, IProd<Tuple<long?, U>>`) match `Tuple<int?, int>` and `Tuple<long?, int>`.
    /// 5. Contravariant `V AbstractBase50 init()` rejects `IConsumer<AbstractDerived50<U>>` when no class in `[AbstractDerived50 .. AbstractBase50]` has a public parameterless constructor.
    @Fact
    func Issue6388_R50_LookupMembers_IndirectMultiInterfaceUnmanagedNonTransitiveCtorAndValueNullable() {
        let dir = CreateWorkDir("issue6388-r50-meta")
        try {
            let extSrc = `#nullable enable
using System;
using System.Collections.Generic;
namespace ExtR50Meta
{
    public interface IBox50<X> { }
    public interface IConsumer50<in X> { }
    public interface IProd50<out X> { }
    public interface IMid50<out X> : IProd50<X> { }
    public interface IWrapIndirect50<U> : IMid50<Tuple<string?, U>>, IMid50<Tuple<int, U>> { }
    public sealed class WrapValNull50<U> : IProd50<Tuple<int?, U>>, IProd50<Tuple<long?, U>> { }
    public sealed class NoCtor50<U>
    {
        public NoCtor50(int seed) { }
    }
    public abstract class AbstractBase50 { }
    public abstract class AbstractDerived50<U> : AbstractBase50 { }
    public static class Ext50
    {
        extension<T, U>(T self) where T : IConsumer50<IWrapIndirect50<U>>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IBox50<KeyValuePair<string, U>>
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IBox50<KeyValuePair<int, U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IBox50<NoCtor50<U>>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
        extension<T, U>(T self) where T : IBox50<U[]>
        {
            public int this[U a, int b, int c, int d, int e] => 5;
        }
        extension<T, U>(T self) where T : IConsumer50<WrapValNull50<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f] => 6;
        }
        extension<T, U>(T self) where T : IConsumer50<AbstractDerived50<U>>
        {
            public int this[U a, int b, int c, int d, int e, int f, int g] => 7;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR50Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR50Meta

class BoxTp50[A] : IBox50[A] { }
class ConsTp50[A] : IConsumer50[A] { }
class ConsIntInt50 : IConsumer50[IProd50[Tuple[int32, int32]]] { }
class ConsStrInt50 : IConsumer50[IProd50[Tuple[string, int32]]] { }
class ConsNullInt50 : IConsumer50[IProd50[Tuple[int32?, int32]]] { }
class ConsNullLong50 : IConsumer50[IProd50[Tuple[int64?, int32]]] { }

func ProbeConcrete(
    cIntInt ConsIntInt50,
    cStrInt ConsStrInt50,
    cNullInt ConsNullInt50,
    cNullLong ConsNullLong50
) {
    let _ = cIntInt
}

func ProbeUnmanaged[V unmanaged](bUnm BoxTp50[V]) {
    let _ = bUnm
}

func ProbeFwdCtor[B init(), V B](bFwd BoxTp50[V]) {
    let _ = bFwd
}

func ProbeAbsBaseCtor[V AbstractBase50 init()](cAbs ConsTp50[V]) {
    let _ = cAbs
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta50.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1. Indirect multi-interface WrapIndirect50<U> (1-arg).
            let cPos = gsSrc.IndexOf("let _ = cIntInt", StringComparison.Ordinal)
            Assert.Equal(1, LookupIdxCount(cPos, ParamType(cPos, "cIntInt"), 1))
            Assert.Equal(0, LookupIdxCount(cPos, ParamType(cPos, "cStrInt"), 1))

            // 2. V unmanaged rejects KVP<string, U> (2-arg), accepts KVP<int, U> (3-arg).
            let unmPos = gsSrc.IndexOf("let _ = bUnm", StringComparison.Ordinal)
            let bUnm = ParamType(unmPos, "bUnm")
            Assert.Equal(0, LookupIdxCount(unmPos, bUnm, 2))
            Assert.Equal(1, LookupIdxCount(unmPos, bUnm, 3))

            // 3. Forwarded init() is non-transitive: Probe[B init(), V B] accepts NoCtor50<U> (4-arg) & U[] (5-arg).
            let fwdPos = gsSrc.IndexOf("let _ = bFwd", StringComparison.Ordinal)
            let bFwd = ParamType(fwdPos, "bFwd")
            Assert.Equal(1, LookupIdxCount(fwdPos, bFwd, 4))
            Assert.Equal(1, LookupIdxCount(fwdPos, bFwd, 5))

            // 4. Value-type Nullable<T> in multi-interface WrapValNull50<U> (6-arg).
            Assert.Equal(1, LookupIdxCount(cPos, ParamType(cPos, "cNullInt"), 6))
            Assert.Equal(1, LookupIdxCount(cPos, ParamType(cPos, "cNullLong"), 6))

            // 5. Contravariant V AbstractBase50 init() rejects AbstractDerived50<U> (7-arg).
            let absPos = gsSrc.IndexOf("let _ = cAbs", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(absPos, ParamType(absPos, "cAbs"), 7))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R51:
    /// 1. `OpenValueTypeMayBeUnmanaged` accepts function-pointer fields (`delegate* unmanaged<void>`) in `FnPtrBox51<U>` for `V unmanaged`.
    /// 2. `OpenValueTypeMayBeUnmanaged` rejects reference-constrained open field parameters (`ClassFieldBox51<U> where U : class`) for `V unmanaged`.
    /// 3. Contravariant `init()` with interface constraints (`V IFoo51 init()` vs `AbstractDerivedFoo51<U> : IFoo51`, and `V ICloneable init()` vs `U[]`) rejects when no concrete class with a public parameterless constructor satisfies the interface bound, while `V init()` (satisfied by `object`) stays accepted.
    @Fact
    func Issue6388_R51_LookupMembers_UnmanagedFnPtrClassParamAndContravariantInterfaceInit() {
        let dir = CreateWorkDir("issue6388-r51-meta")
        try {
            let extSrc = `#nullable enable
using System;
namespace ExtR51Meta
{
    public interface IBox51<X> { }
    public interface IConsumer51<in X> { }
    public interface IFoo51 { }
    public unsafe struct FnPtrBox51<U>
    {
        public delegate* unmanaged<void> Fn;
        public U Value;
    }
    public struct ClassFieldBox51<U> where U : class
    {
        public U Value;
    }
    public abstract class AbstractDerivedFoo51<U> : IFoo51 { }
    public static class Ext51
    {
        extension<T, U>(T self) where T : IBox51<FnPtrBox51<U>>
        {
            public int this[U a] => 1;
        }
        extension<T, U>(T self) where T : IBox51<ClassFieldBox51<U>> where U : class
        {
            public int this[U a, int b] => 2;
        }
        extension<T, U>(T self) where T : IConsumer51<AbstractDerivedFoo51<U>>
        {
            public int this[U a, int b, int c] => 3;
        }
        extension<T, U>(T self) where T : IConsumer51<U[]>
        {
            public int this[U a, int b, int c, int d] => 4;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR51Meta", extSrc, allowUnsafe: true)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import ExtR51Meta

class BoxTp51[A] : IBox51[A] { }
class ConsTp51[A] : IConsumer51[A] { }

func ProbeUnm[V unmanaged](bUnm BoxTp51[V]) {
    let _ = bUnm
}

func ProbeIfaceInit[V IFoo51 init()](cFooInit ConsTp51[V]) {
    let _ = cFooInit
}

func ProbeArrIfaceInit[V ICloneable init()](cArrInit ConsTp51[V]) {
    let _ = cArrInit
}

func ProbeObjInit[V init()](cObjInit ConsTp51[V]) {
    let _ = cObjInit
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta51.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1 & 2. V unmanaged accepts FnPtrBox51<U> (1-arg), rejects ClassFieldBox51<U> (2-arg).
            let unmPos = gsSrc.IndexOf("let _ = bUnm", StringComparison.Ordinal)
            let bUnm = ParamType(unmPos, "bUnm")
            Assert.Equal(1, LookupIdxCount(unmPos, bUnm, 1))
            Assert.Equal(0, LookupIdxCount(unmPos, bUnm, 2))

            // 3. Contravariant init() with interface bounds vs bare init().
            let fooPos = gsSrc.IndexOf("let _ = cFooInit", StringComparison.Ordinal)
            let arrPos = gsSrc.IndexOf("let _ = cArrInit", StringComparison.Ordinal)
            let objPos = gsSrc.IndexOf("let _ = cObjInit", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(fooPos, ParamType(fooPos, "cFooInit"), 3))
            Assert.Equal(0, LookupIdxCount(arrPos, ParamType(arrPos, "cArrInit"), 4))
            let cObjInit = ParamType(objPos, "cObjInit")
            Assert.Equal(1, LookupIdxCount(objPos, cObjInit, 3))
            Assert.Equal(1, LookupIdxCount(objPos, cObjInit, 4))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R52:
    /// 1. Contravariant `init()` with generic interface constraints validates constructed & annotated interface arguments against the SAME constructible ancestor (`Base52 : IFoo52<int>` + abstract `Derived52<U> : Base52, IFoo52<string>`: `V IFoo52[string] init()` rejected, `V IFoo52[int] init()` accepted).
    /// 2. `OpenValueTypeMayBeUnmanaged` follows forwarded CLR generic-parameter bounds (`Holder52<U, W> where U : W where W : Exception` rejected for `V unmanaged`).
    @Fact
    func Issue6388_R52_LookupMembers_ConstructibleAncestorInterfaceArgsAndForwardedUnmanagedParam() {
        let dir = CreateWorkDir("issue6388-r52-meta")
        try {
            let extSrc = `#nullable enable
using System;
namespace ExtR52Meta
{
    public interface IBox52<X> { }
    public interface IConsumer52<in X> { }
    public interface IFoo52<X> { }
    public class Base52 : IFoo52<int> { }
    public abstract class Derived52<U> : Base52, IFoo52<string> { }
    public struct Holder52<U, W> where U : W where W : Exception
    {
        public U Value;
    }
    public struct HolderClassFwd53<U, W> where U : W where W : class
    {
        public U Value;
    }
    public static class Ext52
    {
        extension<T, U>(T self) where T : IConsumer52<Derived52<U>>
        {
            public int this[U a] => 1;
        }
        extension<T, U, W>(T self) where T : IBox52<Holder52<U, W>> where U : W where W : Exception
        {
            public int this[U a, W b] => 2;
        }
        extension<T, U, W>(T self) where T : IBox52<HolderClassFwd53<U, W>> where U : W where W : class
        {
            public int this[U a, W b, int c] => 3;
        }
    }
}
`
            let dllPath = CompileCSharp15(dir, "ExtR52Meta", extSrc)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{dllPath})
            let gsSrc = `package main
import System
import ExtR52Meta

class BoxTp52[A] : IBox52[A] { }
class ConsTp52[A] : IConsumer52[A] { }

func ProbeFooStrInit[V IFoo52[string] init()](cStr ConsTp52[V]) {
    let _ = cStr
}

func ProbeFooIntInit[V IFoo52[int32] init()](cInt ConsTp52[V]) {
    let _ = cInt
}

func ProbeUnm[V unmanaged](bUnm BoxTp52[V]) {
    let _ = bUnm
}
`
            let tree = SyntaxTree.Parse(SourceText.From(gsSrc, "Meta52.gs"))
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            let model = compilation.GetSemanticModel(tree)
            let LookupIdxCount = func (pos int32, recv TypeSymbol, paramCount int32) int32 {
                return model
                    .LookupMembers(pos, recv, "Item")
                    .OfType[PropertySymbol]()
                    .Where((p PropertySymbol) -> p.IsIndexer && p.Parameters.Length == paramCount)
                    .Count()
            }
            let ParamType = func (pos int32, paramName string) TypeSymbol {
                return Assert.IsAssignableFrom[ParameterSymbol](Assert.Single(model.LookupSymbols(pos, paramName))).Type
            }

            // 1. Constructible ancestor Base52 implements IFoo52<int>, not IFoo52<string> (1-arg).
            let strPos = gsSrc.IndexOf("let _ = cStr", StringComparison.Ordinal)
            let intPos = gsSrc.IndexOf("let _ = cInt", StringComparison.Ordinal)
            Assert.Equal(0, LookupIdxCount(strPos, ParamType(strPos, "cStr"), 1))
            Assert.Equal(1, LookupIdxCount(intPos, ParamType(intPos, "cInt"), 1))

            // 2. Forwarded U : W : Exception field rejects V unmanaged (2-arg), while U : W : class accepts V unmanaged (3-arg: W = object, U = int).
            let unmPos = gsSrc.IndexOf("let _ = bUnm", StringComparison.Ordinal)
            let bUnm = ParamType(unmPos, "bUnm")
            Assert.Equal(0, LookupIdxCount(unmPos, bUnm, 2))
            Assert.Equal(1, LookupIdxCount(unmPos, bUnm, 3))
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
