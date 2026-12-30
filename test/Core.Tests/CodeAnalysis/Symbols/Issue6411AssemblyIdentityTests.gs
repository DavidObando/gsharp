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
import System.IO
import System.Linq
import System.Reflection
import Xunit

/// Issue #6411: two imported types are the same runtime type only when their full names and their
/// defining assembly identities agree, as the CLR decides; type forwarding resolves to the destination.
open class Issue6411AssemblyIdentityTests {
    private func Library(letter string) string -> `namespace N { public class Item { public string Who => "` +
        letter +
        `"; } }
namespace Lib` +
        letter +
        ` { public static class F` +
        letter +
        ` {
    public static N.Item Make() => new N.Item();
    public static string Take(N.Item x) => x.Who;
    public static string TakeArr(N.Item[] x) => x[0].Who;
    public static System.Collections.Generic.List<N.Item> MakeList() => new() { new N.Item() };
} }`

    private func Evaluate(source string, references []string, runtime bool) EmittedOracleResult -> EmittedOracle
        .Evaluate(
            []string{source},
            EmittedOracleOptions{
                References: references,
                ResolverFactory: if runtime {
                    () -> ReferenceResolver.WithRuntimeReferences(
                        references,
                        ImmutableArray[System.Reflection.Assembly].Empty
                    )
                } else {
                    () -> ReferenceResolver.WithReferences(references)
                }
            }
        )

