// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Xunit

class Issue7225NullableEnumTranslationTests {
    @Fact
    func LiftedEnumCompoundUpdatesKeepTheirValueAndEvaluationOrder() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public enum Flag { A, B, C }
public enum Small : byte { A, B, C }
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
        Flag? bits = Flag.B;
        bits |= Flag.C;
        return $"{stored}:{flags[0] == null}:{calls}:{small}:{bits}";
    }
}
`, expectedOutput: "C:True:4:C:3", strictIl: true)
    }

    @Theory
    @InlineData("long", "+= 5000000000L")
    @InlineData("ulong", "+= 5000000000UL")
    @InlineData("uint", "+= 3000000000U")
    @InlineData("uint", "|= Wide.High")
    func LiftedWideEnumUpdatesReportTruncationRatherThanEmittingIt(backing string, operation string) {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Snippet.cs", `
public enum Wide : BACKING { A = 1, High = 3000000000U }
public static class Demo {
    public static Wide? Run() {
        Wide? value = Wide.A;
        value OPERATION;
        return value;
    }
}
`.Replace("BACKING", backing).Replace("OPERATION", operation))})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let diagnostic = Assert.Single(
            context.Diagnostics,
            (item TranslationDiagnostic) -> item.DiagnosticId == "CS2GS-WIDE-ENUM-UPDATE"
        )
        Assert.True(diagnostic.IsUnsupported)
        Assert.Equal(
            "value " + operation,
            diagnostic.Location!!.SourceTree!!.GetText().ToString(diagnostic.Location!!.SourceSpan)
        )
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
