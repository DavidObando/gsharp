// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Lowering.Async

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Immutable

/// Captures lowered body and physical return metadata for one Runtime Async method (ADR-0232 D3, #6340).
internal class RuntimeAsyncMethodPlan {
    internal init(
        function FunctionSymbol,
        loweredBody BoundBlockStatement,
        physicalReturnType TypeSymbol,
        usesValueTask bool,
        taskClrType Type
    ) {
        Function = function
        LoweredBody = loweredBody
        PhysicalReturnType = physicalReturnType
        UsesValueTask = usesValueTask
        TaskClrType = taskClrType
    }

    prop Function FunctionSymbol {
        get;
    }

    prop LoweredBody BoundBlockStatement {
        get;
    }

    prop PhysicalReturnType TypeSymbol {
        get;
    }

    prop UsesValueTask bool {
        get;
    }

    prop TaskClrType Type {
        get;
    }

    shared {
        /// Resolves the physical CLR wrapper type (`Task`, `Task<T>`, `ValueTask`, or `ValueTask<T>`)
        /// and builds a Runtime Async plan for [`function`](paramref).
        /// @param function The eligible async function symbol.
        /// @param body The method body to emit.
        /// @param references The compilation's reference resolver.
        /// @returns The plan, or `null` when the wrapper type cannot be resolved.
        internal func TryCreate(
            function FunctionSymbol,
            body BoundBlockStatement,
            references ReferenceResolver?
        ) RuntimeAsyncMethodPlan? {
            if references == nil || function.IsAsyncVoid {
                return nil
            }
            let usesValueTask = function.AsyncReturnsValueTask
            let wrapperName = if usesValueTask {
                "System.Threading.Tasks.ValueTask"
            } else {
                "System.Threading.Tasks.Task"
            }
            var taskClrType Type
            var physicalType TypeSymbol
            if function.Type == TypeSymbol.Void {
                if !references.TryResolveType(wrapperName, requireExternalVisibility: false, out var nonGenericTask) ||
                    nonGenericTask == nil {
                    return nil
                }
                taskClrType = nonGenericTask
                physicalType = ImportedTypeSymbol.GetWithoutNullability(taskClrType, NullabilityFreeReason.EmitShape)
            } else {
                let openName = wrapperName + "`1"
                if !references.TryResolveType(openName, requireExternalVisibility: false, out var openTask) ||
                    openTask == nil {
                    return nil
                }
                let innerClr = ResolveInnerClrType(function.Type, references)
                if innerClr == nil {
                    return nil
                }
                taskClrType = openTask.MakeGenericType(innerClr)
                physicalType = ImportedTypeSymbol.GetConstructed(
                    taskClrType,
                    openTask,
                    ImmutableArray.Create(function.Type)
                )
            }
            let declaration SyntaxNode? = cast[SyntaxNode?](function.Declaration) ?? function.LocalDeclaration
            if !taskClrType.IsValueTypeSafe() && declaration != nil && ObliviousScope.IsInObliviousScope(declaration) {
                physicalType = ObliviousScope.Wrap(physicalType)
            }
            return RuntimeAsyncMethodPlan(function, body, physicalType, usesValueTask, taskClrType)
        }

        private func ResolveInnerClrType(returnType TypeSymbol, references ReferenceResolver) Type? {
            if returnType.TryGetStatedNullableUnderlying(out var returnUnderlying) &&
                MetadataTypeSymbolQueries.IsValueType(returnUnderlying) &&
                MetadataTypeSymbolQueries.TryGetReflectionType(returnUnderlying, references, out var innerVt) {
                if !references.TryResolveType(
                    "System.Nullable`1",
                    requireExternalVisibility: false,
                    out var nullableOpen
                ) ||
                    nullableOpen == nil {
                    return nil
                }
                let mappedInner = references.MapClrTypeToReferences(innerVt)
                if mappedInner == nil {
                    return nil
                }
                return nullableOpen.MakeGenericType(mappedInner)
            }
            var inner Type? = MetadataTypeSymbolQueries.TryResolveAsyncInnerReflectionType(returnType, references)
            if inner == nil {
                if TypeSymbol.RequiresSymbolicProjection(returnType) {
                    if !references.TryResolveType("System.Object", requireExternalVisibility: false, out var objType) ||
                        objType == nil {
                        return nil
                    }
                    return objType
                }
                return nil
            }
            return references.MapClrTypeToReferences(inner) ?? inner
        }
    }
}
