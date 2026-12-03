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
        let bare = PlatformTypeSymbol.StripTopLevel(operandType)
        let clrType = Invariant.Required(
            bare.ClrType,
            "an awaited operand has a resolved CLR type",
            expression: "bare.ClrType"
        )
        if MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(clrType, out var kind) {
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
        if awaiterIsValueType || awaiterTypeSymbol is TypeParameterSymbol {
            this.il.LoadLocalAddress(awaiterSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(awaiterTypeSymbol))
        } else {
            this.il.OpCode(ILOpCode.Ldnull)
            this.il.StoreLocal(awaiterSlot)
        }
        if (awaitableIsValueType || bare is TypeParameterSymbol) && awaitableSlot >= 0 {
            this.il.LoadLocalAddress(awaitableSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(bare))
        }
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
        let requiresConstrained = receiverTypeSymbol is TypeParameterSymbol ||
            (
            receiverIsValueType &&
                (methodDecl?.IsInterface == true || (method.IsVirtual && methodDecl?.IsValueTypeSafe() != true))
        )
        if requiresConstrained {
            this.il.LoadLocalAddress(receiverSlot)
            this.il.OpCode(ILOpCode.Constrained)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(receiverTypeSymbol))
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
        this.outer.signatures.EncodeTypeSymbol(argsEncoder.AddArgument(), typeArg)
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMethodSpecification(openMethodRef, this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob))
    }

    shared {
        /// Classifies the eight BCL awaitable types with specialized `AsyncHelpers.Await` overloads (ADR-0232 D4).
        internal func TryClassifySpecializedRuntimeAwaitable(clrType Type?, out kind SpecializedRuntimeAwaitKind) bool {
            kind = default(SpecializedRuntimeAwaitKind)
            if clrType == nil {
                return false
            }
            if clrType.IsGenericType {
                let defName = clrType.GetGenericTypeDefinition().FullName
                switch defName {
                    case "System.Threading.Tasks.Task`1" {
                        kind = SpecializedRuntimeAwaitKind.GenericTask
                        return true
                    }
                    case "System.Threading.Tasks.ValueTask`1" {
                        kind = SpecializedRuntimeAwaitKind.GenericValueTask
                        return true
                    }
                    case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1" {
                        kind = SpecializedRuntimeAwaitKind.GenericConfiguredTaskAwaitable
                        return true
                    }
                    case "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1" {
                        kind = SpecializedRuntimeAwaitKind.GenericConfiguredValueTaskAwaitable
                        return true
                    }
                    default {
                        return false
                    }
                }
            }
            switch clrType.FullName {
                case "System.Threading.Tasks.Task" {
                    kind = SpecializedRuntimeAwaitKind.Task
                    return true
                }
                case "System.Threading.Tasks.ValueTask" {
                    kind = SpecializedRuntimeAwaitKind.ValueTask
                    return true
                }
                case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable" {
                    kind = SpecializedRuntimeAwaitKind.ConfiguredTaskAwaitable
                    return true
                }
                case "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable" {
                    kind = SpecializedRuntimeAwaitKind.ConfiguredValueTaskAwaitable
                    return true
                }
                default {
                    return false
                }
            }
        }
    }
}
