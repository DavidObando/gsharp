// <copyright file="DocumentationValidator.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Documentation

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Validates documentation comments across a compilation or syntax tree,
/// emitting diagnostics for missing, floating, or unknown doc tags.
shared class DocumentationValidator {
    private let KnownTags HashSet[string] = HashSet[string](StringComparer.Ordinal){
        "@param",
        "@typeparam",
        "@returns",
        "@remarks",
        "@value",
        "@exception",
        "@seealso"
    }

    /// Validates documentation across a single syntax tree, emitting diagnostics.
    /// Called after binding is complete.
    /// @param tree The syntax tree being validated.
    /// @param functions The bound source functions.
    /// @param structs The bound source aggregate types.
    /// @param diagnostics The bag that receives documentation diagnostics.
    /// @param warnOnMissingDocs Whether missing public documentation should produce GS0228.
    func Validate(
        tree SyntaxTree,
        functions ImmutableArray[FunctionSymbol],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag,
        warnOnMissingDocs bool
    ) {
        Validate(ImmutableArray.Create(tree), functions, structs, diagnostics, warnOnMissingDocs)
    }

    /// Validates documentation across the compilation, emitting diagnostics.
    /// Called after binding is complete.
    /// @param trees The syntax trees in the compilation.
    /// @param functions The bound source functions.
    /// @param structs The bound source aggregate types.
    /// @param diagnostics The bag that receives documentation diagnostics.
    /// @param warnOnMissingDocs Whether missing public documentation should produce GS0228.
    func Validate(
        trees ImmutableArray[SyntaxTree],
        functions ImmutableArray[FunctionSymbol],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag,
        warnOnMissingDocs bool
    ) {
        ValidateActive(trees, functions, structs, diagnostics, warnOnMissingDocs, nil)
    }

    internal func ValidateActive(
        trees ImmutableArray[SyntaxTree],
        functions ImmutableArray[FunctionSymbol],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag,
        warnOnMissingDocs bool,
        activeCode ConditionalCompilationMap?
    ) {
        for tree in trees {
            let blocks = GetActiveBlocks(tree, activeCode)
            ValidateFloatingDocComments(tree, blocks, diagnostics)
            ValidateUnknownTags(blocks, diagnostics)
        }
        ValidateParamMatches(functions, diagnostics)
        if warnOnMissingDocs {
            ValidateMissingDocs(functions, structs, diagnostics)
        }
    }

    /// Validates documentation incrementally over a body-only successor by caching per-tree phase results (#6426).
    internal func ValidateActiveIncremental(
        trees ImmutableArray[SyntaxTree],
        editedTrees ImmutableHashSet[SyntaxTree]?,
        globalScope BoundGlobalScope,
        program BoundProgram,
        diagnostics DiagnosticBag,
        warnOnMissingDocs bool,
        activeCode ConditionalCompilationMap?
    ) {
        let treeIndex = globalScope.GetOrBuildTreeIndex()
        let editedSet = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
        if editedTrees is {} nonNullEdited {
            var e = nonNullEdited.GetEnumerator()
            while e.MoveNext() {
                editedSet.Add(e.Current)
            }
        }
        let entries = [trees.Length]TreeDocCacheEntry
        for var i = 0; i < trees.Length; i++ {
            let tree = trees[i]
            if !editedSet.Contains(tree) &&
                treeIndex.TryGetTreeDocCache(tree, warnOnMissingDocs, out var cached) &&
                cached != nil {
                entries[i] = cached
                continue
            }
            let computed = ComputeTreeDocCacheEntry(
                tree,
                treeIndex,
                globalScope,
                program,
                warnOnMissingDocs,
                activeCode
            )
            treeIndex.StoreTreeDocCache(tree, warnOnMissingDocs, computed)
            entries[i] = computed
        }
        // Emit in exact phase order matching ValidateActive:
        // 1) per-tree block diagnostics (floating comments & unknown tags),
        // 2) all parameter/type-parameter mismatch diagnostics (GS0229),
        // 3) missing-documentation diagnostics on functions (GS0228),
        // 4) missing-documentation diagnostics on types & properties (GS0228), ordered by
        //    (structOrdinal, memberSubRank) so partial-class properties across multiple files
        //    match ValidateActive's `program.Structs` traversal identically.
        for var i = 0; i < entries.Length; i++ {
            if !entries[i].BlockDiags.IsDefaultOrEmpty {
                diagnostics.AddRange(entries[i].BlockDiags)
            }
        }
        for var i = 0; i < entries.Length; i++ {
            if !entries[i].ParamMatchDiags.IsDefaultOrEmpty {
                diagnostics.AddRange(entries[i].ParamMatchDiags)
            }
        }
        if warnOnMissingDocs {
            for var i = 0; i < entries.Length; i++ {
                if !entries[i].MissingDocFuncDiags.IsDefaultOrEmpty {
                    diagnostics.AddRange(entries[i].MissingDocFuncDiags)
                }
            }
            var totalStructDiags = 0
            for var i = 0; i < entries.Length; i++ {
                if !entries[i].MissingDocStructDiags.IsDefaultOrEmpty {
                    totalStructDiags += entries[i].MissingDocStructDiags.Length
                }
            }
            if totalStructDiags == 1 {
                for var i = 0; i < entries.Length; i++ {
                    if !entries[i].MissingDocStructDiags.IsDefaultOrEmpty {
                        diagnostics.AddRange(ImmutableArray.Create(entries[i].MissingDocStructDiags[0].Diagnostic))
                        break
                    }
                }
            } else if totalStructDiags > 1 {
                let ranked = List[RankedDocDiagnostic](totalStructDiags)
                for var i = 0; i < entries.Length; i++ {
                    if !entries[i].MissingDocStructDiags.IsDefaultOrEmpty {
                        for item in entries[i].MissingDocStructDiags {
                            ranked.Add(item)
                        }
                    }
                }
                ranked.Sort(
                    (a RankedDocDiagnostic, b RankedDocDiagnostic) -> {
                        let cmp = a.StructRank.CompareTo(b.StructRank)
                        return if cmp != 0 {
                            cmp
                        } else {
                            a.SubRank.CompareTo(b.SubRank)
                        }
                    }
                )
                let ordered = ImmutableArray.CreateBuilder[Diagnostic](ranked.Count)
                for item in ranked {
                    ordered.Add(item.Diagnostic)
                }
                diagnostics.AddRange(ordered.MoveToImmutable())
            }
        }
    }

    private func ComputeTreeDocCacheEntry(
        tree SyntaxTree,
        treeIndex GlobalScopeTreeIndex,
        globalScope BoundGlobalScope,
        program BoundProgram,
        warnOnMissingDocs bool,
        activeCode ConditionalCompilationMap?
    ) TreeDocCacheEntry {
        let blockBag = DiagnosticBag()
        let blocks = GetActiveBlocks(tree, activeCode)
        ValidateFloatingDocComments(tree, blocks, blockBag)
        ValidateUnknownTags(blocks, blockBag)

        let members = globalScope.GetTreeMembers(tree)
        let paramBag = DiagnosticBag()
        let missingFuncBag = DiagnosticBag()
        let missingStructRanked = ImmutableArray.CreateBuilder[RankedDocDiagnostic]()

        // Match ValidateActive's symbol set: only functions present in program.Functions (excluding abstract
        // interface/class methods absent from program.Functions) whose declaration lives in `tree`.
        for function in members.Functions {
            if !program.Functions.ContainsKey(function) {
                continue
            }
            if function.Declaration is not{} decl || !object.ReferenceEquals(decl.SyntaxTree, tree) {
                continue
            }
            ValidateSingleFunctionParamMatches(function, paramBag)
            if warnOnMissingDocs &&
                function.Accessibility == Accessibility.Public &&
                function.GetDocumentation() == nil {
                missingFuncBag.ReportMissingDocumentation(decl.Location, function.Name)
            }
        }

        if warnOnMissingDocs {
            // Include member-bearing partial aggregates so secondary partial-class parts report GS0228 on
            // their own public properties without duplicating diagnostics from sibling partial files.
            let seenStructs = HashSet[StructSymbol](ReferenceEqualityComparer.Instance)
            for type in members.Structs.Concat(members.MemberBearingStructs) {
                if !seenStructs.Add(type) {
                    continue
                }
                let structRank = treeIndex.GetStructOrdinal(type)
                if type.Declaration is {} decl &&
                    object.ReferenceEquals(decl.SyntaxTree, tree) &&
                    type.Accessibility == Accessibility.Public &&
                    type.GetDocumentation() == nil {
                    let bag = DiagnosticBag()
                    bag.ReportMissingDocumentation(decl.Location, type.Name)
                    for d in bag.ToImmutableArray() {
                        missingStructRanked.Add(RankedDocDiagnostic(structRank, 0, d))
                    }
                }
                ValidateMissingPropertyDocsForTree(
                    type.Properties,
                    tree,
                    structRank,
                    baseSubRank: 1,
                    missingStructRanked
                )
                ValidateMissingPropertyDocsForTree(
                    type.StaticProperties,
                    tree,
                    structRank,
                    baseSubRank: 1 + type.Properties.Length,
                    missingStructRanked
                )
            }
        }

        return TreeDocCacheEntry(
            blockBag.ToImmutableArray(),
            paramBag.ToImmutableArray(),
            missingFuncBag.ToImmutableArray(),
            missingStructRanked.ToImmutable()
        )
    }

    private func ValidateMissingPropertyDocsForTree(
        properties ImmutableArray[PropertySymbol],
        tree SyntaxTree,
        structRank int32,
        baseSubRank int32,
        ranked ImmutableArray[RankedDocDiagnostic].Builder
    ) {
        if properties.IsDefaultOrEmpty {
            return
        }
        for var i = 0; i < properties.Length; i++ {
            let property = properties[i]
            if property.Declaration is {} decl &&
                object.ReferenceEquals(decl.SyntaxTree, tree) &&
                property.Accessibility == Accessibility.Public &&
                property.GetDocumentation() == nil {
                let bag = DiagnosticBag()
                bag.ReportMissingDocumentation(decl.Location, property.Name)
                for d in bag.ToImmutableArray() {
                    ranked.Add(RankedDocDiagnostic(structRank, baseSubRank + i, d))
                }
            }
        }
    }

    private func ValidateSingleFunctionParamMatches(function FunctionSymbol, diagnostics DiagnosticBag) {
        let documentation DocumentationComment? = function.GetDocumentation()
        if documentation == nil {
            return
        }
        let parameterNames = HashSet[string](
            function.Parameters.Select((p ParameterSymbol) -> p.Name),
            StringComparer.Ordinal
        )
        for parameter in documentation.Parameters {
            if parameter.Name is {} paramName && !parameterNames.Contains(paramName) {
                diagnostics.ReportDocParamMismatch(function.Declaration!!.Location, paramName, function.Name)
            }
        }
        let typeParameterNames = HashSet[string](
            function.TypeParameters.Select((tp TypeParameterSymbol) -> tp.Name),
            StringComparer.Ordinal
        )
        for typeParameter in documentation.TypeParameters {
            if typeParameter.Name is {} typeParamName && !typeParameterNames.Contains(typeParamName) {
                diagnostics.ReportDocParamMismatch(function.Declaration!!.Location, typeParamName, function.Name)
            }
        }
    }

    private func GetActiveBlocks(tree SyntaxTree, activeCode ConditionalCompilationMap?) ImmutableArray[
        DocumentationAttacher.DocBlock
    ] {
        let blocks = DocumentationAttacher.GetBlocks(tree)
        if activeCode == nil || blocks.IsDefaultOrEmpty {
            return blocks
        }
        let result = ImmutableArray.CreateBuilder[DocumentationAttacher.DocBlock]()
        for block in blocks {
            if !activeCode.IsActiveAt(tree, block.Location.Span.Start) {
                continue
            }
            var next = block.EndPosition
            while next < tree.Text.Length && char.IsWhiteSpace(tree.Text[next]) {
                next++
            }
            if next < tree.Text.Length &&
                tree.Text.GetLineIndex(next) == block.LastLine +
                1 &&
                !activeCode.IsActiveAt(tree, next) {
                continue
            }
            result.Add(block)
        }
        return result.ToImmutable()
    }

    private func ValidateFloatingDocComments(
        tree SyntaxTree,
        blocks ImmutableArray[DocumentationAttacher.DocBlock],
        diagnostics DiagnosticBag
    ) {
        if blocks.IsDefaultOrEmpty {
            return
        }
        let declarations = DocumentationAttacher.GetDocumentableDeclarations(tree)
        if declarations.Count == 0 {
            for block in blocks {
                diagnostics.ReportFloatingDocumentationComment(block.Location)
            }
            return
        }
        let attached = [blocks.Length]bool
        var declIndex = 0
        for var i = 0; i < blocks.Length; i++ {
            let block = blocks[i]
            while declIndex < declarations.Count && declarations[declIndex].Span.Start < block.EndPosition {
                declIndex++
            }
            if declIndex >= declarations.Count {
                break
            }
            let candidate = declarations[declIndex]
            let candidateLine = tree.Text.GetLineIndex(candidate.Span.Start)
            if candidateLine == block.LastLine + 1 {
                attached[i] = true
            }
        }
        for var i = 0; i < blocks.Length; i++ {
            if !attached[i] {
                diagnostics.ReportFloatingDocumentationComment(blocks[i].Location)
            }
        }
    }

    private func ValidateUnknownTags(blocks ImmutableArray[DocumentationAttacher.DocBlock], diagnostics DiagnosticBag) {
        if blocks.IsDefaultOrEmpty {
            return
        }
        for block in blocks {
            for line in block.Text.Split('\n') {
                let trimmed = line.TrimStart()
                if trimmed.Length < 2 || trimmed[0] != '@' {
                    continue
                }
                // Extract the tag name: everything from '@' up to the first space or end of line.
                let spaceIdx = trimmed.IndexOf(' ')
                let tag = if spaceIdx < 0 {
                    trimmed
                } else {
                    trimmed.Substring(0, spaceIdx)
                }
                if !KnownTags.Contains(tag) {
                    diagnostics.ReportUnknownDocumentationTag(block.Location, tag)
                }
            }
        }
    }

    private func ValidateParamMatches(functions ImmutableArray[FunctionSymbol], diagnostics DiagnosticBag) {
        for function in functions {
            if function.Declaration == nil {
                continue
            }
            let documentation DocumentationComment? = function.GetDocumentation()
            if documentation == nil {
                continue
            }
            let parameterNames = HashSet[string](
                function.Parameters.Select((p ParameterSymbol) -> p.Name),
                StringComparer.Ordinal
            )
            for parameter in documentation.Parameters {
                if parameter.Name is {} paramName && !parameterNames.Contains(paramName) {
                    diagnostics.ReportDocParamMismatch(function.Declaration!!.Location, paramName, function.Name)
                }
            }
            let typeParameterNames = HashSet[string](
                function.TypeParameters.Select((tp TypeParameterSymbol) -> tp.Name),
                StringComparer.Ordinal
            )
            for typeParameter in documentation.TypeParameters {
                if typeParameter.Name is {} typeParamName && !typeParameterNames.Contains(typeParamName) {
                    diagnostics.ReportDocParamMismatch(function.Declaration!!.Location, typeParamName, function.Name)
                }
            }
        }
    }

    private func ValidateMissingDocs(
        functions ImmutableArray[FunctionSymbol],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag
    ) {
        for function in functions {
            if function.Declaration != nil &&
                function.Accessibility == Accessibility.Public &&
                function.GetDocumentation() == nil {
                diagnostics.ReportMissingDocumentation(function.Declaration!!.Location, function.Name)
            }
        }
        for type in structs {
            if type.Declaration != nil && type.Accessibility == Accessibility.Public && type.GetDocumentation() == nil {
                diagnostics.ReportMissingDocumentation(type.Declaration!!.Location, type.Name)
            }
            ValidateMissingPropertyDocs(type.Properties, diagnostics)
            ValidateMissingPropertyDocs(type.StaticProperties, diagnostics)
        }
    }

    private func ValidateMissingPropertyDocs(properties ImmutableArray[PropertySymbol], diagnostics DiagnosticBag) {
        for property in properties {
            if property.Declaration != nil &&
                property.Accessibility == Accessibility.Public &&
                property.GetDocumentation() == nil {
                diagnostics.ReportMissingDocumentation(property.Declaration!!.Location, property.Name)
            }
        }
    }
}
