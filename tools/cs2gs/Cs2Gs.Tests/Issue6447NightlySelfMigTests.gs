// <copyright file="Issue6447NightlySelfMigTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.ProjectLoading
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6447: regression coverage for the remaining gsharp-csharp nightly
/// self-migration failures:
/// (1) oblivious invariant multi-arg generic reference arguments passed to
/// `#nullable enable` overloaded APIs (Core.Tests Adr0169DiagnosticEnrichmentTests),
/// (2) conditional null-arm element-nullability alignment with nullable-element
/// array literals (Compiler.Tests Issue2390 / Issue2601 GS0159 on Unsafe.As),
/// (3) cross-project migrated sibling optional `= null` sequence parameters
/// keeping outer-nullable Unsafe.As without spurious `!!` (Cs2Gs.Tests &
/// GeneratorHost.Tests VisitAggregateCore NRE), and
/// (4) passing main's baseline/allowlist paths to `cs2gs validate`.
@Collection("IlVerifyPipeline")
open class Issue6447NightlySelfMigTests {
    @Fact
    func ObliviousImmutableDictionary_ToEnabledOverloadedApi_SelectsDictionaryOverloadNotParams() {
        const depSource = `#nullable enable
using System.Collections.Immutable;

namespace Dep6447Dict
{
    public readonly struct Loc
    {
        public int Pos { get; }
        public Loc(int pos) => Pos = pos;
    }

    public sealed class Diag
    {
        public ImmutableArray<Loc> Extra { get; }
        public ImmutableDictionary<string, string?> Properties { get; }
        public string Message { get; }

        private Diag(
            string message,
            ImmutableArray<Loc> extra,
            ImmutableDictionary<string, string?> properties)
        {
            Message = message;
            Extra = extra;
            Properties = properties;
        }

        public static Diag Create(string format, Loc loc, params object?[] messageArgs)
            => Create(
                format,
                loc,
                ImmutableArray<Loc>.Empty,
                ImmutableDictionary<string, string?>.Empty,
                messageArgs);

        public static Diag Create(
            string format,
            Loc loc,
            ImmutableArray<Loc> additionalLocations,
            ImmutableDictionary<string, string?>? properties,
            params object?[] messageArgs)
        {
            var msg = messageArgs.Length > 0 ? string.Format(format, messageArgs) : format;
            return new Diag(
                msg,
                additionalLocations.IsDefault ? ImmutableArray<Loc>.Empty : additionalLocations,
                properties ?? ImmutableDictionary<string, string?>.Empty);
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Immutable;
using Dep6447Dict;

namespace App6447Dict
{
    public static class Runner
    {
        public static string Run()
        {
            var extra = ImmutableArray.Create(new Loc(42));
            var properties = ImmutableDictionary<string, string>.Empty.Add("fixKind", "removeRead");
            var d1 = Diag.Create("V={0}", default, extra, properties, "x");
            var d2 = Diag.Create("V={0}", default, ImmutableArray<Loc>.Empty, null, "y");
            return d1.Message + "|" + d1.Extra.Length + "|" + d1.Properties["fixKind"] + "|" +
                d2.Message + "|" + d2.Extra.Length + "|" + d2.Properties.Count;
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-dict-overload", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6447Dict.dll")
            EmitCSharpAssembly(depSource, "Dep6447Dict", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(
                appSource,
                "App6447Dict",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Dict", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("V=x|1|removeRead|V=y|0|0", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ConditionalNullArm_WithNullableElementArrayLiteral_BridgesCleanlyIntoWidenedSequence() {
        const appSource = `using System;
using System.Collections.Generic;
using System.Linq;

namespace App6447Cond
{
    public static class Verifier
    {
        public static string Verify(
            string path,
            IEnumerable<string> additionalReferences = null,
            IEnumerable<string> ignoredCodes = null)
        {
            var refs = additionalReferences == null ? "none" : string.Join(",", additionalReferences.Select(r => r ?? "nil"));
            var codes = ignoredCodes == null ? "none" : string.Join(",", ignoredCodes.Select(c => c ?? "nil"));
            return path + "|" + refs + "|" + codes;
        }
    }

    public static class Runner
    {
        private static string CallNamed(string additionalReference = null)
        {
            return Verifier.Verify(
                "a.dll",
                additionalReferences: additionalReference == null ? null : new[] { additionalReference });
        }

        private static string CallPositional(string helperSource = null)
        {
            var helperPath = helperSource == null ? null : helperSource + ".dll";
            return Verifier.Verify(
                "b.dll",
                helperPath == null ? null : new[] { helperPath },
                helperPath == null ? new[] { "StackUnexpected" } : null);
        }

        private static string CallReverse(string helperSource = null)
        {
            var helperPath = helperSource == null ? null : helperSource + ".dll";
            return Verifier.Verify(
                "c.dll",
                helperPath != null ? new[] { helperPath } : null);
        }

        private static void SeedNullableElement()
        {
            Verifier.Verify("seed.dll", new string[] { null }, new string[] { null });
        }

        public static string Run()
        {
            SeedNullableElement();
            return CallNamed(null) + ";" + CallNamed("ref.dll") + ";" +
                CallPositional(null) + ";" + CallPositional("helper") + ";" +
                CallReverse(null) + ";" + CallReverse("rev");
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-cond-null-array", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let project = LoadProject(appSource, "App6447Cond", NullableContextOptions.Disable, nil)
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Cond", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal(
                "a.dll|none|none;a.dll|ref.dll|none;b.dll|none|StackUnexpected;b.dll|helper.dll|none;c.dll|none|none;c.dll|rev.dll|none",
                output
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func MigratedSiblingOptionalNullSequenceParam_DoesNotEmitSpuriousNullAssertionInUnsafeAsBridge() {
        const depSource = `using System.Collections.Generic;

namespace Dep6447Sibling
{
    public sealed class Expr
    {
        public string Text { get; }
        public Expr(string text) => Text = text;
    }

    public sealed class TypeDecl
    {
        public IReadOnlyList<Expr> BaseConstructorArguments { get; }

        public TypeDecl(IReadOnlyList<Expr> baseConstructorArguments = null)
        {
            BaseConstructorArguments = baseConstructorArguments;
        }

        public static int RequireNonNull(IReadOnlyList<Expr> items)
        {
            return items.Count;
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Dep6447Sibling;

namespace App6447Sibling
{
    public static class Runner
    {
        private static Expr MakeExpr(string text)
        {
            if (text == null)
            {
                return null;
            }

            return new Expr(text);
        }

        private static List<Expr> BuildArgs(bool include)
        {
            if (!include)
            {
                return null;
            }

            return new[] { "arg1" }.Select(MakeExpr).ToList();
        }

        public static string Run()
        {
            List<Expr> none = BuildArgs(false);
            var d0 = new TypeDecl(baseConstructorArguments: none);
            List<Expr> some = BuildArgs(true);
            var d1 = new TypeDecl(baseConstructorArguments: some);
            var count = TypeDecl.RequireNonNull(some);
            return (d0.BaseConstructorArguments == null ? "nil" : "nonnull") + "|" +
                (d1.BaseConstructorArguments == null ? "nil" : d1.BaseConstructorArguments[0].Text) + "|" +
                count;
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-sibling-seq", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let csDir = Path.Combine(workDir, "cs")
            Directory.CreateDirectory(csDir)
            let depDll = Path.Combine(csDir, "Dep6447Sibling.dll")
            EmitCSharpAssembly(depSource, "Dep6447Sibling", depDll, NullableContextOptions.Disable)
            let depProject = LoadProject(depSource, "Dep6447Sibling", NullableContextOptions.Disable, nil)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let appProject = LoadProject(
                appSource,
                "App6447Sibling",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let allCompilations = []CSharpCompilation{depProject.Compilation, appProject.Compilation}
            let depPrinted = TranslateSingle(depProject, allCompilations)
            let appPrinted = TranslateSingle(appProject, allCompilations)

            Assert.DoesNotContain("none!!", appPrinted, StringComparison.Ordinal)
            Assert.Contains("Unsafe.As[IReadOnlyList[Expr]?](none)", appPrinted, StringComparison.Ordinal)
            Assert.Contains("Unsafe.As[IReadOnlyList[Expr]](some!!)", appPrinted, StringComparison.Ordinal)

            let depGsDll = CompileLib(workDir, "Dep6447Sibling.gs", depPrinted, "Dep6447Sibling", Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Sibling", fullApp, []string{depGsDll})
            let depVerified = IlVerifyRunner().Verify(depGsDll, Array.Empty[string]())
            Assert.True(depVerified.Status == IlVerifyStatus.Passed, depVerified.Output)
            let appVerified = IlVerifyRunner().Verify(appDll, []string{depGsDll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|arg1|1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func MigratedSiblingUnconstrainedGenericDefault_KeepsNonNullBridgeForConstructedDelegateAndReference() {
        const depSource = `using System;

namespace Dep6447Generic
{
    public sealed class Box<T>
    {
        public T Value { get; }

        public Box(T value = default)
        {
            Value = value;
        }
    }

    public static class TaintSeed
    {
        public static Box<string> MakeNull() => new Box<string>(null);
    }
}
`
        const appSource = `using System;
using Dep6447Generic;

namespace App6447Generic
{
    public static class Runner
    {
        private static Action MaybeAction(bool present)
        {
            if (!present)
            {
                return null;
            }

            return () => { };
        }

        private static string MaybeText(bool present)
        {
            return present ? "ok" : null;
        }

        public static string Run()
        {
            Action cb = MaybeAction(true);
            var b1 = new Box<Action>(cb);
            string text = MaybeText(true);
            var b2 = new Box<string>(text);
            return (b1.Value != null ? "cb" : "nil") + "|" + b2.Value;
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-generic-default", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let csDir = Path.Combine(workDir, "cs")
            Directory.CreateDirectory(csDir)
            let depDll = Path.Combine(csDir, "Dep6447Generic.dll")
            EmitCSharpAssembly(depSource, "Dep6447Generic", depDll, NullableContextOptions.Disable)
            let depProject = LoadProject(depSource, "Dep6447Generic", NullableContextOptions.Disable, nil)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let appProject = LoadProject(
                appSource,
                "App6447Generic",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let allCompilations = []CSharpCompilation{depProject.Compilation, appProject.Compilation}
            let depPrinted = TranslateSingle(depProject, allCompilations)
            let appPrinted = TranslateSingle(appProject, allCompilations)

            Assert.Contains("cb!!", appPrinted, StringComparison.Ordinal)
            Assert.Contains("text!!", appPrinted, StringComparison.Ordinal)

            let depGsDll = CompileLib(workDir, "Dep6447Generic.gs", depPrinted, "Dep6447Generic", Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Generic", fullApp, []string{depGsDll})
            let depVerified = IlVerifyRunner().Verify(depGsDll, Array.Empty[string]())
            Assert.True(depVerified.Status == IlVerifyStatus.Passed, depVerified.Output)
            let appVerified = IlVerifyRunner().Verify(appDll, []string{depGsDll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("cb|ok", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func FrozenVersionMismatchAssembly_IsNotMisclassifiedAsMigratedSibling() {
        const frozenV1Source = `#nullable enable
using System;
using System.Reflection;

[assembly: AssemblyVersion("1.0.0.0")]

namespace Dep6447Ver
{
    public static class Gate
    {
        public static string Invoke(Action callback = null!)
        {
            callback();
            return "invoked";
        }
    }
}
`
        const siblingV2Source = `using System;
using System.Reflection;

[assembly: AssemblyVersion("2.0.0.0")]

namespace Dep6447Ver
{
    public static class Gate
    {
        public static string Invoke(Action callback = null)
        {
            if (callback != null)
            {
                callback();
            }

            return "v2";
        }
    }
}
`
        const appSource = `using System;
using Dep6447Ver;

namespace App6447Ver
{
    public static class Runner
    {
        private static Action MaybeCallback(bool present)
        {
            if (!present)
            {
                return null;
            }

            return () => { };
        }

        public static string Run()
        {
            Action cb = MaybeCallback(true);
            return Gate.Invoke(cb);
        }
    }
}
`
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6447-version-mismatch",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let frozenV1Dll = Path.Combine(workDir, "Dep6447Ver.dll")
            EmitCSharpAssembly(frozenV1Source, "Dep6447Ver", frozenV1Dll, NullableContextOptions.Enable)
            let siblingV2Project = LoadProject(siblingV2Source, "Dep6447Ver", NullableContextOptions.Disable, nil)
            let frozenRef = MetadataReference.CreateFromFile(frozenV1Dll)
            let appProject = LoadProject(
                appSource,
                "App6447Ver",
                NullableContextOptions.Disable,
                []MetadataReference{frozenRef}
            )
            let allCompilations = []CSharpCompilation{siblingV2Project.Compilation, appProject.Compilation}
            let appPrinted = TranslateSingle(appProject, allCompilations)

            Assert.Contains("cb!!", appPrinted, StringComparison.Ordinal)

            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Ver", fullApp, []string{frozenV1Dll})
            let appVerified = IlVerifyRunner().Verify(appDll, []string{frozenV1Dll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("invoked", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func MigratedSiblingReducedExtensionOptionalNullSequenceParam_DoesNotEmitSpuriousNullAssertion() {
        const depSource = `using System.Collections.Generic;

namespace Dep6447Ext
{
    public sealed class Item
    {
        public string Name { get; }
        public Item(string name) => Name = name;
    }

    public sealed class Receiver
    {
        public string Tag { get; }
        public Receiver(string tag) => Tag = tag;
    }

    public static class ReceiverExtensions
    {
        public static string Format(this Receiver receiver, IReadOnlyList<Item> items = null)
        {
            return receiver.Tag + ":" + (items == null ? "nil" : items[0].Name);
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Dep6447Ext;

namespace App6447Ext
{
    public static class Runner
    {
        private static Item MakeItem(string name)
        {
            if (name == null)
            {
                return null;
            }

            return new Item(name);
        }

        private static List<Item> BuildItems(bool include)
        {
            if (!include)
            {
                return null;
            }

            return new[] { "a" }.Select(MakeItem).ToList();
        }

        public static string Run()
        {
            var receiver = new Receiver("r");
            List<Item> none = BuildItems(false);
            List<Item> some = BuildItems(true);
            return receiver.Format(none) + "|" + receiver.Format(some);
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-reduced-ext", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let csDir = Path.Combine(workDir, "cs")
            Directory.CreateDirectory(csDir)
            let depDll = Path.Combine(csDir, "Dep6447Ext.dll")
            EmitCSharpAssembly(depSource, "Dep6447Ext", depDll, NullableContextOptions.Disable)
            let depProject = LoadProject(depSource, "Dep6447Ext", NullableContextOptions.Disable, nil)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let appProject = LoadProject(
                appSource,
                "App6447Ext",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let allCompilations = []CSharpCompilation{depProject.Compilation, appProject.Compilation}
            let depPrinted = TranslateSingle(depProject, allCompilations)
            let appPrinted = TranslateSingle(appProject, allCompilations)

            Assert.DoesNotContain("none!!", appPrinted, StringComparison.Ordinal)
            Assert.Contains("Unsafe.As[IReadOnlyList[Item]?](none)", appPrinted, StringComparison.Ordinal)

            let depGsDll = CompileLib(workDir, "Dep6447Ext.gs", depPrinted, "Dep6447Ext", Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447Ext", fullApp, []string{depGsDll})
            let depVerified = IlVerifyRunner().Verify(depGsDll, Array.Empty[string]())
            Assert.True(depVerified.Status == IlVerifyStatus.Passed, depVerified.Output)
            let appVerified = IlVerifyRunner().Verify(appDll, []string{depGsDll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("r:nil|r:a", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func OwnerDependencyFilter_MatchesFullAssemblyIdentity_NotSimpleName() {
        const frozenBV1Source = `using System.Reflection;

[assembly: AssemblyVersion("1.0.0.0")]

namespace Dep6447IndirectB
{
    public sealed class Anchor
    {
        public string Id => "v1";
    }
}
`
        const depASource = `using System.Collections.Generic;
using Dep6447IndirectB;

namespace Dep6447IndirectA
{
    public static class Service
    {
        public static string AnchorId() => new Anchor().Id;

        public static int CountItems(IReadOnlyList<string> items)
        {
            return items.Count;
        }
    }
}
`
        const appBV2Source = `using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using Dep6447IndirectA;

[assembly: AssemblyVersion("2.0.0.0")]

namespace Dep6447IndirectBApp
{
    public static class Runner
    {
        private static string MaybeWord(string s)
        {
            if (s == null)
            {
                return null;
            }

            return s;
        }

        private static List<string> BuildWords(bool include)
        {
            if (!include)
            {
                return null;
            }

            return new[] { "ok" }.Select(MaybeWord).ToList();
        }

        public static string Run()
        {
            List<string> some = BuildWords(true);
            return Service.AnchorId() + ":" + Service.CountItems(some);
        }
    }
}
`
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6447-indirect-version",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let csDir = Path.Combine(workDir, "cs")
            Directory.CreateDirectory(csDir)
            let frozenBV1Dll = Path.Combine(workDir, "Dep6447IndirectB.dll")
            EmitCSharpAssembly(frozenBV1Source, "Dep6447IndirectB", frozenBV1Dll, NullableContextOptions.Disable)
            let frozenBRef = MetadataReference.CreateFromFile(frozenBV1Dll)

            let depADll = Path.Combine(csDir, "Dep6447IndirectA.dll")
            EmitCSharpAssembly(
                depASource,
                "Dep6447IndirectA",
                depADll,
                NullableContextOptions.Disable,
                []MetadataReference{frozenBRef}
            )
            let depAProject = LoadProject(
                depASource,
                "Dep6447IndirectA",
                NullableContextOptions.Disable,
                []MetadataReference{frozenBRef}
            )
            let depARef = MetadataReference.CreateFromFile(depADll)

            // Downstream compilation shares simple name `Dep6447IndirectB` at Version=2.0.0.0
            // while referencing Dep6447IndirectA (which itself references frozen v1.0.0.0).
            let appBV2Project = LoadProject(
                appBV2Source,
                "Dep6447IndirectB",
                NullableContextOptions.Disable,
                []MetadataReference{depARef}
            )
            let allCompilations = []CSharpCompilation{depAProject.Compilation, appBV2Project.Compilation}
            let depAPrinted = TranslateSingle(depAProject, []CSharpCompilation{depAProject.Compilation})
            let appBV2Printed = TranslateSingle(appBV2Project, allCompilations)

            Assert.Contains("Unsafe.As[IReadOnlyList[string]](some!!)", appBV2Printed, StringComparison.Ordinal)

            let depAGsDll = CompileLib(
                workDir,
                "Dep6447IndirectA.gs",
                depAPrinted,
                "Dep6447IndirectA",
                []string{frozenBV1Dll}
            )
            let fullApp = appBV2Printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447IndirectB", fullApp, []string{depAGsDll, frozenBV1Dll})
            let depAVerified = IlVerifyRunner().Verify(depAGsDll, []string{frozenBV1Dll})
            Assert.True(depAVerified.Status == IlVerifyStatus.Passed, depAVerified.Output)
            let appVerified = IlVerifyRunner().Verify(appDll, []string{depAGsDll, frozenBV1Dll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("v1:1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func SharedDocumentSiblingParameter_TaintedOnlyInPeerProject_EmitsOuterNullableUnsafeAsWithoutBangBang() {
        const sharedSource = `using System.Collections.Generic;

namespace Shared6447
{
    public static class SharedHelper
    {
        public static string Describe(IReadOnlyList<string> items)
        {
            object raw = items;
            return raw == null ? "nil" : items[0];
        }
    }
}
`
        const peerBSource = `using System.Collections.Generic;
using Shared6447;

namespace Peer6447B
{
    public static class PeerB
    {
        private static List<string> MaybeList(bool present)
        {
            return present ? new List<string> { "b" } : null;
        }

        public static string Use() => SharedHelper.Describe(MaybeList(false));
    }
}
`
        const appCSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Shared6447;

namespace App6447C
{
    public static class Runner
    {
        private static string MaybeWord(string s)
        {
            if (s == null)
            {
                return null;
            }

            return s;
        }

        private static List<string> BuildWords(bool include)
        {
            if (!include)
            {
                return null;
            }

            return new[] { "ok" }.Select(MaybeWord).ToList();
        }

        public static string Run()
        {
            List<string> none = BuildWords(false);
            List<string> some = BuildWords(true);
            return SharedHelper.Describe(none) + "|" + SharedHelper.Describe(some);
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6447-shared-doc", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let csDir = Path.Combine(workDir, "cs")
            Directory.CreateDirectory(csDir)
            let sharedPath = Path.Combine(workDir, "Shared6447Helper.cs")
            let depADll = Path.Combine(csDir, "Dep6447SharedA.dll")
            EmitCSharpAssembly(sharedSource, "Dep6447SharedA", depADll, NullableContextOptions.Disable)
            let depAProject = LoadProjectFiles(
                [](string, source string){(sharedPath, sharedSource)},
                "Dep6447SharedA",
                NullableContextOptions.Disable,
                nil
            )
            let peerBProject = LoadProjectFiles(
                [](string, source string){(sharedPath, sharedSource), (Path.Combine(workDir, "PeerB.cs"), peerBSource)},
                "Dep6447SharedB",
                NullableContextOptions.Disable,
                nil
            )
            let depARef = MetadataReference.CreateFromFile(depADll)
            let appCProject = LoadProject(
                appCSource,
                "App6447SharedC",
                NullableContextOptions.Disable,
                []MetadataReference{depARef}
            )
            let allCompilations = []CSharpCompilation{
                depAProject.Compilation,
                peerBProject.Compilation,
                appCProject.Compilation
            }
            let depAPrinted = TranslateSingle(depAProject, allCompilations)
            let appCPrinted = TranslateSingle(appCProject, allCompilations)

            Assert.Contains("items IReadOnlyList[string]?", depAPrinted, StringComparison.Ordinal)
            Assert.DoesNotContain("none!!", appCPrinted, StringComparison.Ordinal)
            Assert.Contains("Unsafe.As[IReadOnlyList[string]?](none)", appCPrinted, StringComparison.Ordinal)

            let depAGsDll = CompileLib(
                workDir,
                "Dep6447SharedA.gs",
                depAPrinted,
                "Dep6447SharedA",
                Array.Empty[string]()
            )
            let fullApp = appCPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6447SharedC", fullApp, []string{depAGsDll})
            let depAVerified = IlVerifyRunner().Verify(depAGsDll, Array.Empty[string]())
            Assert.True(depAVerified.Status == IlVerifyStatus.Passed, depAVerified.Output)
            let appVerified = IlVerifyRunner().Verify(appDll, []string{depAGsDll})
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|ok", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func SelfMigValidateScripts_PassRepoRootBaselineAndAllowListPaths() {
        let repoRoot = FindRepoRoot()
        let validateScript = File.ReadAllText(Path.Combine(repoRoot, "build", "run-cs2gs-selfmig-validate.sh"))
        Assert.Contains(
            `--test-name-baseline "$repo_root/tools/cs2gs/selfmig-test-name-baseline.json"`,
            validateScript,
            StringComparison.Ordinal
        )
        Assert.Contains(
            `--test-allowlist "$repo_root/tools/cs2gs/selfmig-test-allowlist.json"`,
            validateScript,
            StringComparison.Ordinal
        )
        let singleJobScript = File.ReadAllText(Path.Combine(repoRoot, "build", "run-cs2gs-selfmig.sh"))
        Assert.Contains(
            `--test-name-baseline "$repo_root/tools/cs2gs/selfmig-test-name-baseline.json"`,
            singleJobScript,
            StringComparison.Ordinal
        )
        Assert.Contains(
            `--test-allowlist "$repo_root/tools/cs2gs/selfmig-test-allowlist.json"`,
            singleJobScript,
            StringComparison.Ordinal
        )
    }

    shared {
        private func FindRepoRoot() string {
            var current string? = AppContext.BaseDirectory
            while !string.IsNullOrEmpty(current) {
                if File.Exists(Path.Combine(current, "GSharp.slnx")) {
                    return current
                }
                current = Path.GetDirectoryName(current)
            }
            throw InvalidOperationException("Could not locate repository root containing GSharp.slnx.")
        }

        private func EmitCSharpAssembly(
            source string,
            assemblyName string,
            outputPath string,
            nullable NullableContextOptions,
            extraReferences IReadOnlyList[MetadataReference]? = nil
        ) {
            let tree = CSharpSyntaxTree.ParseText(source)
            let references IReadOnlyList[MetadataReference] = if extraReferences == nil {
                CSharpProjectLoader.RuntimeReferences()
            } else {
                cast[IReadOnlyList[MetadataReference]](
                    CSharpProjectLoader.RuntimeReferences().Concat(extraReferences).ToList()
                )
            }
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{tree},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: nullable)
            )
            let emit = compilation.Emit(outputPath)
            Assert.True(
                emit.Success,
                "C# emit failed for $assemblyName: " + string.Join(Environment.NewLine, emit.Diagnostics)
            )
        }

        private func LoadProject(
            source string,
            assemblyName string,
            nullable NullableContextOptions,
            extraReferences IReadOnlyList[MetadataReference]?
        ) LoadedCSharpProject -> LoadProjectFiles(
            [](string, source string){(assemblyName + ".cs", source)},
            assemblyName,
            nullable,
            extraReferences
        )

        private func LoadProjectFiles(
            files[](string, source string),
            assemblyName string,
            nullable NullableContextOptions,
            extraReferences IReadOnlyList[MetadataReference]?
        ) LoadedCSharpProject {
            let references IReadOnlyList[MetadataReference] = if extraReferences == nil {
                CSharpProjectLoader.RuntimeReferences()
            } else {
                cast[IReadOnlyList[MetadataReference]](
                    CSharpProjectLoader.RuntimeReferences().Concat(extraReferences).ToList()
                )
            }
            let baseProject = CSharpProjectLoader.LoadInMemory(files, references, assemblyName)
            let project = if nullable == NullableContextOptions.Disable {
                baseProject
            } else {
                let enabledComp = baseProject.Compilation.WithOptions(
                    baseProject.Compilation.Options.WithNullableContextOptions(nullable)
                )
                let docs = baseProject
                    .Documents
                    .Select(
                    (d LoadedDocument) -> LoadedDocument(
                        d.FilePath,
                        d.SyntaxTree,
                        enabledComp.GetSemanticModel(d.SyntaxTree)
                    )
                )
                    .ToList()
                LoadedCSharpProject(enabledComp, docs, enabledComp.GetDiagnostics())
            }
            Assert.True(
                project.BoundWithoutErrors,
                "$assemblyName should bind with no C# errors: " + string.Join(
                    Environment.NewLine,
                    project.ErrorDiagnostics
                )
            )
            return project
        }

        private func TranslateSingle(project LoadedCSharpProject, siblings IReadOnlyList[CSharpCompilation]) string {
            let doc = Assert.Single(project.Documents)
            let ctx = TranslationContext(
                project.Compilation,
                doc.SemanticModel,
                doc.FilePath,
                siblingCompilations: siblings,
                repositoryCompilations: siblings
            )
            let unit = CSharpToGSharpTranslator().TranslateDocument(doc, ctx)
            return GSharpPrinter.Print(unit)
        }

        private func CompileLib(
            workDir string,
            fileName string,
            source string,
            assemblyName string,
            referenceDlls IReadOnlyList[string]
        ) string {
            let gsPath = Path.Combine(workDir, fileName)
            let dllPath = Path.Combine(workDir, assemblyName + ".dll")
            File.WriteAllText(gsPath, source)
            let args = List[string]{
                LiteralConstructionRuntimeParity.FindCompiler(),
                "/target:library",
                "/targetframework:net10.0",
                "/assemblyname:" + assemblyName,
                "/out:" + dllPath
            }
            for r in referenceDlls {
                args.Add("/reference:" + r)
            }
            args.Add(gsPath)
            LiteralConstructionRuntimeParity.RunDotnet(args.ToArray(), source)
            return dllPath
        }

        private func CompileExe(
            workDir string,
            name string,
            source string,
            referenceDlls IReadOnlyList[string]
        ) string {
            let gsPath = Path.Combine(workDir, name + ".gs")
            let dllPath = Path.Combine(workDir, name + ".dll")
            File.WriteAllText(gsPath, source)
            let args = List[string]{
                LiteralConstructionRuntimeParity.FindCompiler(),
                "/target:exe",
                "/targetframework:net10.0",
                "/assemblyname:" + name,
                "/out:" + dllPath
            }
            for r in referenceDlls {
                args.Add("/reference:" + r)
            }
            args.Add(gsPath)
            LiteralConstructionRuntimeParity.RunDotnet(args.ToArray(), source)
            return dllPath
        }
    }
}
