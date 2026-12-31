// <copyright file="Issue7067ReadonlyValueReceiversTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Xunit

class Issue7067ReadonlyValueReceiversTests {
    @Fact
    func NullableEnumUpdatesAndToString_PreserveMissingAndPresentValues() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
public enum Flag { First, Second, Third }
public enum Narrow : byte { Zero = 0, Max = 255 }
public class Holder { public Flag? Value; }
public static class Probe {
    public static void Run() {
        var holder = new Holder();
        Console.WriteLine($"[{holder.Value.ToString()}]:{holder.Value++ == null}");
        holder.Value = Flag.First;
        Console.WriteLine($"{holder.Value++}:{holder.Value}:{++holder.Value}");
        Narrow? narrow = Narrow.Max;
        Console.WriteLine($"{narrow++}:{narrow}");
    }
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(Assert.Single(project.Documents))
        )
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "[]:True\nFirst:Second:Third\nMax:Zero",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func FieldLikeEventInitializer_ReportsUnsupportedInsteadOfDroppingHandler() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
public class Probe {
    public static event Action Empty = null;
    public static event Action TypedEmpty = (Action)null, DefaultEmpty = default(Action), SuppressedEmpty = null!;
    public static event Action Ready = () => Console.WriteLine("ready");
    public static void Raise() => Ready();
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        var _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let diagnostic = Assert.Single(context.Diagnostics)
        Assert.Contains("field-like event initializer", diagnostic.Message)
        Assert.Equal(5, diagnostic.Location!!.GetLineSpan().StartLinePosition.Line)
    }

    @Fact
    func MutatingCalls_OnCopiedStorage_DoNotChangeOriginal() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
using System.Collections.Generic;
public struct Meter {
    public int Value;
    public int Move() => ++Value;
    public void Deconstruct(out int a, out int b) { a = ++Value; b = 10; }
}
public struct Holder : IDisposable {
    public Meter Inner;
    public void Dispose() {}
}
public class Owner {
    readonly Meter readOnly;
    Meter writable;
    public Meter GetOnly { get; }
    public Meter InitOnly { get; init; }
    public void Run() {
        var (a, _) = readOnly;
        var (b, _) = readOnly;
        var (c, _) = writable;
        var (d, _) = writable;
        Console.WriteLine($"{a}:{b}:{readOnly.Value}:{c}:{d}:{writable.Value}");
        Console.WriteLine($"{GetOnly.Move()}:{InitOnly.Move()}:{GetOnly.Value}:{InitOnly.Value}");
        foreach (var (_, x) in new List<(int, Holder)> { (1, new Holder()) }) {
            Console.WriteLine($"{x.Inner.Move()}:{x.Inner.Value}");
        }
        using (var x = new Holder()) {
            Console.WriteLine($"{x.Inner.Move()}:{x.Inner.Value}");
        }
        Console.WriteLine($"{writable.Move()}:{writable.Value}");
    }
}
public static class Probe {
    public static void Run() => new Owner().Run();
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(Assert.Single(project.Documents))
        )
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "1:1:0:1:1:0\n1:1:0:0\n1:0\n1:0\n1:1",
            rejectRedundantAssertions: true
        )
    }
}
