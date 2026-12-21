// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6053: shared `StrongBox[T]` capture cells for lifted recursive local
/// functions that suspend (`async` / iterator) or recapture outer storage inside
/// nested closures. Every test runs native C# and the actual `cs2gs migrate` +
/// `gsc` + strict `ilverify` pipeline, comparing exact stdout bytes (ADR-0154).
class Issue6053SharedCaptureCellTests {
    @Fact
    func AsyncRecursiveLift_ReadonlyAddressExposure_PreservesAliasIdentityAcrossAwait() {
        let source = `using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

public class C {
    static int anchor;
    static IntPtr saved;

    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }

    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    public async Task<string> Run() {
        int x = 1;
        Remember(in x);
        bool sameBefore = Same(in x);
        string fromHelpers = await First(2);
        bool sameAfter = Same(in x);
        return $"{sameBefore}|{fromHelpers}|{sameAfter}";

        async Task<string> First(int n) {
            await Task.Yield();
            bool sameHere = Same(in x);
            return n == 0 ? $"{sameHere}:{x}" : $"{sameHere}:" + await Second<int>(n - 1);
        }

        async Task<string> Second<T>(int n) {
            await Task.Yield();
            bool sameHere = Same(in x);
            return n == 0 ? $"{sameHere}:{x}" : $"{sameHere}:" + await First(n - 1);
        }
    }

    public static void Main() => Console.Write(new C().Run().GetAwaiter().GetResult());
}`
        AssertParity(
            source,
            "True|True:True:True:1|True",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.Contains("Remember(in __cell_x.Value)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("in x int32", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("ref x int32", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func AsyncRecursiveLift_WrittenCapture_PreservesMutationVisibilityAcrossAwait() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    public async Task<string> Run() {
        int x = 1;
        x += 2;
        int fromHelpers = await First(2);
        x += 100;
        return $"{fromHelpers}|{x}";

        async Task<int> First(int n) {
            await Task.Yield();
            x += 10;
            return n == 0 ? x : await Second<int>(n - 1);
        }

        async Task<int> Second<T>(int n) {
            await Task.Yield();
            x += 20;
            return n == 0 ? x : await First(n - 1);
        }
    }

    public static void Main() => Console.Write(new C().Run().GetAwaiter().GetResult());
}`
        AssertParity(
            source,
            "43|143",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func IteratorRecursiveLift_WrittenAndReadonlyCaptures_PreserveMutationsAndIdentity() {
        let source = `using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

public class C {
    static int anchor;
    static IntPtr saved;

    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }

    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    public string Run() {
        int x = 1;
        int r = 7;
        Remember(in r);
        var items = new List<string>();
        foreach (string item in First(2)) {
            items.Add(item);
            x += 5;
        }
        return string.Join(",", items) + $"|end={x}|same={Same(in r)}";

        IEnumerable<string> First(int n) {
            x += 1;
            yield return $"F{n}:{x}:{Same(in r)}";
            if (n > 0) {
                foreach (string item in Second<int>(n - 1)) {
                    yield return item;
                }
            }
        }

        IEnumerable<string> Second<T>(int n) {
            x += 2;
            yield return $"S{n}:{x}:{Same(in r)}";
            if (n > 0) {
                foreach (string item in First(n - 1)) {
                    yield return item;
                }
            }
        }
    }

    public static void Main() => Console.Write(new C().Run());
}`
        AssertParity(
            source,
            "F2:2:True,S1:9:True,F0:15:True|end=20|same=True",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_r = StrongBox[int32](7)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func NestedClosureInLiftedHelper_PreservesEscapingMutationsAndAliasIdentity() {
        let source = `using System;
using System.Runtime.CompilerServices;

class P {
    static int anchor;
    static IntPtr saved;

    static void Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
    }

    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    public static string Run() {
        int x = 1;
        int r = 9;
        Remember(in r);
        Func<(int, bool)> probe = First(2);
        var before = probe();
        x += 40;
        var after = probe();
        return $"{before.Item1}:{before.Item2}|{after.Item1}:{after.Item2}|{x}|{Same(in r)}";

        Func<(int, bool)> First(int n) {
            x++;
            Func<(int, bool)> read = () => (x, Same(in r));
            return n == 0 ? read : Second<int>(n - 1);
        }

        Func<(int, bool)> Second<T>(int n) {
            x += 2;
            return n == 0 ? () => (x, Same(in r)) : First(n - 1);
        }
    }

