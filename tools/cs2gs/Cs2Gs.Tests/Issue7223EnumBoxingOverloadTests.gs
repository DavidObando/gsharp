// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

class Issue7223EnumBoxingOverloadTests {
    @Fact
    func EnumArgumentKeepsTheSelectedBoxingOverload() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.IO;
public enum Flag { A, B }
public class Receiver {
    public string Name;
    public Receiver(object value) { Name = value.ToString(); }
    public Receiver(int value) { Name = "number"; }
    public string this[object value] => value.ToString();
    public string this[int value] => "number";
}
public static class Demo {
    static string Read(object value) => value.ToString();
    static string Read(int value) => "number";
    static string ReadMany(params object[] values) => values[0].ToString();
    static string ReadMany(params int[] values) => "number";
    public static string Run() {
        object boxed = Flag.B;
        Func<string> read = () => Read((Flag)boxed);
        var direct = Read(value: (Flag)boxed);
        var created = new Receiver((Flag)boxed);
        var output = Console.Out;
        using var buffer = new StringWriter();
        try {
            Console.SetOut(buffer);
            Console.WriteLine((Flag)boxed);
        } finally {
            Console.SetOut(output);
        }
        return $"{buffer.ToString().Trim()}:{direct}:{created.Name}:{read()}:{created[(Flag)boxed]}:{ReadMany((Flag)boxed)}";
    }
}
`, expectedOutput: "B:B:B:B:B:B", strictIl: true)
    }
}
