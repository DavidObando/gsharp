// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Microsoft.CodeAnalysis
import System
import System.ComponentModel
import Xunit

open class Issue7014DirectObliviousGetterTests {
    @Fact
    func WarningOnlyGettersDoNotAssertNullableBranchResults() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public sealed class Choice : Exception {
    readonly object value;
    readonly bool flag;
    public Choice(object value, bool flag) { this.value = value; this.flag = flag; }
    public override string Message => flag ? (value as string) : "ok";
}
public sealed class Switched : Exception {
    readonly object value;
    public Switched(object value) { this.value = value; }
    public override string Message {
        get { return value switch { int i => "int", _ => value as string }; }
    }
}
public static class Demo {
    public static string Run() =>
        $"{ReferenceEquals(new Choice(5, true).Message, null)}:{new Choice(5, false).Message}:" +
        $"{ReferenceEquals(new Switched(5L).Message, null)}:{new Switched("yes").Message}";
}
`, expectedOutput: "True:ok:True:yes", nullableContext: NullableContextOptions.Warnings)
        Assert.DoesNotContain("!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func NullSeedDoesNotMakeAConstrainedGenericGetterThrow() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections;
using System.Collections.Generic;
public sealed class Iter<T> : IEnumerator<T> where T : class {
    readonly object value;
    public Iter(object value) { this.value = value; }
    public T Current => value as T;
    object IEnumerator.Current => null;
    public bool MoveNext() => false;
    public void Reset() { }
    public void Dispose() { }
}
public static class Demo {
    public static string Run() =>
        $"{ReferenceEquals(new Iter<string>(null).Current, null)}:{new Iter<string>("ok").Current}";
}
`, expectedOutput: "True:ok", nullableContext: NullableContextOptions.Disable)
        Assert.Contains("cast[T?](", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("", "Func<string> get = () => VALUE; return get();")
    @InlineData("", "(string, int) pair = (VALUE, 1); return pair.Item1;")
    @InlineData("", "var items = new string[1]; items[0] = VALUE; return items[0];")
    @InlineData(
        "static IEnumerable<string> Values(Probe probe) { yield return VALUE; }",
        "foreach (var value in Values(probe)) return value ?? \"none\"; return \"empty\";"
    )
    @InlineData("", "return Identity(VALUE);")
    func PinnedGetterDoesNotChangeTheConsumerContract(member string, body string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections.Generic;
using System.Linq;
using External;
public sealed class Probe : IBox {
    readonly bool flag;
    public Probe(bool flag) { this.flag = flag; }
    public string Message => flag ? "ok" : null;
}
public static class Demo {
    static T Identity<T>(T value) => value;
    static void Seed(string value) { }
    MEMBER
    static string Read(Probe probe) { BODY }
    public static string Run() {
        Seed(null);
        return $"{Read(new Probe(true))}:{object.ReferenceEquals(new Probe(false).Message, null)}";
    }
}
`
            .Replace("MEMBER", member)
            .Replace("BODY", body)
            .Replace(
                "VALUE",
                "probe.Message"
            ), library: "namespace External { public interface IBox { string Message { get; } } }", expectedOutput: "ok:True", nullableContext: NullableContextOptions.Disable)
        Assert.DoesNotContain("prop Message string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func PinnedGettersForwardComposedNullsAndIndexerResults() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.ComponentModel;
public sealed class Conditional : Exception {
    readonly bool flag;
    public Conditional(bool flag) { this.flag = flag; }
    public override string Message => flag ? "a" : null;
}
public sealed class ConditionalAccess : Exception {
    readonly Exception inner;
    public ConditionalAccess(Exception inner) { this.inner = inner; }
    public override string Message => inner?.Message;
}
public sealed class SwitchResult : Exception {
    readonly int value;
    public SwitchResult(int value) { this.value = value; }
    public override string Message => value switch { 1 => "a", _ => null };
}
public sealed class Errors : IDataErrorInfo {
    public string Error => null;
    public string this[string c] => null;
}
public static class Demo {
    public static string Run() {
        IDataErrorInfo errors = new Errors();
        return $"{new Conditional(true).Message}:{ReferenceEquals(new Conditional(false).Message, null)}:" +
            $"{ReferenceEquals(new ConditionalAccess(null).Message, null)}:" +
            $"{ReferenceEquals(new SwitchResult(0).Message, null)}:{ReferenceEquals(errors["x"], null)}";
    }
}
`, expectedOutput: "a:True:True:True:True", nullableContext: NullableContextOptions.Disable, strictIl: true, compilerReferences: []string{
            typeof(IDataErrorInfo).Assembly.Location
        })
        Assert.DoesNotContain("prop Message string?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func PinnedGettersForwardDirectNullAndSafeCastWithoutChangingTheSignature() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Collections.Generic;
using External;
public class A : IBox {
    public string P { get { return null; } }
}
public class B : IBox {
    readonly object o;
    public B(object o) { this.o = o; }
    public string P { get { return o as string; } }
}
public class C : IListBox {
    public List<int?> L => null;
}
public class D<T> : IValue<T> where T : class {
    public T V => null;
}
public static class Demo {
    static void Seed(string unused) { }
    public static string Run() {
        Seed(null);
        IBox a = new A(), b = new B(123), c = new B("ok");
        IListBox d = new C();
        IValue<string> e = new D<string>();
        return $"{object.ReferenceEquals(a.P, null)}:{object.ReferenceEquals(b.P, null)}:{c.P}:{object.ReferenceEquals(d.L, null)}:{object.ReferenceEquals(e.V, null)}";
    }
}
`, library: `
using System.Collections.Generic;
namespace External {
    public interface IBox { string P { get; } }
    public interface IListBox { List<int?> L { get; } }
    public interface IValue<T> where T : class { T V { get; } }
}
`, expectedOutput: "True:True:ok:True:True", nullableContext: NullableContextOptions.Disable, strictIl: true)
        Assert.DoesNotContain("prop P string?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("prop L List[int32?]?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("@Oblivious", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("!!", printed, StringComparison.Ordinal)
    }
}
