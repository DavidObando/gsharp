// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

class Issue7222AutoPropertyReceiverTests {
    @Fact
    func OwnAutoPropertyMutationsUseTheReturnedValue() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Counter { public int N; public int Move() => ++N; }
public class Owner {
    public Counter Value { get; set; }
    public static Counter SharedValue { get; set; }
    public string Run(Owner? other) =>
        $"{Value.Move()}:{this.Value.Move()}:{other?.Value.Move()}:{Value.N}:{SharedValue.Move()}:{SharedValue.N}";
}
public static class Demo {
    public static string Run() {
        var owner = new Owner();
        return $"{owner.Run(owner)}:{owner.Value.Move()}:{owner.Value.N}";
    }
}
`, expectedOutput: "1:1:1:0:1:0:1:0", strictIl: true)
    }
}