    static void Main() => Console.Write(Run());
}`
        AssertParity(
            source,
            "5:True|45:True|45|True",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_r = StrongBox[int32](9)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func LoopScopedCapturedLocal_AllocatesDistinctCellPerIteration() {
        let source = `using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

class P {
    static int anchor;

    static IntPtr Offset(in int value) =>
        Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    public static string Run() {
        var readers = new List<Func<(int, IntPtr)>>();
        var offsets = new List<IntPtr>();
        for (int i = 0; i < 3; i++) {
            int x = i * 10;
            x += 1;
            IntPtr here = Offset(in x);
            offsets.Add(here);
            readers.Add(First(1));
            x += 2;

            Func<(int, IntPtr)> First(int n) {
                Func<(int, IntPtr)> read = () => (x, Offset(in x));
                return n == 0 ? read : Second<int>(n - 1);
            }

            Func<(int, IntPtr)> Second<T>(int n) =>
                n == 0 ? () => (x, Offset(in x)) : First(n - 1);
        }

        var values = new List<string>();
        for (int i = 0; i < 3; i++) {
            var (val, off) = readers[i]();
            values.Add($"{val}:{off == offsets[i]}");
        }
        bool distinct01 = offsets[0] != offsets[1];
        bool distinct12 = offsets[1] != offsets[2];
        bool distinct02 = offsets[0] != offsets[2];
        return string.Join(",", values) + $"|{distinct01}:{distinct12}:{distinct02}";
    }

    static void Main() => Console.Write(Run());
}`
        AssertParity(
            source,
            "3:True,13:True,23:True|True:True:True",
            (translated string) -> {
                Assert.Contains("StrongBox[int32]", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func ByValueOuterParameter_AndUninitializedAndNullableLocals_PreserveNameOfAndSemantics() {
        let source = `using System;
using System.Threading.Tasks;

#nullable enable
public class C {
    public async Task<string> Run(int param, bool branch) {
        int uninit;
        string? note = null;
        string paramName = nameof(param);
        string uninitName = nameof(uninit);
        param += 5;
        uninit = 10;
        if (branch) {
            note = "ok";
            return await First(1);

            async Task<string> First(int n) {
                await Task.Yield();
                param += 1;
                uninit += 2;
                return n == 0
                    ? $"{paramName}={param}:{uninitName}={uninit}:{note ?? "nil"}:{nameof(param)}"
                    : await Second<int>(n - 1);
            }

            async Task<string> Second<T>(int n) {
                await Task.Yield();
                param += 3;
                uninit += 4;
                return n == 0
                    ? $"{paramName}={param}:{uninitName}={uninit}:{note ?? "nil"}:{nameof(param)}"
                    : await First(n - 1);
            }
        }
        return $"{paramName}={param}:{uninitName}={uninit}:{note ?? "nil"}";
    }

