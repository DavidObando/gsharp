// <copyright file="GlobalScopeTreeIndex.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import SystemObject = System.Object

/// Per-tree slice of declarations from a (cref:BoundGlobalScope) (#6426).
internal sealed class GlobalScopeTreeMembers {
    internal init(
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        bodyFunctions ImmutableArray[FunctionSymbol],
        structs ImmutableArray[StructSymbol],
        memberBearingStructs ImmutableArray[StructSymbol],
        interfaces ImmutableArray[InterfaceSymbol],
        memberBearingInterfaces ImmutableArray[InterfaceSymbol],
        enums ImmutableArray[EnumSymbol],
        delegates ImmutableArray[DelegateTypeSymbol],
        typeAliases ImmutableArray[TypeAliasSymbol],
        variables ImmutableArray[VariableSymbol],
        staticInitializerStructs ImmutableArray[StructSymbol]
    ) {
        Imports = imports
        Functions = functions
        BodyFunctions = bodyFunctions
        Structs = structs
        MemberBearingStructs = memberBearingStructs
        Interfaces = interfaces
        MemberBearingInterfaces = memberBearingInterfaces
        Enums = enums
        Delegates = delegates
        TypeAliases = typeAliases
        Variables = variables
        StaticInitializerStructs = staticInitializerStructs
    }

    internal prop Imports ImmutableArray[ImportSymbol] {
        get;
    }

    internal prop Functions ImmutableArray[FunctionSymbol] {
        get;
    }

    internal prop BodyFunctions ImmutableArray[FunctionSymbol] {
        get;
    }

    internal prop Structs ImmutableArray[StructSymbol] {
        get;
    }

    internal prop MemberBearingStructs ImmutableArray[StructSymbol] {
        get;
    }

    internal prop Interfaces ImmutableArray[InterfaceSymbol] {
        get;
    }

    internal prop MemberBearingInterfaces ImmutableArray[InterfaceSymbol] {
        get;
    }

    internal prop Enums ImmutableArray[EnumSymbol] {
        get;
    }

    internal prop Delegates ImmutableArray[DelegateTypeSymbol] {
        get;
    }

    internal prop TypeAliases ImmutableArray[TypeAliasSymbol] {
        get;
    }

    internal prop Variables ImmutableArray[VariableSymbol] {
        get;
    }

    internal prop StaticInitializerStructs ImmutableArray[StructSymbol] {
        get;
    }

    shared {
        internal let Empty GlobalScopeTreeMembers = GlobalScopeTreeMembers(
            ImmutableArray[ImportSymbol].Empty,
            ImmutableArray[FunctionSymbol].Empty,
            ImmutableArray[FunctionSymbol].Empty,
            ImmutableArray[StructSymbol].Empty,
            ImmutableArray[StructSymbol].Empty,
            ImmutableArray[InterfaceSymbol].Empty,
            ImmutableArray[InterfaceSymbol].Empty,
            ImmutableArray[EnumSymbol].Empty,
            ImmutableArray[DelegateTypeSymbol].Empty,
            ImmutableArray[TypeAliasSymbol].Empty,
            ImmutableArray[VariableSymbol].Empty,
            ImmutableArray[StructSymbol].Empty
        )
    }
}

