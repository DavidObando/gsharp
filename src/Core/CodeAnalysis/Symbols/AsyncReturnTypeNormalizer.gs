// <copyright file="AsyncReturnTypeNormalizer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Diagnostics.CodeAnalysis
import System.Threading.Tasks

/// Issue #1071: helpers for comparing the <em>effective</em> (post-async-
/// normalization) return type of a method against a base / interface method.
/// An `async func M()` with no return annotation has declared return type
/// `void` but an effective return type of `Task`; an
/// `async func M() T` has declared return type `T` but an effective
/// return type of `Task[T]`. The override-matching and interface-
/// satisfaction comparisons must use the effective return type so an async
/// method validly overrides / implements a base declared with the explicit
/// `Task` / `Task[T]` return type.
internal shared class AsyncReturnTypeNormalizer {
    /// Returns the declared result represented by a call-site return type.
    /// Async calls carry one observable Task/ValueTask wrapper, which is
    /// removed exactly once; all other calls and shapes pass through.
    /// @param function The called function.
    /// @param callSiteReturnType The bound call's observable return type.
    /// @returns The declared result type used for generic substitution.
    func GetDeclaredResultType(
        function FunctionSymbol,
        callSiteReturnType TypeSymbol
    ) TypeSymbol -> if function?.IsAsync == true &&
        TryUnwrapTaskReturnType(callSiteReturnType, out var declaredResult) {
        declaredResult
    } else {
        callSiteReturnType
    }

    /// Unwraps the awaited result of a `Task` / `Task[T]` /
    /// `ValueTask` / `ValueTask[T]` return type symbol: the
    /// non-generic forms resolve to (cref:TypeSymbol.Void), the generic
    /// forms to their result-type argument. Returns `false` for any other
    /// shape (so a genuine non-Task return type is never spuriously matched
    /// against an async method).
    /// @param type The (declared) return type symbol to unwrap.
    /// @param awaited The unwrapped awaited result type, when this returns `true`.
    /// @returns `true` when [`type`](paramref) is a Task / ValueTask shape.
    func TryUnwrapTaskReturnType(
        type TypeSymbol,
        @NotNullWhen(true) out awaited TypeSymbol?
    ) bool -> TryUnwrapTaskReturnType(type, out awaited, out _)

    /// Issue #1918: same as the two-parameter overload above,
    /// but also reports whether the unwrapped shape was a `ValueTask` /
    /// `ValueTask[T]` (as opposed to a `Task` / `Task[T]`) —
    /// the async-function declaration binder needs this to select the
    /// matching state-machine builder / observable return type.
    /// @param type The (declared) return type symbol to unwrap.
    /// @param awaited The unwrapped awaited result type, when this returns `true`.
    /// @param isValueTask `true` when the unwrapped shape was `ValueTask` / `ValueTask[T]`.
    /// @param preservePlatformResult Preserve an oblivious result contract when converting a callback body.
    /// @returns `true` when [`type`](paramref) is a Task / ValueTask shape.
    func TryUnwrapTaskReturnType(
        type TypeSymbol?,
        @NotNullWhen(true) out awaited TypeSymbol?,
        out isValueTask bool,
        preservePlatformResult bool = false
    ) bool {
        awaited = nil
        isValueTask = false
        if type == nil {
            return false
        }
        // ADR-0186 §9: an async function declared in an oblivious scope has a
        // platform-typed return (`Task[string!]!`), and an interface slot such
        // as `IFactory[Task[Shape]?]` carries a reference-nullability wrapper.
        // Whether the TASK itself may be nil says nothing about what it awaits,
        // so read through reference-nullability and platform wrappers — and read
        // the symbolic argument below, not the erased `ClrType`, or the awaited
        // `Shape` / `string!` silently becomes `object` / `string`.
        let current TypeSymbol = (
            if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
                type.StripTopLevelReferenceNullability()
            ) is {} bare &&
                !type.StripTopLevelReferenceNullability().TryGetNullabilityAnnotationBase(out _) {
                bare
            } else {
                type.StripTopLevelReferenceNullability()
            }
        )
        if current.IsValueTypeNullable {
            return false
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            let bareAnnotatedBase = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(annotatedBase)
            if bareAnnotatedBase is ConstructedMetadataTypeSymbol conAnnotated &&
                conAnnotated.TypeArguments.Length == 1 {
                let isTask = MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                    conAnnotated.Definition,
                    "System.Threading.Tasks.Task`1"
                )
                let isValTask = !isTask &&
                    MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                        conAnnotated.Definition,
                        "System.Threading.Tasks.ValueTask`1"
                    )
                if isTask || isValTask {
                    let arg = if current.TryGetAnnotatedTypeArgument(0, out var annotatedArg) {
                        annotatedArg
                    } else {
                        conAnnotated.TypeArguments[0]
                    }
                    awaited = if preservePlatformResult { arg } else { arg.StripTopLevelPlatform() }
                    isValueTask = isValTask
                    return true
                }
            }
            let annotatedOpen = if annotatedBase is ImportedTypeSymbol{OpenDefinition: {} baseOpen} {
                baseOpen
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var currentClr) &&
                currentClr.IsGenericType &&
                !currentClr.IsGenericTypeDefinition {
                currentClr.GetGenericTypeDefinition()
            } else {
                default(Type?)
            }
            if annotatedOpen != nil &&
                (annotatedOpen.IsSameAs(typeof(Task[_])) || annotatedOpen.IsSameAs(typeof(ValueTask[_]))) &&
                current.TryGetAnnotatedTypeArgument(0, out var annotatedArg) {
                awaited = if preservePlatformResult { annotatedArg } else { annotatedArg.StripTopLevelPlatform() }
                isValueTask = annotatedOpen.IsSameAs(typeof(ValueTask[_]))
                return true
            }
        }
        if current is MetadataTypeSymbol metadataType {
            if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(metadataType, "System.Threading.Tasks.Task") {
                awaited = TypeSymbol.Void
                isValueTask = false
                return true
            }
            if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                metadataType,
                "System.Threading.Tasks.ValueTask"
            ) {
                awaited = TypeSymbol.Void
                isValueTask = true
                return true
            }
            return false
        }
        if current is ConstructedMetadataTypeSymbol constructedMeta && constructedMeta.TypeArguments.Length == 1 {
            if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                constructedMeta.Definition,
                "System.Threading.Tasks.Task`1"
            ) {
                awaited = constructedMeta.TypeArguments[0]
                isValueTask = false
                return true
            }
            if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                constructedMeta.Definition,
                "System.Threading.Tasks.ValueTask`1"
            ) {
                awaited = constructedMeta.TypeArguments[0]
                isValueTask = true
                return true
            }
            return false
        }
        // #313 symbolic construction: a Task[T] / ValueTask[T] over an in-scope
        // generic type parameter is type-erased in its ClrType, so recover the
        // symbolic result argument from the open definition + type arguments.
        if current is ImportedTypeSymbol imported &&
            imported.OpenDefinition != nil &&
            !imported.TypeArguments.IsDefaultOrEmpty &&
            imported.TypeArguments.Length == 1 {
            let openDef = imported.OpenDefinition
            if openDef.IsSameAs(typeof(Task[_])) || openDef.IsSameAs(typeof(ValueTask[_])) {
                awaited = imported.TypeArguments[0]
                isValueTask = openDef.IsSameAs(typeof(ValueTask[_]))
                return true
            }
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return false
        }
        if clr.IsSameAs(typeof(Task)) || clr.IsSameAs(typeof(ValueTask)) {
            awaited = TypeSymbol.Void
            isValueTask = clr.IsSameAs(typeof(ValueTask))
            return true
        }
        if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            let definition = clr.GetGenericTypeDefinition()
            if definition.IsSameAs(typeof(Task[_])) || definition.IsSameAs(typeof(ValueTask[_])) {
                awaited = TypeSymbol.FromClrTypeWithoutNullability(
                    clr.GetGenericArguments()[0],
                    NullabilityFreeReason.TypeStructure
                )
                isValueTask = definition.IsSameAs(typeof(ValueTask[_]))
                return true
            }
        }
        return false
    }

    /// CLR-type companion to (cref:TryUnwrapTaskReturnType(TypeSymbol, out TypeSymbol)): unwraps the
    /// awaited result of a `Task` / `Task<T>` / `ValueTask`
    /// / `ValueTask<T>` CLR return type (the non-generic forms resolve
    /// to `typeof(void)`). Used for matching an async method against an
    /// imported CLR interface method whose contract carries the explicit
    /// `Task` return type. Returns `false` for any other shape.
    /// @param type The CLR return type to unwrap.
    /// @param awaited The unwrapped awaited CLR result type, when this returns `true`.
    /// @returns `true` when [`type`](paramref) is a Task / ValueTask shape.
    func TryUnwrapTaskClrType(type Type?, @NotNullWhen(true) out awaited Type?) bool -> TryUnwrapTaskClrType(
        type,
        out awaited,
        out _
    )

    /// CLR-type companion to (cref:TryUnwrapTaskReturnType(TypeSymbol, out TypeSymbol, out bool)):
    /// unwraps the awaited result of a `Task` / `Task<T>` / `ValueTask` / `ValueTask<T>` CLR return type
    /// and reports whether the wrapper was `ValueTask` / `ValueTask<T>`.
    /// @param type The CLR return type to unwrap.
    /// @param awaited The unwrapped awaited CLR result type, when this returns `true`.
    /// @param isValueTask `true` when the unwrapped wrapper was `ValueTask` / `ValueTask<T>`.
    /// @returns `true` when [`type`](paramref) is a Task / ValueTask shape.
    func TryUnwrapTaskClrType(type Type?, @NotNullWhen(true) out awaited Type?, out isValueTask bool) bool {
        awaited = nil
        isValueTask = false
        if type == nil {
            return false
        }
        if type.IsSameAs(typeof(Task)) || type.IsSameAs(typeof(ValueTask)) {
            awaited = typeof(Void)
            isValueTask = type.IsSameAs(typeof(ValueTask))
            return true
        }
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            let definition = type.GetGenericTypeDefinition()
            if definition.IsSameAs(typeof(Task[_])) || definition.IsSameAs(typeof(ValueTask[_])) {
                awaited = type.GetGenericArguments()[0]
                isValueTask = definition.IsSameAs(typeof(ValueTask[_]))
                return true
            }
        }
        return false
    }
}
