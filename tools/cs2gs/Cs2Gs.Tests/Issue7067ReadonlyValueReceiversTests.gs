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
    func InitializedEventsKeepTheirHandlersAndInitializationOrder() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public class Probe {
    public static string Trace = "";
    static int Log(string text) { Trace += text; return 0; }
    static EventHandler Make(string init, string run) {
        Log(init);
        return (sender, args) => Log(run);
    }
    static int BeforeStatic = Log("A");
    public static event EventHandler Global = Make("B", "S");
    static int AfterStatic = Log("C");
    int before = Log("D");
    public event EventHandler Ordered = Make("E", "I");
    public event EventHandler Changed = delegate { };
    int after = Log("F");
    public static event EventHandler Empty = (EventHandler)null;
    public static void RaiseGlobal() { Probe.Global?.Invoke(null, EventArgs.Empty); }
    public void RaiseDirect() {
        Changed(this, EventArgs.Empty);
        this.Changed.Invoke(this, EventArgs.Empty);
    }
    public void RaiseConditional(Probe? other) => other?.Changed?.Invoke(this, EventArgs.Empty);
    public void Raise(Probe other) {
        Ordered?.Invoke(this, EventArgs.Empty);
        other.Changed?.Invoke(this, EventArgs.Empty);
    }
}
public static class Demo {
    public static string Run() {
        Probe.RaiseGlobal();
        var probe = new Probe();
        probe.RaiseDirect();
        probe.RaiseConditional(null);
        probe.RaiseConditional(probe);
        probe.Raise(probe);
        EventHandler added = (sender, args) => Probe.Trace += "X";
        probe.Changed += added;
        probe.Raise(probe);
        probe.Changed -= added;
        probe.Raise(probe);
        return Probe.Trace + ":" + nameof(Probe.Changed);
    }
}
`, expectedOutput: "ABCSDEFIIXI:Changed", nullableContext: Microsoft.CodeAnalysis.NullableContextOptions.Disable)
        Assert.Contains("Interlocked.CompareExchange", printed)
        Assert.DoesNotContain("__cs2gs_event_Empty", printed)
    }

    @Fact
    func ReadOnlyStorageCopiesOnlyWhenTheSourceBodyMayWrite() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public int End => Value + 1;
    public int Compare(Meter other) {
        int delta = End - other.End;
        if (delta == 0) delta = Value - other.Value;
        return delta;
    }
    int Move() => ++Value;
    public int Forward() => Move();
}
public class Owner {
    readonly Meter readOnly;
    public string Run() => $"{readOnly.End}:{readOnly.Compare(new Meter())}:{readOnly.Forward()}:{readOnly.Value}";
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "1:0:1:0")
        Assert.Contains("readOnly.End", printed)
        Assert.Contains("readOnly.Compare(", printed)
        Assert.DoesNotContain("readOnly.Forward()", printed)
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
