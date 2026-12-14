// <copyright file="Issue4971ReferenceNullabilityOverloadDriverTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

/// Issue #4971: public `gsc` CLI driver tests proving overloads that differ
/// only in reference nullability fail at declaration with GS0264 and emit no
/// duplicate image, while distinct value-type `Nullable<T>` and structural
/// overloads compile, pass strict ILVerify, and execute cleanly.
open class Issue4971ReferenceNullabilityOverloadDriverTests {
    @Fact
    func ReferenceNullabilityDuplicateDeclarations_ReportGS0264AndEmitNoImage() {
        using let fixture = NativeSliceLanguageTests.Fixture()

        let (reproCode, reproOutput) = fixture.TryCompile(`import System
func pickS(x string) string -> "string"
func pickS(x string?) string -> "string?"
func direct(v string) string -> pickS(v)
func coalesce(s string?) string -> pickS(s ?? "x")
func nullable(v string?) string -> pickS(v)
Console.WriteLine(nullable("a"))
`, "Repro4971", executable: true)
        Assert.Equal(1, reproCode)
        Assert.Contains("(3,6,3,11): error GS0264:", reproOutput, StringComparison.Ordinal)
        Assert.DoesNotContain("GS0266", reproOutput, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Repro4971.dll")))

        let (declCode, declOutput) = fixture.TryCompile(`package DeclsOnly4971
func pickS(x string) string -> "string"
func pickS(x string?) string -> "string?"
`, "DeclsOnly4971", executable: false)
        Assert.Equal(1, declCode)
        Assert.Contains("(3,6,3,11): error GS0264:", declOutput, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "DeclsOnly4971.dll")))
    }

    @Fact
    func ValueNullableAndDistinctReferenceOverloads_CompileVerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package Legal4971
import System
import System.Collections.Generic

struct Token { var Code int32 }
func pick(x int32) string -> "i"
func pick(x int32?) string -> "i?"
func pick(x Token) string -> "t"
func pick(x Token?) string -> "t?"
func pick(xs List[int32]) string -> "li"
func pick(xs List[int32?]) string -> "li?"
func pick(x string) string -> "s"
func pick(ref x string) string -> "rs"

var n int32? = nil
var tok Token? = nil
var s = "ok"
Console.WriteLine("${pick(1)}|${pick(n)}|${pick(Token{Code: 1})}|${pick(tok)}|${pick(List[int32]())}|${pick(List[int32?]())}|${pick(s)}|${pick(&s)}")
`, "Legal4971", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("i|i?|t|t?|li|li?|s|rs\n", fixture.Run(dll).ReplaceLineEndings("\n"))
    }
}
