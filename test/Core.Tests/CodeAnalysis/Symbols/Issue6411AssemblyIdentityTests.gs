// <copyright file="Issue6411AssemblyIdentityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.Tests
import GSharp.Tests
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6411: two imported types are the same runtime type only when their full names and their
/// defining assembly identities agree, as the CLR decides; type forwarding resolves to the destination.
open class Issue6411AssemblyIdentityTests {
    private func Library(letter string) string -> `namespace N { public class Item { public string Who => "` + letter + `"; } }
namespace Lib` + letter + ` { public static class F` + letter + ` {
    public static N.Item Make() => new N.Item();
    public static string Take(N.Item x) => x.Who;
} }`

    private func Evaluate(source string, references []string, runtime bool) EmittedOracleResult -> EmittedOracle.Evaluate(
        []string{source},
        EmittedOracleOptions{
            References: references,
            ResolverFactory: if runtime {
                () -> ReferenceResolver.WithRuntimeReferences(references, ImmutableArray[System.Reflection.Assembly].Empty)
            } else {
                () -> ReferenceResolver.WithReferences(references)
            }
        }
    )

    @Theory
    @InlineData("FB.Take(FA.Make())", "GS0159", false)
    @InlineData("FB.Take(FA.Make())", "GS0159", true)
    @InlineData("func Same[T](a T, b T) T -> a\nSame(FA.Make(), FB.Make()).Who", "GS0154", false)
    @InlineData("func Same[T](a T, b T) T -> a\nSame(FA.Make(), FB.Make()).Who", "GS0154", true)
    @InlineData("var x = FA.Make()\nx = FB.Make()\nx.Who", "GS0155", false)
    @InlineData("var x = FA.Make()\nx = FB.Make()\nx.Who", "GS0155", true)
    func HomonymTypesFromDistinctAssemblies_DoNotUnify(body string, expectedId string, runtime bool) {
        using let a = CSharpFixture(Library("A"), assemblyName: "Issue6411A")
        using let b = CSharpFixture(Library("B"), assemblyName: "Issue6411B")
        let result = Evaluate("import LibA\nimport LibB\n" + body, []string{a.AssemblyPath, b.AssemblyPath}, runtime)
        Assert.Contains(expectedId, result.Diagnostics.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ForwardedType_UnifiesWithItsDestination(runtime bool) {
        // `User` was compiled when `Old` still defined `N.Moved`; `Old` now forwards it to `Dest`.
        using let original = CSharpFixture(
            "namespace N { public class Moved { public string Who => \"old\"; } }",
            assemblyName: "Issue6411Old"
        )
        using let user = CSharpFixture(
            "namespace LibU { public static class FU { public static string Take(N.Moved x) => x.Who; } }",
            []MetadataReference{MetadataReference.CreateFromFile(original.AssemblyPath)},
            assemblyName: "Issue6411User"
        )
        using let dest = CSharpFixture(
            "namespace N { public class Moved { public string Who => \"dest\"; } } namespace LibD { public static class FD { public static N.Moved Make() => new N.Moved(); } }",
            assemblyName: "Issue6411Dest"
        )
        using let forwarder = CSharpFixture(
            "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N.Moved))]",
            []MetadataReference{MetadataReference.CreateFromFile(dest.AssemblyPath)},
            assemblyName: "Issue6411Old"
        )
        let result = Evaluate(
            "import LibU\nimport LibD\nFU.Take(FD.Make())",
            []string{dest.AssemblyPath, forwarder.AssemblyPath, user.AssemblyPath},
            runtime
        )
        Assert.Empty(result.Diagnostics)
        Assert.Equal("dest", result.Value)
    }

    @Fact
    func AreSame_ComparesDefiningAssemblyIdentity() {
        using let a = CSharpFixture(Library("A"), assemblyName: "Issue6411A")
        using let b = CSharpFixture(Library("B"), assemblyName: "Issue6411B")
        let itemA = a.Load().GetType("N.Item", throwOnError: true)!!
        let itemB = b.Load().GetType("N.Item", throwOnError: true)!!
        let reloaded = a.Load().GetType("N.Item", throwOnError: true)!!
        Assert.False(ClrTypeUtilities.AreSame(itemA, itemB))
        Assert.False(ClrTypeUtilities.AreSame(typeof(List[_]).MakeGenericType(itemA), typeof(List[_]).MakeGenericType(itemB)))
        Assert.True(ClrTypeUtilities.AreSame(itemA, reloaded))
    }
}
