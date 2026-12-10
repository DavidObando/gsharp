// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import System
import Xunit

class Issue6053SharedCaptureCellTests {
    @Fact
    func AsyncLiftedHelpers_PreserveReadonlyAddressIdentityAndLiveMutations() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

struct Counter {
    public int Value;
    public void Inc() { Value++; }
    public readonly bool SameThis(in Counter other) =>
        Unsafe.AreSame(ref Unsafe.AsRef(in this), ref Unsafe.AsRef(in other));
}

class P {
    static int anchor;
    static IntPtr saved;
    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }
    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    static async Task<string> RunAsync() {
        int ro = 1;
        int rw = 10;
        Counter c = new Counter { Value = 5 };
        Remember(in ro);
        Action bump = () => { rw += 2; c.Inc(); };
        var result = await First(2);
        return $"{result}|{rw}|{c.Value}|{Same(in ro)}";

        async Task<string> First(int n) {
            await Task.Yield();
            if (n == 0) {
                bump();
                rw++;
                c.Inc();
                return $"{ro}:{Same(in ro)}:{c.SameThis(in c)}:{rw}:{c.Value}";
            }
            return await Second<int>(n - 1);
        }

        async Task<string> Second<T>(int n) {
            await Task.Yield();
            rw += 10;
            return n == 0 ? $"{ro}:{Same(in ro)}" : await First(n - 1);
        }
    }

    static void Main() => Console.Write(RunAsync().GetAwaiter().GetResult());
}`, "1:True:True:23:7|23|7|True", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[int32]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.Contains(
                    "StrongBox[Counter]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "// unsupported:",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func IteratorLiftedHelpers_PreserveReadonlyIdentityAndLazyMutationVisibility() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

class P {
    static int anchor;
    static IntPtr saved;
    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }
    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    static string Run() {
        int ro = 7;
        int rw = 1;
        Remember(in ro);
        var parts = new List<string>();
        using var e = First(2).GetEnumerator();
        while (e.MoveNext()) {
            parts.Add(e.Current);
            rw += 10;
        }
        return string.Join(",", parts) + "|" + rw;

        IEnumerable<string> First(int n) {
            if (n == 0) {
                yield return $"{ro}:{Same(in ro)}:{rw}";
                rw++;
                yield return $"{ro}:{Same(in ro)}:{rw}";
                yield break;
            }
            foreach (var item in Second<int>(n - 1)) {
                yield return item;
            }
        }

        IEnumerable<string> Second<T>(int n) {
            foreach (var item in First(n - 1)) {
                yield return item;
            }
        }
    }

    static void Main() => Console.Write(Run());
}`, "7:True:1,7:True:12|22", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[int32]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "// unsupported:",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func NestedClosuresInLiftedHelpers_PreserveIdentityMutationAndRecursiveCalls() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;

class P {
    static int anchor;
    static IntPtr saved;
    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }
    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    static string Run() {
        int ro = 3;
        int rw = 1;
        Remember(in ro);
        Func<int> captured = () => rw;
        var res = First(2);
        return $"{res}|{captured()}|{rw}|{Same(in ro)}";

        int First(int n) {
            Func<int> step = () => {
                if (!Same(in ro)) throw new Exception("address mismatch");
                if (n == 0) {
                    rw += ro;
                    return rw;
                }
                return Second<int>(n - 1);
            };
            return step();
        }

        int Second<T>(int n) {
            int Inc() {
                rw += 10;
                return n == 0 ? rw : First(n - 1);
            }
            return Inc();
        }
    }

    static void Main() => Console.Write(Run());
}`, "14|14|14|True", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[int32]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "// unsupported:",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func OuterBlockLocalAndValueParameter_InNestedBlockLiftedHelpers_UseSharedCells() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

class P {
    static int anchor;
    static IntPtr saved;
    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }
    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    static async Task<string> Run(int paramVal, bool enter) {
        int outer = 5;
        Remember(in paramVal);
        if (enter) {
            var inner = await First(2);
            return $"{inner}|{outer}|{paramVal}|{Same(in paramVal)}";
            async Task<int> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    outer += paramVal;
                    return Same(in paramVal) ? outer : -1;
                }
                return await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? outer : await First(n - 1);
        }
        return "skipped";
    }

    static void Main() => Console.Write(Run(7, true).GetAwaiter().GetResult());
}`, "12|12|7|True", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[int32]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "// unsupported:",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func LoopPerIterationAndHeaderVariables_PreserveDistinctCaptureSemantics() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;

