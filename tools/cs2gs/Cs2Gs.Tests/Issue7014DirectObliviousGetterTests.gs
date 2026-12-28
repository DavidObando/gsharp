// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Microsoft.CodeAnalysis
import System
import Xunit

open class Issue7014DirectObliviousGetterTests {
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