/// Lazily built per-tree symbol index shared across incremental forks and prefix cuts (#6426).
internal sealed class GlobalScopeTreeIndex {
    private let gate object = SystemObject()
    private let byTree Dictionary[SyntaxTree, GlobalScopeTreeMembers]
    private let structByDecl Dictionary[StructDeclarationSyntax, StructSymbol]
    private let partialStructsByPartKey Dictionary[(string, int32), StructSymbol]
    private let interfaceByDecl Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol]
    private let partialInterfacesByPartKey Dictionary[(string, int32), InterfaceSymbol]
    private let partialStructs ImmutableArray[StructSymbol]
    private let partialInterfaces ImmutableArray[InterfaceSymbol]
    private let docBlockDiagsByTree Dictionary[SyntaxTree, ImmutableArray[Diagnostic]] = Dictionary[
        SyntaxTree,
        ImmutableArray[Diagnostic]
    ](ReferenceEqualityComparer.Instance)
    private let docSymbolDiagsWarnFalse Dictionary[SyntaxTree, ImmutableArray[Diagnostic]] = Dictionary[
        SyntaxTree,
        ImmutableArray[Diagnostic]
    ](ReferenceEqualityComparer.Instance)
    private let docSymbolDiagsWarnTrue Dictionary[SyntaxTree, ImmutableArray[Diagnostic]] = Dictionary[
        SyntaxTree,
        ImmutableArray[Diagnostic]
    ](ReferenceEqualityComparer.Instance)
    private var hasDocCacheWarnFalse bool
    private var hasDocCacheWarnTrue bool

    private init(
        byTree Dictionary[SyntaxTree, GlobalScopeTreeMembers],
        structByDecl Dictionary[StructDeclarationSyntax, StructSymbol],
        partialStructsByPartKey Dictionary[(string, int32), StructSymbol],
        interfaceByDecl Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        partialInterfacesByPartKey Dictionary[(string, int32), InterfaceSymbol],
        partialStructs ImmutableArray[StructSymbol],
        partialInterfaces ImmutableArray[InterfaceSymbol],
        hasAnySuspendingFunction bool
    ) {
        this.byTree = byTree
        this.structByDecl = structByDecl
        this.partialStructsByPartKey = partialStructsByPartKey
        this.interfaceByDecl = interfaceByDecl
        this.partialInterfacesByPartKey = partialInterfacesByPartKey
        this.partialStructs = partialStructs
        this.partialInterfaces = partialInterfaces
        HasAnySuspendingFunction = hasAnySuspendingFunction
    }

    internal prop HasAnySuspendingFunction bool {
        get;
    }

    internal prop PartialStructs ImmutableArray[StructSymbol] -> partialStructs

    internal prop PartialInterfaces ImmutableArray[InterfaceSymbol] -> partialInterfaces

    internal func GetMembers(tree SyntaxTree) GlobalScopeTreeMembers {
        lock gate {
            if byTree.TryGetValue(tree, out var found) {
                return found
            }
            return GlobalScopeTreeMembers.Empty
        }
    }

    internal func TryGetStructForPart(node StructDeclarationSyntax, out symbol StructSymbol?) bool {
        if structByDecl.TryGetValue(node, out var direct) {
            symbol = direct
            return true
        }
        if partialStructsByPartKey.Count > 0 && node.Identifier is {} id {
            let key = (id.Location.FileName ?? string.Empty, id.Span.Start)
            if partialStructsByPartKey.TryGetValue(key, out var partialSym) {
                symbol = partialSym
                return true
            }
        }
        symbol = nil
        return false
    }

    internal func TryGetInterfaceForPart(node InterfaceDeclarationSyntax, out symbol InterfaceSymbol?) bool {
        if interfaceByDecl.TryGetValue(node, out var direct) {
            symbol = direct
            return true
        }
        if partialInterfacesByPartKey.Count > 0 {
            let key = (node.Identifier.Location.FileName ?? string.Empty, node.Identifier.Span.Start)
            if partialInterfacesByPartKey.TryGetValue(key, out var partialSym) {
                symbol = partialSym
                return true
            }
        }
        symbol = nil
        return false
    }

    /// Moves the bucket from [`oldTree`](paramref) to [`newTree`](paramref) after an in-place repoint.
    internal func RepointTree(oldTree SyntaxTree, newTree SyntaxTree) {
        if object.ReferenceEquals(oldTree, newTree) {
            return
        }
        lock gate {
            if byTree.TryGetValue(oldTree, out var bucket) {
                byTree.Remove(oldTree)
                byTree[newTree] = bucket
            }
            docBlockDiagsByTree.Remove(oldTree)
            docSymbolDiagsWarnFalse.Remove(oldTree)
            docSymbolDiagsWarnTrue.Remove(oldTree)
        }
    }

    internal func UpdateStructDeclarationMapping(
        oldDecl StructDeclarationSyntax?,
        newDecl StructDeclarationSyntax,
        symbol StructSymbol,
        oldPart StructDeclarationSyntax,
        newPart StructDeclarationSyntax
    ) {
        lock gate {
            if oldDecl != nil {
                structByDecl.Remove(oldDecl)
                if oldDecl.DocumentationSource is {} oldDoc {
                    structByDecl.Remove(oldDoc)
                }
            }
            structByDecl[newDecl] = symbol
            if newDecl.DocumentationSource is {} newDoc {
                structByDecl[newDoc] = symbol
            }
            if oldDecl != nil &&
                oldDecl.PartialPartLocations.Length > 1 &&
                oldPart.Identifier is {} oldId &&
                newPart.Identifier is {} newId {
                let oldKey = (oldId.Location.FileName ?? string.Empty, oldId.Span.Start)
                let newKey = (newId.Location.FileName ?? string.Empty, newId.Span.Start)
                partialStructsByPartKey.Remove(oldKey)
                partialStructsByPartKey[newKey] = symbol
            }
        }
    }

    internal func UpdateInterfaceDeclarationMapping(
        oldDecl InterfaceDeclarationSyntax,
        newDecl InterfaceDeclarationSyntax,
        symbol InterfaceSymbol,
        oldPart InterfaceDeclarationSyntax,
        newPart InterfaceDeclarationSyntax
    ) {
        lock gate {
            interfaceByDecl.Remove(oldDecl)
            if oldDecl.DocumentationSource is {} oldDoc {
                interfaceByDecl.Remove(oldDoc)
            }
            interfaceByDecl[newDecl] = symbol
            if newDecl.DocumentationSource is {} newDoc {
                interfaceByDecl[newDoc] = symbol
            }
            if oldDecl.PartialPartLocations.Length > 1 {
                let oldKey = (oldPart.Identifier.Location.FileName ?? string.Empty, oldPart.Identifier.Span.Start)
                let newKey = (newPart.Identifier.Location.FileName ?? string.Empty, newPart.Identifier.Span.Start)
                partialInterfacesByPartKey.Remove(oldKey)
                partialInterfacesByPartKey[newKey] = symbol
            }
        }
    }

    internal func TryGetCachedDocDiagnostics(
        trees ImmutableArray[SyntaxTree],
        editedTreeSet HashSet[SyntaxTree],
        warnOnMissingDocs bool,
        out unchangedBlockDiags Dictionary[SyntaxTree, ImmutableArray[Diagnostic]],
        out unchangedSymbolDiags ImmutableArray[Diagnostic]
    ) bool {
        lock gate {
            let ready = if warnOnMissingDocs {
                hasDocCacheWarnTrue
            } else {
                hasDocCacheWarnFalse
            }
            if !ready {
                unchangedBlockDiags = Dictionary[SyntaxTree, ImmutableArray[Diagnostic]]()
                unchangedSymbolDiags = ImmutableArray[Diagnostic].Empty
                return false
            }
            let symMap = if warnOnMissingDocs {
                docSymbolDiagsWarnTrue
            } else {
                docSymbolDiagsWarnFalse
            }
            unchangedBlockDiags = Dictionary[SyntaxTree, ImmutableArray[Diagnostic]](
                docBlockDiagsByTree.Count,
                ReferenceEqualityComparer.Instance
            )
            for pair in docBlockDiagsByTree {
                if !editedTreeSet.Contains(pair.Key) {
                    unchangedBlockDiags[pair.Key] = pair.Value
                }
            }
            if symMap.Count == 0 {
                unchangedSymbolDiags = ImmutableArray[Diagnostic].Empty
                return true
            }
            let symBuilder = ImmutableArray.CreateBuilder[Diagnostic]()
            for tree in trees {
                if editedTreeSet.Contains(tree) {
                    continue
                }
                if symMap.TryGetValue(tree, out var diags) {
                    symBuilder.AddRange(diags)
                }
            }
            unchangedSymbolDiags = symBuilder.ToImmutable()
            return true
        }
    }

    internal func StoreDocDiagnosticsCache(
        warnOnMissingDocs bool,
        blockDiagsByTree Dictionary[SyntaxTree, ImmutableArray[Diagnostic]],
        symbolDiagsByTree Dictionary[SyntaxTree, ImmutableArray[Diagnostic]]
    ) {
        lock gate {
            docBlockDiagsByTree.Clear()
            for pair in blockDiagsByTree {
                if !pair.Value.IsDefaultOrEmpty {
                    docBlockDiagsByTree[pair.Key] = pair.Value
                }
            }
            let targetSym = if warnOnMissingDocs {
                docSymbolDiagsWarnTrue
            } else {
                docSymbolDiagsWarnFalse
            }
            targetSym.Clear()
            for pair in symbolDiagsByTree {
                if !pair.Value.IsDefaultOrEmpty {
                    targetSym[pair.Key] = pair.Value
                }
            }
            if warnOnMissingDocs {
                hasDocCacheWarnTrue = true
            } else {
                hasDocCacheWarnFalse = true
            }
        }
    }

    private sealed class BucketBuilder {
        internal let Imports List[ImportSymbol] = List[ImportSymbol]()
        internal let Functions List[FunctionSymbol] = List[FunctionSymbol]()
        internal let BodyFunctions List[FunctionSymbol] = List[FunctionSymbol]()
        internal let BodyFunctionSet HashSet[FunctionSymbol] = HashSet[FunctionSymbol](
            ReferenceEqualityComparer.Instance
        )
        internal let Structs List[StructSymbol] = List[StructSymbol]()
        internal let MemberBearingStructs List[StructSymbol] = List[StructSymbol]()
        internal let MemberBearingStructSet HashSet[StructSymbol] = HashSet[StructSymbol](
            ReferenceEqualityComparer.Instance
        )
        internal let Interfaces List[InterfaceSymbol] = List[InterfaceSymbol]()
        internal let MemberBearingInterfaces List[InterfaceSymbol] = List[InterfaceSymbol]()
        internal let MemberBearingInterfaceSet HashSet[InterfaceSymbol] = HashSet[InterfaceSymbol](
            ReferenceEqualityComparer.Instance
        )
        internal let Enums List[EnumSymbol] = List[EnumSymbol]()
        internal let Delegates List[DelegateTypeSymbol] = List[DelegateTypeSymbol]()
        internal let TypeAliases List[TypeAliasSymbol] = List[TypeAliasSymbol]()
        internal let Variables List[VariableSymbol] = List[VariableSymbol]()
        internal let StaticInitializerStructs List[StructSymbol] = List[StructSymbol]()
        internal let StaticInitializerStructSet HashSet[StructSymbol] = HashSet[StructSymbol](
            ReferenceEqualityComparer.Instance
        )

        internal func AddBodyFunction(fn FunctionSymbol) {
            if BodyFunctionSet.Add(fn) {
                BodyFunctions.Add(fn)
            }
        }

        internal func AddMemberBearingStruct(s StructSymbol) {
            if MemberBearingStructSet.Add(s) {
                MemberBearingStructs.Add(s)
            }
        }

        internal func AddMemberBearingInterface(i InterfaceSymbol) {
            if MemberBearingInterfaceSet.Add(i) {
                MemberBearingInterfaces.Add(i)
            }
        }

        internal func AddStaticInitStruct(s StructSymbol) {
            if StaticInitializerStructSet.Add(s) {
                StaticInitializerStructs.Add(s)
            }
        }

        internal func Build() GlobalScopeTreeMembers -> GlobalScopeTreeMembers(
            Imports.ToImmutableArray(),
            Functions.ToImmutableArray(),
            BodyFunctions.ToImmutableArray(),
            Structs.ToImmutableArray(),
            MemberBearingStructs.ToImmutableArray(),
            Interfaces.ToImmutableArray(),
            MemberBearingInterfaces.ToImmutableArray(),
            Enums.ToImmutableArray(),
            Delegates.ToImmutableArray(),
            TypeAliases.ToImmutableArray(),
            Variables.ToImmutableArray(),
            StaticInitializerStructs.ToImmutableArray()
        )
    }

    shared {
        /// Builds the per-tree declaration index for [`globalScope`](paramref) without reading active overlays.
        internal func Build(globalScope BoundGlobalScope) GlobalScopeTreeIndex {
            using let suspendOverlay = SymbolMemberOverlayContext.Enter(nil)
            let builders = Dictionary[SyntaxTree, BucketBuilder](ReferenceEqualityComparer.Instance)
            let getBucket = func (tree SyntaxTree) BucketBuilder {
                if !builders.TryGetValue(tree, out var bucket) {
                    bucket = BucketBuilder()
                    builders.Add(tree, bucket)
                }
                return bucket
            }

            let structByDecl = Dictionary[StructDeclarationSyntax, StructSymbol](ReferenceEqualityComparer.Instance)
            let partialStructsByPartKey = Dictionary[(string, int32), StructSymbol]()
            let interfaceByDecl = Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol](
                ReferenceEqualityComparer.Instance
            )
            let partialInterfacesByPartKey = Dictionary[(string, int32), InterfaceSymbol]()
            let partialStructs = ImmutableArray.CreateBuilder[StructSymbol]()
            let partialInterfaces = ImmutableArray.CreateBuilder[InterfaceSymbol]()
            var hasAnySuspending = false

            for imp in globalScope.Imports {
                if imp.Declaration is {} decl {
                    getBucket(decl.SyntaxTree).Imports.Add(imp)
                }
            }

            let seenFunctions = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            for fn in globalScope.Functions {
                if fn.IsSuspending {
                    hasAnySuspending = true
                }
                if fn.Declaration is {} decl && seenFunctions.Add(fn) {
                    let bucket = getBucket(decl.SyntaxTree)
                    bucket.Functions.Add(fn)
                    if !fn.IsPInvoke && decl.Body != nil {
                        bucket.AddBodyFunction(fn)
                    }
                }
            }

            for structSym in globalScope.Structs {
                if structSym.Declaration is {} decl {
                    structByDecl[decl] = structSym
                    if decl.DocumentationSource is {} docSource {
                        structByDecl[docSource] = structSym
                    }
                    getBucket(decl.SyntaxTree).Structs.Add(structSym)
                    if decl.PartialPartLocations.Length > 1 {
                        partialStructs.Add(structSym)
                        for loc in decl.PartialPartLocations {
                            let key = (loc.FileName ?? string.Empty, loc.Span.Start)
                            partialStructsByPartKey[key] = structSym
                        }
                    }
                    if !decl.SharedInitializers.IsDefaultOrEmpty {
                        for sharedInit in decl.SharedInitializers {
                            getBucket(sharedInit.SyntaxTree).AddStaticInitStruct(structSym)
                        }
                    }
                    if decl.SharedBlock is {} sharedBlock && !sharedBlock.InitBlocks.IsDefaultOrEmpty {
                        for initBlock in sharedBlock.InitBlocks {
                            getBucket(initBlock.SyntaxTree).AddStaticInitStruct(structSym)
                        }
                    }
                }
                if !structSym.Methods.IsDefaultOrEmpty {
                    for method in structSym.Methods {
                        if method.IsSuspending {
                            hasAnySuspending = true
                        }
                        if method.Declaration is {} decl && seenFunctions.Add(method) {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.Functions.Add(method)
                            if !method.IsAbstract && decl.Body != nil {
                                bucket.AddBodyFunction(method)
                            }
                            bucket.AddMemberBearingStruct(structSym)
                        }
                    }
                }
                if !structSym.StaticMethods.IsDefaultOrEmpty {
                    for method in structSym.StaticMethods {
                        if method.IsSuspending {
                            hasAnySuspending = true
                        }
                        if method.Declaration is {} decl && seenFunctions.Add(method) {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.Functions.Add(method)
                            if !method.IsExtension && decl.Body != nil {
                                bucket.AddBodyFunction(method)
                            }
                            bucket.AddMemberBearingStruct(structSym)
                        }
                    }
                }
                for field in structSym.Fields {
                    if field.Declaration is {} decl {
                        getBucket(decl.SyntaxTree).AddMemberBearingStruct(structSym)
                    }
                }
                for field in structSym.StaticFields {
                    if field.Declaration is {} decl {
                        getBucket(decl.SyntaxTree).AddMemberBearingStruct(structSym)
                    }
                }
                for field in structSym.ConstFields {
                    if field.Declaration is {} decl {
                        getBucket(decl.SyntaxTree).AddMemberBearingStruct(structSym)
                    }
                }
                if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
                    for ctor in structSym.ExplicitConstructors {
                        if ctor.Function.IsSuspending {
                            hasAnySuspending = true
                        }
                        if ctor.Declaration is {} decl && !ctor.IsSynthesizedFromPrimaryConstructor {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.AddMemberBearingStruct(structSym)
                            bucket.AddBodyFunction(ctor.Function)
                        }
                    }
                }
                if structSym.Deinitializer is {} deinit && deinit.Declaration is {} deinitDecl {
                    let bucket = getBucket(deinitDecl.SyntaxTree)
                    bucket.AddMemberBearingStruct(structSym)
                    bucket.AddBodyFunction(deinit.Function)
                }
                if !structSym.Properties.IsDefaultOrEmpty {
                    for prop in structSym.Properties {
                        if prop.Declaration is {} decl {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.AddMemberBearingStruct(structSym)
                            if !prop.IsAutoProperty {
                                if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                                    bucket.AddBodyFunction(prop.GetterSymbol!!)
                                }
                                if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                                    bucket.AddBodyFunction(prop.SetterSymbol!!)
                                }
                            }
                        }
                    }
                }
                if !structSym.StaticProperties.IsDefaultOrEmpty {
                    for prop in structSym.StaticProperties {
                        if prop.Declaration is {} decl {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.AddMemberBearingStruct(structSym)
                            if !prop.IsAutoProperty {
                                if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                                    bucket.AddBodyFunction(prop.GetterSymbol!!)
                                }
                                if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                                    bucket.AddBodyFunction(prop.SetterSymbol!!)
                                }
                            }
                        }
                    }
                }
                if !structSym.Events.IsDefaultOrEmpty {
                    for ev in structSym.Events {
                        if ev.Declaration is {} decl {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.AddMemberBearingStruct(structSym)
                            if !ev.IsFieldLike {
                                if ev.AddMethodSymbol != nil && ev.AddBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.AddMethodSymbol!!)
                                }
                                if ev.RemoveMethodSymbol != nil && ev.RemoveBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.RemoveMethodSymbol!!)
                                }
                                if ev.RaiseMethodSymbol != nil && ev.RaiseBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.RaiseMethodSymbol!!)
                                }
                            }
                        }
                    }
                }
                if !structSym.StaticEvents.IsDefaultOrEmpty {
                    for ev in structSym.StaticEvents {
                        if ev.Declaration is {} decl {
                            let bucket = getBucket(decl.SyntaxTree)
                            bucket.AddMemberBearingStruct(structSym)
                            if !ev.IsFieldLike {
                                if ev.AddMethodSymbol != nil && ev.AddBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.AddMethodSymbol!!)
                                }
                                if ev.RemoveMethodSymbol != nil && ev.RemoveBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.RemoveMethodSymbol!!)
                                }
                                if ev.RaiseMethodSymbol != nil && ev.RaiseBodySyntax != nil {
                                    bucket.AddBodyFunction(ev.RaiseMethodSymbol!!)
                                }
                            }
                        }
                    }
                }
            }

            for ifaceSym in globalScope.Interfaces {
                let decl = ifaceSym.Declaration
                interfaceByDecl[decl] = ifaceSym
                if decl.DocumentationSource is {} docSource {
                    interfaceByDecl[docSource] = ifaceSym
                }
                getBucket(decl.SyntaxTree).Interfaces.Add(ifaceSym)
                if decl.PartialPartLocations.Length > 1 {
                    partialInterfaces.Add(ifaceSym)
                    for loc in decl.PartialPartLocations {
                        let key = (loc.FileName ?? string.Empty, loc.Span.Start)
                        partialInterfacesByPartKey[key] = ifaceSym
                    }
                }
                let indexIfaceMethods = func (methods ImmutableArray[FunctionSymbol]) {
                    if methods.IsDefaultOrEmpty {
                        return
                    }
                    for method in methods {
                        if method.IsSuspending {
                            hasAnySuspending = true
                        }
                        if method.Declaration is {} mDecl && seenFunctions.Add(method) {
                            let bucket = getBucket(mDecl.SyntaxTree)
                            bucket.Functions.Add(method)
                            if mDecl.Body != nil {
                                bucket.AddBodyFunction(method)
                            }
                            bucket.AddMemberBearingInterface(ifaceSym)
                        }
                    }
                }
                indexIfaceMethods(ifaceSym.Methods)
                indexIfaceMethods(ifaceSym.StaticMethods)
                indexIfaceMethods(ifaceSym.PrivateMethods)
                indexIfaceMethods(ifaceSym.StaticPrivateMethods)
                for field in ifaceSym.StaticFields {
                    if field.Declaration is {} fDecl {
                        getBucket(fDecl.SyntaxTree).AddMemberBearingInterface(ifaceSym)
                    }
                }
                for field in ifaceSym.ConstFields {
                    if field.Declaration is {} fDecl {
                        getBucket(fDecl.SyntaxTree).AddMemberBearingInterface(ifaceSym)
                    }
                }
                if !ifaceSym.Properties.IsDefaultOrEmpty {
                    for prop in ifaceSym.Properties {
                        if prop.Declaration is {} pDecl {
                            let bucket = getBucket(pDecl.SyntaxTree)
                            bucket.AddMemberBearingInterface(ifaceSym)
                            if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                                bucket.AddBodyFunction(prop.GetterSymbol!!)
                            }
                            if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                                bucket.AddBodyFunction(prop.SetterSymbol!!)
                            }
                        }
                    }
                }
                if !ifaceSym.Events.IsDefaultOrEmpty {
                    for ev in ifaceSym.Events {
                        if ev.Declaration is {} eDecl {
                            getBucket(eDecl.SyntaxTree).AddMemberBearingInterface(ifaceSym)
                        }
                    }
                }
            }

            for enumSym in globalScope.Enums {
                getBucket(enumSym.Declaration.SyntaxTree).Enums.Add(enumSym)
            }
            for delSym in globalScope.Delegates {
                if delSym.Declaration is {} decl {
                    getBucket(decl.SyntaxTree).Delegates.Add(delSym)
                }
            }
            for aliasSym in globalScope.DeclaredTypeAliases {
                if aliasSym.Declaration is {} decl {
                    getBucket(decl.SyntaxTree).TypeAliases.Add(aliasSym)
                }
            }
            for variable in globalScope.Variables {
                if variable.DeclaringSyntax is {} decl {
                    getBucket(decl.SyntaxTree).Variables.Add(variable)
                }
            }

            let byTree = Dictionary[SyntaxTree, GlobalScopeTreeMembers](
                builders.Count,
                ReferenceEqualityComparer.Instance
            )
            for pair in builders {
                byTree.Add(pair.Key, pair.Value.Build())
            }
            return GlobalScopeTreeIndex(
                byTree,
                structByDecl,
                partialStructsByPartKey,
                interfaceByDecl,
                partialInterfacesByPartKey,
                partialStructs.ToImmutable(),
                partialInterfaces.ToImmutable(),
                hasAnySuspending
            )
        }
    }
}
