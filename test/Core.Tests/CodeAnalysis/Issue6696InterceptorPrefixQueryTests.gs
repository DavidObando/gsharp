// <copyright file="Issue6696InterceptorPrefixQueryTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #6696, ADR-0225: the interceptor validation of a diagnostics query runs on a prefix bind too,
/// where the text after the cut can still contain the intercepted call.
open class Issue6696InterceptorPrefixQueryTests {
    @Fact
    func PrefixCutBeforeTheInterceptedCall_ReportsAFutureDependentStaleLocation() {
        let (compilation, tree, cut) = Intercepted()
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0650")
        // The cut removes the intercepted call, so the interceptor has no target in the prefix. The text
        // after the cut holds the call again, so the stale-location report is not final.
        let result = compilation.BindPrefix(tree, cut, PrefixBindOptions(PrefixRemainder.Nothing))
        AssertStaleLocationIsNotFinal(result)
    }

    @Fact
    func KeptDeclarationsPrefixCut_ReportsAFutureDependentStaleLocation() {
        // KeepDeclarations sets LaterOverloadsPossible to false, so without the interceptor-specific
        // classification the other-file diagnostic would be final.
        let (compilation, tree, cut) = Intercepted()
        let result = compilation.BindPrefix(tree, cut, PrefixBindOptions(PrefixRemainder.KeepDeclarations))
        let stale = AssertStaleLocationIsNotFinal(result)
        Assert.Equal("rest-of-program", stale.Reason)
    }

    private func AssertStaleLocationIsNotFinal(result PrefixBindResult) ClassifiedDiagnostic {
        let stale = result
            .Diagnostics
            .Single((d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0650")
        Assert.Equal(DiagnosticFinality.FutureDependent, stale.Finality)
        return stale
    }

    private func Intercepted() (Comp Compilation, Tree SyntaxTree, Cut int32) {
        const source = `package P

shared class Origin {
    public func Original(value int32) int32 -> value
}

func Run() {
    let x = 1
/*CUT*/
    Use(Origin.Original(x))
}

func Use(value int32) {
}
`
        let cut = source.IndexOf("/*CUT*/", StringComparison.Ordinal)
        Assert.True(cut >= 0)
        let tree = SyntaxTree.Parse(SourceText.From(source.Replace("/*CUT*/", string.Empty), "calls.gs"))
        let call = tree
            .Root
            .DescendantNodesAndSelf()
            .OfType[CallExpressionSyntax]()
            .Single((c CallExpressionSyntax) -> c.Identifier.Text == "Original")
        let attribute = SyntaxTree.Parse(
            SourceText.From(
                `package System.Runtime.CompilerServices

import System

class InterceptsLocationAttribute : Attribute {
    init(version int32, data string) { }
}
`,
                "Attribute.gs"
            )
        )
        let interceptor = SyntaxTree.Parse(
            SourceText.From(
                "package G\n\nshared class Interceptor {\n    @System.Runtime.CompilerServices.InterceptsLocation(1, \"${InvocationInterception.Key(call)}\")\n    public func Replace(value int32) int32 -> value + 1\n}\n",
                "Interceptor.gs"
            )
        )
        return (Compilation(tree, attribute, interceptor){IsLibrary = true}, tree, cut)
    }
}
