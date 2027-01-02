// <copyright file="Issue7067ReadonlyValueReceiversTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System.Linq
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
        Assert.DoesNotContain("__", printed)
        Assert.DoesNotContain("EmptyHandlers", printed)
    }

    @Fact
    func InitializedEventSubscriptionsBindInsideClosures() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Threading.Tasks;
public class Owner {
    protected string trace = "";
    public int AHandlers;
    public int previousA;
    public event Action A = delegate { };
    public static event Action S = delegate { };
    public void Add() {
        void Local() { A += () => trace += "l"; }
        Local();
        Task.Run(() => { A += () => trace += "t"; }).GetAwaiter().GetResult();
    }
    protected void Fire() => A();
    public static string Static() {
        string value = "";
        Action subscribe = () => S += () => value += "s";
        subscribe();
        S();
        return value;
    }
}
public class Derived : Owner {
    public string Run() {
        Add();
        Action subscribe = () => A += () => trace += "d";
        subscribe();
        Fire();
        return trace + Owner.Static();
    }
}
public static class Demo {
    public static string Run() => new Derived().Run();
}
`, expectedOutput: "ltds", strictIl: true)
        Assert.Contains("AHandlers_2", printed)
        Assert.Contains("previousA_2", printed)
        Assert.DoesNotContain("__", printed)
    }

    @Fact
    func ExchangeOfInitializedEventKeepsDeclaredResultWithoutCheckingNil() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
using System.Threading;
public sealed class Source {
    string trace = "";
    public event Action Changed = delegate { };
    public string Run() {
        Changed += () => trace += "old";
        var old = Interlocked.Exchange(ref Changed, null);
        old();
        var missing = Interlocked.Exchange(ref Changed, null);
        return trace + ":" + ReferenceEquals(missing, null);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`, expectedOutput: "old:True", strictIl: true, nullableContext: Microsoft.CodeAnalysis.NullableContextOptions.Disable)
    }

    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func GenericRefResultKeepsInitializedEventContract(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
using System.Collections.Generic;
using System.Threading;
public sealed class Source {
    string trace = "";
    public event Action Changed = delegate { };
    void H() => trace += "h";
    static T Swap<T>(ref T slot, T value) { T previous = slot; slot = value; return previous; }
    static (T, int) Pair<T>(ref T slot) => (slot, 1);
    static T[] ReadArray<T>(ref T slot) => new[] { slot };
    static List<T> ReadList<T>(ref T slot) => new List<T> { slot };
    static T? Missing<T>(ref T slot) where T : class => null;
    static void Copy<T>(ref T slot, out T value) => value = slot;
    static void Invoke(Action action) => action();
    public string Run() {
        Changed += H;
        var read = Volatile.Read(ref Changed);
        read();
        Action previous = Interlocked.Exchange(ref Changed, H);
        Invoke(previous);
        Invoke(Volatile.Read(ref Changed));
        Swap(ref Changed, H)();
        Interlocked.CompareExchange(ref Changed, H, previous)();
        Pair(ref Changed).Item1();
        ReadArray(ref Changed)[0]();
        ReadList(ref Changed)[0]();
        Copy(ref Changed, out var copy);
        copy();
        return trace + ":" + (Missing(ref Changed) == null);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "hhhhhhhhh:True", strictIl: true, rejectedWarning: "GS0536")
    }

    @Fact
    func WideNullableEnumUpdatesReportUnsupported() {
        let source = `
enum E : long { A = 1 }
enum F : uint { A = 1 }
class Probe {
    void Run(E? e, F? f) {
        e++;
        f += 3000000000U;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let sites = context.Diagnostics.Where(
            (diagnostic TranslationDiagnostic) -> diagnostic.DiagnosticId == "CS2GS-WIDE-ENUM-UPDATE"
        )
        Assert.Equal(
            []string{"e++", "f += 3000000000U"},
            sites.Select(
                (diagnostic TranslationDiagnostic) -> source.Substring(
                    diagnostic.Location!!.SourceSpan.Start,
                    diagnostic.Location!!.SourceSpan.Length
                )
            )
        )
    }

    @Fact
    func InitializedEventReadsKeepTheirTypeWithoutAssertingTheValue() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections.Generic;
public delegate void Trace<T>(T value, int count);
public sealed class Source {
    public event Trace<string> A = delegate { };
    public event EventHandler<string>? G = delegate { };
    static bool IsMissing(Trace<string> callback) => ReferenceEquals(callback, null);
    static T Keep<T>(T value) => value;
    static void Set(ref Trace<string>? slot, Trace<string> callback) => slot = callback;
    IEnumerable<Trace<string>> Items() { yield return A; }
    public string Run() {
        var local = A;
        (Trace<string>, int) tuple = (A, 0);
        Trace<string>[] array = { A };
        local("l", 1);
        tuple.Item1("t", 2);
        array[0]("a", 3);
        Keep(A)("g", 4);
        foreach (var callback in Items()) callback("y", 5);
        G!(this, "s");
        G!.Invoke(this, "m");
        var maybe = G;
        maybe(this, "v");
        Set(ref A, local);
        A("r", 6);
        A = null!;
        return $"{IsMissing(A)}:{ReferenceEquals(Keep(A), null)}:{A == null}";
    }
}
public static class Demo {
    public static string Run() {
        string trace = "";
        var source = new Source();
        Trace<string> handler = (value, count) => trace += value + count;
        source.A += handler;
        source.G += (sender, value) => trace += value;
        var result = source.Run();
        source.A -= handler;
        return trace + ":" + result;
    }
}
`, expectedOutput: "l1t2a3g4y5smvr6:True:True:True", strictIl: true)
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
