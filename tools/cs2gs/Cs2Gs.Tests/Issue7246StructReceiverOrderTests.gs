// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

class Issue7246StructReceiverOrderTests {
    @Fact
    func AutoPropertyReceiverIsCopiedBeforeIndexAndEqualityArguments() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public readonly int this[int index] => Value * 10 + index;
}
public class Owner {
    public Meter Current { get; set; }
    public int? Number { get; set; }
    public (int, int) Pair { get; set; }
    int Replace(int v) { Current = new Meter { Value = v }; return v; }
    public string Run() {
        Replace(1);
        int indexed = Current[Replace(7)];
        Number = 3;
        bool number = Number.Equals(Number = 7);
        Pair = (1, 2);
        bool pair = Pair.Equals(Pair = (3, 4));
        return $"{indexed}:{number}:{pair}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "17:False:False", strictIl: true)
    }

    @Fact
    func PropertyValuesAndStorageHaveDifferentReceiverSemantics() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Meter {
    public int Value;
    public readonly int Read(int argument) => Value * 10 + argument;
}
public struct Box { public Meter Item; }
public class Owner {
    readonly Meter field;
    int fromProperty;
    int fromField;
    public Meter Initial { get; init; }
    public Meter Current { get; set; }
    public static Meter Shared { get; set; }
    public Box Nested { get; set; }
    static Meter Make(int v) => new Meter { Value = v };
    public Owner() {
        Initial = Make(1);
        field = Make(1);
        fromProperty = Initial.Read((Initial = Make(7)).Value);
        fromField = field.Read((field = Make(7)).Value);
    }
    static int ReplaceCurrent(Owner owner) { owner.Current = Make(7); return 7; }
    static int ReplaceShared() { Shared = Make(7); return 7; }
    int ReplaceNested() { Nested = new Box { Item = Make(7) }; return 7; }
    public string Run() {
        Current = Make(1);
        Shared = Make(1);
        var current = Current.Read(ReplaceCurrent(this));
        var shared = Shared.Read(ReplaceShared());
        var other = new Owner { Current = Make(1) };
        var fromOther = other.Current.Read(ReplaceCurrent(other));
        Nested = new Box { Item = Make(1) };
        var nested = Nested.Item.Read(ReplaceNested());
        var local = Make(1);
        var fromLocal = local.Read((local = Make(7)).Value);
        return $"{fromProperty}:{fromField}:{current}:{shared}:{fromOther}:{nested}:{fromLocal}:{Current.Value}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "17:77:17:17:17:17:77:7", strictIl: true)
    }
}
