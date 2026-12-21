// <copyright file="MetadataPatternShapes.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Lowering.Async
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Text

/// Resolved handle-backed synchronous enumerable / enumerator pattern shape (ADR-0209 Q23).
internal class MetadataEnumerableShape {
    internal init(
        collectionType TypeSymbol,
        getEnumerator MetadataMethodInType,
        enumeratorType TypeSymbol,
        moveNext MetadataMethodInType,
        currentProperty MetadataPropertySymbol?,
        currentField MetadataFieldSymbol?,
        currentDeclaringType TypeSymbol,
        elementType TypeSymbol,
        disposeMethod MetadataMethodInType?,
        isInterfaceFallback bool
    ) {
        CollectionType = collectionType
        GetEnumerator = getEnumerator
        EnumeratorType = enumeratorType
        MoveNext = moveNext
        CurrentProperty = currentProperty
        CurrentField = currentField
        CurrentDeclaringType = currentDeclaringType
        ElementType = elementType
        DisposeMethod = disposeMethod
        IsInterfaceFallback = isInterfaceFallback
    }

    internal prop CollectionType TypeSymbol
    internal prop GetEnumerator MetadataMethodInType
    internal prop EnumeratorType TypeSymbol
    internal prop MoveNext MetadataMethodInType
    internal prop CurrentProperty MetadataPropertySymbol?
    internal prop CurrentField MetadataFieldSymbol?
    internal prop CurrentDeclaringType TypeSymbol
    internal prop ElementType TypeSymbol
    internal prop DisposeMethod MetadataMethodInType?
    internal prop IsInterfaceFallback bool
}

/// Resolved handle-backed asynchronous enumerable / enumerator pattern shape (ADR-0209 Q23).
internal class MetadataAsyncEnumerableShape {
    internal init(
        streamType TypeSymbol,
        asyncEnumerableInterface TypeSymbol?,
        getAsyncEnumerator MetadataMethodInType,
        enumeratorType TypeSymbol,
        moveNextAsync MetadataMethodInType,
        currentProperty MetadataPropertySymbol?,
        currentField MetadataFieldSymbol?,
        currentDeclaringType TypeSymbol,
        elementType TypeSymbol,
        disposeAsyncMethod MetadataMethodInType?
    ) {
        StreamType = streamType
        AsyncEnumerableInterface = asyncEnumerableInterface
        GetAsyncEnumerator = getAsyncEnumerator
        EnumeratorType = enumeratorType
        MoveNextAsync = moveNextAsync
        CurrentProperty = currentProperty
        CurrentField = currentField
        CurrentDeclaringType = currentDeclaringType
        ElementType = elementType
        DisposeAsyncMethod = disposeAsyncMethod
    }

    internal prop StreamType TypeSymbol
    internal prop AsyncEnumerableInterface TypeSymbol?
    internal prop GetAsyncEnumerator MetadataMethodInType
    internal prop EnumeratorType TypeSymbol
    internal prop MoveNextAsync MetadataMethodInType
    internal prop CurrentProperty MetadataPropertySymbol?
    internal prop CurrentField MetadataFieldSymbol?
    internal prop CurrentDeclaringType TypeSymbol
    internal prop ElementType TypeSymbol
    internal prop DisposeAsyncMethod MetadataMethodInType?
}

/// Resolved handle-backed awaitable / awaiter pattern shape (ADR-0209 Q23).
internal class MetadataAwaitableShape {
    internal init(
        awaitableType TypeSymbol,
        awaiterType TypeSymbol,
        resultType TypeSymbol,
        getAwaiter MetadataMethodInType,
        isCompletedProperty MetadataPropertySymbol,
        isCompletedDeclaringType TypeSymbol,
        getResult MetadataMethodInType,
        implementsCriticalNotifyCompletion bool
    ) {
        AwaitableType = awaitableType
        AwaiterType = awaiterType
        ResultType = resultType
        GetAwaiter = getAwaiter
        IsCompletedProperty = isCompletedProperty
        IsCompletedDeclaringType = isCompletedDeclaringType
        GetResult = getResult
        ImplementsCriticalNotifyCompletion = implementsCriticalNotifyCompletion
    }

    internal prop AwaitableType TypeSymbol
    internal prop AwaiterType TypeSymbol
    internal prop ResultType TypeSymbol
    internal prop GetAwaiter MetadataMethodInType
    internal prop IsCompletedProperty MetadataPropertySymbol
    internal prop IsCompletedDeclaringType TypeSymbol
    internal prop GetResult MetadataMethodInType
    internal prop ImplementsCriticalNotifyCompletion bool
}

/// Resolved handle-backed async method builder shape (ADR-0209 Q23).
internal class MetadataAsyncMethodBuilderShape {
    internal init(
        kind AsyncMethodBuilderKind,
        builderType TypeSymbol,
        resultType TypeSymbol,
        createMethod MetadataMethodInType?,
        taskProperty MetadataPropertySymbol?,
        startMethod MetadataMethodInType?,
        setStateMachineMethod MetadataMethodInType?,
        setResultMethod MetadataMethodInType?,
        setExceptionMethod MetadataMethodInType?,
        awaitOnCompletedMethod MetadataMethodInType?,
        awaitUnsafeOnCompletedMethod MetadataMethodInType?
    ) {
        Kind = kind
        BuilderType = builderType
        ResultType = resultType
        CreateMethod = createMethod
        TaskProperty = taskProperty
        StartMethod = startMethod
        SetStateMachineMethod = setStateMachineMethod
        SetResultMethod = setResultMethod
        SetExceptionMethod = setExceptionMethod
        AwaitOnCompletedMethod = awaitOnCompletedMethod
        AwaitUnsafeOnCompletedMethod = awaitUnsafeOnCompletedMethod
    }

    internal prop Kind AsyncMethodBuilderKind
    internal prop BuilderType TypeSymbol
    internal prop ResultType TypeSymbol
    internal prop CreateMethod MetadataMethodInType?
    internal prop TaskProperty MetadataPropertySymbol?
    internal prop StartMethod MetadataMethodInType?
    internal prop SetStateMachineMethod MetadataMethodInType?
    internal prop SetResultMethod MetadataMethodInType?
    internal prop SetExceptionMethod MetadataMethodInType?
    internal prop AwaitOnCompletedMethod MetadataMethodInType?
    internal prop AwaitUnsafeOnCompletedMethod MetadataMethodInType?

    /// Gets whether all required builder members for (cref:Kind) were resolved.
    internal prop IsValid bool {
        get {
            if CreateMethod == nil || AwaitOnCompletedMethod == nil || AwaitUnsafeOnCompletedMethod == nil {
                return false
            }
            if Kind == AsyncMethodBuilderKind.AsyncIterator {
                return StartMethod != nil
            }
            if StartMethod == nil ||
                SetStateMachineMethod == nil ||
                SetResultMethod == nil ||
                SetExceptionMethod == nil {
                return false
            }
            if Kind != AsyncMethodBuilderKind.Void && TaskProperty == nil {
                return false
            }
            return true
        }
    }
}

/// Resolved handle-backed interpolated string handler shape (ADR-0209 Q23).
internal class MetadataInterpolatedStringHandlerShape {
    internal init(
        handlerType TypeSymbol,
        constructors ImmutableArray[MetadataMethodInType],
        appendLiteralMethods ImmutableArray[MetadataMethodInType],
        appendFormattedMethods ImmutableArray[MetadataMethodInType]
    ) {
        HandlerType = handlerType
        Constructors = constructors
        AppendLiteralMethods = appendLiteralMethods
        AppendFormattedMethods = appendFormattedMethods
    }

    internal prop HandlerType TypeSymbol
    internal prop Constructors ImmutableArray[MetadataMethodInType]
    internal prop AppendLiteralMethods ImmutableArray[MetadataMethodInType]
    internal prop AppendFormattedMethods ImmutableArray[MetadataMethodInType]

    /// Gets whether the handler exposes at least one valid `(int, int, ...)` constructor and an `AppendLiteral` method.
    internal prop IsValid bool -> !Constructors.IsEmpty && !AppendLiteralMethods.IsEmpty
}

/// Resolved handle-backed disposable or async-disposable pattern shape (ADR-0209 Q23).
internal class MetadataDisposableShape {
    internal init(resourceType TypeSymbol, disposeMethod MetadataMethodInType, isAsync bool, isPatternBased bool) {
        ResourceType = resourceType
        DisposeMethod = disposeMethod
        IsAsync = isAsync
        IsPatternBased = isPatternBased
    }

    internal prop ResourceType TypeSymbol
    internal prop DisposeMethod MetadataMethodInType
    internal prop IsAsync bool
    internal prop IsPatternBased bool
}

