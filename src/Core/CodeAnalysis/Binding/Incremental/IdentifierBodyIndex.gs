// <copyright file="IdentifierBodyIndex.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Immutable inverted index mapping identifier names to body-bearing member symbols
/// and declaration-phase expressions (#6270).
/// Built lazily once on a base compilation and shared read-only across forks.
internal class IdentifierBodyIndex {
    private let bodiesByIdentifier Dictionary[string, ImmutableArray[FunctionSymbol]]
    private let declarationTreesByIdentifier Dictionary[string, ImmutableArray[SyntaxTree]]

    private init(
        bodiesByIdentifier Dictionary[string, ImmutableArray[FunctionSymbol]],
        declarationTreesByIdentifier Dictionary[string, ImmutableArray[SyntaxTree]]
    ) {
        this.bodiesByIdentifier = bodiesByIdentifier
        this.declarationTreesByIdentifier = declarationTreesByIdentifier
    }

    /// Returns all member symbols whose body contains an identifier token with [`name`](paramref).
    internal func GetBodiesReferencing(name string) ImmutableArray[FunctionSymbol] -> if bodiesByIdentifier.TryGetValue(
        name,
        out var bodies
    ) {
        bodies
    } else {
        ImmutableArray[FunctionSymbol].Empty
    }

    /// Returns true when any declaration-phase expression in the compilation (including edited trees)
    /// contains an identifier token with [`name`](paramref).
    internal func IsUsedInAnyDeclarationExpression(name string) bool -> declarationTreesByIdentifier.TryGetValue(
        name,
        out var trees
    ) &&
        !trees.IsDefaultOrEmpty

