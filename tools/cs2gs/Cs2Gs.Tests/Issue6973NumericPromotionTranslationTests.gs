// <copyright file="Issue6973NumericPromotionTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit

open class Issue6973NumericPromotionTranslationTests {
    @Theory
    @InlineData("byte", 200, 100, 300)
    @InlineData("sbyte", -120, -20, -140)
    @InlineData("short", 32000, 1000, 33000)
    @InlineData("ushort", 65000, 1000, 66000)
    @InlineData("char", 65000, 1000, 66000)
    func NarrowArithmetic_PreservesValueAndInferredType(kind string, left int32, right int32, sum int32) {
        let source = `
using System;
public static class Probe {
    static string KindOf(object value) => value.GetType().Name;
    static string Overload(KIND value) => "narrow";
    static string Overload(int value) => "wide";
    static string Infer<T>(T value) => typeof(T).Name;
    public static void Run() {
        KIND a = (KIND)LEFT, b = (KIND)RIGHT;
        var result = a + b;
        KIND? nullable = a;
        KIND? absent = null;
        Console.WriteLine($"{result}:{result.GetType().Name}");
        Console.WriteLine($"{-a}:{(-a).GetType().Name}");
        Console.WriteLine($"{a << 1}:{(a << 1).GetType().Name}");
        Console.WriteLine($"{nullable + b}:{absent + b}");
        Console.WriteLine($"{nullable + null}:{nullable > null}:{nullable += null}:{nullable}");
        Console.WriteLine($"{Overload(a + b)}:{Infer(a + b)}");
        KIND max = KIND.MaxValue;
        try { checked { ++max; } }
        catch (OverflowException) { Console.WriteLine("overflow"); }
        ushort u = (ushort)a;
        Console.WriteLine(KindOf(a < b ? u : (short)17));
    }
}
`.Replace("KIND", kind).Replace("LEFT", left.ToString()).Replace("RIGHT", right.ToString())
        let printed = Render(source)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "$sum:Int32\n${-left}:Int32\n${left * 2}:Int32\n$sum:\n:False::\nwide:Int32\noverflow\n${if left < right { "UInt16" } else { "Int16" }}",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func CheckedNarrowingAndEnumMutation_PreserveOverflowAndStorage() {
        let printed = Render(`
using System;
public static class Probe {
    enum E : byte { Zero, Max = 255 }
    public static void Run() {
        byte a = 200, b = 100;
        Console.WriteLine(unchecked((byte)(a + b)));
        Console.WriteLine(unchecked((byte)(a * 2)));
        try { Console.WriteLine(checked((byte)(a + b))); }
        catch (OverflowException) { Console.WriteLine("cast overflow"); }
        try { checked { a <<= 2; } }
        catch (OverflowException) { Console.WriteLine(a); }
        byte[] slots = { 255, 1 };
        int index = 0;
        try { Console.WriteLine(checked(slots[index++]++)); }
        catch (OverflowException) { Console.WriteLine($"{index}:{slots[0]}"); }
        checked { for (int i = 0; i < slots.Length; slots[i++]--) { } }
        Console.WriteLine($"{slots[0]}:{slots[1]}");
        var e = E.Max;
        Console.WriteLine($"{e++}:{e}:{--e}");
        Console.WriteLine(++e);
        E? lifted = E.Max;
        Console.WriteLine($"{lifted++}:{lifted}:{~lifted}");
        lifted = null;
        Console.WriteLine($"{++lifted}:{lifted}");
    }
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `44
144
cast overflow
200
1:255
254:0
Max:Zero:Max
Zero
Max:Zero:Max
:`, rejectRedundantAssertions: true)
    }

    @Fact
    func LiteralShifts_KeepLeftWidthWithNarrowCounts() {
        let printed = Render(`
using System;
public static class Probe {
    static void Show<T>(T value) => Console.WriteLine($"{value}:{typeof(T).Name}");
    public static void Run() {
        byte bit = 20, pos = 12, b = 200;
        sbyte signed = 3;
        ushort unsigned = 12;
        int one = 1;
        const int fixedBit = 1;
        Show(1 << bit); Show(1L << bit); Show(1u << bit); Show(0xFF << bit);
        Show((uint)1 << bit); Show((int)1 << bit); Show((ulong)1 << bit); Show((uint)0xFF << bit);
        Show((1 + 1) << bit);
        Show((0x1000 & (1 << pos)) != 0); Show(~(1 << signed));
        Show(1 << unsigned);
        Show(one << bit); Show(1 << (int)bit);
        Show(fixedBit << bit);
        Show(1 + b); Show(b + 1); Show(~0 & b); Show(-1 * b); Show(1000 * b);
    }
}
`)
        Assert.Contains("fixedBit << bit", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `1048576:Int32
1048576:Int64
1048576:UInt32
267386880:Int32
1048576:UInt32
1048576:Int32
1048576:UInt64
267386880:UInt32
2097152:Int32
True:Boolean
-9:Int32
4096:Int32
1048576:Int32
1048576:Int32
1048576:Int32
201:Int32
201:Int32
200:Int32
-200:Int32
200000:Int32`, rejectRedundantAssertions: true)
    }

    @Fact
    func AwaitedUpdates_PreserveReceiverIndexAndReadBeforeSuspension() {
        let printed = Render(`
using System;
using System.Threading.Tasks;
public static class Probe {
    class Holder {
        public short F;
        public short P { get; set; }
    }
    static async Task<sbyte> Signed(Action change) {
        await Task.Yield();
        change();
        return 7;
    }
    static async Task<byte> Unsigned() {
        await Task.Yield();
        return 7;
    }
    static async Task Update() {
        sbyte[] original = { 42 }, a = original;
        int i = 0;
        a[i++] /= await Signed(() => { original[0] = 100; a = new sbyte[1]; i = 8; });
        ushort[] u = { 4 };
        u[0] += await Unsigned();
        var c = new Holder { F = 10, P = 20 };
        c.F -= await Signed(() => c.F = 50);
        checked { c.P += await Signed(() => c.P = 50); }
        Console.WriteLine($"{original[0]}:{a[0]}:{i}:{u[0]}:{c.F}:{c.P}");
    }
    public static void Run() => Update().GetAwaiter().GetResult();
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "6:0:8:11:3:27",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func AwaitedUpdates_SnapshotMutableFieldsUsedAsReceiversOrIndices() {
        let printed = Render(`
using System;
using System.Threading.Tasks;
public static class Probe {
    static byte[] buf = { 200 };
    static Cell sc = new Cell { F = 42 };
    static sbyte[] signed = { 40 };
    class Cell { public sbyte F; }
    static async Task<byte> Change(Action replace) {
        await Task.Yield();
        replace();
        return 5;
    }
    static async Task<sbyte> Signed(Action replace) => (sbyte)await Change(replace);
    class Capture(byte[] data) {
        byte[] ia = { 100 };
        byte[] Indexed { get; set; } = new byte[] { 10, 20 };
        int idxField;
        byte f = 12;
        void ReplaceData() => data = new byte[] { 30 };
        public async Task Update() {
            var old = ia;
            ia[0] /= await Change(() => ia = new byte[] { 100 });
            var first = Indexed;
            Indexed[idxField] += await Change(() => { Indexed = new byte[] { 10, 20 }; idxField = 1; });
            var same = Indexed;
            idxField = 0;
            same[idxField] += await Change(() => idxField = 1);
            var captured = data;
            data[0] += await Change(ReplaceData);
            f += await Change(() => f = 100);
            Console.WriteLine($"{old[0]}:{ia[0]}:{first[0]}:{same[0]}:{same[1]}:{captured[0]}:{data[0]}:{f}");
        }
    }
    static void UpdateAlias(ref sbyte[] a) {
        ref sbyte[] alias = ref a;
        alias[0] /= 5;
        a[0] %= 3;
    }
    static async Task Update() {
        var old = buf;
        buf[0] += await Change(() => buf = new byte[] { 200 });
        var original = sc;
        sc.F /= await Signed(() => sc = new Cell { F = 42 });
        Console.WriteLine($"{old[0]}:{buf[0]}:{original.F}:{sc.F}");
        var previous = signed;
        ref sbyte[] receiver = ref signed;
        receiver[0] /= await Signed(() => signed = new sbyte[] { 40 });
        Console.WriteLine($"{previous[0]}:{signed[0]}");
        var alias = new sbyte[] { 55 };
        UpdateAlias(ref alias);
        Console.WriteLine(alias[0]);
        await new Capture(new byte[] { 30 }).Update();
    }
    public static void Run() => Update().GetAwaiter().GetResult();
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `205:200:8:42
8:40
2
20:100:15:15:20:35:30:17`, rejectRedundantAssertions: true)
    }

    @Fact
    func AwaitedGenericUpdates_PreserveStructStorageAndClassIdentity() {
        let printed = Render(`
using System;
using System.Threading.Tasks;
public interface I { byte P { get; set; } byte this[byte n] { get; set; } }
public struct S : I {
    public byte P { get; set; }
    public byte this[byte n] { get => P; set => P = value; }
}
public class C : I {
    public byte P { get; set; }
    public byte this[byte n] { get => P; set => P = value; }
}
public static class Probe {
    static async Task<byte> F(Action change) { await Task.Yield(); change(); return 1; }
    static byte Index(Action change) { change(); return 0; }
    static T Temporary<T>(T value) { Console.WriteLine("receiver"); return value; }
    static async Task StructOnly<T>(T x, T other) where T : struct, I {
        x.P += await F(() => x = other);
        x[(byte)0] += (byte)await F(() => {});
        Console.WriteLine(x.P);
    }
    static async Task Either<T>(T x, T other) where T : I {
        var previous = x;
        byte value = x.P += await F(() => x = other);
        Console.WriteLine($"{value}:{previous.P}:{x.P}");
    }
    static async Task WithIndex<T>(T x, T other) where T : I {
        var previous = x;
        byte value = x[Index(() => x = other)] += await F(() => x = other);
        Console.WriteLine($"{value}:{previous.P}:{x.P}");
    }
    static async Task BeforeIndex<T>(T[] values) where T : I {
        try {
            values[1][Index(() => Console.WriteLine("index"))] += await F(() => {});
        } catch (IndexOutOfRangeException) { Console.WriteLine("bounds"); }
    }
    static async Task OnTemporary<T>(T x) where T : I {
        var value = Temporary(x).P += await F(() => {});
        Console.WriteLine($"{value}:{x.P}");
    }
    static async Task RunAsync() {
        await StructOnly(new S { P = 200 }, new S { P = 10 });
        await Either(new S { P = 200 }, new S { P = 10 });
        await Either(new C { P = 200 }, new C { P = 10 });
        await WithIndex(new S { P = 200 }, new S { P = 10 });
        await WithIndex(new C { P = 200 }, new C { P = 10 });
        await BeforeIndex(new S[1]);
        await BeforeIndex(new C[1]);
        await OnTemporary(new S { P = 200 });
        await OnTemporary(new C { P = 200 });
    }
    public static void Run() => RunAsync().GetAwaiter().GetResult();
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `202
201:200:201
201:201:10
11:200:11
201:201:10
bounds
bounds
receiver
201:200
receiver
201:201`, rejectRedundantAssertions: true)
    }

    @Theory
    @InlineData("byte")
    @InlineData("int")
    @InlineData("E")
    func GenericMutationAndConditionalStructReceiver_PreserveEvaluationAndStorage(kind string) {
        let printed = Render(`
using System;
using System.Collections.Generic;

public enum E { Zero, One }
public interface I { KIND By { get; set; } }
public struct S : I {
    public KIND By { get; set; }
    public void Mv() { By++; }
}
public class C : I { public KIND By { get; set; } }
public class Home { public readonly S RLoc; public S Loc; }
public class Outer { public Home Home { get; } = new Home(); }
public class RefBox<T> where T : class, I {
    T storage;
    int reads;
    public RefBox(T value) { storage = value; }
    ref T RP { get { reads++; return ref storage; } }
    public void Run() {
        RP.By = (KIND)7;
        Console.WriteLine($"{(int)storage.By}:{reads}");
    }
}
public static class Probe {
    static T Ob<T>(T value) { Console.Write("O"); return value; }
    static int Index() { Console.Write("I"); return 0; }
    class Holder<T> {
        public T Pr;
        public Holder(T value) { Pr = value; }
        public T Go { get { Console.Write("G"); return Pr; } }
    }
    static Holder<T> Me<T>(Holder<T> holder) { Console.Write("M"); return holder; }
    static void Row<T>(T value) where T : I {
        var d = new Dictionary<int, T> { { 0, value } };
        var a = new T[] { value };
        var h = new Holder<T>(value);
        Console.Write((int)Ob(value).By++);
        Console.Write((int)d[Index()].By++);
        Console.Write((int)Me(h).Pr.By++);
        Console.Write((int)++a[Index()].By);
        Console.Write((int)Me(h).Go.By++);
        Console.WriteLine($":{(int)h.Pr.By}:{(int)a[0].By}");
    }
    public static void Run() {
        Row(new S { By = (KIND)1 });
        Row(new C { By = (KIND)1 });
        new RefBox<C>(new C()).Run();
        Outer u = new Outer();
        u?.Home?.RLoc.Mv();
        u?.Home?.Loc.Mv();
        u.Home.RLoc.Mv();
        Console.WriteLine($"{(int)u.Home.RLoc.By}:{(int)u.Home.Loc.By}");
    }
}
`.Replace("KIND", kind))
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `O1I1M1I2MG2:2:2
O1I2M3I5MG5:6:6
7:1
0:1`, rejectRedundantAssertions: true)
    }

    @Fact
    func ReadonlyStructGetters_DoNotMutateOriginalStorage() {
        let printed = Render(`
using System;
public struct S {
    public int Seen;
    public int Changing { get { return ++Seen; } }
    public int this[int i] { get { return ++Seen + i; } }
    public readonly int Pure => Seen;
    public int Auto { get; set; }
}
public readonly struct ReadonlyS {
    public int Pure => 1;
}
public struct Element { public S Inner; }
public class Home { public readonly S R; public S W; public readonly ReadonlyS Q; }
public class Outer { public Home Home = new Home(); }
public static class Probe {
    public static void Run() {
        Outer h = new Outer();
        Console.WriteLine($"{h?.Home?.R.Changing}:{h.Home.R.Seen}");
        Console.WriteLine($"{h.Home.R.Changing}:{h.Home.R.Seen}");
        Console.WriteLine($"{h?.Home?.R[2]}:{h.Home.R.Seen}");
        Console.WriteLine($"{h.Home.R[2]}:{h.Home.R.Seen}");
        Console.WriteLine($"{h?.Home?.W.Changing}:{h.Home.W.Seen}");
        Console.WriteLine($"{h.Home.R.Pure}:{h.Home.R.Auto}:{h.Home.Q.Pure}");
        var items = new Element[1];
        foreach (var e in items) {
            Console.WriteLine($"{e.Inner.Changing}:{e.Inner.Seen}");
        }
    }
}
`)
        Assert.Contains(".Home.R.Pure", printed)
        Assert.Contains(".Home.R.Auto", printed)
        Assert.Contains(".Home.Q.Pure", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `1:0
1:0
3:0
3:0
1:1
0:0:1
1:0`, rejectRedundantAssertions: true)
    }

    @Fact
    func StructOwnFields_GettersRespectReadonlyStorage() {
        let printed = Render(`
using System;
public interface ISlot { int G { get; } int this[int i] { get; } }
public struct Slot : ISlot {
    public int Seen;
    public int G { get { return ++Seen; } }
    public int this[int i] { get { return ++Seen; } }
}
public class ClassHolder {
    readonly Slot Ro;
    Slot W;
    public void Run() {
        Console.WriteLine($"{Ro.G + this.Ro.G}:{Ro[1]}:{Ro.Seen}:{W.G + W.G}:{W.Seen}");
    }
}
public struct StructHolder {
    readonly Slot Ro;
    Slot W;
    public readonly void Read() {
        Console.WriteLine($"{Ro.G + this.Ro.G}:{Ro[1]}:{Ro.Seen}:{W.G + W.G}:{W[1]}:{W.Seen}");
    }
    public void Write() { Console.WriteLine($"{W.G + W.G}:{W[1]}:{W.Seen}"); }
}
public readonly struct ReadonlyHolder {
    readonly Slot F;
    public void Read() { Console.WriteLine($"{F.G + F.G}:{F[1]}:{F.Seen}"); }
}
public struct GenericHolder<T> where T : struct, ISlot {
    T W;
    public readonly int RI() => W[1] + W[1];
    public readonly int RP() => W.G + W.G;
    public int WI() => W[1] + W[1];
}
public static class Probe {
    public static void Run() {
        new ClassHolder().Run();
        var h = new StructHolder(); h.Read(); h.Write();
        new ReadonlyHolder().Read();
        var g = new GenericHolder<Slot>();
        Console.WriteLine($"{g.RI()}:{g.RP()}:{g.WI()}");
    }
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `2:1:0:3:2
2:1:0:2:1:0
3:3:3
2:1:0
2:2:3`, rejectRedundantAssertions: true)
    }

    @Fact
    func ReadonlyStaticReceivers_KeepStorageOnlyInDeclaringStaticInitializers() {
        let printed = Render(`
using System;
public interface IM { int Mv(); }
public struct M : IM { int n; public int Mv() => ++n; }
public class Box {
    static readonly M Next = new M();
    static readonly int First = Next.Mv();
    static int Second = Next.Mv();
    static int Third { get; } = Next.Mv();
    static Func<int> Del = () => Next.Mv();
    int Instance = Next.Mv();
    public void Run() {
        Console.WriteLine($"{First}:{Second}:{Third}:{Del()}:{Del()}:{Instance}:{Next.Mv()}");
    }
}
public class Generic<T> where T : struct, IM {
    static readonly T Next = default(T);
    static readonly int First = Next.Mv();
    static int Second = Next.Mv();
    static int Third { get; } = Next.Mv();
    public static void Run() { Console.WriteLine($"{First}:{Second}:{Third}:{Next.Mv()}"); }
}
public static class Probe {
    public static void Run() { new Box().Run(); Generic<M>.Run(); }
}
`)
        Assert.Contains("First int32 = Next.Mv()", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "1:2:3:4:4:4:4\n1:2:3:4",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func ReadonlyIntrinsicReceivers_KeepOrdinaryCallSpelling() {
        let printed = Render(`
public enum Level { None, High }
public struct S {
    int n;
    public int Change() => ++n;
    public readonly int Pure() => n;
}
public readonly struct Passive { public int See() => 7; }
public class Probe {
    readonly S value;
    readonly Passive passive;
    readonly Level level = Level.High;
    readonly int? number = 5;
    readonly (int, int) pair = (1, 2);
    public string Run() =>
        $"{value.Change()}:{value.Pure()}:{value.GetType().Name}:{passive.See()}:{level}:{number}:{pair}";
    public string Display() => level.ToString() + number.ToString() + pair.ToString();
}
`)
        for expression in[]string{
            "value.Pure()",
            "value.GetType()",
            "passive.See()",
            "level.ToString()",
            "number.ToString()",
            "pair.ToString()"
        } {
            Assert.Contains(expression, printed)
        }
        Assert.DoesNotContain("value.Change()", printed)
    }

    @Theory
    @InlineData("")
    @InlineData("where T : struct")
    func ReadonlyGenericReceivers_CopyForVirtualObjectOverrides(constraint string) {
        let printed = Render(`
using System;
public struct Slot {
    public int Seen;
    public override string ToString() => (++Seen).ToString();
    public override int GetHashCode() => ++Seen;
    public override bool Equals(object other) => ++Seen == 1;
}
public class Box<T> CONSTRAINT {
    public readonly T RO;
    public Box(T value) { RO = value; }
    public void Run(Box<T> next) {
        Console.WriteLine(RO.ToString());
        Console.WriteLine(RO.GetHashCode());
        Console.WriteLine(RO.Equals(null));
        Console.WriteLine(next?.RO.ToString());
    }
}
public struct Wrapper<T> CONSTRAINT {
    public T Field;
    public readonly void Run() {
        Console.WriteLine($"{Field.ToString()}:{Field.GetHashCode()}:{Field.Equals(null)}");
    }
}
public static class Probe {
    public static void Run() {
        var box = new Box<Slot>(new Slot());
        box.Run(box);
        Console.WriteLine(box.RO.Seen);
        var wrapper = new Wrapper<Slot>();
        wrapper.Run();
        Console.WriteLine(wrapper.Field.Seen);
    }
}
`.Replace("CONSTRAINT", constraint))
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "1\n1\nTrue\n1\n0\n1:1:True\n0",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func SimpleGenericReceivers_KeepNativeMutationSpelling() {
        let printed = Render(`
using System;
public interface IQ { int N { get; set; } }
public class Box<T> where T : IQ {
    T f;
    public Box(T value) { f = value; }
    public void Mutate(T a, T[] arr, int i, byte small) {
        a.N++;
        T local = a;
        local.N++;
        f.N++;
        this.f.N++;
        arr[i].N++;
        arr[small].N++;
        foreach (T item in arr) { item.N++; }
        Action bump = () => a.N++;
        bump();
    }
}
`)
        for expression in[]string{
            "a.N++",
            "local.N++",
            "f.N++",
            "this.f.N++",
            "arr[i].N++",
            "arr[small].N++",
            "item.N++"
        } {
            Assert.Contains(expression, printed)
        }
        Assert.Contains("() -> a.N++", printed)
        Assert.DoesNotContain("IsValueType", printed)
    }

    @Fact
    func AwaitedNarrowIndexer_WritesUnqualifiedStructFields() {
        let printed = Render(`
using System;
using System.Threading.Tasks;
public struct Slot {
    public byte Number;
    public byte this[byte index] { get => Number; set => Number = value; }
}
public class Holder {
    Slot Field = new Slot { Number = 200 };
    static Slot Shared = new Slot { Number = 200 };
    async Task<byte> Change() {
        await Task.Yield();
        Field = new Slot { Number = 10 };
        return 1;
    }
    public async Task RunAsync() {
        var value = checked(Field[(byte)0] += (byte)await Change());
        Console.WriteLine($"{value}:{Field.Number}");
        Shared[(byte)0] += (byte)await Change();
        Console.WriteLine(Shared.Number);
    }
}
public static class Probe {
    public static void Run() => new Holder().RunAsync().GetAwaiter().GetResult();
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "201:201\n201",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func UnsignedCompoundUpdates_KeepNativeFormAndStableTargets() {
        let printed = Render(`
using System;
public static class Probe {
    class Holder { public short F; }
    static void Shift(int n) {
        byte b = 255; ushort u = 65535;
        b >>= n; u >>= n;
        Console.WriteLine($"{b}:{u}");
    }
    public static void Run() {
        byte b = 240, divisor = 7;
        b /= divisor; b %= 5;
        short[] a = { 52 }; short d = 4;
        a[0] /= d;
        var c = new Holder { F = 21 };
        c.F %= d;
        Console.WriteLine($"{b}:{a[0]}:{c.F}");
        Shift(8); Shift(16); Shift(32); Shift(33); Shift(-32);
        byte? lifted = 255, count = 8;
        lifted >>= count;
        Console.WriteLine(lifted);
        lifted = 255;
        lifted <<= count;
        Console.WriteLine(lifted);
    }
}
`)
        Assert.Contains("b /= divisor", printed)
        Assert.Contains("b %=", printed)
        Assert.Contains("b >>= n", printed)
        Assert.Contains("u >>= n", printed)
        Assert.DoesNotContain("var ref", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `4:13:1
0:255
0:0
255:65535
127:32767
255:65535
0
0`, rejectRedundantAssertions: true)
    }

    @Fact
    func CheckedProjectOption_PreservesImplicitCheckedContext() {
        let printed = Render(`
using System;
public static class Probe {
    public static void Run() {
        ushort a = 65535, b = 65535;
        try { Console.WriteLine(a * b); }
        catch (OverflowException) { Console.WriteLine("int overflow"); }
        try { a++; }
        catch (OverflowException) { Console.WriteLine(a); }
        Console.WriteLine(unchecked(++a));
        int wide = int.MaxValue;
        try { wide++; }
        catch (OverflowException) { Console.WriteLine("wide increment"); }
        try { wide += 1; }
        catch (OverflowException) { Console.WriteLine("wide assignment"); }
    }
}
`, checkOverflow: true)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `int overflow
65535
0
wide increment
wide assignment`, rejectRedundantAssertions: true)
    }

    shared {
        private func Render(source string, checkOverflow bool = false) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)})
            Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
            let tree = Assert.Single(project.Documents).SemanticModel.SyntaxTree
            let compilation = project.Compilation.WithOptions(
                project.Compilation.Options.WithOverflowChecks(checkOverflow)
            )
            let document = LoadedDocument("Probe.cs", tree, compilation.GetSemanticModel(tree))
            let context = TranslationContext(compilation, document.SemanticModel, document.FilePath)
            return GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        }
    }
}
