// <copyright file="Issue6527ArrayCollectionInitializerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6527: an array member has no usable collection Add, so a braced
/// member initializer reports GS0369 instead of compiling and throwing.
class Issue6527ArrayCollectionInitializerTests {
    @Fact
    func ArrayMember_BracedInitializer_ReportsGS0369() {
        let diagnostics = Bind(`class Box {
    var Tags []string = []string{}
}

let box = Box(){.Tags: {"a"}}`)
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0369" &&
                diagnostic.Location.StartLine == 4 &&
                diagnostic.Location.StartCharacter == 23 &&
                diagnostic.Location.Span.Length == 1
        )
        Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "GS9998")
    }

    @Fact
    func DataClassArrayMember_BracedInitializer_ReportsGS0369() {
        let diagnostics = Bind(`data class Box(Tags []string)

let box = Box{Tags: {"a", "b"}}`)
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0369" &&
                diagnostic.Location.StartLine == 2 &&
                diagnostic.Location.StartCharacter == 14 &&
                diagnostic.Location.Span.Length == 4
        )
        Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "GS9998")
    }

    @Fact
    func ArrayMember_SpreadInitializer_ReportsGS0369() {
        let diagnostics = Bind(`class Box {
    var Tags []string = []string{}
}

let source = []string{"a"}
let box = Box(){.Tags: {...source}}`)
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0369" &&
                diagnostic.Location.StartLine == 5 &&
                diagnostic.Location.StartCharacter == 23 &&
                diagnostic.Location.Span.Length == 1
        )
        Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "GS9998")
    }

    shared {
        private func Bind(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(source)
            if tree.Diagnostics.Any() {
                return tree.Diagnostics
            }
            let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            return if scope_.Diagnostics.Any() {
                scope_.Diagnostics
            } else {
                Binder.BindProgram(scope_).Diagnostics.ToImmutableArray()
            }
        }
    }
}
