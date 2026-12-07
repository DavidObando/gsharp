// <copyright file="Issue6424BindPrefixIfElseTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6424 / ADR-0225 D3: GS0276 ("if-expression in value position must have an 'else'") is
/// future-dependent (`rest-of-statement`) while the if-expression is open at the cut or ends right
/// before the cut so an `else` branch can still follow, and stays final once tokens before the cut
/// rule out an `else`.
open class Issue6424BindPrefixIfElseTests {
    @Fact
    func CallArgumentIfExpression_OpenAndBeforeElseCuts_AreFutureDependentRestOfStatement() {
        const source = `package Repro

public class C {
    var flag bool = false

    func Take(x int32) {
    }

    func M() {
        this.Take(
            if this.flag {
                0
            } else {
                1
            }
        )
    }
}
`
        let markers = []string{"if this.flag {\n", "                0\n", "            }"}
        for marker in markers {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func LetInitializerIfExpression_OpenAndBeforeElseCuts_AreFutureDependentRestOfStatement() {
        const source = `package Repro

public class C {
    var flag bool = false

    func M() {
        let x = if this.flag {
            0
        } else {
            1
        }
        let _ = x
    }
}
`
        let markers = []string{"if this.flag {\n", "            0\n", "        }"}
        for marker in markers {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func ElseIfChain_OpenAndBeforeFinalElseCuts_AreFutureDependentRestOfStatement() {
        const source = `package Repro

public class C {
    var a bool = false
    var b bool = true

    func M() int32 {
        let x = if this.a {
            0
        } else if this.b {
            1
        } else {
            2
        }
        return x
    }
}
`
        let markers = []string{"else if this.b {\n", "            1\n", "            1\n        }"}
        for marker in markers {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func IfLetAndElseIfLet_OpenAndBeforeElseCuts_AreFutureDependentRestOfStatement() {
        const ifLetSource = `package Repro

public class C {
    var opt int32? = nil

    func M() int32 {
        let x = if let v = this.opt {
            v
        } else {
            0
        }
        return x
    }
}
`
        for marker in[]string{"if let v = this.opt {\n", "            v\n", "        }"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(ifLetSource, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
        const elseIfLetSource = `package Repro

public class C {
    var flag bool = false
    var opt int32? = nil

    func M() int32 {
        let x = if this.flag {
            0
        } else if let v = this.opt {
            v
        } else {
            1
        }
        return x
    }
}
`
        for marker in[]string{"else if let v = this.opt {\n", "            v\n", "            v\n        }"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(elseIfLetSource, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func ValuePositions_ReturnAssignmentBinaryParenNamedArgAndNestedIf_AreFutureDependentRestOfStatement() {
        let cases = [](Name string, Source string, Marker string){
            (
                "return",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() int32 {\n        return if this.flag {\n            0\n        } else {\n            1\n        }\n    }\n}\n",
                "            0\n        }"
            ),
            (
                "assignment",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() {\n        var x = 0\n        x = if this.flag {\n            0\n        } else {\n            1\n        }\n        let _ = x\n    }\n}\n",
                "            0\n        }"
            ),
            (
                "binary-rhs",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() int32 {\n        return 1 + if this.flag {\n            0\n        } else {\n            1\n        }\n    }\n}\n",
                "            0\n        }"
            ),
            (
                "parenthesized",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() int32 {\n        let x = (if this.flag {\n            0\n        } else {\n            1\n        })\n        return x\n    }\n}\n",
                "            0\n        }"
            ),
            (
                "named-arg",
                "package Repro\npublic class C {\n    var flag bool = false\n    func Take(x int32) {}\n    func M() {\n        this.Take(x: if this.flag {\n            0\n        } else {\n            1\n        })\n    }\n}\n",
                "            0\n        }"
            ),
            (
                "nested-if-in-then",
                "package Repro\npublic class C {\n    var a bool = false\n    var b bool = true\n    func M() int32 {\n        return if this.a {\n            if this.b {\n                0\n            } else {\n                1\n            }\n        } else {\n            2\n        }\n    }\n}\n",
                "if this.b {\n"
            ),
            (
                "switch-arm",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M(n int32) int32 {\n        return switch n {\n            case 0: if this.flag {\n                0\n            } else {\n                1\n            }\n            default: 2\n        }\n    }\n}\n",
                "                0\n            }"
            )
        }
        for testCase in cases {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(testCase.Source, testCase.Marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func OpenElseBlock_BranchTypeMismatch_IsFutureDependentRestOfStatement_ClosedIsFinal() {
        const openSource = `package Repro

public class C {
    var flag bool = false

    func Helper() int32 {
        return 1
    }

    func M() {
        let x = if this.flag {
            "a"
        } else {
            this.Helper()
/*CUT*/
            "b"
        }
        let _ = x
    }
}
`
        for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
            let result = BindAtCut(openSource, remainder)
            let diagnostic = AssertSingleDiagnostic(result, "GS0263")
            Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
            Assert.Equal("rest-of-statement", diagnostic.Reason)
        }
        const closedSource = `package Repro

public class C {
    var flag bool = false

    func M() {
        let x = if this.flag {
            "a"
        } else {
            1
        }
        let y = 2
/*CUT*/
        let _ = x
        let _ = y
    }
}
`
        let closedKeep = BindAtCut(closedSource, PrefixRemainder.KeepDeclarations)
        let closedDiag = AssertSingleDiagnostic(closedKeep, "GS0263")
        Assert.Equal(DiagnosticFinality.Final, closedDiag.Finality)
        Assert.Equal(string.Empty, closedDiag.Reason)
    }

    @Fact
    func LspServerTrySetResultReplay_LineByLine_ProducesZeroFinalDiagnostics() {
        const source = `package Repro

import System.Threading.Tasks

public class Server {
    private let exitSource TaskCompletionSource[int32] = TaskCompletionSource[int32]()
    private var shutdownRequested bool = false

    func Register() {
        let handler() -> bool = () -> this.exitSource.TrySetResult(
            if this.shutdownRequested {
                0
            } else {
                1
            }
        )
        let _ = handler
    }

    func Exit() {
        let _ = this.exitSource.TrySetResult(
            if this.shutdownRequested {
                0
            } else {
                1
            }
        )
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "lsp_repro.gs"))
        let compilation = Compilation(tree)
        compilation.IsLibrary = true
        Assert.Empty(compilation.GetDiagnostics())
        var lineEnd = source.IndexOf('\n')
        while lineEnd >= 0 {
            let cut = lineEnd + 1
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
                let finals = result
                    .Diagnostics
                    .Where((d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final)
                    .ToList()
                Assert.True(
                    finals.Count == 0,
                    "Unexpected Final diagnostics at cut ${cut} (${remainder}): " + string.Join(
                        ", ",
                        finals.Select((d ClassifiedDiagnostic) -> d.ToString())
                    )
                )
            }
            lineEnd = source.IndexOf('\n', cut)
        }
    }

    @Fact
    func ClosedIfExpressionWithFollowingTokensBeforeCut_RemainsFinal() {
        let cases = [](Name string, Source string){
            (
                "closed-call-arg",
                "package Repro\npublic class C {\n    var flag bool = false\n    func Take(x int32) {}\n    func M() {\n        this.Take(if this.flag { 0 })\n/*CUT*/\n    }\n}\n"
            ),
            (
                "call-arg-followed-by-comma",
                "package Repro\npublic class C {\n    var flag bool = false\n    func Take(x int32, y int32) {}\n    func M() {\n        this.Take(if this.flag { 0 }, 1\n/*CUT*/\n        )\n    }\n}\n"
            ),
            (
                "let-followed-by-next-statement",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() {\n        let x = if this.flag { 0 }\n        let y = 1\n/*CUT*/\n        let _ = x\n        let _ = y\n    }\n}\n"
            ),
            (
                "parenthesized-closed-before-cut",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() {\n        let x = (if this.flag { 0 })\n/*CUT*/\n        let _ = x\n    }\n}\n"
            ),
            (
                "binary-plus-before-cut",
                "package Repro\npublic class C {\n    var flag bool = false\n    func M() {\n        let x = if this.flag { 0 } + 1\n/*CUT*/\n        let _ = x\n    }\n}\n"
            ),
            (
                "nested-inner-if-closed-before-outer-else",
                "package Repro\npublic class C {\n    var a bool = false\n    var b bool = true\n    func M() int32 {\n        let x = if this.a {\n            let inner = if this.b {\n                0\n            }\n            inner\n        } else {\n            1\n        }\n/*CUT*/\n        return x\n    }\n}\n"
            ),
            (
                "else-if-closed-followed-by-next-statement",
                "package Repro\npublic class C {\n    var a bool = false\n    var b bool = true\n    func M() {\n        let x = if this.a {\n            0\n        } else if this.b {\n            1\n        }\n        let y = 2\n/*CUT*/\n        let _ = x\n        let _ = y\n    }\n}\n"
            ),
            (
                "if-let-closed-followed-by-next-statement",
                "package Repro\npublic class C {\n    var opt int32? = nil\n    func M() {\n        let x = if let v = this.opt {\n            v\n        }\n        let y = 1\n/*CUT*/\n        let _ = x\n        let _ = y\n    }\n}\n"
            )
        }
        for testCase in cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepDiag = AssertSingleDiagnostic(keepResult, "GS0276")
            Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
            Assert.Equal(string.Empty, keepDiag.Reason)
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            let nothingDiag = AssertSingleDiagnostic(nothingResult, "GS0276")
            Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
        }
    }

    @Fact
    func SplitElseKeywordAtCut_IfAndIfLet_AreFutureDependentRestOfStatement() {
        const ifSource = `package Repro

public class C {
    func M() int32 {
        let x = if true { 0 } else { 1 }
        return x
    }
}
`
        const callSource = `package Repro

public class C {
    var flag bool = false

    func Take(x int32) {
    }

    func M() {
        this.Take(if this.flag { 0 } else { 1 })
    }
}
`
        const ifLetSource = `package Repro

public class C {
    var opt int32? = nil

    func M() int32 {
        let x = if let v = this.opt { v } else { 0 }
        return x
    }
}
`
        const elseIfSource = `package Repro

public class C {
    var a bool = false
    var b bool = true

    func M() int32 {
        let x = if this.a { 0 } else if this.b { 1 } else { 2 }
        return x
    }
}
`
        for prefix in[]string{"} e", "} el", "} els"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let ifResult = BindAfterMarker(ifSource, prefix, remainder)
                let ifDiag = AssertSingleDiagnostic(ifResult, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, ifDiag.Finality)
                Assert.Equal("rest-of-statement", ifDiag.Reason)
                Assert.DoesNotContain(
                    ifResult.Diagnostics,
                    (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                )
                let ifLetResult = BindAfterMarker(ifLetSource, prefix, remainder)
                let ifLetDiag = AssertSingleDiagnostic(ifLetResult, "GS0276")
                Assert.Equal(DiagnosticFinality.FutureDependent, ifLetDiag.Finality)
                Assert.Equal("rest-of-statement", ifLetDiag.Reason)
                Assert.DoesNotContain(
                    ifLetResult.Diagnostics,
                    (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                )
            }
        }
        for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
            let callResult = BindAfterMarker(callSource, "} el", remainder)
            let callDiag = AssertSingleDiagnostic(callResult, "GS0276")
            Assert.Equal(DiagnosticFinality.FutureDependent, callDiag.Finality)
            Assert.Equal("rest-of-statement", callDiag.Reason)
            Assert.DoesNotContain(
                callResult.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
            )
            let elseIfResult = BindAfterMarker(elseIfSource, "{ 1 } el", remainder)
            let elseIfDiag = AssertSingleDiagnostic(elseIfResult, "GS0276")
            Assert.Equal(DiagnosticFinality.FutureDependent, elseIfDiag.Finality)
            Assert.Equal("rest-of-statement", elseIfDiag.Reason)
            Assert.DoesNotContain(
                elseIfResult.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
            )
        }
    }

    @Fact
    func SplitElseKeywordNegativeControls_SpaceAfterPrefixOrOtherWordOrInterveningToken_RemainFinal() {
        let cases = [](Name string, Source string){
            (
                "space-after-el",
                "package Repro\npublic class C {\n    func M() {\n        let x = if true { 0 } el /*CUT*/se { 1 }\n        let _ = x\n    }\n}\n"
            ),
            (
                "non-else-identifier",
                "package Repro\npublic class C {\n    func M() {\n        let x = if true { 0 } foo/*CUT*/\n        let _ = x\n    }\n}\n"
            ),
            (
                "paren-before-el",
                "package Repro\npublic class C {\n    func M() {\n        let x = (if true { 0 }) el/*CUT*/se\n        let _ = x\n    }\n}\n"
            ),
            (
                "closed-call-before-el",
                "package Repro\npublic class C {\n    var flag bool = false\n    func Take(x int32) {}\n    func M() {\n        this.Take(if this.flag { 0 }) el/*CUT*/se\n    }\n}\n"
            )
        }
        for testCase in cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepDiag = AssertSingleDiagnostic(keepResult, "GS0276")
            Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
            Assert.Equal(string.Empty, keepDiag.Reason)
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            let nothingDiag = AssertSingleDiagnostic(nothingResult, "GS0276")
            Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
        }
    }

    shared {
        private func BindAfterMarker(source string, marker string, remainder PrefixRemainder) PrefixBindResult {
            let index = source.IndexOf(marker, StringComparison.Ordinal)
            Assert.True(index >= 0, "Marker not found: ${marker}")
            let cut = index + marker.Length
            let tree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
            let compilation = Compilation(tree)
            compilation.IsLibrary = true
            return compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
        }

        private func BindAtCut(source string, remainder PrefixRemainder) PrefixBindResult {
            let cut = source.IndexOf("/*CUT*/", StringComparison.Ordinal)
            Assert.True(cut >= 0)
            let tree = SyntaxTree.Parse(SourceText.From(source.Replace("/*CUT*/", string.Empty), "repro.gs"))
            let compilation = Compilation(tree)
            compilation.IsLibrary = true
            return compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
        }

        private func AssertSingleDiagnostic(result PrefixBindResult, id string) ClassifiedDiagnostic {
            let matching = result.Diagnostics.Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id == id).ToList()
            Assert.Single(matching)
            return matching[0]
        }
    }
}
