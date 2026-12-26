// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import Xunit

class Issue6940DeclarationRecoveryTests {
    @Fact
    func MalformedDeclarationsReportSyntaxErrorsAtTheMissingTokens() {
        for (source, errorStart) in[](string, int32){
            ("class:,(", 5),
            ("class C : (", 11),
            ("class C : Base, (", 17),
            ("struct S : map[", 15),
            ("data class D : Base, []", 23),
            ("interface I : J, (", 18),
            ("enum E { A,", 11),
            ("func F(x int32", 14),
            ("class C { prop P int32 { get;", 29),
            ("class C { event Changed", 23),
            ("class C { init(x int32", 22),
            ("func (self C) F(", 16),
            ("class C[T](x T) : Base[T", 24),
            ("@System.Obsolete(", 17),
            ("func F() { using let s =", 24),
            ("import System.", 14)
        } {
            let tree = SyntaxTree.Parse(source)
            Assert.Contains(tree.Diagnostics, (d Diagnostic) -> d.Id == "GS0005" && d.Location.Span.Start == errorStart)
        }
    }
}
