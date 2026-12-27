// <copyright file="Issue7007ConstantSelectionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue7007ConstantSelectionTests {
    @Fact
    func NarrowConstantsKeepTheirBoxedTypes() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public static class Demo {
    static string F(byte x) => "byte";
    static string F(object x) => x.GetType().Name;
    static string G(sbyte x) => "sbyte";
    static string G(object x) => x.GetType().Name;
    public static string Run() {
        const short s = 1;
        const ushort us = 1;
        return $"{F(s)}:{G((byte)1)}:{G(us)}:{F('a')}:{F((sbyte)1)}";
    }
}
`, strictIl: true, expectedOutput: "Int16:Byte:UInt16:Char:SByte")
    }

    @Fact
    func ImportedBoxingSurvivesACompetingIdentityArgument() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using ImportedLib;
public static class Demo {
    public static string Run() => $"{Host.TwoO(1L, 2)}:{Host.Box(1L)}";
}
`, library: `namespace ImportedLib;
public static class Host {
    public static string TwoO(byte value, int count) => "byte";
    public static string TwoO(object value, long count) => value.GetType().Name;
    public static string Box(byte value) => "byte";
    public static string Box(object value) => value.GetType().Name;
}
`, strictIl: true, expectedOutput: "Int64:Int64")
        Assert.Contains("Host.Box(1L)", translated)
    }

    @Fact
    func NumericReceiverOverloadsKeepCSharpConversions() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;
public static class Demo {
    public static string Run() {
        const int one = 1;
        uint u = 1u;
        long l = 1L;
        nuint native = 1;
        return $"{1u.Equals(1)}:{u.Equals(one)}:{((byte)1).Equals(1)}:{((sbyte)1).Equals(1)}:" +
               $"{((short)1).Equals(1)}:{((ushort)1).Equals(1)}:{'a'.Equals(97)}:" +
               $"{l.Equals(1)}:{1UL.Equals(1)}:{1F.Equals(1)}:{1D.Equals(1)}:{1M.Equals(1)}:" +
               $"{u.CompareTo(1)}:{((byte)1).CompareTo(1)}:{u.GetHashCode()}:" +
               $"{EqualityComparer<uint>.Default.Equals(u, 1)}:{EqualityComparer<uint>.Default.GetHashCode(1)}:" +
               $"{EqualityComparer<nuint>.Default.Equals(native, 1 + 0)}";
    }
}
`, strictIl: true, expectedOutput: "True:True:True:True:True:True:False:True:True:True:True:True:0:0:1:True:1:True")
        Assert.Contains("l.Equals(1)", translated)
        Assert.Contains("u.GetHashCode()", translated)
    }
}
