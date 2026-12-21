// <copyright file="IncrementalGlobalScopeReuse.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System.Collections.Generic
import System.Linq
import System.Text
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System

/// ADR-0105 Phase 2 — establishes <em>stable symbol identity</em> across a
/// language-server edit so a body-only change to a single file re-binds only
/// that file's member bodies while every unchanged file's bodies are served
/// from the (cref:BoundBodyCache).
/// @remarks The reuse vehicle is the previous compilation's (cref:BoundGlobalScope)
/// itself: when exactly one file changed and that change is a <em>body-only</em>
/// edit (package, imports, type aliases, fields, enum members, delegate
/// signatures, and every declaration signature are byte-identical; only the
/// statement blocks of body-bearing members differ), the new compilation reuses
/// the prior (cref:BoundGlobalScope) wholesale. Every symbol instance
/// therefore survives the edit, which is exactly the identity the
/// (cref:BoundBodyCache)'s soundness gate and the emitter (which keys
/// members by reference) require.
///
/// The edited file's reused symbols are <em>re-pointed</em> at the freshly
/// parsed syntax tree so that re-binding their bodies binds the new text and
/// reports diagnostics at the new spans, and so language-server navigation
/// resolves to current source. This covers every body-bearing member kind:
/// top-level functions, struct/class instance and static methods, interface
/// default / static-virtual / private helper methods
/// ((cref:FunctionSymbol.RepointDeclaration)), constructors
/// ((cref:ConstructorSymbol.RepointDeclaration)), destructors
/// ((cref:DeinitSymbol.RepointDeclaration)), computed-property accessor
/// bodies ((cref:PropertySymbol.RepointDeclaration)), and explicit event
/// accessor bodies ((cref:EventSymbol.RepointDeclaration)). The owning
/// struct and interface type symbols are re-pointed too
/// ((cref:StructSymbol.RepointDeclaration),
/// (cref:InterfaceSymbol.RepointDeclaration)), as are source field
/// declarations ((cref:FieldSymbol.RepointDeclaration)), enums
/// ((cref:EnumSymbol.RepointDeclaration)), and delegates
/// ((cref:DelegateTypeSymbol.RepointDeclaration)). Re-binding of every
/// re-pointed body is forced by passing the edited tree as a `dirtyTree` to
/// (cref:Binder.BindProgram(BoundGlobalScope, ReferenceResolver, BoundBodyCache,
/// System.Collections.Immutable.ImmutableHashSet{SyntaxTree}));
/// because each body's backing syntax now belongs to the dirty tree, the
/// per-body cache read is bypassed and the body binds fresh.
/// Explicit imports and aliases are also re-pointed, so the binder's per-file
/// import filter sees the edited tree ((cref:ImportSymbol.RepointDeclaration)).
///
/// Structural identity is proven by a <em>skeleton diff</em>: blanking the body
/// blocks of <em>every</em> body-bearing member and requiring the remaining text
/// to be byte-identical guarantees that the only change is inside bodies and
/// that the set and order of every declaration is unchanged — so each reused
/// member can be re-pointed by positional mapping. Anything that is <em>not</em>
/// a member body — a field initializer, an auto-property, an enum member, a
/// delegate signature, any member signature, an import, a type alias, the
/// package clause — stays in the skeleton, so any change to it makes the
/// skeletons differ and forces a full rebuild (correctness-preserving
/// over-invalidation).
///
/// A file containing top-level statements (the synthesized `<Main>$` entry-point
/// body) is reused only when the previous and the edited tree share their text,
/// as successive cuts of a prefix chain do (#6178, ADR-0225 D6.6). That body is
/// bound from (cref:BoundGlobalScope.Statements) rather than from a
/// member-declaration node, so the reused statements keep the previous tree's
/// syntax; with a shared text their spans and text stay valid. The globals that
/// the statements declare are re-pointed positionally. Otherwise such a file
/// falls back to a full rebuild.
internal shared class IncrementalGlobalScopeReuse {
    private enum EventAccessorKind {
        Add,
        Remove,
        Raise
    }
    private const BodyPlaceholder string = "\u0000\u0000GS_BODY\u0000\u0000"

    /// Attempts to turn [`scope`](paramref) (the previous compilation's
    /// global scope) into the global scope for an edit that replaced
    /// [`previousTree`](paramref) with [`updatedTree`](paramref),
    /// when that edit is a supported body-only change. On success the edited
    /// file's reused symbols are re-pointed at [`updatedTree`](paramref)
    /// and the method returns `true`; the caller then builds a
    /// new compilation that reuses [`scope`](paramref) and marks
    /// [`updatedTree`](paramref) dirty. On any failure the method returns
    /// `false` <em>without mutating anything</em>, and the
    /// caller must perform a full rebuild.
    /// @param scope The previous compilation's bound global scope.
    /// @param previousTree The file's syntax tree before the edit.
    /// @param updatedTree The file's freshly parsed syntax tree after the edit.
    /// @returns `true` when the edit was a supported body-only change and reuse was applied.
    func TryRepointBodyOnlyEdit(
        $scope BoundGlobalScope?,
        previousTree SyntaxTree?,
        updatedTree SyntaxTree?,
        allowPartialTypes bool = false
    ) bool {
        if $scope == nil || previousTree == nil || updatedTree == nil {
            return false
        }
        // Chained (REPL) scopes are not produced by the language server; reuse
        // only the single-link shape the LSP builds.
        if $scope.Previous != nil || $scope.HasNativeProtocols {
            return false
        }
        let previousScan = SyntaxTreeDeclarationScan.Get(previousTree)
        let updatedScan = SyntaxTreeDeclarationScan.Get(updatedTree)
        previousScan.EnsureBodyFacts()
        updatedScan.EnsureBodyFacts()
        // Inclusion can change declaration-time iterator classification inside an otherwise body-only edit.
        if previousScan.HasConditionalInclusion || updatedScan.HasConditionalInclusion {
            return false
        }
        let previousText SourceText? = previousTree.Text
        let updatedText SourceText? = updatedTree.Text
        if previousText == nil || updatedText == nil {
            return false
        }
        // The edited file must not contain any construct this phase cannot
        // re-point soundly (top-level statements only — see remarks). Reject on
        // either side.
        // #6178: top-level statements are supported only when both trees share their text, which successive
        // cuts of one prefix chain do (ADR-0225 D6.6). The bound global statements then keep valid spans
        // and the same text, and the skeleton check below proves that the statements did not change.
        let hasTopLevel = previousScan.HasTopLevelStatements || updatedScan.HasTopLevelStatements
        let sharesText = hasTopLevel && object.ReferenceEquals(previousText, updatedText) &&
            ReusableGlobalStatements($scope, previousTree, updatedTree, previousScan, updatedScan)
        if (hasTopLevel && !sharesText) ||
            (!allowPartialTypes && (previousScan.HasPartialTypes || updatedScan.HasPartialTypes)) {
            return false
        }
        // Check cross-body top-level dependencies even when the edited tree is declarations-only (#6178).
        if !hasTopLevel &&
            AreTopLevelCallEffectsAffectedByEdit(
                $scope.TopLevelCallEffects,
                previousTree,
                updatedTree,
                previousScan,
                updatedScan
            ) {
            return false
        }
        // Blank out every body-bearing member body and require everything else —
        // package, imports, type aliases, every declaration signature, fields,
        // enum members, delegate signatures, struct/interface headers — to be
        // byte-identical. A signature edit, added/removed member, or any
        // non-body change makes the skeletons differ.
        let previousSkeleton string? = BuildSkeleton(previousText, previousScan.BodySpans)
        let updatedSkeleton string? = BuildSkeleton(updatedText, updatedScan.BodySpans)
        if previousSkeleton == nil || updatedSkeleton == nil {
            return false
        }
        if !string.Equals(previousSkeleton, updatedSkeleton, StringComparison.Ordinal) {
            return false
        }
        let conditionalCompilation = $scope.ConditionalCompilation
        if conditionalCompilation == nil {
            return false
        }
        let structuralDiagnostics = DiagnosticBag()
        conditionalCompilation.Validate(updatedTree, structuralDiagnostics)
        if structuralDiagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
            return false
        }
        // Skeleton equality guarantees identical structure, hence identical
        // per-kind declaration counts and ordering. Build a positional map for
        // each declaration kind; defensively assert matching counts.
        if !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Imports, updatedScan.Imports, out var importMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.Functions,
                updatedScan.Functions,
                out var functionMap
            ) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Structs, updatedScan.Structs, out var structMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.Interfaces,
                updatedScan.Interfaces,
                out var interfaceMap
            ) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.Constructors,
                updatedScan.Constructors,
                out var constructorMap
            ) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Deinits, updatedScan.Deinits, out var deinitMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Fields, updatedScan.Fields, out var fieldMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.Properties,
                updatedScan.Properties,
                out var propertyMap
            ) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Events, updatedScan.Events, out var eventMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(previousScan.Enums, updatedScan.Enums, out var enumMap) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.Delegates,
                updatedScan.Delegates,
                out var delegateMap
            ) ||
            !SyntaxTreeDeclarationScan.TryBuildMap(
                previousScan.TypeAliases,
                updatedScan.TypeAliases,
                out var typeAliasMap
            ) {
            return false
        }
        // Reusing the prior scope keeps the prior (signature-level) diagnostics
        // verbatim. For unchanged files their spans are still correct, but the
        // edited file's spans may have shifted — so refuse the fast path when
        // the edited file contributed any global-scope diagnostic, to keep
        // diagnostics bit-for-bit identical to a full rebuild.
        // A diagnostic belongs to the edited tree when it points into that tree's text; an unnamed
        // tree has no file name to compare, so the text identity decides first.
        let editedFile = previousText.FileName
        for diagnostic in $scope.Diagnostics {
            let diagnosticText = diagnostic.Location.Text
            if object.ReferenceEquals(diagnosticText, previousText) {
                return false
            }
            if SourcePathIdentity.AreSame(diagnosticText?.FileName, editedFile) {
                return false
            }
        }
        // ---- Phase 1: gather every reused member whose backing syntax belongs
        // to the edited file, validating that each maps to a positional
        // counterpart. Nothing is mutated yet; on any unmapped member we bail.
        let treeIndex = $scope.GetOrBuildTreeIndex()
        let treeMembers = treeIndex.GetMembers(previousTree)
        let importsToRepoint = List[(Symbol ImportSymbol, Updated ImportSyntax)]()
        for import_ in treeMembers.Imports {
            let declaration = import_.Declaration
            if declaration == nil || declaration.SyntaxTree != previousTree {
                continue
            }
            if !importMap.TryGetValue(declaration, out var updated) {
                return false
            }
            importsToRepoint.Add((import_, updated))
        }
        let functionsToRepoint = List[(Symbol FunctionSymbol, Updated FunctionDeclarationSyntax)]()
        for function in treeMembers.Functions {
            let declaration FunctionDeclarationSyntax? = function.Declaration
            if declaration == nil || declaration.SyntaxTree != previousTree {
                continue
            }
            if !functionMap.TryGetValue(declaration, out var updated) {
                return false
            }
            functionsToRepoint.Add((function, updated))
        }
        let structsToRepoint = List[(Symbol StructSymbol, Updated StructDeclarationSyntax)]()
        let partialStructsToRepoint = Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)
        let partialInterfacesToRepoint = Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)
        if allowPartialTypes {
            for pair in structMap {
                let oldPart = pair.Key
                let newPart = pair.Value
                if !treeIndex.TryGetStructForPart(oldPart, out var structSym) || structSym == nil {
                    continue
                }
                if structSym.Declaration is {} baseDecl {
                    if baseDecl.PartialPartLocations.Length > 1 {
                        if !partialStructsToRepoint.TryGetValue(structSym, out var partList) {
                            partList = List[(StructDeclarationSyntax, StructDeclarationSyntax)]()
                            partialStructsToRepoint.Add(structSym, partList)
                        }
                        partList.Add((oldPart, newPart))
                    } else if object.ReferenceEquals(baseDecl.SyntaxTree, previousTree) {
                        if !TryMapStruct(baseDecl, structMap, out var updated) {
                            return false
                        }
                        structsToRepoint.Add((structSym, updated))
                    }
                }
            }
        } else {
            for structSymbol in treeMembers.Structs {
                let declaration StructDeclarationSyntax? = structSymbol.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                if !TryMapStruct(declaration, structMap, out var updated) {
                    return false
                }
                structsToRepoint.Add((structSymbol, updated))
            }
        }
        let interfacesToRepoint = List[(Symbol InterfaceSymbol, Updated InterfaceDeclarationSyntax)]()
        if allowPartialTypes {
            for pair in interfaceMap {
                let oldPart = pair.Key
                let newPart = pair.Value
                if !treeIndex.TryGetInterfaceForPart(oldPart, out var ifaceSym) || ifaceSym == nil {
                    continue
                }
                if ifaceSym.Declaration.PartialPartLocations.Length > 1 {
                    if !partialInterfacesToRepoint.TryGetValue(ifaceSym, out var partList) {
                        partList = List[(InterfaceDeclarationSyntax, InterfaceDeclarationSyntax)]()
                        partialInterfacesToRepoint.Add(ifaceSym, partList)
                    }
                    partList.Add((oldPart, newPart))
                } else if object.ReferenceEquals(ifaceSym.Declaration.SyntaxTree, previousTree) {
                    interfacesToRepoint.Add((ifaceSym, newPart))
                }
            }
        } else {
            for interfaceSymbol in treeMembers.Interfaces {
                let declaration InterfaceDeclarationSyntax? = interfaceSymbol.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                if !interfaceMap.TryGetValue(declaration, out var updated) {
                    return false
                }
                interfacesToRepoint.Add((interfaceSymbol, updated))
            }
        }
        let enumsToRepoint = List[(Symbol EnumSymbol, Updated EnumDeclarationSyntax)]()
        for enumSymbol in treeMembers.Enums {
            let declaration EnumDeclarationSyntax? = enumSymbol.Declaration
            if declaration == nil || declaration.SyntaxTree != previousTree {
                continue
            }
            if !enumMap.TryGetValue(declaration, out var updated) {
                return false
            }
            enumsToRepoint.Add((enumSymbol, updated))
        }
        let delegatesToRepoint = List[(Symbol DelegateTypeSymbol, Updated DelegateDeclarationSyntax)]()
        for delegateSymbol in treeMembers.Delegates {
            let declaration DelegateDeclarationSyntax? = delegateSymbol.Declaration
            if declaration == nil || declaration.SyntaxTree != previousTree {
                continue
            }
            if !delegateMap.TryGetValue(declaration, out var updated) {
                return false
            }
            delegatesToRepoint.Add((delegateSymbol, updated))
        }
        let typeAliasesToRepoint = List[(Symbol TypeAliasSymbol, Updated TypeAliasDeclarationSyntax)]()
        for aliasSymbol in treeMembers.TypeAliases {
            let declaration TypeAliasDeclarationSyntax? = aliasSymbol.Declaration
            if declaration == nil || declaration.SyntaxTree != previousTree {
                continue
            }
            if !typeAliasMap.TryGetValue(declaration, out var updated) {
                return false
            }
            typeAliasesToRepoint.Add((aliasSymbol, updated))
        }
        // #6178: the globals that top-level statements declare map positionally: the skeleton check proved
        // that the statements are the same text, so their nodes are the same in document order.
        let globalsToRepoint = List[(Symbol VariableSymbol, Updated SyntaxNode)]()
        let previousGlobalNodes = GlobalStatementNodes(previousTree)
        let updatedGlobalNodes = GlobalStatementNodes(updatedTree)
        if previousGlobalNodes.Count != updatedGlobalNodes.Count {
            return false
        }
        if previousGlobalNodes.Count > 0 {
            let globalMap = Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance)
            for var i = 0; i < previousGlobalNodes.Count; i++ {
                let before = previousGlobalNodes[i]
                let after = updatedGlobalNodes[i]
                if before.Kind != after.Kind ||
                    before.Span.Start != after.Span.Start ||
                    before.Span.Length != after.Span.Length {
                    return false
                }
                globalMap[before] = after
            }
            for variable in treeMembers.Variables {
                if variable.DeclaringSyntax is not{} declaration || declaration.SyntaxTree != previousTree {
                    continue
                }
                if !globalMap.TryGetValue(declaration, out var updatedDeclaration) {
                    return false
                }
                globalsToRepoint.Add((variable, updatedDeclaration))
            }
        }
        let constructorsToRepoint = List[(Symbol ConstructorSymbol, Updated ConstructorDeclarationSyntax)]()
        let deinitsToRepoint = List[(Symbol DeinitSymbol, Updated DeinitDeclarationSyntax)]()
        let fieldsToRepoint = List[(Symbol FieldSymbol, Updated SyntaxNode)]()
        let propertiesToRepoint = List[
            (
                Symbol PropertySymbol,
                Updated PropertyDeclarationSyntax,
                Getter BlockStatementSyntax?,
                Setter BlockStatementSyntax?
            )
        ]()
        let eventsToRepoint = List[
            (
                Symbol EventSymbol,
                Updated EventDeclarationSyntax,
                Add BlockStatementSyntax?,
                Remove BlockStatementSyntax?,
                Raise BlockStatementSyntax?
            )
        ]()
        for structSymbol in treeMembers.MemberBearingStructs {
            for field in structSymbol.Fields.Concat(structSymbol.StaticFields).Concat(structSymbol.ConstFields) {
                let declaration SyntaxNode? = field.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                let updated SyntaxNode? = switch declaration {
                    case fieldDeclaration is FieldDeclarationSyntax when fieldMap.TryGetValue(
                        fieldDeclaration,
                        out var updatedField
                    ): cast[SyntaxNode](updatedField)
                    case _ is ParameterSyntax when structSymbol.Declaration is {} structDeclaration &&
                        TryMapStruct(structDeclaration, structMap, out var updatedStruct): (
                            updatedStruct.PrimaryConstructorParameters?.FirstOrDefault(
                                (parameter ParameterSyntax) -> parameter.Identifier!!.ValueText == field.Name
                            ) as SyntaxNode?
                        )
                    default: nil
                }
                if updated == nil {
                    return false
                }
                fieldsToRepoint.Add((field, updated))
            }
            // Constructors (ADR-0063 §9). Synthesized primary constructors carry
            // no declaration node and have no rebindable body — skip them.
            if !structSymbol.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in structSymbol.ExplicitConstructors {
                    let declaration ConstructorDeclarationSyntax? = ctor.Declaration
                    if declaration == nil || declaration.SyntaxTree != previousTree {
                        continue
                    }
                    if !constructorMap.TryGetValue(declaration, out var updated) {
                        return false
                    }
                    constructorsToRepoint.Add((ctor, updated))
                }
            }
            // Destructor (ADR-0068 / issue #698).
            let deinit = structSymbol.Deinitializer
            if deinit?.Declaration != nil && deinit.Declaration.SyntaxTree == previousTree {
                if !deinitMap.TryGetValue(deinit.Declaration, out var updated) {
                    return false
                }
                deinitsToRepoint.Add((deinit, updated))
            }
            // Computed-property accessor bodies (ADR-0051), instance + static.
            for prop in EnumerateProperties(structSymbol) {
                let declaration PropertyDeclarationSyntax? = prop.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                if !propertyMap.TryGetValue(declaration, out var updated) {
                    return false
                }
                let newGetter BlockStatementSyntax? = GetAccessorBody(updated, isGetter: true)
                let newSetter BlockStatementSyntax? = GetAccessorBody(updated, isGetter: false)
                // The accessor shape must match (skeleton equality guarantees
                // it); refuse rather than risk dropping or inventing a body.
                if (prop.GetterBodySyntax != nil) != (newGetter != nil) ||
                    (prop.SetterBodySyntax != nil) != (newSetter != nil) {
                    return false
                }
                propertiesToRepoint.Add((prop, updated, newGetter, newSetter))
            }
            // Explicit event accessor bodies (ADR-0052 / issue #257), instance + static.
            for ev in EnumerateEvents(structSymbol) {
                let declaration EventDeclarationSyntax? = ev.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                if !eventMap.TryGetValue(declaration, out var updated) {
                    return false
                }
                let newAdd BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Add)
                let newRemove BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Remove)
                let newRaise BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Raise)
                if (ev.AddBodySyntax != nil) != (newAdd != nil) ||
                    (ev.RemoveBodySyntax != nil) != (newRemove != nil) ||
                    (ev.RaiseBodySyntax != nil) != (newRaise != nil) {
                    return false
                }
                eventsToRepoint.Add((ev, updated, newAdd, newRemove, newRaise))
            }
        }
        for interfaceSymbol in treeMembers.MemberBearingInterfaces {
            for field in interfaceSymbol.StaticFields.Concat(interfaceSymbol.ConstFields) {
                let declaration SyntaxNode? = field.Declaration
                if declaration == nil || declaration.SyntaxTree != previousTree {
                    continue
                }
                if declaration is not FieldDeclarationSyntax fieldDeclaration || !fieldMap.TryGetValue(
                    fieldDeclaration,
                    out var updated
                ) {
                    return false
                }
                fieldsToRepoint.Add((field, updated))
            }
            if !interfaceSymbol.Properties.IsDefaultOrEmpty {
                for prop in interfaceSymbol.Properties {
                    let declaration PropertyDeclarationSyntax? = prop.Declaration
                    if declaration == nil || declaration.SyntaxTree != previousTree {
                        continue
                    }
                    if !propertyMap.TryGetValue(declaration, out var updated) {
                        return false
                    }
                    let newGetter BlockStatementSyntax? = GetAccessorBody(updated, isGetter: true)
                    let newSetter BlockStatementSyntax? = GetAccessorBody(updated, isGetter: false)
                    if (prop.GetterBodySyntax != nil) != (newGetter != nil) ||
                        (prop.SetterBodySyntax != nil) != (newSetter != nil) {
                        return false
                    }
                    propertiesToRepoint.Add((prop, updated, newGetter, newSetter))
                }
            }
            if !interfaceSymbol.Events.IsDefaultOrEmpty {
                for ev in interfaceSymbol.Events {
                    let declaration EventDeclarationSyntax? = ev.Declaration
                    if declaration == nil || declaration.SyntaxTree != previousTree {
                        continue
                    }
                    if !eventMap.TryGetValue(declaration, out var updated) {
                        return false
                    }
                    let newAdd BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Add)
                    let newRemove BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Remove)
                    let newRaise BlockStatementSyntax? = GetEventAccessorBody(updated, EventAccessorKind.Raise)
                    if (ev.AddBodySyntax != nil) != (newAdd != nil) ||
                        (ev.RemoveBodySyntax != nil) != (newRemove != nil) ||
                        (ev.RaiseBodySyntax != nil) != (newRaise != nil) {
                        return false
                    }
                    eventsToRepoint.Add((ev, updated, newAdd, newRemove, newRaise))
                }
            }
        }
        // ---- Phase 2: all validation passed — apply the re-point. This is the
        // only mutation, and it only swaps backing syntax (signatures and
        // accessor shapes are byte-identical).
        for (symbol, updated) in importsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in globalsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in functionsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in enumsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in delegatesToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in typeAliasesToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in constructorsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in deinitsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated) in fieldsToRepoint {
            symbol.RepointDeclaration(updated)
        }
        for (symbol, updated, getter, setter) in propertiesToRepoint {
            symbol.RepointDeclaration(updated)
            symbol.GetterBodySyntax = getter
            symbol.SetterBodySyntax = setter
        }
        for (symbol, updated, add, remove, raise) in eventsToRepoint {
            symbol.RepointDeclaration(updated)
            symbol.AddBodySyntax = add
            symbol.RemoveBodySyntax = remove
            symbol.RaiseBodySyntax = raise
        }
        for (symbol, updated) in structsToRepoint {
            let oldDecl = symbol.Declaration
            symbol.RepointDeclaration(updated)
            if oldDecl != nil {
                treeIndex.UpdateStructDeclarationMapping(oldDecl, updated, symbol, oldDecl, updated)
            }
        }
        for (symbol, updated) in interfacesToRepoint {
            let oldDecl = symbol.Declaration
            symbol.RepointDeclaration(updated)
            treeIndex.UpdateInterfaceDeclarationMapping(oldDecl, updated, symbol, oldDecl, updated)
        }
        for kv in partialStructsToRepoint {
            let structSym = kv.Key
            let parts = kv.Value
            if structSym.Declaration is {} oldMerged && parts.Count > 0 {
                let updatedMerged = IncrementalForkPlanner.BuildUpdatedPartialStructDeclaration(oldMerged, parts)
                structSym.RepointDeclaration(updatedMerged)
                for (oldPart, newPart) in parts {
                    treeIndex.UpdateStructDeclarationMapping(oldMerged, updatedMerged, structSym, oldPart, newPart)
                }
            }
        }
        for kv in partialInterfacesToRepoint {
            let ifaceSym = kv.Key
            let parts = kv.Value
            if parts.Count > 0 {
                let oldMerged = ifaceSym.Declaration
                let updatedMerged = IncrementalForkPlanner.BuildUpdatedPartialInterfaceDeclaration(oldMerged, parts)
                ifaceSym.RepointDeclaration(updatedMerged)
                for (oldPart, newPart) in parts {
                    treeIndex.UpdateInterfaceDeclarationMapping(oldMerged, updatedMerged, ifaceSym, oldPart, newPart)
                }
            }
        }
        treeIndex.RepointTree(previousTree, updatedTree)
        $scope.RepointCachedParentScopeImports(previousTree, updatedTree)
        return true
    }

    private func EnumerateFunctionSymbols($scope BoundGlobalScope) sequence[FunctionSymbol] {
        let seen = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
        for function in $scope.Functions {
            if seen.Add(function) {
                yield function
            }
        }
        for structSymbol in $scope.Structs {
            if !structSymbol.Methods.IsDefaultOrEmpty {
                for method in structSymbol.Methods {
                    if seen.Add(method) {
                        yield method
                    }
                }
            }
            if !structSymbol.StaticMethods.IsDefaultOrEmpty {
                for method in structSymbol.StaticMethods {
                    if seen.Add(method) {
                        yield method
                    }
                }
            }
        }
        // Interface default / static-virtual / private helper methods carry
        // FunctionDeclarationSyntax declarations and rebindable bodies.
        for interfaceSymbol in $scope.Interfaces {
            for method in EnumerateInterfaceMethods(interfaceSymbol) {
                if seen.Add(method) {
                    yield method
                }
            }
        }
    }

    private func EnumerateInterfaceMethods(interfaceSymbol InterfaceSymbol) sequence[FunctionSymbol] {
        if !interfaceSymbol.Methods.IsDefaultOrEmpty {
            for method in interfaceSymbol.Methods {
                yield method
            }
        }
        if !interfaceSymbol.StaticMethods.IsDefaultOrEmpty {
            for method in interfaceSymbol.StaticMethods {
                yield method
            }
        }
        if !interfaceSymbol.PrivateMethods.IsDefaultOrEmpty {
            for method in interfaceSymbol.PrivateMethods {
                yield method
            }
        }
        if !interfaceSymbol.StaticPrivateMethods.IsDefaultOrEmpty {
            for method in interfaceSymbol.StaticPrivateMethods {
                yield method
            }
        }
    }

    private func EnumerateProperties(structSymbol StructSymbol) sequence[PropertySymbol] {
        if !structSymbol.Properties.IsDefaultOrEmpty {
            for prop in structSymbol.Properties {
                yield prop
            }
        }
        if !structSymbol.StaticProperties.IsDefaultOrEmpty {
            for prop in structSymbol.StaticProperties {
                yield prop
            }
        }
    }

    private func EnumerateEvents(structSymbol StructSymbol) sequence[EventSymbol] {
        if !structSymbol.Events.IsDefaultOrEmpty {
            for ev in structSymbol.Events {
                yield ev
            }
        }
        if !structSymbol.StaticEvents.IsDefaultOrEmpty {
            for ev in structSymbol.StaticEvents {
                yield ev
            }
        }
    }

    private func HasConditionalInclusion(tree SyntaxTree) bool {
        for node in tree.Root.DescendantNodesAndSelf() {
            if node is AnnotationSyntax annotation && ConditionalCompilationMap.IsIf(annotation) {
                return true
            }
        }
        return false
    }

    // #6178: the reused global statements keep their bound form, so nothing that the open body can change
    // may affect them. A suspending function (ADR-0174) can change how a retained call of it is bound, a
    // return type that a body infers can change with the open body, and cross-body narrowing or non-null
    // return dependencies in top-level statements can change when a member body changes.
    private func ReusableGlobalStatements(
        $scope BoundGlobalScope,
        previousTree SyntaxTree,
        updatedTree SyntaxTree,
        previousScan SyntaxTreeDeclarationScan,
        updatedScan SyntaxTreeDeclarationScan
    ) bool {
        if !previousScan.HasTopLevelStatements || !updatedScan.HasTopLevelStatements {
            return false
        }
        if AreTopLevelCallEffectsAffectedByEdit(
            $scope.TopLevelCallEffects,
            previousTree,
            updatedTree,
            previousScan,
            updatedScan
        ) {
            return false
        }
        // Both cuts must either keep every later declaration in a member body, or both be under
        // PrefixRemainder.Nothing inside the same open member body strictly after all top-level statements.
        let bothKeepDeclarations = KeepsEveryLaterDeclaration(previousTree) && KeepsEveryLaterDeclaration(updatedTree)
        let bothNothingInSameOpenMember = IsNothingInOpenMemberAfterGlobals(previousTree, previousScan) &&
            IsNothingInOpenMemberAfterGlobals(updatedTree, updatedScan) &&
            previousScan.OpenMemberBodyStart == updatedScan.OpenMemberBodyStart
        if !bothKeepDeclarations && !bothNothingInSameOpenMember {
            return false
        }
        let treeIndex = $scope.GetOrBuildTreeIndex()
        if treeIndex.HasAnySuspendingFunction || treeIndex.HasAnyReturnTypeInferred {
            return false
        }
        if previousScan.HasInferredAnonymousReturn ||
            updatedScan.HasInferredAnonymousReturn ||
            previousScan.HasYieldStatement ||
            updatedScan.HasYieldStatement ||
            previousScan.HasAsyncSequenceYieldFunction ||
            updatedScan.HasAsyncSequenceYieldFunction ||
            previousScan.HasSuspensionSyntax ||
            updatedScan.HasSuspensionSyntax {
            return false
        }
        return true
    }

    internal func KeepsEveryLaterDeclaration(tree SyntaxTree) bool {
        return tree.Prefix is {} cut &&
            cut.Remainder == PrefixRemainder.KeepDeclarations &&
            !cut.LaterDeclarationsPossible &&
            !cut.LaterOverloadsPossible
    }

    internal func IsNothingInOpenMemberAfterGlobals(tree SyntaxTree, scan SyntaxTreeDeclarationScan) bool {
        return tree.Prefix is {} cut &&
            cut.Remainder == PrefixRemainder.Nothing &&
            scan.OpenMemberBodyStart >= 0 &&
            scan.MaxTopLevelStatementEnd <= scan.OpenMemberBodyStart
    }

    /// Returns `true` when any member body changed between [`oldTree`](paramref) and [`newTree`](paramref)
    /// can affect cross-body narrowing, non-null return, or written-field queries recorded while binding
    /// top-level statements (#6178).
    internal func AreTopLevelCallEffectsAffectedByEdit(
        topLevelEffects CallEffectDependencySnapshot?,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        oldScan SyntaxTreeDeclarationScan,
        newScan SyntaxTreeDeclarationScan
    ) bool {
        if topLevelEffects == nil || topLevelEffects.IsEmpty {
            return false
        }
        if !topLevelEffects.WrittenFieldNameQueries.IsEmpty {
            return true
        }
        let oldBodies = oldScan.OuterBodySpans
        let newBodies = newScan.OuterBodySpans
        if oldBodies.Count != newBodies.Count {
            return true
        }
        let oldText = oldTree.Text
        let newText = newTree.Text
        if oldText == nil || newText == nil {
            return true
        }
        let sameText = object.ReferenceEquals(oldText, newText)
        let oldCut = oldTree.Prefix
        let newCut = newTree.Prefix
        let changedBodyPairs = List[(OldSpan TextSpan, NewSpan TextSpan, NewIndex int32)]()
        for var i = 0; i < oldBodies.Count; i++ {
            let oldSpan = oldBodies[i]
            let newSpan = newBodies[i]
            let touchedByCut = (oldCut != nil && oldSpan.Start <= oldCut.Cut && oldCut.Cut <= oldSpan.End) ||
                (newCut != nil && newSpan.Start <= newCut.Cut && newCut.Cut <= newSpan.End)
            if touchedByCut || !BodyTextEquals(oldText, oldSpan, newText, newSpan, sameText) {
                changedBodyPairs.Add((oldSpan, newSpan, i))
            }
        }
        if changedBodyPairs.Count == 0 {
            return false
        }
        let changedOldBodies = List[TextSpan](changedBodyPairs.Count)
        for item in changedBodyPairs {
            changedOldBodies.Add(item.OldSpan)
        }
        using let suspendOverlay = SymbolMemberOverlayContext.Enter(nil)
        for pair in topLevelEffects.Summaries {
            let slot = pair.Value
            if slot.OverridesNoSeq != nil || slot.OverridesSeq != nil {
                return true
            }
            if FunctionOverlapsChangedBodies(pair.Key, oldTree, changedOldBodies) {
                return true
            }
        }
        for pair in topLevelEffects.NonNullReturnQueries {
            if FunctionOverlapsChangedBodies(pair.Key, oldTree, changedOldBodies) {
                if TryFindCorrespondingNewFunctionBody(pair.Key, oldTree, oldScan, newScan, out var newBody) &&
                    newBody != nil &&
                    !MayChangeNonNullReturnProof(pair.Key, pair.Value.ReturnsNonNull, newBody) {
                    continue
                }
                return true
            }
        }
        for pair in topLevelEffects.StructRefDependents {
            if StructOverlapsChangedBodies(pair.Key, oldTree, changedOldBodies) {
                return true
            }
        }
        return false
    }

    private func TryFindCorrespondingNewFunctionBody(
        fn FunctionSymbol,
        oldTree SyntaxTree,
        oldScan SyntaxTreeDeclarationScan,
        newScan SyntaxTreeDeclarationScan,
        out newBody BlockStatementSyntax?
    ) bool {
        newBody = nil
        if fn.Declaration is not{} oldDecl || !object.ReferenceEquals(oldDecl.SyntaxTree, oldTree) {
            return false
        }
        if oldScan.Functions.Count != newScan.Functions.Count {
            return false
        }
        for var i = 0; i < oldScan.Functions.Count; i++ {
            if object.ReferenceEquals(oldScan.Functions[i], oldDecl) {
                newBody = newScan.Functions[i].Body
                return newBody != nil
            }
        }
        return false
    }

    private func MayChangeNonNullReturnProof(
        fn FunctionSymbol,
        previousResult bool,
        newBody BlockStatementSyntax
    ) bool {
        if fn.Type.IsStatedNullable {
            return previousResult
        }
        let typeName = fn.Type.Name
        let isStructReturn = fn.Type is StructSymbol
        var returnCount = 0
        var hasShadowingLocal = false
        var allGuaranteedNonNull = true
        var anyNeedsScopeCheck = false
        let stack = Stack[SyntaxNode]()
        stack.Push(newBody)
        while stack.Count > 0 {
            let node = stack.Pop()
            if node is VariableDeclarationSyntax variable && string.Equals(
                variable.Identifier.ValueText,
                typeName,
                StringComparison.Ordinal
            ) {
                hasShadowingLocal = true
            } else if node is ReturnStatementSyntax ret {
                returnCount++
                if ret.Expression is LiteralExpressionSyntax literal && literal.Value != nil {
                    // Guaranteed non-null without scope lookup.

                } else if isStructReturn &&
                    ret.Expression is CallExpressionSyntax call &&
                    call.Callee == nil &&
                    call.NullableQuestionToken == nil &&
                    string.Equals(call.Identifier.ValueText, typeName, StringComparison.Ordinal) {
                    anyNeedsScopeCheck = true
                } else {
                    allGuaranteedNonNull = false
                }
            }
            let count = node.ChildCount
            for var i = count - 1; i >= 0; i-- {
                let child = node.GetChild(i)
                if !(child is SyntaxToken) {
                    stack.Push(child)
                }
            }
        }
        if hasShadowingLocal || returnCount == 0 || !allGuaranteedNonNull {
            return previousResult
        }
        if anyNeedsScopeCheck {
            return true
        }
        return !previousResult
    }

    private func BodyTextEquals(
        oldText SourceText,
        oldSpan TextSpan,
        newText SourceText,
        newSpan TextSpan,
        sameText bool
    ) bool {
        if oldSpan.Length != newSpan.Length {
            return false
        }
        if sameText && oldSpan.Start == newSpan.Start {
            return true
        }
        let len = oldSpan.Length
        let oStart = oldSpan.Start
        let nStart = newSpan.Start
        for var i = 0; i < len; i++ {
            if oldText[oStart + i] != newText[nStart + i] {
                return false
            }
        }
        return true
    }

    private func FunctionOverlapsChangedBodies(
        fn FunctionSymbol,
        oldTree SyntaxTree,
        changedOldBodies List[TextSpan]
    ) bool {
        let decl SyntaxNode? = fn.Declaration
        if decl == nil {
            // Computed property/event accessors, constructors, and deinitializers have no
            // FunctionDeclarationSyntax; invalidate conservatively whenever any body changed (#6178).
            return true
        }
        if !object.ReferenceEquals(decl.SyntaxTree, oldTree) {
            return false
        }
        let span = decl.Span
        for changed in changedOldBodies {
            if span.Start <= changed.End && changed.Start <= span.End {
                return true
            }
        }
        return false
    }

    private func StructOverlapsChangedBodies(
        structSym StructSymbol,
        oldTree SyntaxTree,
        changedOldBodies List[TextSpan]
    ) bool {
        let decl = structSym.Declaration
        if decl == nil {
            return false
        }
        if object.ReferenceEquals(decl.SyntaxTree, oldTree) {
            let span = decl.Span
            for changed in changedOldBodies {
                if span.Start <= changed.End && changed.Start <= span.End {
                    return true
                }
            }
        }
        if !decl.PartialPartLocations.IsDefaultOrEmpty {
            for loc in decl.PartialPartLocations {
                if object.ReferenceEquals(loc.Text, oldTree.Text) || SourcePathIdentity.AreSame(
                    loc.FileName,
                    oldTree.Text?.FileName
                ) {
                    for changed in changedOldBodies {
                        if loc.Span.Start <= changed.End && changed.Start <= loc.Span.End {
                            return true
                        }
                    }
                }
            }
        }
        return false
    }

    private func ContainsUnsupportedConstruct(
        tree SyntaxTree,
        allowTopLevelStatements bool,
        allowPartialTypes bool = false
    ) bool {
        for node in Descendants(tree.Root) {
            // Top-level statements feed the synthesized <Main>$ entry-point body,
            // which is bound from BoundGlobalScope.Statements rather than from a
            // member-declaration node, so its bound statements keep the syntax of
            // the previous tree. That is sound only when both trees share their
            // text (#6178); otherwise bail.
            if node is GlobalStatementSyntax && !allowTopLevelStatements {
                return true
            }

            // ADR-0144: a `partial` type's symbol is bound from ONE synthetic
            // declaration that PartialTypeMerger builds by merging every part
            // (across files) during the full bind. Unless [`allowPartialTypes`](paramref)
            // is set (prefix-bind chains, #6426), fall back to a full rebuild or fork.
            if !allowPartialTypes &&
                (
                    node is StructDeclarationSyntax and
                        {IsPartial: true} or
                        InterfaceDeclarationSyntax and
                        {IsPartial: true}
                ) {
                return true
            }
        }
        return false
    }

    /// Maps a symbol's type declaration onto the edited tree's. A `shared class` (or a
    /// type nesting one) is bound from the copy (cref:SharedClassNormalizer) made of
    /// the parsed declaration, so the positional map, which is keyed by parsed
    /// declarations, is consulted through the copy's source and the edited declaration is
    /// normalized the same way. A copy that normalization alone does not reproduce (one
    /// made by another pre-pass) is not mapped, which falls back to a full bind.
    private func TryMapStruct(
        declaration StructDeclarationSyntax,
        structMap Dictionary[StructDeclarationSyntax, StructDeclarationSyntax],
        out updated StructDeclarationSyntax
    ) bool {
        if declaration.PartialPartLocations.Length > 1 {
            updated = declaration
            return false
        }
        let source = declaration.DocumentationSource ?? declaration
        if !structMap.TryGetValue(source, out var updatedSource) {
            updated = declaration
            return false
        }
        if object.ReferenceEquals(source, declaration) {
            updated = updatedSource
            return true
        }
        let scratch = DiagnosticBag()
        if !HasSameShape(SharedClassNormalizer.Normalize(source, scratch), declaration) {
            updated = declaration
            return false
        }
        updated = SharedClassNormalizer.Normalize(updatedSource, scratch)
        return true
    }

    private func HasSameShape(left StructDeclarationSyntax, right StructDeclarationSyntax) bool -> left
        .Fields
        .Length == right
        .Fields
        .Length &&
        left.Properties.Length == right.Properties.Length &&
        left.Events.Length == right.Events.Length &&
        left.Methods.Length == right.Methods.Length &&
        left.NestedTypes.Length == right.NestedTypes.Length &&
        left.SharedInitializers.Length == right.SharedInitializers.Length &&
        (left.SharedBlock?.Methods.Length ?? -1) == (right.SharedBlock?.Methods.Length ?? -1) &&
        (left.SharedBlock?.Fields.Length ?? -1) == (right.SharedBlock?.Fields.Length ?? -1)

    private func TryBuildPositionalMap[TNode SyntaxNode](
        previousTree SyntaxTree,
        updatedTree SyntaxTree,
        out $map Dictionary[TNode, TNode]
    ) bool {
        let previous = CollectDeclarations[TNode](previousTree)
        let updated = CollectDeclarations[TNode](updatedTree)
        if previous.Count != updated.Count {
            $map = Dictionary[TNode, TNode]()
            return false
        }
        $map = Dictionary[TNode, TNode](previous.Count)
        for var i = 0; i < previous.Count; i++ {
            $map[previous[i]] = updated[i]
        }
        return true
    }

    private func CollectDeclarations[TNode SyntaxNode](tree SyntaxTree) List[TNode] {
        return Descendants(tree.Root).OfType[TNode]().OrderBy((d TNode) -> d.Span.Start).ToList()
    }

    /// Collects, in ascending span order, the source spans of every body-bearing
    /// member body in the file: function/method bodies (top-level, struct,
    /// interface), constructor and destructor bodies, computed-property accessor
    /// bodies and explicit event accessor bodies. Bodies nested inside another
    /// collected body (e.g. a local function) are naturally subsumed by the
    /// outer span and skipped by (cref:BuildSkeleton).
    internal func CollectBodySpans(tree SyntaxTree) List[TextSpan] {
        let spans = List[TextSpan]()
        for node in Descendants(tree.Root) {
            switch node {
                case function is FunctionDeclarationSyntax when function.Body != nil {
                    spans.Add(function.Body.Span)
                }
                case ctor is ConstructorDeclarationSyntax when ctor.Body != nil {
                    spans.Add(ctor.Body.Span)
                }
                case deinit is DeinitDeclarationSyntax when deinit.Body != nil {
                    spans.Add(deinit.Body.Span)
                }
                case propAccessor is PropertyAccessorSyntax when propAccessor.Body != nil {
                    spans.Add(propAccessor.Body.Span)
                }
                case eventAccessor is EventAccessorSyntax when eventAccessor.Body != nil {
                    spans.Add(eventAccessor.Body.Span)
                }
            }
        }
        // ADR-0225 D6.6: the open body of a prefix tree ends at the cut. The text that the bind removed
        // after the cut belongs to the body, so that two cuts in one body give the same skeleton.
        if tree.Prefix is {} prefixCut {
            let removedEnd = if prefixCut.Remainder == PrefixRemainder.Nothing || !prefixCut.HasKeptText {
                tree.Text.Length
            } else {
                prefixCut.KeptStart
            }
            for var i = 0; i < spans.Count; i++ {
                if spans[i].End == prefixCut.Cut && removedEnd > prefixCut.Cut {
                    spans[i] = TextSpan.FromBounds(spans[i].Start, removedEnd)
                }
            }
        }
        spans.Sort((a TextSpan, b TextSpan) -> a.Start.CompareTo(b.Start))
        return spans
    }

    internal func BuildSkeleton(text SourceText, bodySpans List[TextSpan]) string {
        let builder = StringBuilder()
        var position = 0
        for span in bodySpans {
            // A body whose start lies within the already-consumed prefix is
            // nested inside an outer body that has already been blanked — skip
            // it (its text is part of the placeholder for the enclosing body).
            if span.Start < position {
                continue
            }
            builder.Append(text.ToString(TextSpan.FromBounds(position, span.Start)))
            builder.Append(BodyPlaceholder)
            position = span.End
        }
        builder.Append(text.ToString(TextSpan.FromBounds(position, text.Length)))
        return builder.ToString()
    }

    private func GetAccessorBody(property PropertyDeclarationSyntax, isGetter bool) BlockStatementSyntax? {
        for accessor in property.Accessors {
            if if isGetter {
                accessor.IsGetter
            } else {
                accessor.IsSetter
            } {
                return accessor.Body
            }
        }
        return nil
    }

    private func GetEventAccessorBody(
        eventDeclaration EventDeclarationSyntax,
        kind EventAccessorKind
    ) BlockStatementSyntax? {
        for accessor in eventDeclaration.Accessors {
            let matches = switch kind {
                case EventAccessorKind.Add: accessor.IsAdd
                case EventAccessorKind.Remove: accessor.IsRemove
                case EventAccessorKind.Raise: accessor.IsRaise
                default: false
            }
            if matches {
                return accessor.Body
            }
        }
        return nil
    }

    // The nodes of the top-level statements of [`tree`](paramref), in document order.
    internal func GlobalStatementNodes(tree SyntaxTree) List[SyntaxNode] {
        let nodes = List[SyntaxNode]()
        for member in tree.Root.Members {
            if member is GlobalStatementSyntax global {
                AddInOrder(global, nodes)
            }
        }
        return nodes
    }

    private func AddInOrder(node SyntaxNode, nodes List[SyntaxNode]) {
        nodes.Add(node)
        for child in node.GetChildren() {
            if child != nil {
                AddInOrder(child, nodes)
            }
        }
    }

    private func Descendants(root SyntaxNode) sequence[SyntaxNode] {
        let stack = Stack[SyntaxNode]()
        stack.Push(root)
        while stack.Count > 0 {
            let node = stack.Pop()
            yield node
            for child in node.GetChildren() {
                if child != nil {
                    stack.Push(child)
                }
            }
        }
    }
}