class Worker {
    public string Run() {
        var perIter = new List<Func<int>>();
        var sharedHeader = new List<Func<int>>();
        var perForEach = new List<Func<int>>();

        for (int i = 0; i < 3; i++) {
            int local = i * 10;
            First(2);
            int First(int n) {
                if (n == 0) {
                    perIter.Add(() => ++local);
                    sharedHeader.Add(() => i);
                    return local;
                }
                return Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? local : First(n - 1);
        }

        foreach (var item in new[] { 100, 200 }) {
            int copy = item;
            Step(2);
            int Step(int n) {
                if (n == 0) {
                    perForEach.Add(() => { copy += item; return copy; });
                    return copy;
                }
                return Next<int>(n - 1);
            }
            int Next<T>(int n) => n == 0 ? item : Step(n - 1);
        }

        return $"{perIter[0]()},{perIter[1]()},{perIter[2]()}|" +
            $"{sharedHeader[0]()},{sharedHeader[1]()},{sharedHeader[2]()}|" +
            $"{perForEach[0]()},{perForEach[1]()}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run());
}`, "1,11,21|3,3,3|200,400")
    }

    @Fact
    func OutVarDeconstructionUninitializedNullableAndPatternCaptures_UseSharedCells() {
        Issue5991WritablePatternTests.AssertParity(`#nullable enable
using System;
using System.Threading.Tasks;

class Node {
    public string Text;
    public Node(string text) { Text = text; }
    public string Read() => Text;
}

class Worker {
    static bool TryMake(out int value) { value = 4; return true; }
    static (int, string) GetPair() => (5, "hi");

    public async Task<string> Run(object input) {
        int late;
        late = 2;
        TryMake(out var outVal);
        var (a, b) = GetPair();
        Node? maybe = new Node("ok");
        Func<string> saved = () => "unset";
        bool Remember(Func<string> f) { saved = f; return true; }

        switch (input) {
            case string p when Remember(() => p):
                var r = await First(2);
                return $"{r}|{saved()}|{late}|{outVal}|{a}|{b}|{(maybe == null ? "nil" : maybe.Read())}";
                async Task<string> First(int n) {
                    await Task.Yield();
                    if (n == 0) {
                        late += outVal + a;
                        (a, b) = (9, "bye");
                        p = "updated";
                        var seen = maybe == null ? "nil" : maybe.Read();
                        maybe = null;
                        return $"{seen}:{p}";
                    }
                    return await Second<int>(n - 1);
                }
                async Task<string> Second<T>(int n) => n == 0 ? p : await First(n - 1);
        }
        return "miss";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run("init").GetAwaiter().GetResult());
}`, "ok:updated|updated|11|4|9|bye|nil")
    }

    @Fact
    func NameCollisionWithUserCellLocalAndUserStrongBoxType_RemainsCollisionFree() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

namespace Demo {
    public class StrongBox { public int Tag = 99; }

    public class Worker {
        public async Task<string> Run() {
            int x = 1;
            int x_cell = 50;
            var box = new StrongBox();
            x = 2;
            var res = await First(2);
            return $"{res}|{x}|{x_cell}|{box.Tag}";
            async Task<int> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    x += x_cell;
                    return x;
                }
                return await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? x : await First(n - 1);
        }
    }

    public class P {
        static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
    }
}`, "52|52|50|99")
    }

    @Fact
    func UnboxablePointerAndFunctionPointerCaptures_RemainLoudGaps() {
        let pointerSource = `using System;
class P {
    public static unsafe int Run() {
        int val = 7;
        int* ptr = &val;
        ptr = &val;
        return First(2);
        int First(int n) {
            int Read() => *ptr;
            return n == 0 ? Read() : Second<int>(n - 1);
        }
        int Second<T>(int n) => n == 0 ? *ptr : First(n - 1);
    }
    static void Main() => Console.Write(Run());
}`
        Issue5991WritablePatternTests.AssertRejectedGap(pointerSource, "7", 8, 9, "First", allowUnsafe: true)

        let fnPtrSource = `using System;
class P {
    static int Target() => 13;
    public static unsafe int Run() {
        delegate*<int> fp = &Target;
        fp = &Target;
        return First(2);
        int First(int n) {
            int Read() => fp();
            return n == 0 ? Read() : Second<int>(n - 1);
        }
        int Second<T>(int n) => n == 0 ? fp() : First(n - 1);
    }
    static void Main() => Console.Write(Run());
}`
        Issue5991WritablePatternTests.AssertRejectedGap(fnPtrSource, "13", 8, 9, "First", allowUnsafe: true)
    }

    @Fact
    func AccessorCatchUsingAndRefReadOnlyAlias_UseSharedCells() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

class Tracked : IDisposable {
    public string Name;
    public bool Disposed;
    public Tracked(string name) { Name = name; }
    public void Dispose() { Disposed = true; }
}