/// Handle-backed Q23 pattern-shape resolver for enumerable, async-enumerable, awaitable, async-method-builder,
/// interpolated-string-handler, disposable/async-disposable, and deconstruct patterns (ADR-0209 §7 Q23).
/// @remarks Operates purely on handle-backed symbols and (cref:MetadataTypeSubstitution) with zero reflection,
/// zero `MakeGenericType`, and zero host `Type.GetType` lookups.
internal shared class MetadataPatternShapes {
    private const IEnumerableFullName string = "System.Collections.IEnumerable"
    private const GenericIEnumerableFullName string = "System.Collections.Generic.IEnumerable`1"
    private const IAsyncEnumerableFullName string = "System.Collections.Generic.IAsyncEnumerable`1"
    private const IAsyncEnumeratorFullName string = "System.Collections.Generic.IAsyncEnumerator`1"
    private const IDisposableFullName string = "System.IDisposable"
    private const IAsyncDisposableFullName string = "System.IAsyncDisposable"
    private const INotifyCompletionFullName string = "System.Runtime.CompilerServices.INotifyCompletion"
    private const ICriticalNotifyCompletionFullName string =
    "System.Runtime.CompilerServices.ICriticalNotifyCompletion"
    private const IAsyncStateMachineFullName string = "System.Runtime.CompilerServices.IAsyncStateMachine"
    private const ExceptionFullName string = "System.Exception"
    private const TaskFullName string = "System.Threading.Tasks.Task"
    private const GenericTaskFullName string = "System.Threading.Tasks.Task`1"
    private const ValueTaskFullName string = "System.Threading.Tasks.ValueTask"
    private const GenericValueTaskFullName string = "System.Threading.Tasks.ValueTask`1"
    private const AsyncVoidBuilderFullName string = "System.Runtime.CompilerServices.AsyncVoidMethodBuilder"
    private const AsyncTaskBuilderFullName string = "System.Runtime.CompilerServices.AsyncTaskMethodBuilder"
    private const GenericAsyncTaskBuilderFullName string = "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1"
    private const AsyncIteratorBuilderFullName string = "System.Runtime.CompilerServices.AsyncIteratorMethodBuilder"
    private const AsyncMethodBuilderAttrName string = "AsyncMethodBuilderAttribute"
    private const HandlerAttrName string = "InterpolatedStringHandlerAttribute"
    private const HandlerArgumentAttrName string = "InterpolatedStringHandlerArgumentAttribute"

    // -------------------------------------------------------------------------
    // Enumerable / Enumerator (sync `for` range)
    // -------------------------------------------------------------------------

    /// Resolves the public, non-generic, parameterless `GetEnumerator` method on [`collectionType`](paramref)
    /// matching `MemberLookup.ResolveGetEnumerator` (ADR-0209 Q23).
    internal func ResolveGetEnumerator(
        set ReferenceImageSet,
        collectionType TypeSymbol,
        out isAmbiguous bool,
        out isInterfaceFallback bool,
        context CompilationImportContext? = nil
    ) MetadataMethodInType? {
        isAmbiguous = false
        isInterfaceFallback = false
        let normType = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, collectionType, context)
        )
        if normType is MissingTypeSymbol {
            return nil
        }

        // 1. Walk self and base-class chain (advancing through GetSubstitutedBaseType even for array/composite shapes without a TypeDef).
        for level in EnumerateLookupHierarchy(set, normType, includeInterfacesForInterfaceReceiver: false, context) {
            let candidates = CollectDeclaredParameterlessPublicInstanceMethods(level.Definition, "GetEnumerator")
            if candidates.Count > 1 {
                isAmbiguous = true
                return nil
            }
            if candidates.Count == 1 {
                return MetadataMethodInType(level.Owner, candidates[0])
            }
        }

        // 2. Fallback to implemented interfaces: IEnumerable<T> > IEnumerable > first other interface.
        var genericEnumerable MetadataMethodInType? = nil
        var nonGenericEnumerable MetadataMethodInType? = nil
        var fallback MetadataMethodInType? = nil
        for iface in MetadataAssignability.GetAllInterfaces(set, normType, context) {
            if !TryUnwrapDefinitionAndArgs(set, iface, out var ifaceDef, out _, context) || ifaceDef == nil {
                continue
            }
            let candidates = CollectDeclaredParameterlessPublicInstanceMethods(ifaceDef, "GetEnumerator")
            if candidates.Count > 1 {
                isAmbiguous = true
                return nil
            }
            if candidates.Count == 0 {
                continue
            }
            let entry = MetadataMethodInType(iface, candidates[0])
            if string.Equals(ifaceDef.FullName, GenericIEnumerableFullName, StringComparison.Ordinal) {
                genericEnumerable ??= entry
            } else if string.Equals(ifaceDef.FullName, IEnumerableFullName, StringComparison.Ordinal) {
                nonGenericEnumerable ??= entry
            } else {
                fallback ??= entry
            }
        }
        let chosen = genericEnumerable ?? nonGenericEnumerable ?? fallback
        if chosen != nil {
            isInterfaceFallback = true
        }
        return chosen
    }

    /// Resolves the complete synchronous enumerable shape (`GetEnumerator`, `MoveNext`, `Current`, optional `Dispose`)
    /// on [`collectionType`](paramref) (ADR-0209 Q23).
    internal func TryResolveEnumerableShape(
        set ReferenceImageSet,
        collectionType TypeSymbol,
        out shape MetadataEnumerableShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        let getEnumerator = ResolveGetEnumerator(
            set,
            collectionType,
            out var isAmbiguous,
            out var isInterfaceFallback,
            context
        )
        if isAmbiguous || getEnumerator == nil {
            return false
        }
        let getEnumSig = getEnumerator.GetSubstitutedSignature(set, context: context)
        let enumeratorType = MetadataModifiers.Strip(getEnumSig.ReturnType)
        if enumeratorType is MissingTypeSymbol || MetadataTypeSubstitution.TryGetSpecialType(
            set,
            enumeratorType
        ) == SpecialType.Void {
            return false
        }
        let moveNext = FindPublicInstanceMethodIncludingInterfaces(set, enumeratorType, "MoveNext", 0, context)
        if moveNext == nil {
            return false
        }
        let moveNextSig = moveNext.GetSubstitutedSignature(set, context: context)
        if MetadataTypeSubstitution.TryGetSpecialType(set, MetadataModifiers.Strip(moveNextSig.ReturnType)) !=
        SpecialType.Boolean {
            return false
        }
        if !TryResolveCurrentMember(
            set,
            enumeratorType,
            out var currentProp,
            out var currentField,
            out var currentDeclaringType,
            out var elementType,
            context
        ) ||
            currentDeclaringType == nil ||
            elementType == nil {
            return false
        }
        let dispose = ResolveSyncEnumeratorDispose(set, enumeratorType, context)
        shape = MetadataEnumerableShape(
            collectionType,
            getEnumerator,
            enumeratorType,
            moveNext,
            currentProp,
            currentField,
            currentDeclaringType,
            DereferenceByRef(elementType),
            dispose,
            isInterfaceFallback
        )
        return true
    }

    // -------------------------------------------------------------------------
    // Async Enumerable / Async Enumerator (`await for` range)
    // -------------------------------------------------------------------------

    /// Resolves the asynchronous enumerable shape (`GetAsyncEnumerator`, `MoveNextAsync`, `Current`, optional
    /// `DisposeAsync`) on [`streamType`](paramref) (ADR-0209 Q23).
    internal func TryResolveAsyncEnumerableShape(
        set ReferenceImageSet,
        streamType TypeSymbol,
        out shape MetadataAsyncEnumerableShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        let normStream = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, streamType, context)
        )
        if normStream is MissingTypeSymbol {
            return false
        }

        // 1. Interface fast path: IAsyncEnumerable<T>.
        let asyncIface = FindMatchingInterface(set, normStream, IAsyncEnumerableFullName, context)
        var getAsyncEnumerator MetadataMethodInType? = nil
        var moveNextAsync MetadataMethodInType? = nil
        var currentProp MetadataPropertySymbol? = nil
        var currentField MetadataFieldSymbol? = nil
        var currentDeclaring TypeSymbol? = nil
        var elementType TypeSymbol? = nil

        if asyncIface != nil {
            if !TryUnwrapDefinitionAndArgs(set, asyncIface, out var ifaceDef, out _, context) || ifaceDef == nil {
                return false
            }
            for method in ifaceDef.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) == 0 &&
                    (flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                    string.Equals(method.Name, "GetAsyncEnumerator", StringComparison.Ordinal) {
                    getAsyncEnumerator = MetadataMethodInType(asyncIface, method)
                    break
                }
            }
            if getAsyncEnumerator == nil {
                return false
            }
            let enumeratorType = MetadataModifiers.Strip(
                getAsyncEnumerator.GetSubstitutedSignature(set, context: context).ReturnType
            )
            moveNextAsync = FindPublicInstanceMethodIncludingInterfaces(
                set,
                enumeratorType,
                "MoveNextAsync",
                0,
                context
            )
            if moveNextAsync == nil ||
                !TryResolveCurrentMember(
                    set,
                    enumeratorType,
                    out currentProp,
                    out currentField,
                    out currentDeclaring,
                    out elementType,
                    context
                ) {
                return false
            }
        } else {
            // 2. Duck-typed pattern fallback: prefer 0-arg GetAsyncEnumerator(), else 1-arg GetAsyncEnumerator(...).
            getAsyncEnumerator = FindPatternGetAsyncEnumerator(set, normStream, context)
            if getAsyncEnumerator == nil {
                return false
            }
            let enumeratorType = MetadataModifiers.Strip(
                getAsyncEnumerator.GetSubstitutedSignature(set, context: context).ReturnType
            )
            if enumeratorType is MissingTypeSymbol || MetadataTypeSubstitution.TryGetSpecialType(
                set,
                enumeratorType
            ) == SpecialType.Void {
                return false
            }
            moveNextAsync = FindPublicInstanceMethodIncludingInterfaces(
                set,
                enumeratorType,
                "MoveNextAsync",
                0,
                context
            )
            if moveNextAsync == nil {
                return false
            }
            // Verify MoveNextAsync returns an awaitable whose result type is bool.
            let moveNextReturn = MetadataModifiers.Strip(
                moveNextAsync.GetSubstitutedSignature(set, context: context).ReturnType
            )
            if !TryResolveAwaitableShape(set, moveNextReturn, out var moveNextAwaitable, context) ||
                moveNextAwaitable == nil ||
                MetadataTypeSubstitution.TryGetSpecialType(
                    set,
                    MetadataModifiers.Strip(moveNextAwaitable.ResultType)
                ) != SpecialType.Boolean {
                return false
            }
            if !TryResolveCurrentMember(
                set,
                enumeratorType,
                out currentProp,
                out currentField,
                out currentDeclaring,
                out elementType,
                context
            ) {
                return false
            }
        }

        if getAsyncEnumerator == nil || moveNextAsync == nil || currentDeclaring == nil || elementType == nil {
            return false
        }
        let resolvedEnumerator = MetadataModifiers.Strip(
            getAsyncEnumerator.GetSubstitutedSignature(set, context: context).ReturnType
        )
        var disposeAsync MetadataMethodInType? = nil
        if FindMatchingInterface(set, resolvedEnumerator, IAsyncDisposableFullName, context) is {} asyncDispIface {
            disposeAsync = FindPublicInstanceMethodOnTypeOnly(set, asyncDispIface, "DisposeAsync", 0, context)
        }
        if disposeAsync == nil {
            disposeAsync = FindPublicInstanceMethodInHierarchy(set, resolvedEnumerator, "DisposeAsync", 0, context)
        }
        shape = MetadataAsyncEnumerableShape(
            streamType,
            asyncIface,
            getAsyncEnumerator,
            resolvedEnumerator,
            moveNextAsync,
            currentProp,
            currentField,
            currentDeclaring,
            DereferenceByRef(elementType),
            disposeAsync
        )
        return true
    }

    // -------------------------------------------------------------------------
    // Awaitable / Awaiter
    // -------------------------------------------------------------------------

    /// Resolves the awaitable / awaiter pattern shape (`GetAwaiter`, `IsCompleted`, `INotifyCompletion`, `GetResult`)
    /// on [`awaitableType`](paramref) matching `AwaitableShape.Resolve` (ADR-0209 Q23).
    internal func TryResolveAwaitableShape(
        set ReferenceImageSet,
        awaitableType TypeSymbol,
        out shape MetadataAwaitableShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        let normAwaitable = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, awaitableType, context)
        )
        if normAwaitable is MissingTypeSymbol {
            return false
        }
        let getAwaiter = FindPublicInstanceMethodIncludingInterfaces(set, normAwaitable, "GetAwaiter", 0, context)
        if getAwaiter == nil {
            return false
        }
        let awaiterType = MetadataModifiers.Strip(getAwaiter.GetSubstitutedSignature(set, context: context).ReturnType)
        if awaiterType is MissingTypeSymbol || MetadataTypeSubstitution.TryGetSpecialType(
            set,
            awaiterType
        ) == SpecialType.Void {
            return false
        }
        if !TryFindPublicInstancePropertyIncludingInterfaces(
            set,
            awaiterType,
            "IsCompleted",
            out var isCompletedProp,
            out var isCompletedOwner,
            out var isCompletedType,
            context
        ) ||
            isCompletedProp == nil ||
            isCompletedOwner == nil ||
            isCompletedType == nil {
            return false
        }
        if isCompletedProp.Getter.IsNil || MetadataTypeSubstitution.TryGetSpecialType(
            set,
            MetadataModifiers.Strip(isCompletedType)
        ) !=
        SpecialType.Boolean {
            return false
        }
        let getResult = FindPublicInstanceMethodIncludingInterfaces(set, awaiterType, "GetResult", 0, context)
        if getResult == nil {
            return false
        }
        let implementsNotify = ImplementsOrIsNamedInterface(set, awaiterType, INotifyCompletionFullName, context)
        if !implementsNotify {
            return false
        }
        let implementsCritical = ImplementsOrIsNamedInterface(
            set,
            awaiterType,
            ICriticalNotifyCompletionFullName,
            context
        )
        let resultType = MetadataModifiers.Strip(getResult.GetSubstitutedSignature(set, context: context).ReturnType)
        shape = MetadataAwaitableShape(
            awaitableType,
            awaiterType,
            resultType,
            getAwaiter,
            isCompletedProp,
            isCompletedOwner,
            getResult,
            implementsCritical
        )
        return true
    }

    // -------------------------------------------------------------------------
    // Async Method Builder
    // -------------------------------------------------------------------------

    /// Reads `[System.Runtime.CompilerServices.AsyncMethodBuilderAttribute(typeof(T))]` directly from a custom
    /// attribute blob without reflection, supporting both open definitions and closed generic builders and failing
    /// closed on malformed blobs (ADR-0209 Q16, Q23).
    internal func TryReadAsyncMethodBuilderAttribute(
        set ReferenceImageSet,
        module MetadataModule,
        entity EntityHandle,
        out builderType TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        builderType = nil
        if entity.IsNil {
            return false
        }
        let reader = module.Reader
        if !TryFindResolvedAttribute(
            set,
            module,
            entity,
            MetadataAttributes.CompilerServicesNamespace,
            AsyncMethodBuilderAttrName,
            out var attribute
        ) {
            return false
        }
        if MetadataAttributes.MethodSignatureParameterCount(
            reader,
            MetadataAttributes.ConstructorSignature(reader, attribute.Constructor)
        ) != 1 {
            throw BadImageFormatException("AsyncMethodBuilderAttribute has an unsupported constructor signature.")
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 3 || blob.ReadUInt16() != 1 {
            throw BadImageFormatException("AsyncMethodBuilderAttribute has a malformed or truncated payload.")
        }
        let serializedTypeName = blob.ReadSerializedString()
        ValidateEmptyNamedArgumentsAndEndOfBlob(blob, "AsyncMethodBuilderAttribute")
        if string.IsNullOrEmpty(serializedTypeName) {
            return false
        }
        builderType = ResolveSerializedTypeName(set, module, serializedTypeName, context)
        return builderType != nil
    }

    /// Resolves the async method builder shape for [`kickoffReturnType`](paramref) matching
    /// `AsyncMethodBuilderInfo.Resolve` without reflection (ADR-0209 Q23).
    internal func TryResolveAsyncMethodBuilderShape(
        set ReferenceImageSet,
        kickoffReturnType TypeSymbol,
        out shape MetadataAsyncMethodBuilderShape?,
        methodAttributeBuilderType TypeSymbol? = nil,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        let normReturn = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, kickoffReturnType, context)
        )
        if normReturn is MissingTypeSymbol {
            return false
        }
        let choice = ChooseAsyncMethodBuilder(set, normReturn, methodAttributeBuilderType, context)
        if choice.BuilderType is not{} builderType {
            return false
        }
        shape = BindAsyncMethodBuilderMembers(set, choice.Kind, builderType, choice.ResultType, context)
        return true
    }

    // -------------------------------------------------------------------------
    // Interpolated String Handler
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) carries `[System.Runtime.CompilerServices.InterpolatedStringHandlerAttribute]`
    /// (ADR-0209 Q16, Q23).
    internal func IsInterpolatedStringHandlerType(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) bool {
        var current = MetadataModifiers.Strip(type)
        if current is ByRefTypeSymbol byRef {
            current = MetadataModifiers.Strip(byRef.PointeeType)
        }
        if !TryUnwrapDefinitionAndArgs(set, current, out var defSym, out _, context) || defSym == nil {
            return false
        }
        return TryFindResolvedAttribute(
            set,
            defSym.Module,
            defSym.Handle,
            MetadataAttributes.CompilerServicesNamespace,
            HandlerAttrName,
            out _
        )
    }

    /// Reads forwarded parameter names from `[InterpolatedStringHandlerArgumentAttribute]` on [`parameterHandle`](paramref)
    /// directly from its custom attribute blob (ADR-0209 Q16, Q23).
    /// @remarks Supports both `.ctor(string)` and `.ctor(params string[])`; fails closed on malformed blobs.
    internal func ReadInterpolatedStringHandlerArguments(
        module MetadataModule,
        parameterHandle ParameterHandle
    ) ImmutableArray[string?] {
        if parameterHandle.IsNil {
            return ImmutableArray[string?].Empty
        }
        let reader = module.Reader
        if !TryFindResolvedAttribute(
            module.Set,
            module,
            parameterHandle,
            MetadataAttributes.CompilerServicesNamespace,
            HandlerArgumentAttrName,
            out var attribute
        ) {
            return ImmutableArray[string?].Empty
        }
        let ctorSig = MetadataAttributes.ConstructorSignature(reader, attribute.Constructor)
        if MetadataAttributes.MethodSignatureParameterCount(reader, ctorSig) != 1 {
            throw BadImageFormatException(
                "InterpolatedStringHandlerArgumentAttribute has an unsupported constructor signature."
            )
        }
        let isStringArray = IsSingleStringArrayParameterSignature(reader, ctorSig)
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 3 || blob.ReadUInt16() != 1 {
            throw BadImageFormatException(
                "InterpolatedStringHandlerArgumentAttribute has a malformed or truncated payload."
            )
        }
        if !isStringArray {
            let single = blob.ReadSerializedString()
            ValidateEmptyNamedArgumentsAndEndOfBlob(blob, "InterpolatedStringHandlerArgumentAttribute")
            // Match InterpolatedStringHandlerInfo.ReadForwardedNames: a null single-string payload yields empty,
            // while the string[] overload retains null elements.
            return if single == nil {
                ImmutableArray[string?].Empty
            } else {
                ImmutableArray.Create[string?](single)
            }
        }
        if blob.RemainingBytes < 4 {
            throw BadImageFormatException("InterpolatedStringHandlerArgumentAttribute array length is truncated.")
        }
        let count = blob.ReadInt32()
        if count == -1 {
            ValidateEmptyNamedArgumentsAndEndOfBlob(blob, "InterpolatedStringHandlerArgumentAttribute")
            return ImmutableArray[string?].Empty
        }
        // Each serialized string requires at least 1 byte plus the 2-byte named-argument count trailer.
        if count < -1 || count > blob.RemainingBytes {
            throw BadImageFormatException("InterpolatedStringHandlerArgumentAttribute array length is invalid.")
        }
        let builder = ImmutableArray.CreateBuilder[string?](count)
        for var i = 0; i < count; i++ {
            if blob.RemainingBytes < 1 {
                throw BadImageFormatException("InterpolatedStringHandlerArgumentAttribute array element is truncated.")
            }
            builder.Add(blob.ReadSerializedString())
        }
        ValidateEmptyNamedArgumentsAndEndOfBlob(blob, "InterpolatedStringHandlerArgumentAttribute")
        return builder.MoveToImmutable()
    }

    /// Resolves the interpolated string handler shape (`[InterpolatedStringHandler]`, `(int, int, ...)` constructors,
    /// `AppendLiteral`, and `AppendFormatted` methods) on [`handlerType`](paramref) (ADR-0209 Q23).
    internal func TryResolveInterpolatedStringHandlerShape(
        set ReferenceImageSet,
        handlerType TypeSymbol,
        out shape MetadataInterpolatedStringHandlerShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        var peeled = MetadataModifiers.Strip(handlerType)
        if peeled is ByRefTypeSymbol byRef {
            peeled = MetadataModifiers.Strip(byRef.PointeeType)
        }
        if !IsInterpolatedStringHandlerType(set, peeled, context) {
            return false
        }
        if !TryUnwrapDefinitionAndArgs(set, peeled, out var defSym, out var typeArgs, context) || defSym == nil {
            return false
        }

        let ctors = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let appendLiterals = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let appendFormatteds = ImmutableArray.CreateBuilder[MetadataMethodInType]()

        // Constructors are declared-only on the handler type.
        for method in defSym.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) != 0 ||
                (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                !string.Equals(method.Name, ".ctor", StringComparison.Ordinal) {
                continue
            }
            let sig = MetadataTypeSubstitution.SubstituteMethodSignature(set, method, typeArgs, context: context)
            if sig.Parameters.Length >= 2 && MetadataTypeSubstitution.TryGetSpecialType(
                set,
                MetadataModifiers.Strip(sig.Parameters[0].Type)
            ) ==
            SpecialType.Int32 && MetadataTypeSubstitution.TryGetSpecialType(
                set,
                MetadataModifiers.Strip(sig.Parameters[1].Type)
            ) ==
            SpecialType.Int32 {
                ctors.Add(MetadataMethodInType(peeled, method))
            }
        }

        // AppendLiteral / AppendFormatted may be inherited from a base class in class-based handlers.
        // Suppress overridden virtual slots and shadowed base signatures while retaining distinct inherited overloads.
        let seenLiteralSlots = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance)
        let seenLiteralSigs = List[(Arity int32, Params ImmutableArray[TypeSymbol])]()
        let seenFormattedSlots = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance)
        let seenFormattedSigs = List[(Arity int32, Params ImmutableArray[TypeSymbol])]()

        for level in EnumerateLookupHierarchy(set, peeled, includeInterfacesForInterfaceReceiver: false, context) {
            let levelLiteralSigs = List[(Arity int32, Params ImmutableArray[TypeSymbol])]()
            let levelFormattedSigs = List[(Arity int32, Params ImmutableArray[TypeSymbol])]()
            for method in level.Definition.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                    continue
                }
                if string.Equals(method.Name, "AppendLiteral", StringComparison.Ordinal) {
                    if method.GenericParameters.Parameters.Length == 0 {
                        let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                            set,
                            method,
                            level.TypeArguments,
                            context: context
                        )
                        let retSpecial = MetadataTypeSubstitution.TryGetSpecialType(
                            set,
                            MetadataModifiers.Strip(sig.ReturnType)
                        )
                        if sig.Parameters.Length == 1 && MetadataTypeSubstitution.TryGetSpecialType(
                            set,
                            MetadataModifiers.Strip(sig.Parameters[0].Type)
                        ) == SpecialType.String &&
                            (retSpecial == SpecialType.Void || retSpecial == SpecialType.Boolean) {
                            if (flags & MethodAttributes.Virtual) != 0 && !seenLiteralSlots.Add(
                                MetadataOverrideSlots.GetVirtualBaseSlot(set, method, context)
                            ) {
                                continue
                            }
                            let paramTypes = ImmutableArray.Create(sig.Parameters[0].Type)
                            if IsGenericMethodSignatureShadowed(set, seenLiteralSigs, 0, paramTypes, context) {
                                continue
                            }
                            appendLiterals.Add(MetadataMethodInType(level.Owner, method))
                            levelLiteralSigs.Add((0, paramTypes))
                        }
                    }
                } else if string.Equals(method.Name, "AppendFormatted", StringComparison.Ordinal) {
                    let arity = method.GenericParameters.Parameters.Length
                    // Keep the original set-owned method type parameters; SameSlotSignatureType compares method parameters by ordinal.
                    let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                        set,
                        method,
                        level.TypeArguments,
                        context: context
                    )
                    let retSpecial = MetadataTypeSubstitution.TryGetSpecialType(
                        set,
                        MetadataModifiers.Strip(sig.ReturnType)
                    )
                    if sig.Parameters.Length >= 1 &&
                        sig.Parameters.Length <= 3 &&
                        (retSpecial == SpecialType.Void || retSpecial == SpecialType.Boolean) {
                        if (flags & MethodAttributes.Virtual) != 0 && !seenFormattedSlots.Add(
                            MetadataOverrideSlots.GetVirtualBaseSlot(set, method, context)
                        ) {
                            continue
                        }
                        let paramBuilder = ImmutableArray.CreateBuilder[TypeSymbol](sig.Parameters.Length)
                        for p in sig.Parameters {
                            paramBuilder.Add(p.Type)
                        }
                        let paramTypes = paramBuilder.MoveToImmutable()
                        if IsGenericMethodSignatureShadowed(set, seenFormattedSigs, arity, paramTypes, context) {
                            continue
                        }
                        appendFormatteds.Add(MetadataMethodInType(level.Owner, method))
                        levelFormattedSigs.Add((arity, paramTypes))
                    }
                }
            }
            for added in levelLiteralSigs {
                seenLiteralSigs.Add(added)
            }
            for added in levelFormattedSigs {
                seenFormattedSigs.Add(added)
            }
        }

        shape = MetadataInterpolatedStringHandlerShape(
            peeled,
            ctors.ToImmutable(),
            appendLiterals.ToImmutable(),
            appendFormatteds.ToImmutable()
        )
        return true
    }

    // -------------------------------------------------------------------------
    // Disposable / AsyncDisposable / Ref-struct Pattern Dispose
    // -------------------------------------------------------------------------

    /// Resolves the synchronous disposable shape (`IDisposable.Dispose()` or pattern `Dispose()` for ref structs)
    /// on [`type`](paramref) (ADR-0209 Q23).
    internal func TryResolveDisposableShape(
        set ReferenceImageSet,
        type TypeSymbol,
        out shape MetadataDisposableShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        var normType = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        if MetadataAssignability.TryGetValueNullableUnderlying(set, normType, out var underlying) && underlying != nil {
            normType = underlying
        }
        if normType is MissingTypeSymbol {
            return false
        }
        // Interface path: IDisposable.
        if FindMatchingInterface(set, normType, IDisposableFullName, context) is {} dispIface {
            let disposeMethod = FindPublicInstanceMethodOnTypeOnly(set, dispIface, "Dispose", 0, context)
            if disposeMethod != nil && MetadataTypeSubstitution.TryGetSpecialType(
                set,
                MetadataModifiers.Strip(disposeMethod.GetSubstitutedSignature(set, context: context).ReturnType)
            ) == SpecialType.Void {
                shape = MetadataDisposableShape(normType, disposeMethod, isAsync: false, isPatternBased: false)
                return true
            }
        }
        // Pattern-based fallback (ref struct / duck-typed Dispose() returning void).
        let patternDispose = FindPublicInstanceMethodIncludingInterfaces(set, normType, "Dispose", 0, context)
        if patternDispose != nil && MetadataTypeSubstitution.TryGetSpecialType(
            set,
            MetadataModifiers.Strip(patternDispose.GetSubstitutedSignature(set, context: context).ReturnType)
        ) == SpecialType.Void {
            shape = MetadataDisposableShape(normType, patternDispose, isAsync: false, isPatternBased: true)
            return true
        }
        return false
    }

    /// Resolves the asynchronous disposable shape (`IAsyncDisposable.DisposeAsync()` or pattern `DisposeAsync()`
    /// returning `ValueTask`) on [`type`](paramref) (ADR-0209 Q23).
    internal func TryResolveAsyncDisposableShape(
        set ReferenceImageSet,
        type TypeSymbol,
        out shape MetadataDisposableShape?,
        context CompilationImportContext? = nil
    ) bool {
        shape = nil
        var normType = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        if MetadataAssignability.TryGetValueNullableUnderlying(set, normType, out var underlying) && underlying != nil {
            normType = underlying
        }
        if normType is MissingTypeSymbol {
            return false
        }
        // Interface path: IAsyncDisposable.
        if FindMatchingInterface(set, normType, IAsyncDisposableFullName, context) is {} asyncDispIface {
            let disposeAsync = FindPublicInstanceMethodOnTypeOnly(set, asyncDispIface, "DisposeAsync", 0, context)
            if disposeAsync != nil &&
                IsNamedNonGenericType(
                    set,
                    MetadataModifiers.Strip(disposeAsync.GetSubstitutedSignature(set, context: context).ReturnType),
                    ValueTaskFullName,
                    context
                ) {
                shape = MetadataDisposableShape(normType, disposeAsync, isAsync: true, isPatternBased: false)
                return true
            }
        }
        // Pattern-based fallback (ref struct / duck-typed DisposeAsync() returning ValueTask).
        let patternDisposeAsync = FindPublicInstanceMethodIncludingInterfaces(set, normType, "DisposeAsync", 0, context)
        if patternDisposeAsync != nil &&
            IsNamedNonGenericType(
                set,
                MetadataModifiers.Strip(patternDisposeAsync.GetSubstitutedSignature(set, context: context).ReturnType),
                ValueTaskFullName,
                context
            ) {
            shape = MetadataDisposableShape(normType, patternDisposeAsync, isAsync: true, isPatternBased: true)
            return true
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Deconstruct pattern
    // -------------------------------------------------------------------------

    /// Resolves public instance non-generic `Deconstruct` methods returning `void` with all `out` parameters
    /// (matching [`expectedArity`](paramref) when positive, or any arity >= 2 when `expectedArity <= 0`) (ADR-0209 Q23).
    /// @remarks Traverses the base-class hierarchy for classes/structs/arrays and the substituted interface closure
    /// for interface receivers, preserving signature hiding and diamond duplicate suppression.
    internal func ResolveDeconstructMethods(
        set ReferenceImageSet,
        type TypeSymbol,
        expectedArity int32 = -1,
        context CompilationImportContext? = nil
    ) ImmutableArray[MetadataMethodInType] {
        let normType = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        if normType is MissingTypeSymbol {
            return ImmutableArray[MetadataMethodInType].Empty
        }
        let result = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let seenParamSignatures = List[ImmutableArray[TypeSymbol]]()
        for level in EnumerateLookupHierarchy(set, normType, includeInterfacesForInterfaceReceiver: true, context) {
            let levelAddedSignatures = List[ImmutableArray[TypeSymbol]]()
            for method in level.Definition.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    method.GenericParameters.Parameters.Length != 0 ||
                    !string.Equals(method.Name, "Deconstruct", StringComparison.Ordinal) {
                    continue
                }
                let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    method,
                    level.TypeArguments,
                    context: context
                )
                let paramCount = sig.Parameters.Length
                let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](paramCount)
                for p in sig.Parameters {
                    paramTypes.Add(p.Type)
                }
                let paramSig = paramTypes.MoveToImmutable()
                // Record hiding signatures for all public instance Deconstruct overloads BEFORE filtering out
                // non-void or non-`out` overloads, so a derived `Deconstruct(ref int, out int)` hides base `Deconstruct(out int, out int)`.
                if IsShadowedByExistingSignature(set, seenParamSignatures, paramSig, context) {
                    continue
                }
                levelAddedSignatures.Add(paramSig)
                if MetadataTypeSubstitution.TryGetSpecialType(set, MetadataModifiers.Strip(sig.ReturnType)) !=
                SpecialType.Void {
                    continue
                }
                if (expectedArity > 0 && paramCount != expectedArity) || (expectedArity <= 0 && paramCount < 2) {
                    continue
                }
                var allOut = true
                for p in sig.Parameters {
                    if !p.IsOut || MetadataModifiers.Strip(p.Type) is not ByRefTypeSymbol {
                        allOut = false
                        break
                    }
                }
                if !allOut {
                    continue
                }
                result.Add(MetadataMethodInType(level.Owner, method))
            }
            for added in levelAddedSignatures {
                seenParamSignatures.Add(added)
            }
        }
        return result.ToImmutable()
    }

    // -------------------------------------------------------------------------
    // Private helpers
    // -------------------------------------------------------------------------

    private func ChooseAsyncMethodBuilder(
        set ReferenceImageSet,
        kickoffReturnType TypeSymbol,
        methodAttributeBuilderType TypeSymbol?,
        context CompilationImportContext?
    )(Kind AsyncMethodBuilderKind, BuilderType TypeSymbol?, ResultType TypeSymbol) {
        // 1. Method-level [AsyncMethodBuilder] wins.
        if methodAttributeBuilderType != nil {
            let resultType = ExtractAsyncResultType(set, kickoffReturnType, context)
            let constructed = ConstructAsyncBuilder(set, methodAttributeBuilderType, resultType, context)
            return (AsyncMethodBuilderKind.Custom, constructed, resultType)
        }
        // 2. async void.
        if MetadataTypeSubstitution.TryGetSpecialType(set, kickoffReturnType) == SpecialType.Void {
            let voidBuilder = ResolveWellKnownTypeSymbol(set, AsyncVoidBuilderFullName)
            return (AsyncMethodBuilderKind.Void, voidBuilder, TypeSymbol.Void)
        }
        // 3. async Task / async Task<T> / async IAsyncEnumerable<T> / async IAsyncEnumerator<T>.
        if TryUnwrapDefinitionAndArgs(set, kickoffReturnType, out var retDef, out var retArgs, context) &&
            retDef != nil {
            if string.Equals(retDef.FullName, TaskFullName, StringComparison.Ordinal) && retArgs.IsEmpty {
                let taskBuilder = ResolveWellKnownTypeSymbol(set, AsyncTaskBuilderFullName)
                return (AsyncMethodBuilderKind.Task, taskBuilder, TypeSymbol.Void)
            }
            if string.Equals(retDef.FullName, GenericTaskFullName, StringComparison.Ordinal) && retArgs.Length == 1 {
                let openBuilder = ResolveWellKnownTypeSymbol(set, GenericAsyncTaskBuilderFullName)
                let constructed = if openBuilder != nil {
                    ConstructAsyncBuilder(set, openBuilder, retArgs[0], context)
                } else {
                    default(TypeSymbol?)
                }
                return (AsyncMethodBuilderKind.GenericTask, constructed, retArgs[0])
            }
            if (
                string.Equals(retDef.FullName, IAsyncEnumerableFullName, StringComparison.Ordinal) || string.Equals(
                    retDef.FullName,
                    IAsyncEnumeratorFullName,
                    StringComparison.Ordinal
                )
            ) &&
                retArgs.Length == 1 {
                let iterBuilder = ResolveWellKnownTypeSymbol(set, AsyncIteratorBuilderFullName)
                return (AsyncMethodBuilderKind.AsyncIterator, iterBuilder, retArgs[0])
            }
            // 4. Custom task-like via [AsyncMethodBuilder(typeof(...))] on the return type (including ValueTask / ValueTask<T>).
            if TryReadAsyncMethodBuilderAttribute(set, retDef.Module, retDef.Handle, out var attrBuilder, context) &&
                attrBuilder != nil {
                // Match AsyncMethodBuilderInfo.ExtractResultType: use the first generic argument when nonempty.
                let resultType = if retArgs.Length > 0 {
                    retArgs[0]
                } else {
                    cast[TypeSymbol](TypeSymbol.Void)
                }
                let constructed = ConstructAsyncBuilder(set, attrBuilder, resultType, context)
                return (AsyncMethodBuilderKind.Custom, constructed, resultType)
            }
        }
        return (AsyncMethodBuilderKind.Unknown, nil, TypeSymbol.Void)
    }

    private func ConstructAsyncBuilder(
        set ReferenceImageSet,
        openOrClosed TypeSymbol,
        resultType TypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let stripped = MetadataModifiers.Strip(openOrClosed)
        if stripped is MetadataTypeSymbol defSym && defSym.TypeParameters.Length > 0 {
            if MetadataTypeSubstitution.TryGetSpecialType(set, resultType) == SpecialType.Void {
                return nil
            }
            if MetadataTypeSubstitution.TryConstruct(
                set,
                defSym,
                ImmutableArray.Create(resultType),
                out var constructed,
                context
            ) {
                return constructed
            }
            return nil
        }
        return stripped
    }

    private func ExtractAsyncResultType(
        set ReferenceImageSet,
        returnType TypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol {
        if TryUnwrapDefinitionAndArgs(set, returnType, out _, out var args, context) && args.Length > 0 {
            return args[0]
        }
        return TypeSymbol.Void
    }

    private func BindAsyncMethodBuilderMembers(
        set ReferenceImageSet,
        kind AsyncMethodBuilderKind,
        builderType TypeSymbol,
        resultType TypeSymbol,
        context CompilationImportContext?
    ) MetadataAsyncMethodBuilderShape {
        let create = FindDeclaredPublicStaticMethod(set, builderType, "Create", 0, context)
        if kind == AsyncMethodBuilderKind.AsyncIterator {
            let moveNext = FindGenericBuilderMethod(set, builderType, "MoveNext", expectedGenericArity: -1, 1, context)
            let awaitOn = FindGenericBuilderMethod(
                set,
                builderType,
                "AwaitOnCompleted",
                expectedGenericArity: 2,
                2,
                context
            )
            let awaitUnsafe = FindGenericBuilderMethod(
                set,
                builderType,
                "AwaitUnsafeOnCompleted",
                expectedGenericArity: 2,
                2,
                context
            )
            return MetadataAsyncMethodBuilderShape(
                kind,
                builderType,
                resultType,
                create,
                taskProperty: nil,
                startMethod: moveNext,
                setStateMachineMethod: nil,
                setResultMethod: nil,
                setExceptionMethod: nil,
                awaitOnCompletedMethod: awaitOn,
                awaitUnsafeOnCompletedMethod: awaitUnsafe
            )
        }
        let _ = TryFindPublicInstancePropertyIncludingInterfaces(
            set,
            builderType,
            "Task",
            out var taskProp,
            out _,
            out _,
            context
        )
        let hasResultArg = kind == AsyncMethodBuilderKind.GenericTask ||
            (
                kind == AsyncMethodBuilderKind.Custom && MetadataTypeSubstitution.TryGetSpecialType(
                    set,
                    resultType
                ) != SpecialType.Void
            )
        let setResult = if hasResultArg {
            FindSingleParamMethodMatchingType(set, builderType, "SetResult", resultType, context)
        } else {
            FindPublicInstanceMethodIncludingInterfaces(set, builderType, "SetResult", 0, context)
        }
        let setException = FindSingleParamMethodByFullName(set, builderType, "SetException", ExceptionFullName, context)
        let setStateMachine = FindSingleParamMethodByFullName(
            set,
            builderType,
            "SetStateMachine",
            IAsyncStateMachineFullName,
            context
        )
        let start = FindGenericBuilderMethod(set, builderType, "Start", expectedGenericArity: -1, 1, context)
        let awaitOnCompleted = FindGenericBuilderMethod(
            set,
            builderType,
            "AwaitOnCompleted",
            expectedGenericArity: 2,
            2,
            context
        )
        let awaitUnsafeOnCompleted = FindGenericBuilderMethod(
            set,
            builderType,
            "AwaitUnsafeOnCompleted",
            expectedGenericArity: 2,
            2,
            context
        )
        return MetadataAsyncMethodBuilderShape(
            kind,
            builderType,
            resultType,
            create,
            taskProp,
            start,
            setStateMachine,
            setResult,
            setException,
            awaitOnCompleted,
            awaitUnsafeOnCompleted
        )
    }

    private func ResolveWellKnownTypeSymbol(set ReferenceImageSet, fullName string) MetadataTypeSymbol? {
        if set.WellKnown.TryGet(fullName) is {} known {
            return set.GetTypeSymbol(known)
        }
        if set.TryResolveName(fullName) is {} resolved {
            return set.GetTypeSymbol(resolved)
        }
        return nil
    }

    /// Finds a custom attribute by namespace and name AND verifies its declaring type resolves in [`module`](paramref)'s
    /// reference scope (failing closed on omitted attribute assemblies, matching reflection).
    private func TryFindResolvedAttribute(
        set ReferenceImageSet,
        module MetadataModule,
        entity EntityHandle,
        expectedNamespace string,
        expectedName string,
        out found CustomAttribute
    ) bool {
        found = default(CustomAttribute)
        if entity.IsNil {
            return false
        }
        let reader = module.Reader
        for handle in reader.GetCustomAttributes(entity) {
            let attribute = reader.GetCustomAttribute(handle)
            // Resolve every visited attribute's declaring type (including full TypeSpec generic arguments) in table
            // order BEFORE filtering by name, failing closed on metadata/resolution errors (matching reflection).
            if !TryResolveAttributeDeclaringType(set, module, attribute.Constructor, out var resolvedType) ||
                resolvedType == nil {
                return false
            }
            let stripped = MetadataModifiers.Strip(resolvedType)
            var attrDef MetadataTypeSymbol? = nil
            if stripped is MetadataTypeSymbol defSym {
                attrDef = defSym
            } else if stripped is ConstructedMetadataTypeSymbol constructed {
                attrDef = constructed.Definition
            }
            if attrDef != nil && attrDef.EnclosingType == nil && string.Equals(
                attrDef.Name,
                expectedName,
                StringComparison.Ordinal
            ) &&
                string.Equals(attrDef.Namespace, expectedNamespace, StringComparison.Ordinal) {
                found = attribute
                return true
            }
        }
        return false
    }

    private func TryResolveAttributeDeclaringType(
        set ReferenceImageSet,
        module MetadataModule,
        constructor EntityHandle,
        out resolvedType TypeSymbol?
    ) bool {
        resolvedType = nil
        try {
            if constructor.Kind == HandleKind.MethodDefinition {
                let declaringHandle = module
                    .Reader
                    .GetMethodDefinition(cast[MethodDefinitionHandle](constructor))
                    .GetDeclaringType()
                if declaringHandle.IsNil {
                    return false
                }
                resolvedType = module.GetTypeSymbol(declaringHandle)
                return true
            }
            if constructor.Kind == HandleKind.MemberReference {
                let parent = module.Reader.GetMemberReference(cast[MemberReferenceHandle](constructor)).Parent
                switch parent.Kind {
                    case HandleKind.TypeDefinition {
                        resolvedType = module.GetTypeSymbol(cast[TypeDefinitionHandle](parent))
                        return true
                    }
                    case HandleKind.TypeReference {
                        let resolved = set.ResolveTypeReference(module, cast[TypeReferenceHandle](parent))
                        if resolved.Missing != nil || resolved.Module is not{} targetModule {
                            return false
                        }
                        resolvedType = targetModule.GetTypeSymbol(resolved.Handle)
                        return true
                    }
                    case HandleKind.TypeSpecification {
                        // Decode the full TypeSpec (including all generic arguments and modifiers) matching MLC.
                        let decoded = module.Decoder.Decode(
                            parent,
                            MetadataGenericContext(ImmutableArray[TypeSymbol].Empty, ImmutableArray[TypeSymbol].Empty)
                        )
                        if MetadataTypeKeys.ContainsMissing(decoded) {
                            return false
                        }
                        let stripped = MetadataModifiers.Strip(decoded)
                        if stripped is MetadataTypeSymbol || stripped is ConstructedMetadataTypeSymbol {
                            resolvedType = stripped
                            return true
                        }
                        return false
                    }
                    default {
                        return false
                    }
                }
            }
            return false
        } catch (ex Exception) when ex is BadImageFormatException || ex is ArgumentException {
            resolvedType = nil
            return false
        }
    }

    private func IsGenericMethodSignatureShadowed(
        set ReferenceImageSet,
        existingSignatures List[(Arity int32, Params ImmutableArray[TypeSymbol])],
        arity int32,
        candidate ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        for existing in existingSignatures {
            if existing.Arity != arity || existing.Params.Length != candidate.Length {
                continue
            }
            var allSame = true
            for var i = 0; i < candidate.Length; i++ {
                if !MetadataOverrideSlots.SameSlotSignatureType(
                    set,
                    MetadataModifiers.Strip(existing.Params[i]),
                    MetadataModifiers.Strip(candidate[i]),
                    context
                ) {
                    allSame = false
                    break
                }
            }
            if allSame {
                return true
            }
        }
        return false
    }

    /// Validates the mandatory two-byte named-argument count trailer (must be 0) and exact end of custom attribute blob.
    private func ValidateEmptyNamedArgumentsAndEndOfBlob(blob BlobReader, attributeName string) {
        var reader = blob
        if reader.RemainingBytes < 2 {
            throw BadImageFormatException("${attributeName} payload is missing the named-argument count trailer.")
        }
        let namedCount = reader.ReadUInt16()
        if namedCount != 0 || reader.RemainingBytes != 0 {
            throw BadImageFormatException("${attributeName} payload has unexpected named arguments or trailing data.")
        }
    }

    private func ResolveSerializedTypeName(
        set ReferenceImageSet,
        originModule MetadataModule,
        serializedName string,
        context CompilationImportContext?
    ) TypeSymbol? {
        let parseOptions = TypeNameParseOptions()
        parseOptions.MaxNodes = 256
        if !TypeName.TryParse(serializedName.AsSpan(), out var parsed, parseOptions) || parsed == nil {
            return nil
        }
        return ResolveParsedTypeName(set, originModule, parsed, context)
    }

    private func ResolveParsedTypeName(
        set ReferenceImageSet,
        originModule MetadataModule,
        typeName TypeName,
        context CompilationImportContext?
    ) TypeSymbol? {
        if typeName.IsConstructedGenericType {
            let defType = ResolveParsedTypeName(set, originModule, typeName.GetGenericTypeDefinition(), context)
            if defType is not MetadataTypeSymbol defSym {
                return nil
            }
            let parsedArgs = typeName.GetGenericArguments()
            let argsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](parsedArgs.Length)
            for parsedArg in parsedArgs {
                let resolvedArg = ResolveParsedTypeName(set, originModule, parsedArg, context)
                if resolvedArg == nil {
                    return nil
                }
                argsBuilder.Add(resolvedArg)
            }
            return if MetadataTypeSubstitution.TryConstruct(
                set,
                defSym,
                argsBuilder.MoveToImmutable(),
                out var constructed,
                context
            ) {
                constructed
            } else {
                nil
            }
        }
        if typeName.IsArray {
            let elem = ResolveParsedTypeName(set, originModule, typeName.GetElementType(), context)
            if elem == nil {
                return nil
            }
            if typeName.IsSZArray {
                return context?.GetArray(elem) ?? set.GetArray(elem)
            }
            let rank = typeName.GetArrayRank()
            if rank == 1 {
                return context?.GetNonVectorArray(elem) ?? set.GetNonVectorArray(elem)
            }
            return RectangularArrayTypeSymbol.Get(elem, rank)
        }
        if typeName.IsPointer {
            let elem = ResolveParsedTypeName(set, originModule, typeName.GetElementType(), context)
            return if elem != nil {
                PointerTypeSymbol.Get(elem)
            } else {
                nil
            }
        }
        if typeName.IsByRef {
            let elem = ResolveParsedTypeName(set, originModule, typeName.GetElementType(), context)
            return if elem != nil {
                ByRefTypeSymbol.Get(elem)
            } else {
                nil
            }
        }
        if !typeName.IsSimple && !typeName.IsNested {
            return nil
        }
        let fullName = typeName.FullName
        let assemblySimpleName = typeName.AssemblyName?.Name
        var resolvedDef MetadataTypeSymbol? = nil
        if !string.IsNullOrEmpty(assemblySimpleName) {
            // Preserve assembly identity: TryResolveNameInAssembly already follows type forwarders,
            // so a failed scoped lookup must fail closed rather than picking an unrelated namesake.
            if set.TryResolveNameInAssembly(assemblySimpleName, fullName) is {} resolvedInAsm {
                resolvedDef = set.GetTypeSymbol(resolvedInAsm)
            } else {
                return nil
            }
        } else if originModule.TryGetDefinition(fullName, out var localHandle) {
            resolvedDef = originModule.GetTypeSymbol(localHandle)
        } else if set.TryResolveNameInAssembly(originModule.Identity.Name, fullName) is {} inOrigin {
            resolvedDef = set.GetTypeSymbol(inOrigin)
        } else if set.TryResolveVisibleName(fullName, requireCoreLibrary: true) is {} coreLibType {
            // Unqualified serialized type names resolve only in the defining assembly (including forwarders) or CoreLib.
            resolvedDef = set.GetTypeSymbol(coreLibType)
        }
        if resolvedDef == nil {
            return nil
        }
        return CanonicalizeBuiltInDefinition(set, resolvedDef)
    }

    private func CanonicalizeBuiltInDefinition(set ReferenceImageSet, definition MetadataTypeSymbol) TypeSymbol {
        let special = MetadataTypeSubstitution.TryGetSpecialType(set, definition)
        return switch special {
            case SpecialType.Boolean: TypeSymbol.Bool
            case SpecialType.Char: TypeSymbol.Char
            case SpecialType.SByte: TypeSymbol.Int8
            case SpecialType.Byte: TypeSymbol.UInt8
            case SpecialType.Int16: TypeSymbol.Int16
            case SpecialType.UInt16: TypeSymbol.UInt16
            case SpecialType.Int32: TypeSymbol.Int32
            case SpecialType.UInt32: TypeSymbol.UInt32
            case SpecialType.Int64: TypeSymbol.Int64
            case SpecialType.UInt64: TypeSymbol.UInt64
            case SpecialType.IntPtr: TypeSymbol.NInt
            case SpecialType.UIntPtr: TypeSymbol.NUInt
            case SpecialType.Single: TypeSymbol.Float32
            case SpecialType.Double: TypeSymbol.Float64
            case SpecialType.Decimal: TypeSymbol.Decimal
            case SpecialType.String: TypeSymbol.String
            case SpecialType.Object: TypeSymbol.Object
            case SpecialType.Void: TypeSymbol.Void
            default: definition
        }
    }

    /// Enumerates `(Owner, Definition, TypeArguments)` across [`type`](paramref) and its substituted base hierarchy,
    /// advancing past shapes without a metadata `TypeDef` (such as arrays -> `System.Array`), and optionally appending
    /// the substituted interface closure when [`type`](paramref) is an interface.
    private func EnumerateLookupHierarchy(
        set ReferenceImageSet,
        type TypeSymbol,
        includeInterfacesForInterfaceReceiver bool,
        context CompilationImportContext?
    ) List[(Owner TypeSymbol, Definition MetadataTypeSymbol, TypeArguments ImmutableArray[TypeSymbol])] {
        let levels = List[(Owner TypeSymbol, Definition MetadataTypeSymbol, TypeArguments ImmutableArray[TypeSymbol])]()
        let visitedDefs = HashSet[(MetadataModule, TypeDefinitionHandle)]()
        let visitedSymbols = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = type
        while current != nil && !(current is MissingTypeSymbol) {
            if !visitedSymbols.Add(current) {
                break
            }
            if TryUnwrapDefinitionAndArgs(set, current, out var defSym, out var typeArgs, context) && defSym != nil {
                if !visitedDefs.Add((defSym.Module, defSym.Handle)) {
                    break
                }
                levels.Add((current, defSym, typeArgs))
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current, context)
        }
        if includeInterfacesForInterfaceReceiver && MetadataAssignability.IsInterfaceType(type) {
            let visitedIfaces = List[TypeSymbol]()
            for existing in levels {
                visitedIfaces.Add(existing.Owner)
            }
            let inheritedEntries = List[
                (Owner TypeSymbol, Definition MetadataTypeSymbol, TypeArguments ImmutableArray[TypeSymbol])
            ]()
            for iface in MetadataAssignability.GetAllInterfaces(set, type, context) {
                var alreadySeen = false
                for prev in visitedIfaces {
                    if MetadataAssignability.AreStructurallyEqual(set, prev, iface, context) {
                        alreadySeen = true
                        break
                    }
                }
                if alreadySeen {
                    continue
                }
                if TryUnwrapDefinitionAndArgs(set, iface, out var ifaceDef, out var ifaceArgs, context) &&
                    ifaceDef != nil {
                    visitedIfaces.Add(iface)
                    inheritedEntries.Add((iface, ifaceDef, ifaceArgs))
                }
            }
            // Order inherited interfaces derived-before-base so a more-derived interface always hides its base
            // methods regardless of the order in which a combined interface lists its base interfaces.
            let remaining = [inheritedEntries.Count]bool
            for var i = 0; i < inheritedEntries.Count; i++ {
                remaining[i] = true
            }
            for var placed = 0; placed < inheritedEntries.Count; placed++ {
                var chosen = -1
                for var i = 0; i < inheritedEntries.Count; i++ {
                    if !remaining[i] {
                        continue
                    }
                    var hasMoreDerived = false
                    for var j = 0; j < inheritedEntries.Count; j++ {
                        if i == j || !remaining[j] {
                            continue
                        }
                        if InterfaceTransitivelyExtends(
                            set,
                            inheritedEntries[j].Owner,
                            inheritedEntries[i].Owner,
                            context
                        ) {
                            hasMoreDerived = true
                            break
                        }
                    }
                    if !hasMoreDerived {
                        chosen = i
                        break
                    }
                }
                if chosen < 0 {
                    // Cycle-safe deterministic fallback: pick the first remaining entry.
                    for var i = 0; i < inheritedEntries.Count; i++ {
                        if remaining[i] {
                            chosen = i
                            break
                        }
                    }
                }
                remaining[chosen] = false
                levels.Add(inheritedEntries[chosen])
            }
        }
        return levels
    }

    private func InterfaceTransitivelyExtends(
        set ReferenceImageSet,
        derivedInterface TypeSymbol,
        ancestorInterface TypeSymbol,
        context CompilationImportContext?
    ) bool {
        for inherited in MetadataAssignability.GetAllInterfaces(set, derivedInterface, context) {
            if MetadataAssignability.AreStructurallyEqual(set, inherited, ancestorInterface, context) {
                return true
            }
        }
        return false
    }

    private func IsShadowedByExistingSignature(
        set ReferenceImageSet,
        existingSignatures List[ImmutableArray[TypeSymbol]],
        candidate ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        for existing in existingSignatures {
            if existing.Length != candidate.Length {
                continue
            }
            var allSame = true
            for var i = 0; i < existing.Length; i++ {
                if !MetadataAssignability.AreStructurallyEqual(set, existing[i], candidate[i], context) {
                    allSame = false
                    break
                }
            }
            if allSame {
                return true
            }
        }
        return false
    }

    private func IsSingleStringArrayParameterSignature(reader MetadataReader, signature BlobHandle) bool {
        if signature.IsNil {
            return false
        }
        var blob = reader.GetBlobReader(signature)
        if blob.RemainingBytes < 4 {
            return false
        }
        let header = blob.ReadByte()
        if (header & 0x10) != 0 && !blob.TryReadCompressedInteger(out _) {
            return false
        }
        if !blob.TryReadCompressedInteger(out var paramCount) || paramCount != 1 {
            return false
        }
        // Skip return type (ELEMENT_TYPE_VOID = 0x01).
        if blob.RemainingBytes < 2 || blob.ReadByte() != 0x01 {
            return false
        }
        // SZARRAY (0x1D) followed by STRING (0x0E).
        return blob.RemainingBytes >= 2 && blob.ReadByte() == 0x1D && blob.ReadByte() == 0x0E
    }

    private func ResolveSyncEnumeratorDispose(
        set ReferenceImageSet,
        enumeratorType TypeSymbol,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        if MetadataAssignability.IsValueType(set, enumeratorType) {
            let ownDispose = FindPublicInstanceMethodInHierarchy(set, enumeratorType, "Dispose", 0, context)
            if ownDispose != nil && MetadataTypeSubstitution.TryGetSpecialType(
                set,
                MetadataModifiers.Strip(ownDispose.GetSubstitutedSignature(set, context: context).ReturnType)
            ) == SpecialType.Void {
                return ownDispose
            }
        }
        if MetadataAssignability.IsByRefLike(set, enumeratorType) {
            return nil
        }
        if FindMatchingInterface(set, enumeratorType, IDisposableFullName, context) is {} dispIface {
            return FindPublicInstanceMethodOnTypeOnly(set, dispIface, "Dispose", 0, context)
        }
        return nil
    }

    private func TryResolveCurrentMember(
        set ReferenceImageSet,
        enumeratorType TypeSymbol,
        out currentProperty MetadataPropertySymbol?,
        out currentField MetadataFieldSymbol?,
        out declaringType TypeSymbol?,
        out elementType TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        currentProperty = nil
        currentField = nil
        declaringType = nil
        elementType = nil
        // 1. Property on self + base chain.
        if TryFindPublicInstancePropertyInHierarchy(
            set,
            enumeratorType,
            "Current",
            out currentProperty,
            out declaringType,
            out elementType,
            context
        ) {
            return true
        }
        // 2. Field on self + base chain.
        if TryFindPublicInstanceFieldInHierarchy(
            set,
            enumeratorType,
            "Current",
            out currentField,
            out declaringType,
            out elementType,
            context
        ) {
            return true
        }
        // 3. Property on implemented interfaces.
        for iface in MetadataAssignability.GetAllInterfaces(set, enumeratorType, context) {
            if TryFindPublicInstancePropertyOnTypeOnly(
                set,
                iface,
                "Current",
                out currentProperty,
                out elementType,
                context
            ) {
                declaringType = iface
                return true
            }
        }
        return false
    }

    private func FindPatternGetAsyncEnumerator(
        set ReferenceImageSet,
        streamType TypeSymbol,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        var zeroArg MetadataMethodInType? = nil
        var oneArg MetadataMethodInType? = nil
        for level in EnumerateLookupHierarchy(set, streamType, includeInterfacesForInterfaceReceiver: true, context) {
            for method in level.Definition.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    method.GenericParameters.Parameters.Length != 0 ||
                    !string.Equals(method.Name, "GetAsyncEnumerator", StringComparison.Ordinal) {
                    continue
                }
                let paramCount = method.Signature.Parameters.Length
                if paramCount == 0 && zeroArg == nil {
                    zeroArg = MetadataMethodInType(level.Owner, method)
                } else if paramCount == 1 && oneArg == nil {
                    oneArg = MetadataMethodInType(level.Owner, method)
                }
            }
        }
        return zeroArg ?? oneArg
    }

    private func CollectDeclaredParameterlessPublicInstanceMethods(definition MetadataTypeSymbol, name string) List[
        MetadataMethodSymbol
    ] {
        let candidates = List[MetadataMethodSymbol]()
        for method in definition.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) == 0 &&
                (flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.Length == 0 &&
                string.Equals(method.Name, name, StringComparison.Ordinal) && method.Signature.Parameters.Length == 0 {
                candidates.Add(method)
            }
        }
        return candidates
    }

    private func FindDeclaredPublicStaticMethod(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        parameterCount int32,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        if !TryUnwrapDefinitionAndArgs(set, type, out var defSym, out _, context) || defSym == nil {
            return nil
        }
        for method in defSym.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) != 0 &&
                (flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.Length == 0 &&
                string.Equals(method.Name, name, StringComparison.Ordinal) &&
                method.Signature.Parameters.Length == parameterCount {
                return MetadataMethodInType(type, method)
            }
        }
        return nil
    }

    private func FindPublicInstanceMethodOnTypeOnly(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        parameterCount int32,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        if !TryUnwrapDefinitionAndArgs(set, type, out var defSym, out _, context) || defSym == nil {
            return nil
        }
        for method in defSym.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) == 0 &&
                (flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.Length == 0 &&
                string.Equals(method.Name, name, StringComparison.Ordinal) &&
                method.Signature.Parameters.Length == parameterCount {
                return MetadataMethodInType(type, method)
            }
        }
        return nil
    }

    private func FindPublicInstanceMethodInHierarchy(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        parameterCount int32,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        for level in EnumerateLookupHierarchy(set, type, includeInterfacesForInterfaceReceiver: false, context) {
            if FindPublicInstanceMethodOnTypeOnly(set, level.Owner, name, parameterCount, context) is {} found {
                return found
            }
        }
        return nil
    }

    private func FindPublicInstanceMethodIncludingInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        parameterCount int32,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        if FindPublicInstanceMethodInHierarchy(set, type, name, parameterCount, context) is {} direct {
            return direct
        }
        for iface in MetadataAssignability.GetAllInterfaces(set, type, context) {
            if FindPublicInstanceMethodOnTypeOnly(set, iface, name, parameterCount, context) is {} found {
                return found
            }
        }
        return nil
    }

    private func FindGenericBuilderMethod(
        set ReferenceImageSet,
        builderType TypeSymbol,
        name string,
        expectedGenericArity int32,
        parameterCount int32,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        for level in EnumerateLookupHierarchy(set, builderType, includeInterfacesForInterfaceReceiver: true, context) {
            for method in level.Definition.Methods {
                let flags = method.Flags
                let arity = method.GenericParameters.Parameters.Length
                if (flags & MethodAttributes.Static) == 0 &&
                    (flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                    arity > 0 &&
                    (expectedGenericArity < 0 || arity == expectedGenericArity) &&
                    string.Equals(method.Name, name, StringComparison.Ordinal) &&
                    method.Signature.Parameters.Length == parameterCount {
                    return MetadataMethodInType(level.Owner, method)
                }
            }
        }
        return nil
    }

    private func FindSingleParamMethodMatchingType(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        expectedParamType TypeSymbol,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        // Match MLC DefaultBinder.SelectMethod: accept assignable single-parameter candidates across self, base
        // chain, and interfaces, preferring an exact match, else the unique most-specific parameter type.
        let candidates = List[(Entry MetadataMethodInType, ParamType TypeSymbol, Depth int32)]()
        let seenParamTypes = List[TypeSymbol]()
        let levels = EnumerateLookupHierarchy(set, type, includeInterfacesForInterfaceReceiver: true, context)
        for var depth = 0; depth < levels.Count; depth++ {
            let level = levels[depth]
            let levelAdded = List[TypeSymbol]()
            for method in level.Definition.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    method.GenericParameters.Parameters.Length != 0 ||
                    !string.Equals(method.Name, name, StringComparison.Ordinal) {
                    continue
                }
                let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    method,
                    level.TypeArguments,
                    context: context
                )
                if sig.Parameters.Length != 1 {
                    continue
                }
                let paramType = sig.Parameters[0].Type
                var hidden = false
                for prev in seenParamTypes {
                    if MetadataAssignability.AreStructurallyEqual(set, prev, paramType, context) {
                        hidden = true
                        break
                    }
                }
                if hidden {
                    continue
                }
                levelAdded.Add(paramType)
                if CanDefaultBinderBindParameter(set, expectedParamType, paramType, context) {
                    candidates.Add((MetadataMethodInType(level.Owner, method), paramType, depth))
                }
            }
            for added in levelAdded {
                seenParamTypes.Add(added)
            }
        }
        if candidates.Count == 0 {
            let ifaceDepth = levels.Count
            for iface in MetadataAssignability.GetAllInterfaces(set, type, context) {
                if !TryUnwrapDefinitionAndArgs(set, iface, out var ifaceDef, out var ifaceArgs, context) ||
                    ifaceDef == nil {
                    continue
                }
                for method in ifaceDef.Methods {
                    let flags = method.Flags
                    if (flags & MethodAttributes.Static) != 0 ||
                        (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                        method.GenericParameters.Parameters.Length != 0 ||
                        !string.Equals(method.Name, name, StringComparison.Ordinal) {
                        continue
                    }
                    let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                        set,
                        method,
                        ifaceArgs,
                        context: context
                    )
                    if sig.Parameters.Length == 1 &&
                        CanDefaultBinderBindParameter(set, expectedParamType, sig.Parameters[0].Type, context) {
                        candidates.Add((MetadataMethodInType(iface, method), sig.Parameters[0].Type, ifaceDepth))
                    }
                }
            }
        }
        if candidates.Count == 0 {
            return nil
        }
        // 1. Prefer exact parameter-type match (most-derived; nil if ambiguous at same depth).
        var exactMatch MetadataMethodInType? = nil
        var exactDepth = int32.MaxValue
        var exactAmbiguous = false
        for c in candidates {
            if MetadataAssignability.AreStructurallyEqual(set, c.ParamType, expectedParamType, context) {
                if c.Depth < exactDepth {
                    exactMatch = c.Entry
                    exactDepth = c.Depth
                    exactAmbiguous = false
                } else if c.Depth == exactDepth {
                    exactAmbiguous = true
                }
            }
        }
        if exactMatch != nil {
            return if exactAmbiguous {
                nil
            } else {
                exactMatch
            }
        }
        if candidates.Count == 1 {
            return candidates[0].Entry
        }
        // 2. Select unique most-specific parameter type (including DefaultBinder primitive widening).
        var best MetadataMethodInType? = nil
        for var i = 0; i < candidates.Count; i++ {
            var dominatesAll = true
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                let ci = candidates[i]
                let cj = candidates[j]
                if MetadataAssignability.AreStructurallyEqual(set, ci.ParamType, cj.ParamType, context) {
                    if ci.Depth >= cj.Depth {
                        dominatesAll = false
                        break
                    }
                } else if !CanDefaultBinderBindParameter(set, ci.ParamType, cj.ParamType, context) ||
                    CanDefaultBinderBindParameter(set, cj.ParamType, ci.ParamType, context) {
                    dominatesAll = false
                    break
                }
            }
            if dominatesAll {
                if best != nil {
                    return nil
                }
                best = candidates[i].Entry
            }
        }
        return best
    }

    /// Matches MLC `DefaultBinder` parameter applicability (`IsAssignableTo` plus `CanChangePrimitive` widening).
    private func CanDefaultBinderBindParameter(
        set ReferenceImageSet,
        sourceType TypeSymbol,
        targetType TypeSymbol,
        context CompilationImportContext?
    ) bool -> MetadataAssignability.IsAssignableTo(set, sourceType, targetType, context) ||
        CanWidenPrimitiveForDefaultBinder(set, sourceType, targetType)

    /// Exact CLR `DefaultBinder.PrimitiveConversions` widening matrix (matches `DefaultBinder.cs:93-99`).
    private func CanWidenPrimitiveForDefaultBinder(
        set ReferenceImageSet,
        sourceType TypeSymbol,
        targetType TypeSymbol
    ) bool {
        let src = MetadataTypeSubstitution.TryGetSpecialType(set, MetadataModifiers.Strip(sourceType))
        let dst = MetadataTypeSubstitution.TryGetSpecialType(set, MetadataModifiers.Strip(targetType))
        if src == SpecialType.None || dst == SpecialType.None {
            return false
        }
        return switch src {
            case SpecialType.Byte: dst == SpecialType.Byte ||
                dst == SpecialType.Char ||
                dst == SpecialType.UInt16 ||
                dst == SpecialType.Int16 ||
                dst == SpecialType.UInt32 ||
                dst == SpecialType.Int32 ||
                dst == SpecialType.UInt64 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.Char: dst == SpecialType.Char ||
                dst == SpecialType.UInt16 ||
                dst == SpecialType.UInt32 ||
                dst == SpecialType.Int32 ||
                dst == SpecialType.UInt64 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.SByte: dst == SpecialType.SByte ||
                dst == SpecialType.Int16 ||
                dst == SpecialType.Int32 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.Int16: dst == SpecialType.Int16 ||
                dst == SpecialType.Int32 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.UInt16: dst == SpecialType.UInt16 ||
                dst == SpecialType.UInt32 ||
                dst == SpecialType.Int32 ||
                dst == SpecialType.UInt64 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.Int32: dst == SpecialType.Int32 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.UInt32: dst == SpecialType.UInt32 ||
                dst == SpecialType.UInt64 ||
                dst == SpecialType.Int64 ||
                dst == SpecialType.Single ||
                dst == SpecialType.Double
            case SpecialType.Int64: dst == SpecialType.Int64 || dst == SpecialType.Single || dst == SpecialType.Double
            case SpecialType.UInt64: dst == SpecialType.UInt64 || dst == SpecialType.Single || dst == SpecialType.Double
            case SpecialType.Single: dst == SpecialType.Single || dst == SpecialType.Double
            case SpecialType.Double: dst == SpecialType.Double
            default: false
        }
    }

    private func FindSingleParamMethodByFullName(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        expectedParamFullName string,
        context CompilationImportContext?
    ) MetadataMethodInType? {
        for level in EnumerateLookupHierarchy(set, type, includeInterfacesForInterfaceReceiver: true, context) {
            for method in level.Definition.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    method.GenericParameters.Parameters.Length != 0 ||
                    !string.Equals(method.Name, name, StringComparison.Ordinal) {
                    continue
                }
                let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    method,
                    level.TypeArguments,
                    context: context
                )
                if sig.Parameters.Length == 1 &&
                    IsNamedNonGenericType(
                        set,
                        MetadataModifiers.Strip(sig.Parameters[0].Type),
                        expectedParamFullName,
                        context
                    ) {
                    return MetadataMethodInType(level.Owner, method)
                }
            }
        }
        return nil
    }

    private func TryFindPublicInstancePropertyOnTypeOnly(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        out property MetadataPropertySymbol?,
        out propertyType TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        property = nil
        propertyType = nil
        if !TryUnwrapDefinitionAndArgs(set, type, out var defSym, out var typeArgs, context) || defSym == nil {
            return false
        }
        for propSym in defSym.Properties {
            if !string.Equals(propSym.Name, name, StringComparison.Ordinal) || propSym.Getter.IsNil {
                continue
            }
            let getter = defSym.Module.GetMethodSymbol(propSym.Getter)
            let flags = getter.Flags
            if (flags & MethodAttributes.Static) != 0 ||
                (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            let sig = MetadataTypeSubstitution.SubstitutePropertySignature(set, propSym, typeArgs, context)
            if sig.Parameters.IsEmpty {
                property = propSym
                propertyType = sig.ReturnType
                return true
            }
        }
        return false
    }

    private func TryFindPublicInstancePropertyInHierarchy(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        out property MetadataPropertySymbol?,
        out declaringType TypeSymbol?,
        out propertyType TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        property = nil
        declaringType = nil
        propertyType = nil
        for level in EnumerateLookupHierarchy(set, type, includeInterfacesForInterfaceReceiver: false, context) {
            if TryFindPublicInstancePropertyOnTypeOnly(
                set,
                level.Owner,
                name,
                out property,
                out propertyType,
                context
            ) {
                declaringType = level.Owner
                return true
            }
        }
        return false
    }

    private func TryFindPublicInstancePropertyIncludingInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        out property MetadataPropertySymbol?,
        out declaringType TypeSymbol?,
        out propertyType TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        if TryFindPublicInstancePropertyInHierarchy(
            set,
            type,
            name,
            out property,
            out declaringType,
            out propertyType,
            context
        ) {
            return true
        }
        for iface in MetadataAssignability.GetAllInterfaces(set, type, context) {
            if TryFindPublicInstancePropertyOnTypeOnly(set, iface, name, out property, out propertyType, context) {
                declaringType = iface
                return true
            }
        }
        return false
    }

    private func TryFindPublicInstanceFieldInHierarchy(
        set ReferenceImageSet,
        type TypeSymbol,
        name string,
        out field MetadataFieldSymbol?,
        out declaringType TypeSymbol?,
        out fieldType TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        field = nil
        declaringType = nil
        fieldType = nil
        for level in EnumerateLookupHierarchy(set, type, includeInterfacesForInterfaceReceiver: false, context) {
            for fieldSym in level.Definition.Fields {
                let flags = fieldSym.Flags
                if (flags & FieldAttributes.Static) == 0 &&
                    (flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public &&
                    string.Equals(fieldSym.Name, name, StringComparison.Ordinal) {
                    field = fieldSym
                    declaringType = level.Owner
                    fieldType = MetadataTypeSubstitution.SubstituteFieldType(
                        set,
                        fieldSym,
                        level.TypeArguments,
                        context
                    )
                    return true
                }
            }
        }
        return false
    }

    private func FindMatchingInterface(
        set ReferenceImageSet,
        type TypeSymbol,
        expectedFullName string,
        context CompilationImportContext?
    ) TypeSymbol? {
        if TryUnwrapDefinitionAndArgs(set, type, out var selfDef, out _, context) &&
            selfDef != nil &&
            selfDef.IsInterface &&
            string.Equals(selfDef.FullName, expectedFullName, StringComparison.Ordinal) {
            return type
        }
        for iface in MetadataAssignability.GetAllInterfaces(set, type, context) {
            if TryUnwrapDefinitionAndArgs(set, iface, out var ifaceDef, out _, context) &&
                ifaceDef != nil &&
                string.Equals(ifaceDef.FullName, expectedFullName, StringComparison.Ordinal) {
                return iface
            }
        }
        return nil
    }

    private func ImplementsOrIsNamedInterface(
        set ReferenceImageSet,
        type TypeSymbol,
        expectedFullName string,
        context CompilationImportContext?
    ) bool -> FindMatchingInterface(set, type, expectedFullName, context) != nil

    private func IsNamedNonGenericType(
        set ReferenceImageSet,
        type TypeSymbol,
        expectedFullName string,
        context CompilationImportContext?
    ) bool -> TryUnwrapDefinitionAndArgs(set, type, out var defSym, out var args, context) &&
        defSym != nil &&
        args.IsEmpty &&
        string.Equals(defSym.FullName, expectedFullName, StringComparison.Ordinal)

    private func TryUnwrapDefinitionAndArgs(
        set ReferenceImageSet,
        type TypeSymbol,
        out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        let unwrapped = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        if unwrapped is MetadataTypeSymbol defSym {
            definition = defSym
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return true
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            definition = constructed.Definition
            typeArguments = constructed.TypeArguments
            return true
        }
        if MetadataTypeSubstitution.TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            definition = builtInDef
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        return false
    }

    private func DereferenceByRef(type TypeSymbol) TypeSymbol {
        let stripped = MetadataModifiers.Strip(type)
        return if stripped is ByRefTypeSymbol byRef {
            MetadataModifiers.Strip(byRef.PointeeType)
        } else {
            stripped
        }
    }
}
