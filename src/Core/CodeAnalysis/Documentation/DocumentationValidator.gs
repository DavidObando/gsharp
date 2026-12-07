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

    /// Validates documentation incrementally over a body-only successor by caching unchanged trees' results (#6426).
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
        if editedSet.Count > 0 && treeIndex.TryGetCachedDocDiagnostics(
            trees,
            editedSet,
            warnOnMissingDocs,
            out var unchangedBlockDiags,
            out var unchangedSymbolDiags
        ) {
            for tree in trees {
                if editedSet.Contains(tree) {
                    let blocks = GetActiveBlocks(tree, activeCode)
                    ValidateFloatingDocComments(tree, blocks, diagnostics)
                    ValidateUnknownTags(blocks, diagnostics)
                } else if unchangedBlockDiags.TryGetValue(tree, out var cachedBlocks) {
                    diagnostics.AddRange(cachedBlocks)
                }
            }
            if !unchangedSymbolDiags.IsDefaultOrEmpty {
                diagnostics.AddRange(unchangedSymbolDiags)
            }
            for editedTree in editedSet {
                let members = globalScope.GetTreeMembers(editedTree)
                let editedFunctions = members.Functions
                let editedStructs = members.Structs
                ValidateParamMatches(editedFunctions, diagnostics)
                if warnOnMissingDocs {
                    ValidateMissingDocs(editedFunctions, editedStructs, diagnostics)
                }
            }
            return
        }

        // Cold pass: compute per-tree doc diagnostics once and populate the shared cache on GlobalScopeTreeIndex.
        let blockDiagsByTree = Dictionary[SyntaxTree, ImmutableArray[Diagnostic]](ReferenceEqualityComparer.Instance)
        for tree in trees {
            let treeBag = DiagnosticBag()
            let blocks = GetActiveBlocks(tree, activeCode)
            ValidateFloatingDocComments(tree, blocks, treeBag)
            ValidateUnknownTags(blocks, treeBag)
            let items = treeBag.ToImmutableArray()
            if !items.IsEmpty {
                diagnostics.AddRange(items)
                if !editedSet.Contains(tree) {
                    blockDiagsByTree[tree] = items
                }
            }
        }
        let symbolDiagsByTree = Dictionary[SyntaxTree, List[Diagnostic]](ReferenceEqualityComparer.Instance)
        let addSymDiags = func (tree SyntaxTree?, bag DiagnosticBag) {
            if bag.Count == 0 {
                return
            }
            let items = bag.ToImmutableArray()
            diagnostics.AddRange(items)
            if tree != nil && !editedSet.Contains(tree) {
                if !symbolDiagsByTree.TryGetValue(tree, out var list) {
                    list = List[Diagnostic]()
                    symbolDiagsByTree.Add(tree, list)
                }
                list.AddRange(items)
            }
        }
        for function in program.Functions.Keys {
            if function.Declaration is not{} decl {
                continue
            }
            let fnBag = DiagnosticBag()
            ValidateSingleFunctionParamMatches(function, fnBag)
            addSymDiags(decl.SyntaxTree, fnBag)
        }
        if warnOnMissingDocs {
            for function in program.Functions.Keys {
                if function.Declaration is {} decl &&
                    function.Accessibility == Accessibility.Public &&
                    function.GetDocumentation() == nil {
                    let fnBag = DiagnosticBag()
                    fnBag.ReportMissingDocumentation(decl.Location, function.Name)
                    addSymDiags(decl.SyntaxTree, fnBag)
                }
            }
            for type in program.Structs {
                if type.Declaration is {} decl &&
                    type.Accessibility == Accessibility.Public &&
                    type.GetDocumentation() == nil {
                    let typeBag = DiagnosticBag()
                    typeBag.ReportMissingDocumentation(decl.Location, type.Name)
                    addSymDiags(decl.SyntaxTree, typeBag)
                }
                ValidateMissingPropertyDocsPerTree(type.Properties, addSymDiags)
                ValidateMissingPropertyDocsPerTree(type.StaticProperties, addSymDiags)
            }
        }
        let frozenSymDiags = Dictionary[SyntaxTree, ImmutableArray[Diagnostic]](
            symbolDiagsByTree.Count,
            ReferenceEqualityComparer.Instance
        )
        for pair in symbolDiagsByTree {
            frozenSymDiags[pair.Key] = pair.Value.ToImmutableArray()
        }
        treeIndex.StoreDocDiagnosticsCache(warnOnMissingDocs, blockDiagsByTree, frozenSymDiags)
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

    private func ValidateMissingPropertyDocsPerTree(
        properties ImmutableArray[PropertySymbol],
        addSymDiags(SyntaxTree?, DiagnosticBag) -> void
    ) {
        for property in properties {
            if property.Declaration is {} decl &&
                property.Accessibility == Accessibility.Public &&
                property.GetDocumentation() == nil {
                let bag = DiagnosticBag()
                bag.ReportMissingDocumentation(decl.Location, property.Name)
                addSymDiags(decl.SyntaxTree, bag)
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
            if next < tree.Text.Length && tree.Text.GetLineIndex(next) == block.LastLine + 1 && !activeCode.IsActiveAt(
                tree,
                next
            ) {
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
