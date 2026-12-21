// <copyright file="MethodBodyEmitter.Async.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Runtime.CompilerServices

/// PR-E-11 partial of (cref:MethodBodyEmitter):
/// state-machine helpers absorbed from PR-E-10 Option B (EmitStateMachineAwaitOnCompleted,
/// EmitAsyncIteratorBuilderMoveNext).
/// See `MethodBodyEmitter.cs` for the root partial (fields, constructor,
/// statement/expression dispatch, and small shared helpers).
internal partial class MethodBodyEmitter {
    /// Emits the `builder.AwaitUnsafeOnCompleted<TAwaiter, TSM>(ref awaiter, ref this)`
    /// call that requires a MethodSpec with the synthesized SM TypeDef.
    private func EmitStateMachineAwaitOnCompleted(node BoundStateMachineAwaitOnCompleted) {
        this
            .outer
            .stateMachines
            .EmitAwaitOnCompletedCall(this.il, this.locals, this.parameters, node, this.asyncPlan, this.iteratorEmitCtx)
    }

    /// Emits `builder.MoveNext<TSM>(ref this)` for async iterator SM classes.
    /// Constructs a MethodSpec for the generic MoveNext method.
    private func EmitAsyncIteratorBuilderMoveNext(node BoundStateMachineBuilderMoveNext) {
        // ldarg.0 (this)
        // ldflda builder
        let builderFieldHandle = this.outer.userTokens.ResolveFieldToken(node.SmClass, node.BuilderField)
        this.il.OpCode(ILOpCode.Ldarg_0)
        this.il.OpCode(ILOpCode.Ldflda)
        this.il.Token(builderFieldHandle)
        // ldarga.0 (ref this — managed pointer to the 'this' parameter slot)
        this.il.OpCode(ILOpCode.Ldarga_s)
        this.il.CodeBuilder.WriteByte(0)
        // call instance void AsyncIteratorMethodBuilder::MoveNext<SM>(ref SM)
        let builderClrType = typeof(AsyncIteratorMethodBuilder)
        var openMoveNext MethodInfo? = nil
        for method in builderClrType.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
            if method.Name == "MoveNext" && method.IsGenericMethodDefinition && method.GetParameters().Length == 1 {
                openMoveNext = method
                break
            }
        }
        openMoveNext = Invariant.Required(
            openMoveNext,
            "AsyncIteratorMethodBuilder.MoveNext<TStateMachine> is available",
            expression: "openMoveNext"
        )
        let openRef = this.outer.memberRefs.GetMethodReference(openMoveNext)
        let sigBlob = BlobBuilder()
        let argsEncoder = BlobEncoder(sigBlob).MethodSpecificationSignature(1)
        this
            .outer
            .userTokens
            .EncodeTypeSymbolIntoSignature(argsEncoder.AddArgument(), node.SmClass) // class, not struct
        let methodSpec = this
            .outer
            .emitCtx
            .MetadataRows
            .AddMethodSpecification(openRef, this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob))
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(methodSpec)
    }

    internal enum SpecializedRuntimeAwaitKind {
        Task,
        GenericTask,
        ValueTask,
        GenericValueTask,
        ConfiguredTaskAwaitable,
        GenericConfiguredTaskAwaitable,
        ConfiguredValueTaskAwaitable,
        GenericConfiguredValueTaskAwaitable
    }

    /// Emits a `BoundAwaitExpression` inside a Runtime Async body using `AsyncHelpers` (ADR-0232 D4, #6340).
    private func EmitRuntimeAsyncAwaitExpression(node BoundAwaitExpression) {
        let operandType = node.Expression.Type
        let bare = MethodBodyHandleQueries.UnwrapModifiersAndAnnotations(operandType) ?? operandType
        if MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(
            bare,
            this.outer.emitCtx.RuntimeAsyncCapabilities,
            out var kind
        ) {
            // Keep the awaitable call immediately before AsyncHelpers.Await for JIT async-call optimization.
            this.EmitExpression(node.Expression)
            let token EntityHandle = switch kind {
                case SpecializedRuntimeAwaitKind.Task: this.outer.wellKnown.GetAsyncHelpersAwaitTaskRef()
                case SpecializedRuntimeAwaitKind.GenericTask: this.MakeSingleTypeArgMethodSpec(
                    this.outer.wellKnown.GetAsyncHelpersAwaitGenericTaskOpenRef(),
                    node.Type
                )
                case SpecializedRuntimeAwaitKind.ValueTask: this.outer.wellKnown.GetAsyncHelpersAwaitValueTaskRef()
                case SpecializedRuntimeAwaitKind.GenericValueTask: this.MakeSingleTypeArgMethodSpec(
                    this.outer.wellKnown.GetAsyncHelpersAwaitGenericValueTaskOpenRef(),
                    node.Type
                )
                case SpecializedRuntimeAwaitKind.ConfiguredTaskAwaitable: this
                    .outer
                    .wellKnown
                    .GetAsyncHelpersAwaitConfiguredTaskAwaitableRef()
                case SpecializedRuntimeAwaitKind.GenericConfiguredTaskAwaitable: this.MakeSingleTypeArgMethodSpec(
                    this.outer.wellKnown.GetAsyncHelpersAwaitGenericConfiguredTaskAwaitableOpenRef(),
                    node.Type
                )
                case SpecializedRuntimeAwaitKind.ConfiguredValueTaskAwaitable: this
                    .outer
                    .wellKnown
                    .GetAsyncHelpersAwaitConfiguredValueTaskAwaitableRef()
                case SpecializedRuntimeAwaitKind.GenericConfiguredValueTaskAwaitable: this.MakeSingleTypeArgMethodSpec(
                    this.outer.wellKnown.GetAsyncHelpersAwaitGenericConfiguredValueTaskAwaitableOpenRef(),
                    node.Type
                )
            }
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(token)
            return
        }
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(bare) &&
            MethodBodyHandleQueries.TryFindAnyOwnerImageSet(bare, out var imageSet) {
            let importContext = this.outer.emitCtx.ImportContext ?? MetadataTypeSymbolQueries.GetOrCreateImportContext(
                imageSet,
                bare
            )
            if MetadataPatternShapes.TryResolveAwaitableShape(imageSet, bare, out var mdShape, importContext) &&
                mdShape != nil {
                this.EmitRuntimeAsyncHandleBackedAwaitExpression(node, bare, mdShape)
                return
            }
        }
        let clrType = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            bare,
            this.outer.emitCtx.References,
            "an awaited operand has a resolved CLR type"
        )
        let shape = Invariant.Required(
            AwaitableShape.Resolve(clrType),
            "an eligible Runtime Async awaitable resolves an AwaitableShape",
            expression: "AwaitableShape.Resolve(clrType)"
        )
        let slots = Invariant.Required(
            this.runtimeAsyncAwaitSlots,
            "duck-typed Runtime Async awaits have planned scratch locals",
            expression: "this.runtimeAsyncAwaitSlots"
        )
        let (awaitableSlot, awaiterSlot) = slots[node]
        let awaiterClrType = shape.AwaiterType
        let awaiterTypeSymbol = node.AwaiterTypeSymbol ?? TypeSymbol.FromClrTypeWithoutNullability(
            awaiterClrType,
            NullabilityFreeReason.EmitShape
        )
        // 1. Evaluate awaitable and call GetAwaiter().
        let awaitableIsValueType = clrType.IsValueTypeSafe()
        let awaiterIsValueType = awaiterClrType.IsValueTypeSafe()
        this.EmitExpression(node.Expression)
        if awaitableIsValueType || bare is TypeParameterSymbol {
            this.il.StoreLocal(awaitableSlot)
            this.EmitRuntimeAsyncReceiverCall(awaitableSlot, awaitableIsValueType, bare, shape.GetAwaiterMethod)
        } else {
            this.il.OpCode(ILOpCode.Callvirt)
            this.il.Token(this.outer.memberRefs.GetMethodEntityHandle(shape.GetAwaiterMethod, bare))
        }
        this.il.StoreLocal(awaiterSlot)
        // 2. Fast-path get_IsCompleted() check.
        let completedLabel = this.il.DefineLabel()
        let isCompletedGetter = Invariant.Required(
            shape.IsCompletedProperty.GetMethod,
            "an awaiter IsCompleted property has a getter",
            expression: "shape.IsCompletedProperty.GetMethod"
        )
        this.EmitRuntimeAsyncReceiverCall(awaiterSlot, awaiterIsValueType, awaiterTypeSymbol, isCompletedGetter)
        this.il.Branch(ILOpCode.Brtrue, completedLabel)
        // 3. Suspend by passing the awaiter by value to AsyncHelpers.[Unsafe]AwaitAwaiter<TAwaiter>.
        this.il.LoadLocal(awaiterSlot)
        let awaiterHelperOpenRef = if shape.ImplementsCriticalNotifyCompletion {
            this.outer.wellKnown.GetAsyncHelpersUnsafeAwaitAwaiterOpenRef()
        } else {
            this.outer.wellKnown.GetAsyncHelpersAwaitAwaiterOpenRef()
        }
        let awaiterSpec = this.MakeSingleTypeArgMethodSpec(awaiterHelperOpenRef, awaiterTypeSymbol)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(awaiterSpec)
        // 4. Resume and call GetResult().
        this.il.MarkLabel(completedLabel)
        this.EmitRuntimeAsyncReceiverCall(awaiterSlot, awaiterIsValueType, awaiterTypeSymbol, shape.GetResultMethod)
        // 5. Clear awaiter (and value-type awaitable) locals so loop iterations do not retain references.
        if awaiterIsValueType || awaiterTypeSymbol.StripTopLevelPlatform() is TypeParameterSymbol {
            this.il.LoadLocalAddress(awaiterSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.ResolveElementTypeToken(awaiterTypeSymbol))
        } else {
            this.il.OpCode(ILOpCode.Ldnull)
            this.il.StoreLocal(awaiterSlot)
        }
        if (awaitableIsValueType || bare.StripTopLevelPlatform() is TypeParameterSymbol) && awaitableSlot >= 0 {
            this.il.LoadLocalAddress(awaitableSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.ResolveElementTypeToken(bare))
        }
    }

    private func EmitRuntimeAsyncHandleBackedAwaitExpression(
        node BoundAwaitExpression,
        bare TypeSymbol,
        shape MetadataAwaitableShape
    ) {
        let slots = Invariant.Required(
            this.runtimeAsyncAwaitSlots,
            "duck-typed Runtime Async awaits have planned scratch locals",
            expression: "this.runtimeAsyncAwaitSlots"
        )
        let (awaitableSlot, awaiterSlot) = slots[node]
        let awaiterTypeSymbol = node.AwaiterTypeSymbol ?? shape.AwaiterType
        let awaitableIsValueType = MethodBodyHandleQueries.IsValueType(bare)
        let awaiterIsValueType = MethodBodyHandleQueries.IsValueType(awaiterTypeSymbol)
        let resolver = this.GetMetadataTokenResolverFor(bare)
        // 1. Evaluate awaitable and call GetAwaiter().
        this.EmitExpression(node.Expression)
        if awaitableIsValueType || bare is TypeParameterSymbol {
            this.il.StoreLocal(awaitableSlot)
            this.EmitRuntimeAsyncMetadataReceiverCall(
                awaitableSlot,
                awaitableIsValueType,
                bare,
                shape.GetAwaiter.Method,
                shape.GetAwaiter.DeclaringType
            )
        } else {
            this.il.OpCode(ILOpCode.Callvirt)
            this.il.Token(resolver.ResolveMethodToken(shape.GetAwaiter.Method, shape.GetAwaiter.DeclaringType))
        }
        this.il.StoreLocal(awaiterSlot)
        // 2. Fast-path get_IsCompleted() check.
        let completedLabel = this.il.DefineLabel()
        let isCompletedGetterHandle = shape.IsCompletedProperty.Getter
        if isCompletedGetterHandle.IsNil {
            throw InvalidOperationException("an awaiter IsCompleted property has a getter")
        }
        let isCompletedGetter = shape.IsCompletedProperty.Owner.Module.GetMethodSymbol(isCompletedGetterHandle)
        this.EmitRuntimeAsyncMetadataReceiverCall(
            awaiterSlot,
            awaiterIsValueType,
            awaiterTypeSymbol,
            isCompletedGetter,
            shape.IsCompletedDeclaringType
        )
        this.il.Branch(ILOpCode.Brtrue, completedLabel)
        // 3. Suspend by passing the awaiter by value to AsyncHelpers.[Unsafe]AwaitAwaiter<TAwaiter>.
        this.il.LoadLocal(awaiterSlot)
        let awaiterHelperOpenRef = if shape.ImplementsCriticalNotifyCompletion {
            this.outer.wellKnown.GetAsyncHelpersUnsafeAwaitAwaiterOpenRef()
        } else {
            this.outer.wellKnown.GetAsyncHelpersAwaitAwaiterOpenRef()
        }
        let awaiterSpec = this.MakeSingleTypeArgMethodSpec(awaiterHelperOpenRef, awaiterTypeSymbol)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(awaiterSpec)
        // 4. Resume and call GetResult().
        this.il.MarkLabel(completedLabel)
        this.EmitRuntimeAsyncMetadataReceiverCall(
            awaiterSlot,
            awaiterIsValueType,
            awaiterTypeSymbol,
            shape.GetResult.Method,
            shape.GetResult.DeclaringType
        )
        // 5. Clear awaiter (and value-type awaitable) locals so loop iterations do not retain references.
        if awaiterIsValueType || awaiterTypeSymbol.StripTopLevelPlatform() is TypeParameterSymbol {
            this.il.LoadLocalAddress(awaiterSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.ResolveElementTypeToken(awaiterTypeSymbol))
        } else {
            this.il.OpCode(ILOpCode.Ldnull)
            this.il.StoreLocal(awaiterSlot)
        }
        if (awaitableIsValueType || bare.StripTopLevelPlatform() is TypeParameterSymbol) && awaitableSlot >= 0 {
            this.il.LoadLocalAddress(awaitableSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.ResolveElementTypeToken(bare))
        }
    }

    private func EmitRuntimeAsyncMetadataReceiverCall(
        receiverSlot int32,
        receiverIsValueType bool,
        receiverTypeSymbol TypeSymbol,
        method MetadataMethodSymbol,
        declaringType TypeSymbol
    ) {
        let methodDecl = method.Owner
        let isVirtual = (method.Flags & MethodAttributes.Virtual) != 0
        let requiresConstrained = receiverTypeSymbol.StripTopLevelPlatform() is TypeParameterSymbol ||
            (receiverIsValueType && (methodDecl.IsInterface || (isVirtual && !methodDecl.Kinds.IsValueType)))
        if requiresConstrained {
            this.il.LoadLocalAddress(receiverSlot)
            this.il.OpCode(ILOpCode.Constrained)
            this.il.Token(this.ResolveElementTypeToken(receiverTypeSymbol))
            this.il.OpCode(ILOpCode.Callvirt)
        } else if receiverIsValueType {
            this.il.LoadLocalAddress(receiverSlot)
            this.il.OpCode(ILOpCode.Call)
        } else {
            this.il.LoadLocal(receiverSlot)
            this.il.OpCode(ILOpCode.Callvirt)
        }
        this.il.Token(this.GetMetadataTokenResolverFor(declaringType).ResolveMethodToken(method, declaringType))
    }

    private func EmitRuntimeAsyncReceiverCall(
        receiverSlot int32,
        receiverIsValueType bool,
        receiverTypeSymbol TypeSymbol,
        method MethodInfo
    ) {
        let methodDecl = method.DeclaringType
        // Interface-declared (including explicit interface implementations) and non-struct virtual calls
        // on a value-type or type-parameter receiver require constrained. + callvirt (ECMA-335 III.2.1).
        let requiresConstrained = receiverTypeSymbol.StripTopLevelPlatform() is TypeParameterSymbol ||
            (
                receiverIsValueType &&
                    (methodDecl?.IsInterface == true || (method.IsVirtual && methodDecl?.IsValueTypeSafe() != true))
            )
        if requiresConstrained {
            this.il.LoadLocalAddress(receiverSlot)
            this.il.OpCode(ILOpCode.Constrained)
            this.il.Token(this.ResolveElementTypeToken(receiverTypeSymbol))
            this.il.OpCode(ILOpCode.Callvirt)
        } else if receiverIsValueType {
            this.il.LoadLocalAddress(receiverSlot)
            this.il.OpCode(ILOpCode.Call)
        } else {
            this.il.LoadLocal(receiverSlot)
            this.il.OpCode(ILOpCode.Callvirt)
        }
        this.il.Token(this.outer.memberRefs.GetMethodEntityHandle(method, receiverTypeSymbol))
    }

    private func MakeSingleTypeArgMethodSpec(openMethodRef MemberReferenceHandle, typeArg TypeSymbol) EntityHandle {
        let sigBlob = BlobBuilder()
        let argsEncoder = BlobEncoder(sigBlob).MethodSpecificationSignature(1)
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(typeArg) {
            this
                .GetMetadataTokenResolverFor(typeArg)
                .SymbolEmitter
                .EncodeType(argsEncoder.AddArgument(), typeArg, applyRemaps: true)
        } else {
            this.outer.signatures.EncodeTypeSymbol(argsEncoder.AddArgument(), typeArg)
        }
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMethodSpecification(openMethodRef, this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob))
    }

    shared {
        /// Classifies the eight target-corlib BCL awaitable types with specialized `AsyncHelpers.Await` overloads
        /// across both handle-backed and legacy symbols (ADR-0232 D4).
        internal func TryClassifySpecializedRuntimeAwaitable(
            type TypeSymbol?,
            capabilities RuntimeAsyncCapabilities?,
            out kind SpecializedRuntimeAwaitKind
        ) bool {
            if MethodBodyHandleQueries.TryClassifyHandleBackedRuntimeAwaitable(type, capabilities, out kind) {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) {
                return TryClassifySpecializedRuntimeAwaitable(clrType, capabilities, out kind)
            }
            kind = default(SpecializedRuntimeAwaitKind)
            return false
        }

        /// Classifies the eight target-corlib BCL awaitable types with specialized `AsyncHelpers.Await` overloads (ADR-0232 D4).
        /// Non-corlib namesake types return `false` and fall back to the general `AwaitAwaiter`/`UnsafeAwaitAwaiter` path.
        internal func TryClassifySpecializedRuntimeAwaitable(
            clrType Type?,
            capabilities RuntimeAsyncCapabilities?,
            out kind SpecializedRuntimeAwaitKind
        ) bool {
            kind = default(SpecializedRuntimeAwaitKind)
            if clrType == nil || capabilities == nil {
                return false
            }
            if clrType.IsGenericType {
                let def = clrType.GetGenericTypeDefinition()
                if IsMatchingCorlibAwaitableType(def, capabilities.AwaitGenericTask) {
                    kind = SpecializedRuntimeAwaitKind.GenericTask
                    return true
                }
                if IsMatchingCorlibAwaitableType(def, capabilities.AwaitGenericValueTask) {
                    kind = SpecializedRuntimeAwaitKind.GenericValueTask
                    return true
                }
                if IsMatchingCorlibAwaitableType(def, capabilities.AwaitGenericConfiguredTaskAwaitable) {
                    kind = SpecializedRuntimeAwaitKind.GenericConfiguredTaskAwaitable
                    return true
                }
                if IsMatchingCorlibAwaitableType(def, capabilities.AwaitGenericConfiguredValueTaskAwaitable) {
                    kind = SpecializedRuntimeAwaitKind.GenericConfiguredValueTaskAwaitable
                    return true
                }
                return false
            }
            if IsMatchingCorlibAwaitableType(clrType, capabilities.AwaitTask) {
                kind = SpecializedRuntimeAwaitKind.Task
                return true
            }
            if IsMatchingCorlibAwaitableType(clrType, capabilities.AwaitValueTask) {
                kind = SpecializedRuntimeAwaitKind.ValueTask
                return true
            }
            if IsMatchingCorlibAwaitableType(clrType, capabilities.AwaitConfiguredTaskAwaitable) {
                kind = SpecializedRuntimeAwaitKind.ConfiguredTaskAwaitable
                return true
            }
            if IsMatchingCorlibAwaitableType(clrType, capabilities.AwaitConfiguredValueTaskAwaitable) {
                kind = SpecializedRuntimeAwaitKind.ConfiguredValueTaskAwaitable
                return true
            }
            return false
        }

        private func IsMatchingCorlibAwaitableType(candidate Type, helperMethod MethodInfo) bool {
            let expectedParam = helperMethod.GetParameters()[0].ParameterType
            let expected = if expectedParam.IsGenericType {
                expectedParam.GetGenericTypeDefinition()
            } else {
                expectedParam
            }
            if !string.Equals(candidate.FullName, expected.FullName, StringComparison.Ordinal) {
                return false
            }
            if object.ReferenceEquals(candidate.Assembly, expected.Assembly) {
                return true
            }
            // Allow matching across System.Runtime facade and System.Private.CoreLib implementation
            // only when both assemblies carry verified Microsoft core-library identity and public key tokens.
            let candidateName = candidate.Assembly.GetName()
            let expectedName = expected.Assembly.GetName()
            if !IsCoreBclAssemblyIdentity(candidateName) || !IsCoreBclAssemblyIdentity(expectedName) {
                return false
            }
            return true
        }

        private func IsCoreBclAssemblyIdentity(assemblyName AssemblyName) bool {
            let simpleName = assemblyName.Name
            if !string.Equals(simpleName, "System.Runtime", StringComparison.OrdinalIgnoreCase) && !string.Equals(
                simpleName,
                "System.Private.CoreLib",
                StringComparison.OrdinalIgnoreCase
            ) &&
                !string.Equals(simpleName, "System.Threading.Tasks", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(simpleName, "mscorlib", StringComparison.OrdinalIgnoreCase) {
                return false
            }
            let token = assemblyName.GetPublicKeyToken()
            if token == nil || token.Length != 8 {
                return false
            }
            // Known Microsoft core-library public key tokens: b03f5f7f11d50a3a, 7cec85d7bea7798e, b77a5c561934e089.
            return MatchesPublicKeyToken(token, 0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A) ||
                MatchesPublicKeyToken(token, 0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E) ||
                MatchesPublicKeyToken(token, 0xB7, 0x7A, 0x5C, 0x56, 0x19, 0x34, 0xE0, 0x89)
        }

        private func MatchesPublicKeyToken(
            token []uint8,
            b0 uint8,
            b1 uint8,
            b2 uint8,
            b3 uint8,
            b4 uint8,
            b5 uint8,
            b6 uint8,
            b7 uint8
        ) bool -> token[0] == b0 &&
            token[1] == b1 &&
            token[2] == b2 &&
            token[3] == b3 &&
            token[4] == b4 &&
            token[5] == b5 &&
            token[6] == b6 &&
            token[7] == b7
    }
}
