// <copyright file="Issue7060ConversionInputFlowTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit

class Issue7060ConversionInputFlowTests {
    @Theory
    @InlineData("")
    @InlineData("#nullable disable")
    func ObjectInitializer_BridgesOnlyTheNonNullConversionInput(context string) {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
public struct Buf {
    public byte[] Array;
    public static implicit operator Buf(byte[] array) => new Buf { Array = array };
}
public struct Count {
    public int Value;
    public static implicit operator Count(byte[]? array) => new Count { Value = array?.Length ?? -1 };
}
public class Context { public byte[]? Value { get; set; } }
public class Message { public Buf E { get; set; } public Count C { get; set; } }
CONTEXT
static class Program {
    static void Main() {
        var value = new Context { Value = new byte[3] };
        var missing = new Context();
        var m = new Message { E = value.Value, C = missing.Value };
        Console.WriteLine($"{m.E.Array.Length}:{m.C.Value}");
    }
}
`.Replace("CONTEXT", context))})
        let original = Assert.Single(project.Documents)
        let tree = original.SemanticModel.SyntaxTree
        let compilation = project.Compilation.WithOptions(
            project
                .Compilation
                .Options
                .WithOutputKind(OutputKind.ConsoleApplication)
                .WithNullableContextOptions(NullableContextOptions.Enable)
        )
        let document = LoadedDocument(original.FilePath, tree, compilation.GetSemanticModel(tree))
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document))
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "3:-1", rejectRedundantAssertions: true)
    }
}
