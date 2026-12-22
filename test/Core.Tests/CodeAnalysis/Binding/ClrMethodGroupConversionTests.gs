// <copyright file="ClrMethodGroupConversionTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #337: converting a CLR member method group (static or instance) to a
/// delegate value, with overload selection driven by the target delegate
/// signature.
open class ClrMethodGroupConversionTests {
    // ADR-0238: the traversal is measured in compiler events, not elapsed time.
    @Fact
    func ContainsUnresolvedClrGenericParameter_DeepNestedFunctionAndDag_VisitsLinearly() {
        let violations = CompilerEventRecorder.GrowthViolations(
            "unresolved-generic-dag",
            (depth int32) -> {
                Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(NestedFunction(depth)))
                // The DAG's display name grows as 3^depth, so it is built at half the depth.
                Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(SharedDag(depth / 2)))
                // Each CLR level refers to the previous level twice, so the CLR walk needs its own visited set.
                let (pairChain, _, _) = ClrPairChain(depth)
                Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(pairChain))
            },
            10
        )
        Assert.True(violations.Count == 0, "Superlinear type traversal:\n" + string.Join("\n", violations))
    }

    @Fact
    func ContainsUnresolvedClrGenericParameter_DeepNestedFunctionAndDag_Classifies() {
        let nested = NestedFunction(28)
        let dag = SharedDag(8)
        let openClrArg = typeof(Func[object, object]).GetGenericTypeDefinition().GetGenericArguments()[0]
        let openClrSym = TypeSymbol.FromClrTypeWithoutNullability(openClrArg, NullabilityFreeReason.TypeStructure)
        let nestedOpenFn = FunctionTypeSymbol.Get(
            System.Collections.Immutable.ImmutableArray.Create(openClrSym),
            TypeSymbol.String
        )
        let nestedOpenFnPtr = FunctionPointerTypeSymbol.Get(
            System.Runtime.InteropServices.CallingConvention.Cdecl,
            System.Collections.Immutable.ImmutableArray.Create(openClrSym),
            TypeSymbol.String
        )
        let inScopeTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let inScopeFn = FunctionTypeSymbol.Get(
            System.Collections.Immutable.ImmutableArray.Create[TypeSymbol](inScopeTp),
            inScopeTp
        )
        let openListDefClr = typeof(System.Collections.Generic.List[object]).GetGenericTypeDefinition()
        let openListWithInScopeTp = ImportedTypeSymbol.GetConstructed(
            openListDefClr,
            openListDefClr,
            System.Collections.Immutable.ImmutableArray.Create[TypeSymbol](inScopeTp)
        )
        let openListWithOpenClr = ImportedTypeSymbol.GetConstructed(
            openListDefClr,
            openListDefClr,
            System.Collections.Immutable.ImmutableArray.Create[TypeSymbol](openClrSym)
        )
        let openListUnconstructed = TypeSymbol.FromClrTypeWithoutNullability(
            openListDefClr,
            NullabilityFreeReason.TypeStructure
        )
        let (tbClosedSym, pairBuilder, tbClosed) = ClrPairChain(28)
        let tbOpenRight = pairBuilder.MakeGenericType(tbClosed, openClrArg)
        let tbOpenSym = ImportedTypeSymbol.GetConstructed(
            tbOpenRight,
            pairBuilder,
            System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty
        )
        Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(nested))
        Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(dag))
        Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(tbClosedSym))
        Assert.True(TypeSymbol.ContainsUnresolvedClrGenericParameter(tbOpenSym))
        Assert.True(TypeSymbol.ContainsUnresolvedClrGenericParameter(nestedOpenFn))
        Assert.True(TypeSymbol.ContainsUnresolvedClrGenericParameter(nestedOpenFnPtr))
        Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(inScopeFn))
        Assert.False(TypeSymbol.ContainsUnresolvedClrGenericParameter(openListWithInScopeTp))
        Assert.True(TypeSymbol.ContainsUnresolvedClrGenericParameter(openListWithOpenClr))
        Assert.True(TypeSymbol.ContainsUnresolvedClrGenericParameter(openListUnconstructed))
    }

    shared {
        // A TypeBuilder-backed `Pair[Pair[...], Pair[...]]` chain of closed CLR types.
        private func ClrPairChain(depth int32)(TypeSymbol, System.Reflection.Emit.TypeBuilder, Type) {
            let asmBuilder = System
                .Reflection
                .Emit
                .AssemblyBuilder
                .DefineDynamicAssembly(
                    System.Reflection.AssemblyName("TypeBuilderDagTest"),
                    System.Reflection.Emit.AssemblyBuilderAccess.Run
                )
            let modBuilder = asmBuilder.DefineDynamicModule("TypeBuilderDagTest")
            let pairBuilder = modBuilder.DefineType("Pair`2")
            let _ = pairBuilder.DefineGenericParameters("A", "B")
            var closed Type = typeof(int32)
            for var i = 0; i < depth; i++ {
                closed = pairBuilder.MakeGenericType(closed, closed)
            }
            let symbol = ImportedTypeSymbol.GetConstructed(
                closed,
                pairBuilder,
                System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty
            )
            return (symbol, pairBuilder, closed)
        }

        private func NestedFunction(depth int32) TypeSymbol {
            var nested TypeSymbol = TypeSymbol.String
            for var i = 0; i < depth; i++ {
                nested = FunctionTypeSymbol.Get(System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty, nested)
            }
            return nested
        }

        // Each level refers to the previous level three times, so a walk without a visited set is exponential.
        private func SharedDag(depth int32) TypeSymbol {
            var dag TypeSymbol = TypeSymbol.String
            for var i = 0; i < depth; i++ {
                dag = FunctionTypeSymbol.Get(System.Collections.Immutable.ImmutableArray.Create(dag, dag), dag)
            }
            return dag
        }

        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }

    @Fact
    func StaticMethodGroup_ToFunc_SelectsOverloadAndInvokes() {
        // Int32.Parse(string) is selected by the Func[string, int32] target.
        let result = Evaluate(`
import System

var parse Func[string, int32] = Int32.Parse
parse.Invoke("41")
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(41, result.Value)
    }

    @Fact
    func StaticMethodGroup_ToAction_SelectsVoidOverload() {
        // Console.WriteLine has many overloads; the Action[string] target picks
        // WriteLine(string). The resulting value is a real System.Action<string>.
        let result = Evaluate(`
import System

var write Action[string] = Console.WriteLine
write
`)
        Assert.Empty(result.Diagnostics)
        Assert.IsType[(string) -> void](result.Value)
    }

    @Fact
    func InstanceMethodGroup_ToFunc_CapturesReceiver() {
        // sb.Append(string) is selected; the receiver `sb` is captured as the
        // delegate target, so invoking the delegate mutates that instance.
        let result = Evaluate(`
import System.Text

var sb = StringBuilder()
var append Func[string, StringBuilder] = sb.Append
append.Invoke("ab")
append.Invoke("cd")
sb.ToString()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("abcd", result.Value)
    }

    @Fact
    func MethodGroup_ToNonDelegateType_ReportsRequiresTargetDiagnostic() {
        // A method group in an ordinary value slot has no delegate target.
        let result = Evaluate(`
import System

var x int32 = Console.WriteLine
`)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0582")
    }
}
