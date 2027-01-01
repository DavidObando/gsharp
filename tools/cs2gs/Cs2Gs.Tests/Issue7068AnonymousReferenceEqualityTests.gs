// <copyright file="Issue7068AnonymousReferenceEqualityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Xunit

class Issue7068AnonymousReferenceEqualityTests {
    @Fact
    func OperatorsUseReferenceIdentity_AndEqualsKeepsMemberEquality() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
public static class Probe {
    static T Touch<T>(T value, string tag) {
        Console.Write(tag);
        return value;
    }

    public static void Run() {
        var a = new { X = 1 };
        var b = new { X = 1 };
        var alias = a;
        Console.WriteLine(Touch(a, "L") == Touch(b, "R"));
        Console.WriteLine(a != b);
        Console.WriteLine(a == alias);
        Console.WriteLine(a.Equals(b));
    }
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(Assert.Single(project.Documents))
        )
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "LRFalse\nTrue\nTrue\nTrue")
    }
}