    shared {
        /// Builds an immutable identifier index across all body-bearing members and declaration expressions.
        internal func Build(syntaxTrees ImmutableArray[SyntaxTree], globalScope BoundGlobalScope) IdentifierBodyIndex {
            let bodyLists = Dictionary[string, List[FunctionSymbol]](StringComparer.Ordinal)
            let declTrees = Dictionary[string, HashSet[SyntaxTree]](StringComparer.Ordinal)
            let seenMembers = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            let namesScratch = HashSet[string](StringComparer.Ordinal)

            let indexBody = func(member FunctionSymbol?, body SyntaxNode?) {
                if member == nil || body == nil || !seenMembers.Add(member) {
                    return
                }
                namesScratch.Clear()
                CollectIdentifierTokens(body, namesScratch)
                for name in namesScratch {
                    if !bodyLists.TryGetValue(name, out var list) {
                        list = List[FunctionSymbol](4)
                        bodyLists.Add(name, list)
                    }
                    list.Add(member)
                }
            }

            let indexDeclExpr = func(node SyntaxNode?) {
                if node == nil || node.SyntaxTree == nil {
                    return
                }
                let tree = node.SyntaxTree
                namesScratch.Clear()
                CollectIdentifierTokens(node, namesScratch)
                for name in namesScratch {
                    if !declTrees.TryGetValue(name, out var trees) {
                        trees = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
                        declTrees.Add(name, trees)
                    }
                    trees.Add(tree)
                }
            }

            // #6270: top-level statements, enum values, attribute arguments, and base-ctor args bind in
            // the declaration pass (BindGlobalScope), so edits to referenced members require a full rebind.
            for tree in syntaxTrees {
                for attribute in tree.Root.FileAttributes {
                    indexDeclExpr(attribute)
                }
                for node in tree.Root.DescendantNodes() {
                    switch node {
                        case globalStmt is GlobalStatementSyntax {
                            indexDeclExpr(globalStmt)
                        }
                        case annotation is AnnotationSyntax {
                            indexDeclExpr(annotation)
                        }
                        case enumMember is EnumMemberSyntax when enumMember.Value != nil {
                            indexDeclExpr(enumMember.Value)
                        }
                        case delegateDecl is DelegateDeclarationSyntax {
                            IndexParameterDefaults(delegateDecl.Parameters, indexDeclExpr)
                        }
                        case structDecl is StructDeclarationSyntax
                            when structDecl.BaseConstructorArguments is {} baseArgs {
                            for arg in baseArgs {
                                indexDeclExpr(arg)
                            }
                        }
                    }
                }
            }

            for function in globalScope.Functions {
                if function.Declaration is {} decl {
                    indexBody(function, decl.Body)
                    IndexParameterDefaults(decl.Parameters, indexDeclExpr)
                }
            }
            for structSym in globalScope.Structs {
                if !structSym.Methods.IsDefaultOrEmpty {
                    for method in structSym.Methods {
                        if method.Declaration is {} decl {
                            indexBody(method, decl.Body)
                            IndexParameterDefaults(decl.Parameters, indexDeclExpr)
                        }
                    }
                }
                if !structSym.StaticMethods.IsDefaultOrEmpty {
                    for method in structSym.StaticMethods {
                        if !method.IsExtension && method.Declaration is {} decl {
                            indexBody(method, decl.Body)
                            IndexParameterDefaults(decl.Parameters, indexDeclExpr)
                        }
                    }
                }
                if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
                    for ctor in structSym.ExplicitConstructors {
                        if ctor.Declaration is {} decl {
                            indexBody(ctor.Function, decl.Body)
                            IndexParameterDefaults(decl.Parameters, indexDeclExpr)
                            if decl.BaseArguments.Count > 0 {
                                for arg in decl.BaseArguments {
                                    indexDeclExpr(arg)
                                }
                            }
                        }
                    }
                }
                if structSym.Deinitializer is {Declaration: {} deinitDecl} deinit {
                    indexBody(deinit.Function, deinitDecl.Body)
                }
                if !structSym.Properties.IsDefaultOrEmpty {
                    for prop in structSym.Properties {
                        indexBody(prop.GetterSymbol, prop.GetterBodySyntax)
                        indexBody(prop.SetterSymbol, prop.SetterBodySyntax)
                        if prop.Declaration is {} propDecl {
                            IndexParameterDefaults(propDecl.Parameters, indexDeclExpr)
                        }
                    }
                }
                if !structSym.StaticProperties.IsDefaultOrEmpty {
                    for prop in structSym.StaticProperties {
                        indexBody(prop.GetterSymbol, prop.GetterBodySyntax)
                        indexBody(prop.SetterSymbol, prop.SetterBodySyntax)
                        if prop.Declaration is {} propDecl {
                            IndexParameterDefaults(propDecl.Parameters, indexDeclExpr)
                        }
                    }
                }
                if !structSym.Events.IsDefaultOrEmpty {
                    for ev in structSym.Events {
                        indexBody(ev.AddMethodSymbol, ev.AddBodySyntax)
                        indexBody(ev.RemoveMethodSymbol, ev.RemoveBodySyntax)
                        indexBody(ev.RaiseMethodSymbol, ev.RaiseBodySyntax)
                    }
                }
                if !structSym.StaticEvents.IsDefaultOrEmpty {
                    for ev in structSym.StaticEvents {
                        indexBody(ev.AddMethodSymbol, ev.AddBodySyntax)
                        indexBody(ev.RemoveMethodSymbol, ev.RemoveBodySyntax)
                        indexBody(ev.RaiseMethodSymbol, ev.RaiseBodySyntax)
                    }
                }
                for field in structSym.Fields.Concat(structSym.StaticFields).Concat(structSym.ConstFields) {
                    if field.Declaration is FieldDeclarationSyntax fieldDecl {
                        indexDeclExpr(fieldDecl.Initializer)
                    }
                }
                if structSym.Declaration is {} structDecl {
                    if structDecl.PrimaryConstructorParameters is {} primaryParams {
                        IndexParameterDefaults(primaryParams, indexDeclExpr)
                    }
                    if structDecl.SharedBlock is {} sharedBlock {
                        for initBlock in sharedBlock.InitBlocks {
                            indexDeclExpr(initBlock.Body)
                        }
                    }
                }
            }
            for ifaceSym in globalScope.Interfaces {
                for field in ifaceSym.StaticFields.Concat(ifaceSym.ConstFields) {
                    if field.Declaration is FieldDeclarationSyntax fieldDecl {
                        indexDeclExpr(fieldDecl.Initializer)
                    }
                }
                for method in EnumerateInterfaceMethods(ifaceSym) {
                    if method.Declaration is {} decl {
                        indexBody(method, decl.Body)
                        IndexParameterDefaults(decl.Parameters, indexDeclExpr)
                    }
                }
                if !ifaceSym.Properties.IsDefaultOrEmpty {
                    for prop in ifaceSym.Properties {
                        indexBody(prop.GetterSymbol, prop.GetterBodySyntax)
                        indexBody(prop.SetterSymbol, prop.SetterBodySyntax)
                        if prop.Declaration is {} propDecl {
                            IndexParameterDefaults(propDecl.Parameters, indexDeclExpr)
                        }
                    }
                }
                if !ifaceSym.Events.IsDefaultOrEmpty {
                    for ev in ifaceSym.Events {
                        indexBody(ev.AddMethodSymbol, ev.AddBodySyntax)
                        indexBody(ev.RemoveMethodSymbol, ev.RemoveBodySyntax)
                    }
                }
            }

            let finalBodies = Dictionary[string, ImmutableArray[FunctionSymbol]](
                bodyLists.Count,
                StringComparer.Ordinal
            )
            for pair in bodyLists {
                finalBodies.Add(pair.Key, pair.Value.ToImmutableArray())
            }
            let finalDeclTrees = Dictionary[string, ImmutableArray[SyntaxTree]](declTrees.Count, StringComparer.Ordinal)
            for pair in declTrees {
                finalDeclTrees.Add(pair.Key, pair.Value.ToImmutableArray())
            }
            return IdentifierBodyIndex(finalBodies, finalDeclTrees)
        }

