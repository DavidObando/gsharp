// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import System
import Xunit

/// #6797: an imported call that fails only a `new()` constraint reports GS0152 naming the type argument, on every
/// candidate path (extension, constructed owner, live reflection; explicit, inferred and expanded `params`).
class Issue6797DefaultConstructorConstraintDiagnosticTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc, "let _ = NoCtor(1).Echo()", "(4,23,4,27)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Handles, "let _ = NoCtor(1).Echo()", "(4,23,4,27)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Mlc, "let _ = NoCtor(1).Echo[NoCtor]()", "(4,27,4,35)", "N6797.NoCtor")
    @InlineData(
        MetadataModelMode.Mlc,
        "let _ = NoCtor(1).EchoMany(NoCtor(2), NoCtor(3))",
        "(4,23,4,31)",
        "N6797.NoCtor"
    )
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory[int32].Create[NoCtor]()", "(4,34,4,42)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Handles, "let _ = Factory[int32].Create[NoCtor]()", "(4,34,4,42)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory[int32]().Make(NoCtor(1))", "(4,30,4,34)", "N6797.NoCtor")
    @InlineData(
        MetadataModelMode.Mlc,
        "let _ = Factory[int32]().Make[NoCtor](NoCtor(1))",
        "(4,34,4,42)",
        "N6797.NoCtor"
    )
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory.Create[string]()", "(4,27,4,35)", "string")
    @InlineData(MetadataModelMode.Handles, "let _ = Factory.Create[string]()", "(4,27,4,35)", "string")
    @InlineData(MetadataModelMode.Mlc, "let _ = \"s\".Echo()", "(4,17,4,21)", "string")
    @InlineData(MetadataModelMode.Mlc, "let _ = \"s\".Echo[string]()", "(4,21,4,29)", "string")
    @InlineData(MetadataModelMode.Mlc, "let _ = NoCtor(1).EchoMany[NoCtor](NoCtor(2))", "(4,31,4,39)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory[int32].Create[string]()", "(4,34,4,42)", "string")
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory[int32]().Make(\"s\")", "(4,30,4,34)", "string")
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory.Pick(NoCtor(1))", "(4,21,4,25)", "N6797.NoCtor")
    @InlineData(MetadataModelMode.Mlc, "let _ = Factory.Params(NoCtor(1), NoCtor(2))", "(4,21,4,27)", "N6797.NoCtor")
    func NewConstraintOnlyFailure_ReportsGS0152(
        mode MetadataModelMode,
        statement string,
        location string,
        typeArgument string
    ) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`namespace N6797 {
public class NoCtor { public NoCtor(int x) {} }
public static class Ext {
    public static string Echo<T>(this T v) where T : new() => "echo";
    public static string EchoMany<T>(this T v, params T[] more) where T : new() => "many";
}
public class Factory<U> {
    public static T Create<T>() where T : new() => new T();
    public string Make<T>(T seed) where T : new() => "make";
}
public static class Factory {
    public static T Create<T>() where T : new() => new T();
    public static string Pick<T>(T seed) where T : new() => "pick";
    public static string Params<T>(params T[] xs) where T : new() => "params";
}
}`, "Lib6797")
        let (code, output) = fixture.TryCompile(
            "import System\nimport N6797\nfunc Main() {\n    " + statement + "\n}\n",
            "new-constraint-only",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains(
            location +
                ": error GS0152: Type argument '" +
                typeArgument +
                "' for type parameter 'T' does not satisfy the 'new()' constraint.",
            output
        )
        Assert.DoesNotContain("GS0159", output)
    }
}
