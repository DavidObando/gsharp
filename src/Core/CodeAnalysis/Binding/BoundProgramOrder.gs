// <copyright file="BoundProgramOrder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Deterministic views of a (cref:BoundProgram)'s symbol-keyed
/// dictionaries (issue #4663). (cref:BoundProgram.Functions) and
/// (cref:BoundProgram.Initializers) are `ImmutableDictionary`
/// instances keyed by identity-hashed symbols, so enumerating them directly
/// yields an order that changes with unrelated inputs and with the compiler
/// binary itself. A pass that names, numbers or appends anything while
/// walking a program iterates these views instead.
internal shared class BoundProgramOrder {
    /// Gets the program's functions in (cref:SymbolSourceOrderComparer) order.
    /// @param program The program.
    /// @returns The function entries, deterministically ordered.
    func Functions(program BoundProgram) ImmutableArray[KeyValuePair[FunctionSymbol, BoundBlockStatement]] ->
    program.OrderedFunctions

    /// Sorts a function map into (cref:SymbolSourceOrderComparer) order.
    /// (cref:BoundProgram) calls this once and caches the result.
    /// @param functions The function map.
    /// @returns The function entries, deterministically ordered.
    func SortFunctions(functions ImmutableDictionary[FunctionSymbol, BoundBlockStatement]) ImmutableArray[
        KeyValuePair[FunctionSymbol, BoundBlockStatement]
    ] {
        CompilationMeasurements.Count("emit.function-sorts")
        return functions
            .OrderBy(
                (pair KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> pair.Key,
                SymbolSourceOrderComparer.Instance
            )
            .ToImmutableArray()
    }

    /// Gets a field-initializer map's entries in (cref:SymbolSourceOrderComparer)
    /// order. The maps are identity-keyed `ImmutableDictionary` instances, so a
    /// pass that numbers temporaries while rewriting each initializer must walk
    /// this view instead of the map. These field-initializer temporaries are
    /// defensive ordering, not a Portable PDB determinism claim.
    /// @param initializers A struct's or interface's field-initializer map.
    /// @returns The initializer entries, deterministically ordered by field.
    func FieldInitializers(initializers ImmutableDictionary[FieldSymbol, BoundExpression]) ImmutableArray[
        KeyValuePair[FieldSymbol, BoundExpression]
    ] -> initializers
        .OrderBy((pair KeyValuePair[FieldSymbol, BoundExpression]) -> pair.Key, SymbolSourceOrderComparer.Instance)
        .ToImmutableArray()

    /// Visits every bound root that can hold a user-written call (#6631): each function body, the
    /// top-level statement, each initialization plan, and the initializer trees the type symbols
    /// hold — instance and static field initializers, static initializer blocks and base-constructor
    /// arguments. The plans only exist on the emit path, and the symbol-held trees are what the
    /// emitter reads otherwise, so a pass that visits this never misses an initializer kind. The
    /// order is the deterministic one of (cref:Functions), (cref:Initializers), then the program's
    /// structs and interfaces with (cref:FieldInitializers) inside each.
    /// @param program The program.
    /// @param expression Called for each root expression; its result is used only by rewriters.
    /// @param statement Called for each root statement; its result is used only by rewriters.
    func VisitUserCode(
        program BoundProgram,
        expression(BoundExpression) -> BoundExpression,
        statement(BoundStatement) -> BoundStatement
    ) {
        for pair in Functions(program) {
            statement(pair.Value)
        }
        statement(program.Statement)
        for pair in Initializers(program) {
            for argument in pair.Value.Arguments {
                expression(argument)
            }
            statement(pair.Value.Prologue)
            statement(pair.Value.Body)
        }
        RewriteSymbolInitializers(program, expression, statement)
    }

    /// Rewrites the initializer trees the program's type symbols hold (#6631): instance and static
    /// field initializers, static initializer blocks, the primary base-constructor initializer and
    /// each explicit constructor's base initializer. This is the one enumeration of those trees, so
    /// a caller that only inspects them passes callbacks that return their argument and nothing is
    /// written. A tree is stored back only when its callback returned a different tree.
    /// @param program The program.
    /// @param expression Called for each initializer expression.
    /// @param statement Called for each static-initializer-block statement.
    /// @returns Whether any tree was stored back.
    func RewriteSymbolInitializers(
        program BoundProgram,
        expression(BoundExpression) -> BoundExpression,
        statement(BoundStatement) -> BoundStatement
    ) bool {
        var changed = false
        for type in program.Structs {
            let staticFields = RewriteFieldInitializerMap(type.StaticFieldInitializers, expression)
            if staticFields != nil {
                type.SetStaticFieldInitializers(staticFields)
                changed = true
            }
            let instanceFields = RewriteFieldInitializerMap(type.InstanceFieldInitializers, expression)
            if instanceFields != nil {
                type.SetInstanceFieldInitializers(instanceFields)
                changed = true
            }
            if !type.StaticInitializerStatements.IsDefaultOrEmpty {
                let builder = ImmutableArray.CreateBuilder[BoundStatement](type.StaticInitializerStatements.Length)
                var statementsChanged = false
                for item in type.StaticInitializerStatements {
                    let rewritten = statement(item)
                    statementsChanged |= !object.ReferenceEquals(rewritten, item)
                    builder.Add(rewritten)
                }
                if statementsChanged {
                    type.SetStaticInitializerStatements(builder.MoveToImmutable())
                    changed = true
                }
            }
            let primary = RewriteBaseInitializerArguments(type.BaseConstructorInitializer, expression)
            if primary != nil {
                type.SetBaseConstructorInitializer(primary)
                changed = true
            }
            for constructor in type.ExplicitConstructors {
                let rewritten = RewriteBaseInitializerArguments(constructor.BaseInitializer, expression)
                if rewritten != nil {
                    constructor.SetBaseInitializer(rewritten)
                    changed = true
                }
            }
        }
        for type in program.Interfaces {
            let staticFields = RewriteFieldInitializerMap(type.StaticFieldInitializers, expression)
            if staticFields != nil {
                type.SetStaticFieldInitializers(staticFields)
                changed = true
            }
        }
        return changed
    }

    // Returns the rewritten initializers, or `nil` when no initializer changed.
    private func RewriteFieldInitializerMap(
        initializers ImmutableDictionary[FieldSymbol, BoundExpression],
        expression(BoundExpression) -> BoundExpression
    ) ImmutableDictionary[FieldSymbol, BoundExpression]? {
        var builder ImmutableDictionary[FieldSymbol, BoundExpression].Builder? = nil
        for pair in FieldInitializers(initializers) {
            let rewritten = expression(pair.Value)
            if !object.ReferenceEquals(rewritten, pair.Value) {
                let target = builder ?? initializers.ToBuilder()
                target[pair.Key] = rewritten
                builder = target
            }
        }
        return builder?.ToImmutable()
    }

    // Returns the initializer with rewritten arguments, or `nil` when no argument changed.
    private func RewriteBaseInitializerArguments(
        initializer BaseConstructorInitializer?,
        expression(BoundExpression) -> BoundExpression
    ) BaseConstructorInitializer? {
        if initializer == nil || initializer.Arguments.IsDefaultOrEmpty {
            return nil
        }
        let builder = ImmutableArray.CreateBuilder[BoundExpression](initializer.Arguments.Length)
        var changed = false
        for argument in initializer.Arguments {
            let rewritten = expression(argument)
            changed |= !object.ReferenceEquals(rewritten, argument)
            builder.Add(rewritten)
        }
        return if changed { initializer.WithArguments(builder.MoveToImmutable()) } else { nil }
    }

    /// Gets the program's initialization plans ordered by owner
    /// ((cref:SymbolSourceOrderComparer)), instance plan before static.
    /// @param program The program.
    /// @returns The initializer entries, deterministically ordered.
    func Initializers(program BoundProgram) ImmutableArray[
        KeyValuePair[(Owner Symbol, Static bool), BoundInitializationPlan]
    ] -> program
        .Initializers
        .OrderBy(
            (pair KeyValuePair[(Owner Symbol, Static bool), BoundInitializationPlan]) -> pair.Key.Owner,
            SymbolSourceOrderComparer.Instance
        )
        .ThenBy((pair KeyValuePair[(Owner Symbol, Static bool), BoundInitializationPlan]) -> pair.Key.Static)
        .ToImmutableArray()
}