    public static void Main() {
        var c = new C();
        Console.Write(c.Run(1, true).GetAwaiter().GetResult() + ";" + c.Run(1, false).GetAwaiter().GetResult());
    }
}`
        AssertParity(
            source,
            "param=10:uninit=16:ok:param;param=6:uninit=10:nil",
            (translated string) -> {
                Assert.Contains("let __cell_param = StrongBox[int32](param)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_uninit = StrongBox[int32]()", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_note = StrongBox[string?](nil)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("__cell_param.Value\"", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            },
            nullableEnable: true
        )
    }

    @Fact
    func CellNameCollision_WithExistingSourceLocal_AllocatesDeterministicSuffix() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    public async Task<int> Run() {
        int __cell_x = 100;
        int x = 1;
        x += 4;
        return __cell_x + await First(1);

        async Task<int> First(int n) {
            await Task.Yield();
            x += 2;
            return n == 0 ? x : await Second<int>(n - 1);
        }

        async Task<int> Second<T>(int n) {
            await Task.Yield();
            x += 3;
            return n == 0 ? x : await First(n - 1);
        }
    }

    public static void Main() => Console.Write(new C().Run().GetAwaiter().GetResult());
}`
        AssertParity(
            source,
            "110",
            (translated string) -> {
                Assert.Contains("let __cell_x = 100", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_x_2 = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func FieldInitializerLambda_WithNestedBlockLiftedPair_PreRegistersSharedCell() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    public Func<Task<int>> RunField = async () => {
        int x = 1;
        x += 4;
        if (x > 0) {
            return await First(1);
            async Task<int> First(int n) {
                await Task.Yield();
                x += 2;
                return n == 0 ? x : await Second<int>(n - 1);
            }
            async Task<int> Second<T>(int n) {
                await Task.Yield();
                x += 3;
                return n == 0 ? x : await First(n - 1);
            }
        }
        return x;
    };

    public Func<int> RunProp { get; } = () => {
        int y = 2;
        y += 3;
        if (y > 0) {
            return FirstP(1);
            int FirstP(int n) {
                Func<int> read = () => y;
                return n == 0 ? read() : SecondP<int>(n - 1);
            }
            int SecondP<T>(int n) {
                y += 10;
                return n == 0 ? y : FirstP(n - 1);
            }
        }
        return y;
    };

    public static void Main() {
        var c = new C();
        Console.Write($"{c.RunField().GetAwaiter().GetResult()}|{c.RunProp()}");
    }
}`
        AssertParity(
            source,
            "10|15",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_y = StrongBox[int32](2)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func ExpressionBodiedLambdaAndLocalFunction_WithCellParameter_AllocateSharedCell() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    public static Func<int, Func<Task<int>>> MakeFromLambda = p => async () => {
        p += 5;
        return await First(1);
        async Task<int> First(int n) {
            await Task.Yield();
            p += 1;
            return n == 0 ? p : await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) {
            await Task.Yield();
            p += 2;
            return n == 0 ? p : await First(n - 1);
        }
    };

    public static int Run() {
        int a = MakeFromLambda(10)().GetAwaiter().GetResult();
        Func<int> MakeFromLocal(int q) => () => {
            q += 7;
            return FirstL(1);
            int FirstL(int n) {
                Func<int> read = () => q;
                return n == 0 ? read() : SecondL<int>(n - 1);
            }
            int SecondL<T>(int n) {
                q += 3;
                return n == 0 ? q : FirstL(n - 1);
            }
        };
        int b = MakeFromLocal(20)();
        return a * 100 + b;
    }

    public static void Main() => Console.Write(Run());
}`
        AssertParity(
            source,
            "1830",
            (translated string) -> {
                Assert.Contains("let __cell_p = StrongBox[int32](p)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_q = StrongBox[int32](q)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func SelfReferencingLocalInitializer_OutSelfAndEmbeddedWrite_AllocatesCellBeforeInit() {
        let source = `using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

#nullable enable
public class C {
    static int anchor;
    static IntPtr saved;

    static int Init(out int target) {
        target = 10;
        saved = Unsafe.ByteOffset(ref anchor, ref target);
        return 20;
    }

    static bool Same(in int value) =>
        saved == Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));

    static string InitString(out string target) {
        target = "temp";
        return target + ":done";
    }

    public async Task<string> Run() {
        int x = Init(out x);
        int y = (y = 5) + 1;
        string s = InitString(out s);
        s += "!";
        return await First(1);

        async Task<string> First(int n) {
            await Task.Yield();
            x += 1;
            y += 2;
            return n == 0 ? $"{x}:{Same(in x)}:{y}:{s}" : await Second<int>(n - 1);
        }

        async Task<string> Second<T>(int n) {
            await Task.Yield();
            x += 3;
            y += 4;
            return n == 0 ? $"{x}:{Same(in x)}:{y}:{s}" : await First(n - 1);
        }
    }

    public static void Main() => Console.Write(new C().Run().GetAwaiter().GetResult());
}`
        AssertParity(
            source,
            "24:True:12:temp:done!",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32]()", translated, StringComparison.Ordinal)
                Assert.Contains("__cell_x.Value = Init(&__cell_x.Value)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_y = StrongBox[int32]()", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_s = StrongBox[string]()", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            },
            nullableEnable: true
        )
    }

    @Fact
    func FailClosed_ConstructorParameterCapturedInBaseInitializer_ReportsGap() {
        let source = `using System;

public class Base {
    public readonly Func<int> Read;
    public Base(Func<int> read) { Read = read; }
}

public class Derived : Base {
    public readonly int Result;

    public Derived(int p) : base(() => p) {
        p += 10;
        int fromHelper = First(1);
        Result = Read() * 100 + fromHelper;
        int First(int n) {
            Func<int> read = () => p;
            return n == 0 ? read() : Second<int>(n - 1);
        }
        int Second<T>(int n) {
            p += 2;
            return n == 0 ? p : First(n - 1);
        }
    }

    public static void Main() => Console.Write(new Derived(1).Result);
}`
        AssertRejectedGap(source, "1313", 15, 9, "First")
    }

    @Fact
    func FailClosed_ConstructorValueTypeMemberAddressInBaseInitializer_ReportsGap() {
        let source = `using System;
using System.Runtime.CompilerServices;

public struct Box {
    public int Value;
}

public class Base {
    static int anchor;
    static IntPtr saved;

    protected static int Remember(in int value) {
        saved = Unsafe.ByteOffset(ref anchor, ref Unsafe.AsRef(in value));
        return value;
    }

    public readonly int Initial;
    public Base(int initial) { Initial = initial; }
}

public class Derived : Base {
    public readonly string Result;

    public Derived(Box p) : base(Remember(in p.Value)) {
        p.Value += 10;
        Result = $"{Initial}:{First(1)}";
        int First(int n) {
            Func<int> read = () => p.Value;
            return n == 0 ? read() : Second<int>(n - 1);
        }
        int Second<T>(int n) {
            p.Value += 2;
            return n == 0 ? p.Value : First(n - 1);
        }
    }

    public static void Main() => Console.Write(new Derived(new Box { Value = 1 }).Result);
}`
        AssertRejectedGap(source, "1:13", 27, 9, "First")
    }

    @Fact
    func ConstructorNameOfValueTypeMemberInBaseInitializer_StillUsesSharedCell() {
        let source = `using System;

public struct Box {
    public int Value;
}

public class Base {
    public readonly string Name;
    public Base(string name) { Name = name; }
}

public class Derived : Base {
    public readonly string Result;

    public Derived(Box p) : base(nameof(p.Value)) {
        p.Value += 10;
        Result = $"{Name}:{First(1)}";
        int First(int n) {
            Func<int> read = () => p.Value;
            return n == 0 ? read() : Second<int>(n - 1);
        }
        int Second<T>(int n) {
            p.Value += 2;
            return n == 0 ? p.Value : First(n - 1);
        }
    }

    public static void Main() => Console.Write(new Derived(new Box { Value = 1 }).Result);
}`
        AssertParity(
            source,
            "Value:13",
            (translated string) -> {
                Assert.Contains("let __cell_p = StrongBox[Box](p)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func SelfReferencingLocalInitializer_CallingLiftedHelperCapturingLocal_AllocatesCellBeforeInit() {
        let source = `using System;

public class C {
    static int InitLoop(out int value) {
        value = 1;
        return 4;
    }

    public string Run() {
        int x = First(2);
        int sum = 0;
        for (int i = InitLoop(out i); i < 15; i += 5) {
            sum += FirstLoop(2);

            int FirstLoop(int n) {
                Func<int> read = () => i;
                return n == 0 ? read() : SecondLoop<int>(n - 1);
            }

            int SecondLoop<T>(int n) {
                i += 1;
                return n == 0 ? i : FirstLoop(n - 1);
            }
        }
        return $"{x}|{sum}";

        int First(int n) {
            Func<int> write = () => { x = 10; return 12; };
            return n == 0 ? write() : Second<int>(n - 1);
        }

        int Second<T>(int n) => n == 0 ? 7 : First(n - 1);
    }

    public static void Main() => Console.Write(new C().Run());
}`
        AssertParity(
            source,
            "12|16",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32]()", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_i = StrongBox[int32]()", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func CellNameCollision_WithLiftedHelperAndNestedLambdaParameters_AllocatesUniqueName() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    public async Task<string> Run() {
        int x = 1;
        x += 4;
        int fromAsync = await First(2, 100);
        return $"{fromAsync}|{x}";

        async Task<int> First(int n, int __cell_x) {
            await Task.Yield();
            Func<int, int> add = (__cell_x_2) => x + __cell_x + __cell_x_2;
            x += 2;
            return n == 0 ? add(1000) : await Second<int>(n - 1, __cell_x);
        }

        async Task<int> Second<T>(int n, int __cell_x) {
            await Task.Yield();
            x += 3;
            return n == 0 ? x + __cell_x : await First(n - 1, __cell_x);
        }
    }

    public static void Main() => Console.Write(new C().Run().GetAwaiter().GetResult());
}`
        AssertParity(
            source,
            "1112|12",
            (translated string) -> {
                Assert.Contains("let __cell_x_3 = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func ParamsArrayParameter_InLocalFunctionAndMethod_BoxesArrayStorageType() {
        let source = `using System;

public class C {
    public static string Run(params int[] outer) {
        outer[0] += 1;
        outer = new[] { outer[0], 20 };
        int fromMethod = FirstM(2);

        int Inner(params int[] xs) {
            xs = new[] { xs[0] + 2, xs[1] + 3 };
            return FirstI(2);

            int FirstI(int n) {
                Func<int> read = () => xs[0] + xs[1];
                return n == 0 ? read() : SecondI<int>(n - 1);
            }

            int SecondI<T>(int n) {
                xs[0] += 10;
                return n == 0 ? xs[0] : FirstI(n - 1);
            }
        }

        int FirstM(int n) {
            Func<int> read = () => outer[0] + outer[1];
            return n == 0 ? read() : SecondM<int>(n - 1);
        }

        int SecondM<T>(int n) {
            outer[1] += 5;
            return n == 0 ? outer[1] : FirstM(n - 1);
        }

        return $"{fromMethod}|{Inner(1, 2)}";
    }

    public static void Main() => Console.Write(Run(3, 4));
}`
        AssertParity(
            source,
            "29|18",
            (translated string) -> {
                Assert.Contains("let __cell_outer = StrongBox[[]int32](outer)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_xs = StrongBox[[]int32](xs)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func StaticCallableInsideInstanceMethod_LiftsNestedRecursivePairAsStatic() {
        let source = `using System;

public class C {
    public string Run() {
        return $"{Outer(1)}|{DirectStatic()}";

        static int Outer(int k) {
            if (k > 0) {
                return OuterHelper<int>(k - 1);
            }
            Func<int> runStatic = static () => {
                int x = 1;
                x += 4;
                return First(2);
                int First(int n) {
                    Func<int> read = () => x;
                    return n == 0 ? read() : Second<int>(n - 1);
                }
                int Second<T>(int n) {
                    x += 2;
                    return n == 0 ? x : First(n - 1);
                }
            };
            Func<int> runNested = () => {
                int z = 2;
                z += 3;
                return FirstN(2);
                int FirstN(int n) {
                    Func<int> read = () => z;
                    return n == 0 ? read() : SecondN<int>(n - 1);
                }
                int SecondN<T>(int n) {
                    z += 6;
                    return n == 0 ? z : FirstN(n - 1);
                }
            };
            return runStatic() * 100 + runNested();
        }

        static int OuterHelper<T>(int k) => Outer(k);

        int DirectStatic() {
            Func<int> run = static () => {
                int y = 3;
                y += 1;
                return FirstD(2);
                int FirstD(int n) {
                    Func<int> read = () => y;
                    return n == 0 ? read() : SecondD<int>(n - 1);
                }
                int SecondD<T>(int n) {
                    y += 5;
                    return n == 0 ? y : FirstD(n - 1);
                }
            };
            return run();
        }
    }

    public static void Main() => Console.Write(new C().Run());
}`
        AssertParity(
            source,
            "711|9",
            (translated string) -> {
                Assert.Contains("let __cell_x = StrongBox[int32](1)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_z = StrongBox[int32](2)", translated, StringComparison.Ordinal)
                Assert.Contains("let __cell_y = StrongBox[int32](3)", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("this.First(", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("this.FirstN(", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("this.FirstD(", translated, StringComparison.Ordinal)
                Assert.DoesNotContain("// unsupported:", translated, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func FailClosed_PatternVariable_InNestedClosureLiftedHelper_ReportsGap() {
        let source = `using System;

public class C {
    public static int Run(object input) {
        if (input is int p) {
            p += 1;
            return First(1);
            int First(int n) {
                Func<int> read = () => p;
                return n == 0 ? read() : Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? p : First(n - 1);
        }
        return 0;
    }

    public static void Main() => Console.Write(Run(5));
}`
        AssertRejectedGap(source, "6", 8, 13, "First")
    }

    @Fact
    func FailClosed_UsingLocal_InAsyncLiftedHelper_ReportsGap() {
        let source = `using System;
using System.Threading.Tasks;

public sealed class Box : IDisposable {
    public int Value = 7;
    public void Dispose() { }
}

public class C {
    static void Remember(in Box value) { }

    public static async Task<int> Run() {
        using var b = new Box();
        Remember(in b);
        return await First(1);
        async Task<int> First(int n) {
            await Task.Yield();
            return n == 0 ? b.Value : await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) {
            await Task.Yield();
            return n == 0 ? b.Value : await First(n - 1);
        }
    }

    public static void Main() => Console.Write(Run().GetAwaiter().GetResult());
}`
        AssertRejectedGap(source, "7", 16, 9, "First")
    }

    @Fact
    func FailClosed_ForEachVariable_InNestedClosureLiftedHelper_ReportsGap() {
        let source = `using System;

public class C {
    static void Remember(in int value) { }

    public static int Run() {
        foreach (int item in new[] { 4 }) {
            Remember(in item);
            return First(1);
            int First(int n) {
                Func<int> read = () => item;
                return n == 0 ? read() : Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? item : First(n - 1);
        }
        return 0;
    }

    public static void Main() => Console.Write(Run());
}`
        AssertRejectedGap(source, "4", 10, 13, "First")
    }

    @Fact
    func FailClosed_OutVarLocal_InAsyncLiftedHelper_ReportsGap() {
        let source = `using System;
using System.Threading.Tasks;

public class C {
    static void Init(out int value) { value = 9; }

    public static async Task<int> Run() {
        Init(out int r);
        r += 1;
        return await First(1);
        async Task<int> First(int n) {
            await Task.Yield();
            return n == 0 ? r : await Second<int>(n - 1);
        }
        async Task<int> Second<T>(int n) {
            await Task.Yield();
            return n == 0 ? r : await First(n - 1);
        }
    }

    public static void Main() => Console.Write(Run().GetAwaiter().GetResult());
}`
        AssertRejectedGap(source, "10", 11, 9, "First")
    }

    @Fact
    func FailClosed_PointerLocal_InNestedLocalFunctionLiftedHelper_ReportsGap() {
        let source = `using System;

public class C {
    public static unsafe int Run() {
        int v = 42;
        int* p = &v;
        p = &v;
        return First(1);
        int First(int n) {
            int Read() => *p;
            return n == 0 ? Read() : Second<int>(n - 1);
        }
        int Second<T>(int n) => n == 0 ? *p : First(n - 1);
    }

    public static void Main() => Console.Write(Run());
}`
        AssertRejectedGap(source, "42", 9, 9, "First", allowUnsafe: true)
    }

    @Theory
    @InlineData("ref int p", "p += 1;")
    @InlineData("in int p", "Remember(in p);")
    func FailClosed_CallerByRefParameter_NeverBoxesIntoStrongBox(parameter string, exposure string) {
        let (printed, diagnostics) = TranslateAllowingCSharpErrors(`using System;
using System.Threading.Tasks;

namespace Demo {
    public class C {
        static void Remember(in int value) { }
        public Task<int> Run(PARAM) {
            EXPOSURE
            return First(1);
            async Task<int> First(int n) =>
                n == 0 ? p : await Second<int>(n - 1);
            async Task<int> Second<T>(int n) =>
                n == 0 ? p : await First(n - 1);
        }
    }
}`.Replace("PARAM", parameter).Replace("EXPOSURE", exposure))
        Assert.NotEmpty(diagnostics)
        Assert.Contains(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.Contains(
            "// unsupported: suspending recursive local function 'First' requires a ref capture",
            printed,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("StrongBox", printed, StringComparison.Ordinal)
    }

    @Fact
    func FailClosed_RefStructLocal_NeverBoxesIntoStrongBox() {
        let (printed, diagnostics) = TranslateAllowingCSharpErrors(`using System;

namespace Demo {
    ref struct Bag { public int Value; }
    public class C {
        public static int Run() {
            Bag b = new Bag { Value = 3 };
            b.Value = 4;
            return First(1);
            int First(int n) {
                Func<int> read = () => b.Value;
                return n == 0 ? read() : Second<int>(n - 1);
            }
            int Second<T>(int n) => n == 0 ? b.Value : First(n - 1);
        }
    }
}`)
        Assert.NotEmpty(diagnostics)
        Assert.Contains(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.Contains(
            "// unsupported: lifted recursive local function 'First' captures a ref parameter in a nested closure",
            printed,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("StrongBox", printed, StringComparison.Ordinal)
    }

    shared {
        private func TranslateAllowingCSharpErrors(source string)(
            Printed string,
            Diagnostics IReadOnlyList[TranslationDiagnostic]
        ) {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return (GSharpPrinter.Print(unit), context.Diagnostics.ToList())
        }

        private func AssertRejectedGap(
            source string,
            expectedNative string,
            expectedLine int32,
            expectedColumn int32,
            expectedSnippet string,
            allowUnsafe bool = false
        ) {
            let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
            let directory = Path.Combine(AppContext.BaseDirectory, "issue-6053", Guid.NewGuid().ToString("N"))
            let input = Path.Combine(directory, "input")
            let output = Path.Combine(directory, "output")
            let artifactsRoot = Path.Combine(directory, "migration")
            Directory.CreateDirectory(input)
            try {
                GsharpTestProjectRunner.WriteIsolationBoundary(input)
                let unsafeProp = if allowUnsafe {
                    "\n    <AllowUnsafeBlocks>true</AllowUnsafeBlocks>"
                } else {
                    ""
                }
                File.WriteAllText(Path.Combine(input, "Probe.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>` + unsafeProp + `
  </PropertyGroup>
</Project>`)
                File.WriteAllText(Path.Combine(input, "Probe.cs"), source)
                Run("git", []string{"init", "--quiet", input}, root)
                Run(
                    "dotnet",
                    []string{
                        "build",
                        Path.Combine(input, "Probe.csproj"),
                        "-c",
                        "Release",
                        "--nologo",
                        "-nodeReuse:false",
                        "-p:UseSharedCompilation=false"
                    },
                    root
                )
                let native = RunProgram(Path.Combine(input, "bin", "Release", "net10.0", "Probe.dll"))
                Assert.NotEmpty(native)
                Assert.Equal(Encoding.UTF8.GetBytes(expectedNative), native)
                let migration = ProcessRunner.Run(
                    "dotnet",
                    []string{
                        BuildTool("Cs2Gs.Cli", "cs2gs.dll"),
                        "migrate",
                        "--corpus",
                        input,
                        "--out",
                        output,
                        "--artifacts",
                        artifactsRoot,
                        "--translate-only",
                        "--no-format",
                        "--sdk-version",
                        SdkPin.ReadGlobalJsonPin(root)!!
                    },
                    root
                )
                Assert.False(migration.TimedOut, migration.Output)
                Assert.NotEqual(0, migration.ExitCode)
                let runJson = Assert.Single(Directory.GetFiles(artifactsRoot, "run.json", SearchOption.AllDirectories))
                let artifacts = GapLedger.LoadRunArtifacts(Path.GetDirectoryName(runJson)!!)
                Assert.NotEmpty(artifacts)
                Assert.All(
                    artifacts,
                    (artifact TriageArtifact) -> {
                        Assert.Equal("CS2GS-GAP", artifact.Diagnostic!!.Id)
                        Assert.Equal("error", artifact.Diagnostic!!.Severity)
                        Assert.Equal("LocalFunctionStatement", artifact.OffendingCSharpConstruct!!.Kind)
                    }
                )
                Assert.Contains(
                    artifacts,
                    (artifact TriageArtifact) -> artifact.SourceLocation.CsLine == expectedLine &&
                        artifact.SourceLocation.CsColumn == expectedColumn &&
                        artifact.OffendingCSharpConstruct!!.Snippet!!.Contains(
                            expectedSnippet,
                            StringComparison.Ordinal
                        )
                )
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }

        private func AssertParity(
            source string,
            expected string,
            verifyTranslation Action[string]? = nil,
            nullableEnable bool = false
        ) {
            let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
            let directory = Path.Combine(AppContext.BaseDirectory, "issue-6053", Guid.NewGuid().ToString("N"))
            let input = Path.Combine(directory, "input")
            let output = Path.Combine(directory, "output")
            Directory.CreateDirectory(input)
            try {
                GsharpTestProjectRunner.WriteIsolationBoundary(input)
                let nullableSetting = if nullableEnable {
                    "enable"
                } else {
                    "disable"
                }
                File.WriteAllText(Path.Combine(input, "Probe.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>` + nullableSetting + `</Nullable>
  </PropertyGroup>
</Project>`)
                File.WriteAllText(Path.Combine(input, "Probe.cs"), source)
                Run("git", []string{"init", "--quiet", input}, root)
                Run(
                    "dotnet",
                    []string{
                        "build",
                        Path.Combine(input, "Probe.csproj"),
                        "-c",
                        "Release",
                        "--nologo",
                        "-nodeReuse:false",
                        "-p:UseSharedCompilation=false"
                    },
                    root
                )
                let native = RunProgram(Path.Combine(input, "bin", "Release", "net10.0", "Probe.dll"))
                Assert.NotEmpty(native)
                Assert.Equal(Encoding.UTF8.GetBytes(expected), native)
                Run(
                    "dotnet",
                    []string{
                        BuildTool("Cs2Gs.Cli", "cs2gs.dll"),
                        "migrate",
                        "--corpus",
                        input,
                        "--out",
                        output,
                        "--artifacts",
                        Path.Combine(directory, "migration"),
                        "--translate-only",
                        "--no-format",
                        "--sdk-version",
                        SdkPin.ReadGlobalJsonPin(root)!!
                    },
                    root
                )
                verifyTranslation?.Invoke(File.ReadAllText(Path.Combine(output, "Probe.gs")))
                let assembly = Path.Combine(directory, "Translated.dll")
                Run(
                    "dotnet",
                    []string{
                        BuildTool("Compiler", "gsc.dll"),
                        "/target:exe",
                        "/targetframework:net10.0",
                        "/out:" + assembly,
                        Path.Combine(output, "Probe.gs")
                    },
                    root
                )
                VerifyStrictIL(assembly)
                Assert.Equal(native, RunProgram(assembly))
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }

        private func BuildTool(project string, file string) string -> Path.GetFullPath(
            Path.Combine(AppContext.BaseDirectory, "..", project, file)
        )

        private func Run(executable string, arguments []string, directory string) {
            let result = ProcessRunner.Run(executable, arguments, directory)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }

        private func RunProgram(assembly string) []uint8 {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.ArgumentList.Add(assembly)
            using let process = Process.Start(start) ?? throw InvalidOperationException("Could not start dotnet.")
            using let output = MemoryStream()
            let stdout = process.StandardOutput.BaseStream.CopyToAsync(output)
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(120000) {
                process.Kill(entireProcessTree: true)
                process.WaitForExit()
                Assert.Fail("dotnet process timed out.")
            }
            stdout.GetAwaiter().GetResult()
            Assert.True(process.ExitCode == 0, stderr.GetAwaiter().GetResult())
            return output.ToArray()
        }

        private func VerifyStrictIL(assembly string) {
            let arguments = List[string]{"tool", "run", "ilverify", assembly, "-s", "System.Private.CoreLib"}
            for reference in Directory.EnumerateFiles(
                Path.GetDirectoryName(typeof(object).Assembly.Location)!!,
                "*.dll"
            ) {
                arguments.Add("-r")
                arguments.Add(reference)
            }
            let result = ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }
    }
}
