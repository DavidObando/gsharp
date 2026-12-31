// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

class Issue7225NullableEnumTranslationTests {
    @Fact
    func LiftedEnumCompoundUpdatesKeepTheirValueAndEvaluationOrder() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public enum Flag { A, B, C }
public enum Small : byte { A, B, C }
public enum Wide : long { A, B, C }
public static class Demo {
    static int calls;
    static int Next() { calls++; return 0; }
    static int Add() { calls++; return 1; }
    public static string Run() {
        Flag?[] flags = { Flag.B };
        var stored = (flags[Next()] += Add());
        flags[0] = null;
        flags[Next()] += Add();
        Small? small = Small.B;
        small += 1;
        Wide? wide = Wide.C;
        wide -= 1L;
        Flag? bits = Flag.B;
        bits |= Flag.C;
        return $"{stored}:{flags[0] == null}:{calls}:{small}:{wide}:{bits}";
    }
}
`, expectedOutput: "C:True:4:C:B:3", strictIl: true)
    }

    @Fact
    func NullableEnumMethodGroupsBoxAtCaptureTime() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections.Generic;
public enum Flag { A, B }
public static class Demo {
    static T Keep<T>(T value) => value;
    static IEnumerable<Func<string>> Items(Flag? flag) { yield return flag.ToString; }
    public static string Run() {
        Flag? value = Flag.B;
        Func<string> local = value.ToString;
        (Func<string>, int) tuple = (value.ToString, 0);
        var array = new Func<string>[] { value.ToString };
        var generic = Keep<Func<string>>(value.ToString);
        value = Flag.A;
        var enumerator = Items(value).GetEnumerator();
        enumerator.MoveNext();
        var result = $"{local()}:{tuple.Item1()}:{array[0]()}:{generic()}:{enumerator.Current()}";
        value = null;
        try {
            Func<string> none = value.ToString;
            return result + ":created";
        } catch (NullReferenceException) {
            return result + ":nil receiver";
        }
    }
}
`, expectedOutput: "B:B:B:B:A:nil receiver", strictIl: true)
    }
}