        internal func ContainsAnyIdentifier(node SyntaxNode?, names HashSet[string]) bool {
            if node == nil || names.Count == 0 {
                return false
            }
            for token in node.DescendantTokens() {
                if token.Kind == SyntaxKind.IdentifierToken && names.Contains(token.ValueText) {
                    return true
                }
            }
            return false
        }

        private func CollectIdentifierTokens(node SyntaxNode, names HashSet[string]) {
            for token in node.DescendantTokens() {
                if token.Kind == SyntaxKind.IdentifierToken && !string.IsNullOrEmpty(token.ValueText) {
                    names.Add(token.ValueText)
                }
            }
        }

        private func IndexParameterDefaults(
            parameters SeparatedSyntaxList[ParameterSyntax],
            indexDeclExpr(SyntaxNode?) -> void
        ) {
            for param in parameters {
                if param.DefaultValue != nil {
                    indexDeclExpr(param.DefaultValue)
                }
            }
        }

        private func EnumerateInterfaceMethods(ifaceSym InterfaceSymbol) sequence[FunctionSymbol] {
            if !ifaceSym.Methods.IsDefaultOrEmpty {
                for m in ifaceSym.Methods {
                    if m != nil {
                        yield m
                    }
                }
            }
            if !ifaceSym.StaticMethods.IsDefaultOrEmpty {
                for m in ifaceSym.StaticMethods {
                    if m != nil {
                        yield m
                    }
                }
            }
            if !ifaceSym.PrivateMethods.IsDefaultOrEmpty {
                for m in ifaceSym.PrivateMethods {
                    if m != nil {
                        yield m
                    }
                }
            }
            if !ifaceSym.StaticPrivateMethods.IsDefaultOrEmpty {
                for m in ifaceSym.StaticPrivateMethods {
                    if m != nil {
                        yield m
                    }
                }
            }
        }
    }
}