class Worker {
    public string Last = "";
    static void Remember(in Tracked value) { }

    public string Prop {
        set {
            Last = First(2);
            string First(int n) {
                Func<string> read = () => value;
                if (n == 0) {
                    value = read() + "!";
                    return value;
                }
                return Second<int>(n - 1);
            }
            string Second<U>(int n) => n == 0 ? value : First(n - 1);
        }
    }

    public async Task<string> RunAsync() {
        string caught = "none";
        try {
            throw new InvalidOperationException("boom");
        } catch (InvalidOperationException ex) {
            caught = await CatchFirst(2);
            async Task<string> CatchFirst(int n) {
                await Task.Yield();
                if (n == 0) {
                    ex = new InvalidOperationException(ex.Message + "!");
                    return ex.Message;
                }
                return await CatchSecond<int>(n - 1);
            }
            async Task<string> CatchSecond<U>(int n) => n == 0 ? ex.Message : await CatchFirst(n - 1);
        }

        Tracked observed;
        string used;
        {
            using var res = new Tracked("res");
            observed = res;
            Remember(in res);
            used = await UseFirst(2);
            async Task<string> UseFirst(int n) {
                await Task.Yield();
                return n == 0 ? res.Name : await UseSecond<int>(n - 1);
            }
            async Task<string> UseSecond<U>(int n) => n == 0 ? res.Name : await UseFirst(n - 1);
        }

        int anchor = 0;
        int x = 9;
        ref readonly int alias = ref x;
        IntPtr saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in alias));
        var same = Check(2);
        return $"{caught}|{used}:{observed.Disposed}|{same}";

        bool Check(int n) {
            Func<bool> probe = () => {
                ref readonly int inner = ref x;
                return saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in inner));
            };
            return n == 0 ? probe() : CheckSecond<int>(n - 1);
        }
        bool CheckSecond<U>(int n) => n == 0 ? (saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in x))) : Check(n - 1);
    }
}

class P {
    static void Main() {
        var worker = new Worker();
        worker.Prop = "prop";
        Console.Write(worker.Last + "|" + worker.RunAsync().GetAwaiter().GetResult());
    }
}`, "prop!|boom!|res:True|True")
    }

    @Fact
    func ForeachNullableElementReadonlyCapture_PreservesNullableCellType() {
        Issue5991WritablePatternTests.AssertParity(`#nullable enable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

