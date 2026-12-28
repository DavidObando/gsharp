// <copyright file="Issue6986ConstantArgumentSelectionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6986ConstantArgumentSelectionTests {
    @Fact
    func ExactArgumentsStayBareAndPinsKeepNamedConstants() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Threading;
public static class Demo {
    const long TimeoutTicks = 30L;
    const long Pending = 1L, Idle = 0L;
    static long Put(long x, long y) => x + y;
    static int Put(int x, int y) => -1;
    public static string Run() {
        long st = 0;
        var old = Interlocked.CompareExchange(ref st, Pending, Idle);
        var div = Math.DivRem(7L, 2L, out var rem);
        int stock = 5;
        return $"{old}:{st}:{Put(Pending, Idle)}:{Math.Min(1u, 2u)}:{div}:{rem}:" +
               $"{Math.Max(TimeoutTicks, 5) << 40}:{Math.Clamp(TimeoutTicks, 1, 9)}:{Math.Max(TimeoutTicks, stock) << 40}";
    }
}
`, strictIl: true, expectedOutput: "0:1:1:1:3:1:32985348833280:9:32985348833280")
        Assert.Contains("Pending, Idle)", translated)
        Assert.Contains("Put(Pending, Idle)", translated)
        Assert.Contains("Math.Min(1u, 2u)", translated)
        Assert.Contains("Math.DivRem(7L, 2L,", translated)
        Assert.Contains("Math.Max(TimeoutTicks, 5L)", translated)
        Assert.Contains("Math.Clamp(TimeoutTicks, 1L, 9L)", translated)
        Assert.Contains("Math.Max(TimeoutTicks | 0L, stock)", translated)
    }

    @Fact
    func CastsAndOtherArgumentSlotsCannotStealTheSelectedOverload() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Collections;
using System.Collections.Generic;

public class Bag : IEnumerable {
    public string Result = "";
    public void Add(byte x) { Result += "byte"; }
    public void Add(int x) { Result += "int"; }
    public void Add(long x) { Result += "long"; }
    public void Add(object x) { Result += x.GetType().Name; }
    public IEnumerator GetEnumerator() => new List<int>().GetEnumerator();
}
public enum EL : long { A = 1 }
public interface INarrow { string this[int x] { get; } }
public interface IWide { string this[long x] { get; } }
public interface IBoth : INarrow, IWide {}
public class Lookup : IBoth {
    public string this[int x] => "int";
    public string this[long x] => "long";
}
public static class Demo {
    static string A(byte x) => "byte";
    static string A(object x) => x.GetType().Name;
    static string B(int x) => "int";
    static string B(long x) => "long";
    static string O(int x, out int y) { y = 0; return "int"; }
    static string O(long x, out int y) { y = 1; return "long"; }
    static string I(in int x) => "int";
    static string I(in long x) => "long";
    static string N(nint x) => "native";
    static string N(object x) => x.GetType().Name;
    static string Index(IBoth x) => x[1u];
    static string G<T>(IList<T> x, int y) => "int";
    static string G<T>(IList<T> x, long y) => "long";
    static string Gl<T>(byte x, List<T> y) => "byte";
    static string Gl<T>(object x, List<T> y) => x.GetType().Name;
    public static string Run() {
        var list = new List<int>();
        var o = O(1u, out var y);
        Bag bag = [1UL, 2u];
        return $"{A((uint)1)}:{A(unchecked((ulong)1))}:{B((uint)1)}:{(Math.Max(1L, 2) << 40)}:" +
               $"{(Math.Clamp(5L, 1, 9) << 40)}:{o}:{y}:{I(1u)}:{G(list, 1u)}:{Gl(1L, list)}:{bag.Result}:{A(EL.A)}:" +
               $"{N(1L)}:{Index(new Lookup())}";
    }
}
`, strictIl: true, expectedOutput: "UInt32:UInt64:long:2199023255552:5497558138880:long:1:long:long:Int64:UInt64long:EL:Int64:long")
    }

    @Fact
    func ImportedBoxingAndExtensionReceiversKeepTheirOriginalForm() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using ImportedLib;
