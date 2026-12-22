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
    @Fact
    func ContainsUnresolvedClrGenericParameter_DeepNestedFunctionAndDag_CompletesInLinearTime() {
        var nested TypeSymbol = TypeSymbol.String
        for var i = 0; i < 28; i++ {
            nested = FunctionTypeSymbol.Get(System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty, nested)
        }
        var dag TypeSymbol = TypeSymbol.String
        for var i = 0; i < 8; i++ {
            dag = FunctionTypeSymbol.Get(System.Collections.Immutable.ImmutableArray.Create(dag, dag), dag)
        }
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
        var tbClosed Type = typeof(int32)
        for var i = 0; i < 28; i++ {
            tbClosed = pairBuilder.MakeGenericType(tbClosed, tbClosed)
        }
        let tbClosedSym = ImportedTypeSymbol.GetConstructed(
            tbClosed,
            pairBuilder,
            System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty
        )
        let tbOpenRight = pairBuilder.MakeGenericType(tbClosed, openClrArg)
        let tbOpenSym = ImportedTypeSymbol.GetConstructed(
            tbOpenRight,
            pairBuilder,
            System.Collections.Immutable.ImmutableArray[TypeSymbol].Empty
        )
        let sw = System.Diagnostics.Stopwatch.StartNew()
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
        sw.Stop()
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), "Expected linear traversal, took ${sw.Elapsed}.")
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

    shared {
        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}