class Worker {
    static void Remember(in string? value) { }
    public async Task<string> Run() {
        var results = new List<string>();
        foreach (string? item in new string?[] { null, "ok" }) {
            Remember(in item);
            results.Add(await First(2));
            async Task<string> First(int n) {
                await Task.Yield();
                return n == 0 ? (item ?? "nil") : await Second<int>(n - 1);
            }
            async Task<string> Second<T>(int n) =>
                n == 0 ? (item ?? "nil") : await First(n - 1);
        }
        return string.Join("|", results);
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "nil|ok", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[string?]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "StrongBox[string]",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func ReadonlyNativeAndPositiveGuardPatterns_MaterializeSharedCell() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

class Worker {
    static int anchor;
    static IntPtr saved;
    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }
    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    static void RememberStr(in string value) { }

    public async Task<string> Run(object a, object b, object c) {
        string r1 = "miss";
        if (a is int p) {
            Remember(in p);
            r1 = await First1(2);
            async Task<string> First1(int n) {
                await Task.Yield();
                return n == 0 ? $"{p}:{Same(in p)}" : await Second1<int>(n - 1);
            }
            async Task<string> Second1<T>(int n) => n == 0 ? $"{p}" : await First1(n - 1);
        }
        string r2 = "miss";
        if (b is int q && q > 0) {
            Remember(in q);
            r2 = First2(2);
            string First2(int n) {
                Func<string> f = () => $"{q}:{Same(in q)}";
                return n == 0 ? f() : Second2<int>(n - 1);
            }
            string Second2<T>(int n) => n == 0 ? $"{q}" : First2(n - 1);
        }
        string r3 = "miss";
        if (c is string s && s.Length > 0) {
            RememberStr(in s);
            r3 = await First3(2);
            async Task<string> First3(int n) {
                await Task.Yield();
                return n == 0 ? s : await Second3<int>(n - 1);
            }
            async Task<string> Second3<T>(int n) => n == 0 ? s : await First3(n - 1);
        }
        return $"{r1}|{r2}|{r3}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run(4, 7, "hi").GetAwaiter().GetResult());
}`, "4:True|7:True|hi")
    }

    @Fact
    func UsingStructAndAsyncUsingResources_DisposeCellStorageDirectly() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

struct MutableDisposable : IDisposable {
    public static List<string> Log = new List<string>();
    public string Tag;
    public int N;
    public void Inc(int delta) { N += delta; }
    public void Dispose() {
        Log.Add($"{Tag}:{N}");
        N += 100;
    }
}

class AsyncResource : IAsyncDisposable {
    public static List<string> Log = new List<string>();
    public int N;
    public async ValueTask DisposeAsync() {
        await Task.Yield();
        Log.Add($"async:{N}");
        N += 100;
    }
}

class Worker {
    public async Task<string> Run() {
        Func<int> readStruct = () => -1;
        Func<int> readAsync = () => -1;
        {
            using var s = new MutableDisposable { Tag = "decl", N = 0 };
            readStruct = () => s.N;
            await First(2);
            async Task<int> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    s.Inc(1);
                    return s.N;
                }
                return await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? s.N : await First(n - 1);
        }
        using (MutableDisposable first = new MutableDisposable { Tag = "a", N = 1 }, second = new MutableDisposable { Tag = "b", N = 2 }) {
            Bump(2);
            int Bump(int n) {
                Func<int> f = () => { first.Inc(10); second.Inc(20); return first.N + second.N; };
                return n == 0 ? f() : Bump2<int>(n - 1);
            }
            int Bump2<T>(int n) => n == 0 ? first.N : Bump(n - 1);
        }
        {
            await using var a = new AsyncResource { N = 3 };
            readAsync = () => a.N;
            await AFirst(2);
            async Task<int> AFirst(int n) {
                await Task.Yield();
                if (n == 0) {
                    a.N = 4;
                    return a.N;
                }
                return await ASecond<int>(n - 1);
            }
            async Task<int> ASecond<T>(int n) => n == 0 ? a.N : await AFirst(n - 1);
        }
        return $"{string.Join(",", MutableDisposable.Log)}|{readStruct()}|{string.Join(",", AsyncResource.Log)}|{readAsync()}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "decl:1,b:22,a:11|101|async:4|104")

        let explicitStructUsingGap = `using System;
using System.Threading.Tasks;
struct ExplicitDisposable : IDisposable {
    public int N;
    public void Inc() { N++; }
    void IDisposable.Dispose() { }
}
class Worker {
    public async Task<int> Run() {
        using var s = new ExplicitDisposable { N = 0 };
        return await First(2);
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) { s.Inc(); return s.N; }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? s.N : await First(n - 1);
    }
}
class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`
        Issue5991WritablePatternTests.AssertRejectedGap(explicitStructUsingGap, "1", 12, 9, "First")
    }

    @Fact
    func OutVarWithCustomInterpolatedStringHandler_UsesSharedCell() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading.Tasks;

[InterpolatedStringHandler]
struct CustomHandler {
    StringBuilder sb;
    public CustomHandler(int literalLength, int formattedCount) {
        sb = new StringBuilder();
    }
    public void AppendLiteral(string s) => sb.Append(s);
    public void AppendFormatted<T>(T value) => sb.Append(value);
    public override string ToString() => sb.ToString();
}

class Worker {
    static string Capture(out int count, [InterpolatedStringHandlerArgument] CustomHandler handler) {
        count = 5;
        return handler.ToString();
    }

    public async Task<string> Run() {
        var text = Capture(out var x, $"n={7}");
        var after = await First(2);
        return $"{text}|{after}|{x}";
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) {
                x += 10;
                return x;
            }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? x : await First(n - 1);
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "n=7|15|15")
    }

    @Fact
    func CatchWhenFilter_SharesInitializedCellWithHandlerAndClosures() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class Worker {
    public async Task<string> Run() {
        Func<string> saved = () => "unset";
        bool Record(Func<string> f, bool accept) { saved = f; return accept; }
        try {
            throw new InvalidOperationException("boom");
        } catch (InvalidOperationException ex) when (Record(() => ex.Message, ex.Message.Length > 0)) {
            var res = await First(2);
            return $"{res}|{saved()}|{ex.Message}";
            async Task<string> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    ex = new InvalidOperationException(ex.Message + "!");
                    return ex.Message;
                }
                return await Second<int>(n - 1);
            }
            async Task<string> Second<T>(int n) => n == 0 ? ex.Message : await First(n - 1);
        }
        return "missed";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "boom!|boom!|boom!")
    }

    @Fact
    func GotoSkippingCellDeclaration_DominatesReachableUses() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

class Worker {
    public async Task<int> RunForward(bool skip) {
        if (skip) goto L;
        int x;
    L:
        x = skip ? 42 : 5;
        return await First(2);
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) {
                x++;
                return x;
            }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? x : await First(n - 1);
    }

    public string RunBackward() {
        var saved = new List<Func<int>>();
        int i = 0;
    Loop:
        int v = i * 10;
        First(2);
        int First(int n) {
            if (n == 0) {
                saved.Add(() => ++v);
                return v;
            }
            return Second<int>(n - 1);
        }
        int Second<T>(int n) => n == 0 ? v : First(n - 1);
        if (++i < 3) goto Loop;
        return $"{saved[0]()},{saved[1]()},{saved[2]()}";
    }
}

class P {
    static void Main() {
        var w = new Worker();
        Console.Write($"{w.RunForward(true).GetAwaiter().GetResult()}|{w.RunForward(false).GetAwaiter().GetResult()}|{w.RunBackward()}");
    }
}`, "43|6|21,22,23")
    }

    @Fact
    func ParamsArrayParameter_UsesArrayCellElementType() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class Worker {
    static void Remember(in int[] values) { }
    public static async Task<string> Run(params int[] p) {
        Remember(in p);
        var sum = await First(2);
        return $"{sum}|{p.Length}";
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) {
                p = new int[] { 9, 8 };
                return p[0] + p[1];
            }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? p.Length : await First(n - 1);
    }
}

