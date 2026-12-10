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
}