public static class Demo {
    public static string Run() => $"{Host.Box(1L)}:{(1L).Select()}:{Host.Size(1u)}";
}
`, library: `namespace ImportedLib;
public static class Host {
    public static string Box(byte value) => "byte";
    public static string Box(object value) => value.GetType().Name;
    public static string Select(this byte value) => "byte";
    public static string Select(this object value) => value.GetType().Name;
    public static string Size(int value) => "int";
    public static string Size(long value) => "long";
}
`, strictIl: true, expectedOutput: "Int64:Int64:long")
        Assert.Contains("Host.Box(1L)", translated)
        Assert.Contains("(1L).Select()", translated)
    }

    @Fact
    func UnchangedSelectionsKeepReadableArguments() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public static class Demo {
    static string Box(byte x) => "byte";
    static string Box(object x) => x.GetType().Name;
    static string Only(long x) => "long";
    static string Exact(int x) => "int";
    static string Exact(long x) => "long";
    static string Number(char x) => "char";
    static string Number(decimal x) => "decimal";
    static string Number(double x) => "double";
    static string Narrow(int x, string y) => "not applicable";
    static string Narrow(long x, int y) => "long";
    static string Fractional(int x, int y) => "not applicable";
    static string Fractional(long x, double y) => "long";
    public static string Run() => $"{Box(2L)}:{Box((long)2L)}:{Box(checked(2L))}:{Box(300L)}:{Only(1u)}:{Exact(1L)}:" +
                                  $"{Number('A')}:{Number(1m)}:{Number(1.0)}:{Narrow(1u, 2)}:{Fractional(1u, 2.5)}";
}
`, strictIl: true, expectedOutput: "Int64:Int64:Int64:Int64:long:long:char:decimal:double:long:long")
        Assert.Contains("Box(300L)", translated)
        Assert.Contains("Only(1u)", translated)
        Assert.Contains("Exact(1L)", translated)
        Assert.Contains("Narrow(1u, 2)", translated)
        Assert.Contains("Fractional(1u, 2.5)", translated)
    }

    @Fact
    func ConstantArgumentsKeepTheirSelectedOverloadAndBoxingType() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Collections;
using System.Collections.Generic;

public class Bucket : IEnumerable {
    public string Result = "";
    public void Add(int x) { Result += "int"; }
    public void Add(long x) { Result += "long"; }
    public void Add(object x) { Result += x.GetType().Name; }
    public void Add(int x, string y) { Result += "int"; }
    public void Add(long x, string y) { Result += y; }
    public IEnumerator GetEnumerator() => new List<int>().GetEnumerator();
    public string this[int x] => "int";
    public string this[long x] => "long";
}
public class Item {
    public string Result;
    public Item(int x) { Result = "int"; }
    public Item(long x) { Result = "long"; }
    public Item() : this(1u) {}
    public static Item operator +(Item x, int y) => new Item(y);
    public static Item operator +(Item x, long y) => new Item(y);
}
public class Derived : Item {
    public Derived() : base(1u) {}
}
public static class Extensions {
    public static string Pick(this Item x, int y) => "int";
    public static string Pick(this Item x, long y) => "long";
}
public static class Demo {
    const uint Small = 1u;
    static string Pick(int x) => "int";
    static string Pick(long x) => "long";
    static string Box(byte x) => "byte";
    static string Box(object x) => x.GetType().Name;
    static string SignedBox(sbyte x) => "sbyte";
    static string SignedBox(object x) => x.GetType().Name;
    static string Infer<T>(T value) => typeof(T).Name;
    static string Optional(int x, int y = 0) => "int";
    static string Optional(long x, int y = 0) => "long";
    static string Tail(params object[] values) => values[0].GetType().Name;
    static string NumericTail(params int[] values) => "int";
    static string NumericTail(params long[] values) => "long";
    public static string Run() {
        var bucket = new Bucket { 1u, 1UL };
        var pair = new Bucket { { 1u, "pair" } };
        var item = new Item(1u);
        var changed = new Item(0);
        changed += 1u;
        Func<object, string> box = Box;
        return $"{Pick(1u)}:{Pick(Small)}:{Pick(-1L)}:{Pick(1u + 1u)}:{Box(1L)}:{Box(1UL)}:" +
               $"{Infer(1L)}:{box(1L)}:{Tail(1L)}:{Optional(1u)}:{item.Pick(1u)}:{(item + 1u).Result}:{changed.Result}:" +
               $"{item.Result}:{new Item().Result}:{new Derived().Result}:{bucket[1u]}:{bucket.Result}:" +
               $"{pair.Result}:{NumericTail(1u)}:{SignedBox(-1L)}";
    }
}
`, strictIl: true, expectedOutput: "long:long:long:long:Int64:UInt64:Int64:Int64:Int64:long:long:long:long:long:long:long:long:longUInt64:pair:long:Int64")
    }
}