    @Theory
    @InlineData("FB.Take(FA.Make())", "GS0154", false)
    @InlineData("FB.Take(FA.Make())", "GS0154", true)
    @InlineData("func Same[T](a T, b T) T -> a\nSame(FA.Make(), FB.Make()).Who", "GS0154", false)
    @InlineData("func Same[T](a T, b T) T -> a\nSame(FA.Make(), FB.Make()).Who", "GS0154", true)
    @InlineData("var x = FA.Make()\nx = FB.Make()\nx.Who", "GS0155", false)
    @InlineData("var x = FA.Make()\nx = FB.Make()\nx.Who", "GS0155", true)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nFB.TakeArr(wrap(FA.Make()))", "GS0154", false)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nFB.TakeArr(wrap(FA.Make()))", "GS0154", true)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nlet x []N.Item = wrap(FB.Make())\nx[0].Who", "GS0155", false)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nlet x []N.Item = wrap(FB.Make())\nx[0].Who", "GS0155", true)
    @InlineData(
        "func wrap[T](x T) []T -> []T{x}\nfunc take(x []N.Item) string -> x[0].Who\ntake(wrap(FB.Make()))",
        "GS0154",
        false
    )
    @InlineData(
        "func wrap[T](x T) []T -> []T{x}\nfunc take(x []N.Item) string -> x[0].Who\ntake(wrap(FB.Make()))",
        "GS0154",
        true
    )
    @InlineData("FA.TakeArr(FB.MakeList().ToArray())", "GS0154", false)
    @InlineData("FA.TakeArr(FB.MakeList().ToArray())", "GS0154", true)
    @InlineData("let t []N.Item = FB.MakeList().ToArray()\nt[0].Who", "GS0155", false)
    @InlineData("let t []N.Item = FB.MakeList().ToArray()\nt[0].Who", "GS0155", true)
    func HomonymTypesFromDistinctAssemblies_DoNotUnify(body string, expectedId string, runtime bool) {
        using let a = CSharpFixture(Library("A"), assemblyName: "Issue6411A")
        using let b = CSharpFixture(Library("B"), assemblyName: "Issue6411B")
        let result = Evaluate("import LibA\nimport LibB\n" + body, []string{a.AssemblyPath, b.AssemblyPath}, runtime)
        Assert.Contains(expectedId, result.Diagnostics.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id))
    }

    @Theory
    @InlineData("func wrap[T](x T) []T -> []T{x}\nFA.TakeArr(wrap(FA.Make()))", false)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nFA.TakeArr(wrap(FA.Make()))", true)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nlet x []N.Item = wrap(FA.Make())\nx[0].Who", false)
    @InlineData("func wrap[T](x T) []T -> []T{x}\nlet x []N.Item = wrap(FA.Make())\nx[0].Who", true)
    @InlineData(
        "func wrap[T](x T) []T -> []T{x}\nfunc take(x []N.Item) string -> x[0].Who\ntake(wrap(FA.Make()))",
        false
    )
    @InlineData(
        "func wrap[T](x T) []T -> []T{x}\nfunc take(x []N.Item) string -> x[0].Who\ntake(wrap(FA.Make()))",
        true
    )
    @InlineData("FB.TakeArr(FB.MakeList().ToArray())", false)
    @InlineData("FB.TakeArr(FB.MakeList().ToArray())", true)
    func SlicesOfTheSameAssemblyType_StillConvert(body string, runtime bool) {
        using let a = CSharpFixture(Library("A"), assemblyName: "Issue6411A")
        using let b = CSharpFixture(Library("B"), assemblyName: "Issue6411B")
        let result = Evaluate("import LibA\nimport LibB\n" + body, []string{a.AssemblyPath, b.AssemblyPath}, runtime)
        Assert.Empty(
            result.Diagnostics.Where(
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Severity == GSharp
                    .Core
                    .CodeAnalysis
                    .DiagnosticSeverity
                    .Error
            )
        )
        Assert.Equal(if body.Contains("FB.MakeList") { "B" } else { "A" }, result.Value)
    }

    @Fact
    func AreSame_ResolvesForwardedTypeToItsDestinationAcrossLoadContexts() {
        using let original = CSharpFixture("namespace N { public class Moved { } }", assemblyName: "Issue6411Old")
        using let user = CSharpFixture(
            "namespace LibU { public static class FU { public static void Take(N.Moved x) { } } }",
            []MetadataReference{MetadataReference.CreateFromFile(original.AssemblyPath)},
            assemblyName: "Issue6411User"
        )
        using let dest = CSharpFixture("namespace N { public class Moved { } }", assemblyName: "Issue6411Dest")
        using let forwarder = CSharpFixture(
            "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N.Moved))]",
            []MetadataReference{MetadataReference.CreateFromFile(dest.AssemblyPath)},
            assemblyName: "Issue6411Old"
        )
        let paths = cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!)
            .Split(Path.PathSeparator)
            .Concat([]string{user.AssemblyPath, forwarder.AssemblyPath, dest.AssemblyPath})
        using let metadata = MetadataLoadContext(PathAssemblyResolver(paths))
        let viaForwarder = metadata
            .LoadFromAssemblyPath(user.AssemblyPath)
            .GetType("LibU.FU", throwOnError: true)!!
            .GetMethod("Take")!!
            .GetParameters()[0]
            .ParameterType
        let host = dest.Load().GetType("N.Moved", throwOnError: true)!!
        Assert.Equal("Issue6411Dest", viaForwarder.Assembly.GetName().Name)
        Assert.True(ClrTypeUtilities.AreSame(viaForwarder, host))
        Assert.False(ClrTypeUtilities.AreSame(viaForwarder, original.Load().GetType("N.Moved", throwOnError: true)!!))
    }

    @Fact
    func AreSame_ComparesDefiningAssemblyIdentity() {
        using let a = CSharpFixture(Library("A"), assemblyName: "Issue6411A")
        using let b = CSharpFixture(Library("B"), assemblyName: "Issue6411B")
        let itemA = a.Load().GetType("N.Item", throwOnError: true)!!
        let itemB = b.Load().GetType("N.Item", throwOnError: true)!!
        let reloaded = a.Load().GetType("N.Item", throwOnError: true)!!
        Assert.False(ClrTypeUtilities.AreSame(itemA, itemB))
        Assert.False(
            ClrTypeUtilities.AreSame(typeof(List[_]).MakeGenericType(itemA), typeof(List[_]).MakeGenericType(itemB))
        )
        Assert.True(ClrTypeUtilities.AreSame(itemA, reloaded))
    }

    @Fact
    func AreSame_IgnoresTheAssemblyVersion() {
        let source = "namespace N { public class Item { } }"
        using let v1 = CSharpFixture(
            "[assembly: System.Reflection.AssemblyVersion(\"1.0.0.0\")] " + source,
            assemblyName: "Issue6411V"
        )
        using let v2 = CSharpFixture(
            "[assembly: System.Reflection.AssemblyVersion(\"2.0.0.0\")] " + source,
            assemblyName: "Issue6411V"
        )
        let first = v1.Load().GetType("N.Item", throwOnError: true)!!
        let second = v2.Load().GetType("N.Item", throwOnError: true)!!
        Assert.NotEqual(first.Assembly.GetName().Version, second.Assembly.GetName().Version)
        Assert.True(ClrTypeUtilities.AreSame(first, second))
    }

    @Fact
    func AreSame_GroupsOnlySharedFrameworkAssemblies() {
        // Public signing with the framework key gives each fixture the framework public key token.
        let frameworkKey = ImmutableArray.Create(typeof(Enumerable).Assembly.GetName().GetPublicKey()!!)
        let source = "namespace N { public class Item { } }"
        using let system1 = CSharpFixture(source, assemblyName: "System.Issue6411One", publicKey: frameworkKey)
        using let system2 = CSharpFixture(source, assemblyName: "System.Issue6411Two", publicKey: frameworkKey)
        using let extensions = CSharpFixture(
            source,
            assemblyName: "Microsoft.Extensions.Issue6411",
            publicKey: frameworkKey
        )
        let one = system1.Load().GetType("N.Item", throwOnError: true)!!
        let two = system2.Load().GetType("N.Item", throwOnError: true)!!
        let other = extensions.Load().GetType("N.Item", throwOnError: true)!!
        Assert.True(
            other
                .Assembly
                .GetName()
                .GetPublicKeyToken()
                .AsSpan()
                .SequenceEqual(one.Assembly.GetName().GetPublicKeyToken())
        )
        Assert.True(ClrTypeUtilities.AreSame(one, two))
        Assert.False(ClrTypeUtilities.AreSame(one, other))
    }
}
