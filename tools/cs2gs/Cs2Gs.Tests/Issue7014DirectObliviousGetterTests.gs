// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Microsoft.CodeAnalysis
import System
import System.ComponentModel
import Xunit

open class Issue7014DirectObliviousGetterTests {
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
public static class Demo {
    static void Seed(string unused) { }
    public static string Run() {
        Seed(null);
        IBox a = new A(), b = new B(123), c = new B("ok");
        IListBox d = new C();
        return $"{object.ReferenceEquals(a.P, null)}:{object.ReferenceEquals(b.P, null)}:{c.P}:{object.ReferenceEquals(d.L, null)}";
    }
}
`, library: `
using System.Collections.Generic;
namespace External {
    public interface IBox { string P { get; } }
    public interface IListBox { List<int?> L { get; } }
}
`, expectedOutput: "True:True:ok:True", nullableContext: NullableContextOptions.Disable, strictIl: true)
        Assert.DoesNotContain("prop P string?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("prop L List[int32?]?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("@Oblivious", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("!!", printed, StringComparison.Ordinal)
    }
}
