// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit

class Issue7246StructReceiverOrderTests {
    @Fact
    func PropertyValuesAndStorageHaveDifferentReceiverSemantics() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public readonly int Read(int argument) => Value * 10 + argument;
}
public struct Box { public Meter Item; }
public class Owner {
    readonly Meter field;
    int fromProperty;
    int fromField;
    public Meter Initial { get; init; }
    public Meter Current { get; set; }
    public static Meter Shared { get; set; }
    public Box Nested { get; set; }
    static Meter Make(int v) => new Meter { Value = v };
    public Owner() {
        Initial = Make(1);
        field = Make(1);
        fromProperty = Initial.Read((Initial = Make(7)).Value);
        fromField = field.Read((field = Make(7)).Value);
    }
    static int ReplaceCurrent(Owner owner) { owner.Current = Make(7); return 7; }
    static int ReplaceShared() { Shared = Make(7); return 7; }
    int ReplaceNested() { Nested = new Box { Item = Make(7) }; return 7; }
    public string Run() {
        Current = Make(1);
        Shared = Make(1);
        var current = Current.Read(ReplaceCurrent(this));
        var shared = Shared.Read(ReplaceShared());
        var other = new Owner { Current = Make(1) };
        var fromOther = other.Current.Read(ReplaceCurrent(other));
        Nested = new Box { Item = Make(1) };
        var nested = Nested.Item.Read(ReplaceNested());
        var local = Make(1);
        var fromLocal = local.Read((local = Make(7)).Value);
        return $"{fromProperty}:{fromField}:{current}:{shared}:{fromOther}:{nested}:{fromLocal}:{Current.Value}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "17:77:17:17:17:17:77:7", strictIl: true)
    }

    @Fact
    func IndexerConditionalAndParenthesizedPropertyReceiversReadByValue() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public readonly int this[int argument] => Value * 10 + argument;
    public readonly int Read(int argument) => Value * 10 + argument;
}
public class Owner {
    public Meter Current { get; set; }
    public static Meter Shared { get; set; }
    static Meter Make(int v) => new Meter { Value = v };
    static int ReplaceCurrent(Owner owner) { owner.Current = Make(7); return 7; }
    static int ReplaceShared() { Shared = Make(7); return 7; }
    int ShadowedByParameter(int current) => Current[ReplaceCurrent(this)] + current;
    public string Run() {
        Current = Make(1);
        var shadowed = ShadowedByParameter(100);
        Current = Make(1);
        var indexed = Current[ReplaceCurrent(this)];
        Shared = Make(1);
        var sharedIndexed = Shared[ReplaceShared()];
        Current = Make(1);
        var wrapped = (Current).Read(ReplaceCurrent(this));
        var other = new Owner { Current = Make(1) };
        var conditional = other?.Current.Read(ReplaceCurrent(other));
        other.Current = Make(1);
        var conditionalIndexed = other?.Current[ReplaceCurrent(other)];
        return $"{shadowed}:{indexed}:{sharedIndexed}:{wrapped}:{conditional}:{conditionalIndexed}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "117:17:17:17:17:17", strictIl: true)
        Assert.Contains("let current = ", translated)
        Assert.DoesNotContain("__", translated)
    }

    @Fact
    func CollidingSnapshotNamesUseTheValueForm() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public readonly int Read(int argument) => Value * 10 + argument;
}
public class Owner {
    public Meter current { get; set; }
    public Meter Default { get; set; }
    public Meter Color { get; set; }
    static Meter Make(int v) => new Meter { Value = v };
    int ReplaceLower() { current = Make(7); return 7; }
    int ReplaceKeyword() { Default = Make(7); return 7; }
    static int ReplaceColor(Owner owner) { owner.Color = Make(7); return 7; }
    public string Run() {
        current = Make(1);
        Default = Make(1);
        var color = new Owner { Color = Make(1) };
        var lower = current.Read(ReplaceLower());
        var keyword = Default.Read(ReplaceKeyword());
        var receiver = color.Color.Read(ReplaceColor(color));
        return $"{lower}:{keyword}:{receiver}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "17:17:17", strictIl: true)
        Assert.Contains("let currentValue = ", translated)
        Assert.Contains("let defaultValue = ", translated)
        Assert.Contains("let colorValue = ", translated)
        Assert.DoesNotContain("__", translated)
    }

    @Fact
    func DefensivePropertyCopiesAndDeconstructionDeriveNames() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public int Bump() => ++Value;
    public void Deconstruct(out int a, out int b) { a = ++Value; b = 10; }
}
public class Owner {
    public Meter Current { get; } = new Meter { Value = 1 };
    public Meter Other { get; set; } = new Meter { Value = 1 };
    public string Run() {
        var bumped = Current.Bump();
        var (a, b) = Other;
        return $"{bumped}:{a}:{b}:{Current.Value}:{Other.Value}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "2:2:10:1:1", strictIl: true)
        Assert.Contains("let current = ", translated)
        Assert.Contains("let other = ", translated)
        Assert.DoesNotContain("__handler", translated)
    }

    @Fact
    func SnapshotNameInUseIsUnsupportedInsteadOfSynthesized() {
        let tree = CSharpSyntaxTree.ParseText(`
public struct Meter {
    public readonly int Read(int argument) => argument;
}
public class Owner {
    public Meter current { get; set; }
    static int Next() => 7;
    public int Run(Owner currentValue) => currentValue.current.Read(Next());
}
`, path: "Snippet.cs")
        let compilation = CSharpCompilation.Create(
            "Snippet7246",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), "Snippet.cs")
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument("Snippet.cs", tree, context.SemanticModel),
                context
            )
        )
        let diagnostic = Assert.Single(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("source-derived local names are not usable here", diagnostic.Message)
        Assert.DoesNotContain("__", printed)
    }
}