class P {
    static void Main() => Console.Write(Worker.Run(1, 2, 3).GetAwaiter().GetResult());
}`, "17|2", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[[]int32]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "StrongBox[int32]",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func LiftedRecursiveHelpersInsideLambdaInStaticMethod_EmitStaticHelpers() {
        Issue5991WritablePatternTests.AssertParity(`using System;

class Worker {
    public static int Run() {
        Func<int> f = () => {
            int x = 1;
            x = 2;
            return First(2);
            int First(int n) {
                Func<int> read = () => { x += 5; return x; };
                return n == 0 ? read() : Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? x : First(n - 1);
        };
        return f();
    }
}

class P {
    static void Main() => Console.Write(Worker.Run());
}`, "7", (
                translated string
            ) -> {
                Assert.DoesNotContain(
                    "this.First",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "this.Second",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func ExpressionBodiedLambdaAndLocalFunction_MaterializeParameterCell() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class Worker {
    public async Task<string> Run() {
        Func<int, Func<Task<int>>> makeLambda = p => async () => {
            p += 1;
            return await First(2);
            async Task<int> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    p += 10;
                    return p;
                }
                return await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? p : await First(n - 1);
        };

        Func<Task<int>> MakeLocal(int q) => async () => {
            q += 2;
            return await LocalFirst(2);
            async Task<int> LocalFirst(int n) {
                await Task.Yield();
                if (n == 0) {
                    q += 20;
                    return q;
                }
                return await LocalSecond<int>(n - 1);
            }
            async Task<int> LocalSecond<T>(int n) => n == 0 ? q : await LocalFirst(n - 1);
        };

        var r1 = await makeLambda(3)();
        var r2 = await MakeLocal(4)();
        return $"{r1}|{r2}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "14|26")
    }

    @Fact
    func UsingWithPublicAndExplicitInterfaceDispose_MatchesCSharpDispatch() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class BothSync : IDisposable {
    public string Log = "";
    public void Dispose() { Log += "public"; }
    void IDisposable.Dispose() { Log += "iface"; }
}

class BothAsync : IAsyncDisposable {
    public string Log = "";
    public async ValueTask DisposeAsync() {
        await Task.Yield();
        Log += "public";
    }
    async ValueTask IAsyncDisposable.DisposeAsync() {
        await Task.Yield();
        Log += "iface";
    }
}

class ExplicitOnlyAsync : IAsyncDisposable {
    public string Log = "";
    async ValueTask IAsyncDisposable.DisposeAsync() {
        await Task.Yield();
        Log += "explicit";
    }
}

class Worker {
    static void RememberSync(in BothSync value) { }
    static void RememberAsync(in BothAsync value) { }
    static void RememberExplicit(in ExplicitOnlyAsync value) { }

    public async Task<string> Run() {
        BothSync sRef;
        BothAsync aRef;
        ExplicitOnlyAsync eRef;
        {
            using var s = new BothSync();
            sRef = s;
            RememberSync(in s);
            await SFirst(2);
            async Task<int> SFirst(int n) {
                await Task.Yield();
                return n == 0 ? s.Log.Length : await SSecond<int>(n - 1);
            }
            async Task<int> SSecond<T>(int n) => n == 0 ? s.Log.Length : await SFirst(n - 1);
        }
        {
            await using var a = new BothAsync();
            aRef = a;
            RememberAsync(in a);
            await AFirst(2);
            async Task<int> AFirst(int n) {
                await Task.Yield();
                return n == 0 ? a.Log.Length : await ASecond<int>(n - 1);
            }
            async Task<int> ASecond<T>(int n) => n == 0 ? a.Log.Length : await AFirst(n - 1);
        }
        {
            await using var e = new ExplicitOnlyAsync();
            eRef = e;
            RememberExplicit(in e);
            await EFirst(2);
            async Task<int> EFirst(int n) {
                await Task.Yield();
                return n == 0 ? e.Log.Length : await ESecond<int>(n - 1);
            }
            async Task<int> ESecond<T>(int n) => n == 0 ? e.Log.Length : await EFirst(n - 1);
        }
        return $"{sRef.Log}|{aRef.Log}|{eRef.Log}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "iface|public|explicit")

        let structBothGap = `using System;
using System.Threading.Tasks;
struct BothStruct : IDisposable {
    public int N;
    public void Inc() { N++; }
    public void Dispose() { }
    void IDisposable.Dispose() { }
}
class Worker {
    public async Task<int> Run() {
        using var s = new BothStruct { N = 0 };
        return await First(2);
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) { s.Inc(); return s.N; }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? s.N : await First(n - 1);
    }
}
class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`
        Issue5991WritablePatternTests.AssertRejectedGap(structBothGap, "1", 13, 9, "First")
    }

    @Fact
    func UsingInitializerSpillAndOutVar_StayOutsideResourceTryScope() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

struct TrackedStruct : IDisposable {
    public static List<string> Log = new List<string>();
    public string Tag;
    public int N;
    public void Inc(int delta) { N += delta; }
    public void Dispose() => Log.Add($"{Tag}:{N}");
}

class Worker {
    static TrackedStruct MakeFromTuple((int, int) pair) =>
        new TrackedStruct { Tag = "spill", N = pair.Item1 + pair.Item2 };
    static TrackedStruct MakeWithOut(out int extra) {
        extra = 7;
        return new TrackedStruct { Tag = "out", N = extra };
    }

    public async Task<string> Run() {
        int a = 0, b = 0;
        {
            using var d = MakeFromTuple((a, b) = (1, 2));
            await First(2);
            async Task<int> First(int n) {
                await Task.Yield();
                if (n == 0) {
                    d.Inc(10);
                    return d.N;
                }
                return await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? d.N : await First(n - 1);
        }
        int finalX = 0;
        {
            using var d2 = MakeWithOut(out var x);
            await OutFirst(2);
            finalX = x;
            async Task<int> OutFirst(int n) {
                await Task.Yield();
                if (n == 0) {
                    x += 5;
                    d2.Inc(x);
                    return d2.N;
                }
                return await OutSecond<int>(n - 1);
            }
            async Task<int> OutSecond<T>(int n) => n == 0 ? x : await OutFirst(n - 1);
        }
        return $"{a}:{b}|{finalX}|{string.Join(",", TrackedStruct.Log)}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "1:2|12|spill:13,out:19")
    }

    @Fact
    func LoopConditionOutVar_AllocatesFreshCellPerIteration() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;

class Worker {
    static bool Try(int n, out int value) {
        value = n;
        return n <= 2;
    }

    public string Run() {
        var whileFns = new List<Func<int>>();
        int i = 0;
        while (Try(++i, out var x)) {
            First(2);
            int First(int n) {
                if (n == 0) {
                    x += 10;
                    whileFns.Add(() => x);
                    return x;
                }
                return Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? x : First(n - 1);
        }

        var forFns = new List<Func<int>>();
        for (int j = 0; Try(++j, out var y); ) {
            ForFirst(2);
            int ForFirst(int n) {
                if (n == 0) {
                    y += 20;
                    forFns.Add(() => y);
                    return y;
                }
                return ForSecond<int>(n - 1);
            }
            int ForSecond<T>(int n) => n == 0 ? y : ForFirst(n - 1);
        }

        return $"{whileFns[0]()}|{whileFns[1]()}|{forFns[0]()}|{forFns[1]()}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run());
}`, "11|12|21|22")
    }

    @Fact
    func GotoSkippingInferredNullableVarDeclaration_PreservesNullableCellType() {
        Issue5991WritablePatternTests.AssertParity(`#nullable enable
using System;
using System.Threading.Tasks;

class Worker {
    static string? Get(bool nil) => nil ? null : "live";

    public async Task<string> Run(bool skip) {
        if (skip) goto L;
        var x = Get(true);
    L:
        x = Get(skip);
        return await First(2);
        async Task<string> First(int n) {
            await Task.Yield();
            return n == 0 ? (x ?? "nil") : await Second<int>(n - 1);
        }
        async Task<string> Second<T>(int n) => n == 0 ? (x ?? "nil") : await First(n - 1);
    }
}

class P {
    static void Main() {
        var w = new Worker();
        Console.Write($"{w.Run(true).GetAwaiter().GetResult()}|{w.Run(false).GetAwaiter().GetResult()}");
    }
}`, "nil|live", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[string?]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "StrongBox[string]",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }

    @Fact
    func GotoSkippingOutVarDeconstructionAndIsPattern_PredeclaresCellsAndPreservesLoopFreshness() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

class Worker {
    static void Produce(out int value) { value = 7; }
    static (int, string) GetPair() => (3, "init");
    static bool TryNext(int n, out int value) { value = n; return n <= 2; }

    public async Task<int> RunOutVar(bool skip) {
        int seen = 0;
        if (skip) goto L;
        Produce(out var x);
        seen = x;
    L:
        x = skip ? 42 : seen + 1;
        return await First(2);
        async Task<int> First(int n) {
            await Task.Yield();
            if (n == 0) { x += 10; return x; }
            return await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) => n == 0 ? x : await First(n - 1);
    }

    public async Task<string> RunDeconstruction(bool skip) {
        int seenA = 0;
        string seenB = "";
        if (skip) goto L;
        var (a, b) = GetPair();
        seenA = a;
        seenB = b;
    L:
        a = skip ? 10 : seenA + 1;
        b = skip ? "skip" : seenB + "!";
        return await First(2);
        async Task<string> First(int n) {
            await Task.Yield();
            if (n == 0) { a += 5; b += "*"; return $"{a}:{b}"; }
            return await Second<int>(n - 1);
        }
        async Task<string> Second<T>(int n) => n == 0 ? $"{a}:{b}" : await First(n - 1);
    }

    public async Task<string> RunIsPattern(bool skip, object obj) {
        string seen = "";
        if (skip) goto L;
        if (obj is string s) { seen = s; }
    L:
        s = skip ? "pat" : seen + "!";
        return await First(2);
        async Task<string> First(int n) {
            await Task.Yield();
            if (n == 0) { s += "*"; return s; }
            return await Second<int>(n - 1);
        }
        async Task<string> Second<T>(int n) => n == 0 ? s : await First(n - 1);
    }

    public async Task<string> RunGuardIsNot(bool skip, object obj) {
        string seen = "";
        if (skip) goto L;
        if (obj is not string g) return "none";
        seen = g;
    L:
        g = skip ? "guard" : seen + "+";
        return await First(2);
        async Task<string> First(int n) {
            await Task.Yield();
            if (n == 0) { g += "!"; return g; }
            return await Second<int>(n - 1);
        }
        async Task<string> Second<T>(int n) => n == 0 ? g : await First(n - 1);
    }

    public string RunLabeledBlockWithLoopOutVar(bool jump) {
        var fns = new List<Func<int>>();
        int i = 0;
        if (jump) goto Done;
        while (TryNext(++i, out var k)) {
            First(2);
            int First(int n) {
                if (n == 0) { k += 10; fns.Add(() => k); return k; }
                return Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? k : First(n - 1);
        }
    Done:
        return $"{fns[0]()},{fns[1]()}";
    }
}

class P {
    static void Main() {
        var w = new Worker();
        Console.Write(
            $"{w.RunOutVar(true).GetAwaiter().GetResult()},{w.RunOutVar(false).GetAwaiter().GetResult()}|" +
            $"{w.RunDeconstruction(true).GetAwaiter().GetResult()},{w.RunDeconstruction(false).GetAwaiter().GetResult()}|" +
            $"{w.RunIsPattern(true, 1).GetAwaiter().GetResult()},{w.RunIsPattern(false, "ok").GetAwaiter().GetResult()}|" +
            $"{w.RunGuardIsNot(true, 1).GetAwaiter().GetResult()},{w.RunGuardIsNot(false, "ok").GetAwaiter().GetResult()}|" +
            $"{w.RunLabeledBlockWithLoopOutVar(false)}"
        );
    }
}`, "52,18|15:skip*,9:init!*|pat*,ok!*|guard!,ok+!|11,12")
    }

    @Fact
    func SyncUsingDerivedHidingDispose_DispatchesViaIDisposable() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class Base : IDisposable {
    public string Log = "";
    public void Dispose() { Log += "base"; }
}

class Derived : Base {
    public new void Dispose() { Log += "derived"; }
}

class Worker {
    static void Remember(in Derived value) { }

    public async Task<string> Run() {
        Derived dRef;
        {
            using var d = new Derived();
            dRef = d;
            Remember(in d);
            await First(2);
            async Task<int> First(int n) {
                await Task.Yield();
                return n == 0 ? d.Log.Length : await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) => n == 0 ? d.Log.Length : await First(n - 1);
        }
        return dRef.Log;
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "base")
    }

    @Fact
    func AwaitUsingAccessiblePatternDisposeAsync_MatchesCSharpLookup() {
        Issue5991WritablePatternTests.AssertParity(`using System;
using System.Threading.Tasks;

class InternalAsync : IAsyncDisposable {
    public string Log = "";
    internal async ValueTask DisposeAsync() {
        await Task.Yield();
        Log += "internal";
    }
    async ValueTask IAsyncDisposable.DisposeAsync() {
        await Task.Yield();
        Log += "iface";
    }
}

class OptionalParamAsync : IAsyncDisposable {
    public string Log = "";
    public async ValueTask DisposeAsync(bool flag = false) {
        await Task.Yield();
        Log += $"opt:{flag}";
    }
    async ValueTask IAsyncDisposable.DisposeAsync() {
        await Task.Yield();
        Log += "iface";
    }
}

class BaseAsync : IAsyncDisposable {
    public string Log = "";
    public async ValueTask DisposeAsync() {
        await Task.Yield();
        Log += "base";
    }
}

class DerivedNewAsync : BaseAsync {
    public new async ValueTask DisposeAsync() {
        await Task.Yield();
        Log += "derived";
    }
}

class PrivateAsync : IAsyncDisposable {
    public string Log = "";
    async ValueTask DisposeAsync() {
        await Task.Yield();
        Log += "private";
    }
    async ValueTask IAsyncDisposable.DisposeAsync() {
        await Task.Yield();
        Log += "iface";
    }
}

class Worker {
    static void Remember1(in InternalAsync value) { }
    static void Remember2(in OptionalParamAsync value) { }
    static void Remember3(in DerivedNewAsync value) { }
    static void Remember4(in PrivateAsync value) { }

    public async Task<string> Run() {
        InternalAsync r1;
        OptionalParamAsync r2;
        DerivedNewAsync r3;
        PrivateAsync r4;
        {
            await using var a = new InternalAsync();
            r1 = a;
            Remember1(in a);
            await F1(2);
            async Task<int> F1(int n) {
                await Task.Yield();
                return n == 0 ? a.Log.Length : await G1<int>(n - 1);
            }
            async Task<int> G1<T>(int n) => n == 0 ? a.Log.Length : await F1(n - 1);
        }
        {
            await using var b = new OptionalParamAsync();
            r2 = b;
            Remember2(in b);
            await F2(2);
            async Task<int> F2(int n) {
                await Task.Yield();
                return n == 0 ? b.Log.Length : await G2<int>(n - 1);
            }
            async Task<int> G2<T>(int n) => n == 0 ? b.Log.Length : await F2(n - 1);
        }
        {
            await using var c = new DerivedNewAsync();
            r3 = c;
            Remember3(in c);
            await F3(2);
            async Task<int> F3(int n) {
                await Task.Yield();
                return n == 0 ? c.Log.Length : await G3<int>(n - 1);
            }
            async Task<int> G3<T>(int n) => n == 0 ? c.Log.Length : await F3(n - 1);
        }
        {
            await using var d = new PrivateAsync();
            r4 = d;
            Remember4(in d);
            await F4(2);
            async Task<int> F4(int n) {
                await Task.Yield();
                return n == 0 ? d.Log.Length : await G4<int>(n - 1);
            }
            async Task<int> G4<T>(int n) => n == 0 ? d.Log.Length : await F4(n - 1);
        }
        return $"{r1.Log}|{r2.Log}|{r3.Log}|{r4.Log}";
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "internal|opt:False|derived|iface")
    }

    @Fact
    func NullableSuppressedNullLocalWithTransitiveLiftedHelper_UnifiesCellElementType() {
        Issue5991WritablePatternTests.AssertParity(`#nullable enable
using System;
using System.Threading.Tasks;

class D {
    public int V = 7;
}

class Worker {
    static void Remember(in D value) { }

    public async Task<int> Run() {
        D d = null!;
        Remember(in d);
        return await A(2);
        async Task<int> A(int n) {
            await Task.Yield();
            return n == 0 ? (d?.V ?? 9) : await B<int>(n - 1);
        }
        async Task<int> B<T>(int n) => n == 0 ? 1 : await A(n - 1);
    }
}

class P {
    static void Main() => Console.Write(new Worker().Run().GetAwaiter().GetResult());
}`, "9", (
                translated string
            ) -> {
                Assert.Contains(
                    "StrongBox[D?]",
                    translated,
                    StringComparison.Ordinal
                )
                Assert.DoesNotContain(
                    "StrongBox[D]",
                    translated,
                    StringComparison.Ordinal
                )
            })
    }
}
