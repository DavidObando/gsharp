// <copyright file="Issue6974LambdaResultTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit

open class Issue6974LambdaResultTranslationTests {
    @Fact
    func StatementExpressionLambdas_PreserveSelectedDelegateResult() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
using System.Threading.Tasks;

public static class Probe
{
    private static void Do(Action f) { f(); Console.WriteLine("void"); }
    private static void Do(Func<int> f) => Console.WriteLine(f());
    private static int Get() => 9;

    public static void Run()
    {
        int c = 4;
        Do(() => --c);
        Do(() => c++);
        Do(() => c = 7);
        Do(() => (c = 5));
        Do(() => checked(c = 7));
        Do(() => Get());
        Console.WriteLine(Task.Run(() => ++c).Result);
        Do((Action)(() => c--));
        Console.WriteLine(Task.Run(async () => await Task.FromResult(c)).Result);
    }
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", `3
3
7
5
7
9
8
void
7`, rejectRedundantAssertions: true)
    }

    @Fact
    func ImplicitCheckedContext_DoesNotDiscardMutationResult() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
public static class Probe {
    private static void Do(Action f) { f(); Console.WriteLine("void"); }
    private static void Do(Func<int> f) => Console.WriteLine(f());
    public static void Run() {
        int c = 4;
        Do(() => ++c);
        Do(() => c += 1);
    }
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let tree = Assert.Single(project.Documents).SemanticModel.SyntaxTree
        let compilation = project.Compilation.WithOptions(project.Compilation.Options.WithOverflowChecks(true))
        let document = LoadedDocument("Probe.cs", tree, compilation.GetSemanticModel(tree))
        let context = TranslationContext(compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "5\n6",
            rejectRedundantAssertions: true
        )
    }
}
