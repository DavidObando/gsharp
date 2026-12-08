// <copyright file="StaticVirtualInterfaceParserTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import System.Linq
import Xunit
import Xunit.Sdk

/// ADR-0089 / issue #755 (issue #865 revision): parser surface tests for
/// static-virtual interface members. Verifies that the parser accepts the
/// `shared { … }` form inside an `interface` body for both abstract
/// (body-less) and default-body shapes, that the syntax tree marks those
/// methods as static, and that the removed `static func` modifier form is
/// rejected.
open class StaticVirtualInterfaceParserTests {
    @Fact
    func Abstract_SharedFunc_Parses() {
        const source = `package P
interface IFoo {
  shared {
    func F() int32;
  }
}
`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
    }

    @Fact
    func Default_SharedFunc_WithBody_Parses() {
        const source = `package P
interface IFoo {
  shared {
    func F() int32 { return 1 }
  }
}
`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
    }

    @Fact
    func Abstract_SharedFunc_CarriesStaticModifierInSyntax() {
        const source = `package P
interface IFoo {
  shared {
    func F() int32;
  }
}
`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
        let iface = FindInterface(tree, "IFoo")
        let method = iface.Methods.Single()
        Assert.True(method.HasStaticModifier)
        Assert.Equal("shared", method.StaticModifier!!.Text)
        Assert.Null(method.Body)
    }

    @Fact
    func Default_SharedFunc_CarriesStaticModifierAndBody() {
        const source = `package P
interface IFoo {
  shared {
    func F() int32 { return 1 }
  }
}
`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
        let iface = FindInterface(tree, "IFoo")
        let method = iface.Methods.Single()
        Assert.True(method.HasStaticModifier)
        Assert.Equal("shared", method.StaticModifier!!.Text)
        Assert.NotNull(method.Body)
    }

    @Fact
    func StaticAndInstance_Methods_CanCoexistInInterface() {
        const source = `package P
interface IBoth {
    shared {
        func S() int32;
    }
    func I() int32;
}`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
        let iface = FindInterface(tree, "IBoth")
        let methods = iface.Methods.ToArray()
        Assert.Equal(2, methods.Length)
        let staticMethod = methods.Single((m FunctionDeclarationSyntax) -> m.HasStaticModifier)
        let instanceMethod = methods.Single((m FunctionDeclarationSyntax) -> !m.HasStaticModifier)
        Assert.Equal("S", staticMethod.Identifier.Text)
        Assert.Equal("I", instanceMethod.Identifier.Text)
    }

    @Fact
    func PrivateSharedFunc_CarriesStaticAndPrivateModifiers() {
        const source = `package P
interface IFoo {
    shared {
        private func Helper() int32 { return 0 }
    }
}`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
        let iface = FindInterface(tree, "IFoo")
        let method = iface.Methods.Single()
        Assert.True(method.HasStaticModifier)
        Assert.NotNull(method.AccessibilityModifier)
        Assert.Equal("private", method.AccessibilityModifier!!.Text)
    }

    @Fact
    func RemovedStaticFuncModifier_IsRejected() {
        // Issue #865 revision: `static` is no longer a contextual keyword on
        // interface members. The old `static func` form now falls through to
        // the generic "unexpected token" parser error (GS0005).
        const source = `package P
interface IFoo {
  static func F() int32
}
`
        let tree = SyntaxTree.Parse(source)
        Assert.Contains(tree.Diagnostics, (d Diagnostic) -> d.Id == "GS0005")
    }

    @Fact
    func NonFunc_InInterfaceSharedBlock_ReportsGS0330() {
        // Unsupported members (such as `event`) inside an interface `shared`
        // block report GS0330 at the member start with accurate wording.
        const source = `package P
interface IFoo {
    shared {
        event Changed System.Action
    }
}`
        let tree = SyntaxTree.Parse(source)
        let diagnostic = Assert.Single(tree.Diagnostics.Where((d Diagnostic) -> d.Id == "GS0330"))
        Assert.Equal(3, diagnostic.Location.StartLine)
        Assert.Equal(8, diagnostic.Location.StartCharacter)
        Assert.Equal("event", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.Equal(
            "Only 'func', 'prop', 'var', 'let', and 'const' members are allowed inside the 'shared' block of interface 'IFoo'; 'init' blocks and other members are not supported.",
            diagnostic.Message
        )
        Assert.DoesNotContain("Only 'func' members", diagnostic.Message)
        Assert.DoesNotContain("interface static state is not supported", diagnostic.Message)
    }

    @Fact
    func InitBlock_InInterfaceSharedBlock_ReportsGS0330WithAccurateWording() {
        // Issue #6374: interface static fields use declaration initializers,
        // and user-written `shared { init { ... } }` blocks report GS0330
        // without claiming that interface static state is unsupported.
        const source = `package P
interface I {
    shared {
        var V int32 = 1
        let L int32 = 2
        init { V = 3 }
    }
}`
        let tree = SyntaxTree.Parse(source)
        let diagnostic = Assert.Single(tree.Diagnostics.Where((d Diagnostic) -> d.Id == "GS0330"))
        Assert.Equal(5, diagnostic.Location.StartLine)
        Assert.Equal(8, diagnostic.Location.StartCharacter)
        Assert.Equal("init", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.Equal(
            "Only 'func', 'prop', 'var', 'let', and 'const' members are allowed inside the 'shared' block of interface 'I'; 'init' blocks and other members are not supported.",
            diagnostic.Message
        )
        Assert.DoesNotContain("Only 'func' members", diagnostic.Message)
        Assert.DoesNotContain("interface static state is not supported", diagnostic.Message)
    }

    @Fact
    func SupportedMembers_InInterfaceSharedBlock_ParseWithoutGS0330() {
        // All member kinds accepted by ParseInterfaceSharedBlock parse cleanly
        // without GS0330: `func`, `prop`, `var`, `let`, and `const`.
        const source = `package P
interface IAll {
    shared {
        func AbstractOp() int32;
        func DefaultOp() int32 { return 1 }
        private func Helper() int32 { return 2 }
        prop AbstractProp int32 { get; }
        prop DefaultProp int32 { get { return 3 } }
        var Count int32 = 1
        let Label string = "c"
        const Max int32 = 100
        internal var InternalCount int32 = 4
    }
}`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
        let iface = FindInterface(tree, "IAll")
        Assert.Equal(3, iface.Methods.Length)
        Assert.Equal(2, iface.Properties.Length)
        Assert.Equal(4, iface.StaticFields.Length)
    }

    @Fact
    func StaticFieldVarLetConst_InInterfaceSharedBlock_ParsesCleanly() {
        // Issue #1030: interface static *state* — `var`/`let`/`const` fields
        // in an interface shared block parse without diagnostics.
        const source = `package P
interface ICounter {
    shared {
        var Count int32
        let Label string = "c"
        const Max int32 = 100
    }
}`
        let tree = SyntaxTree.Parse(source)
        Assert.DoesNotContain(tree.Diagnostics, (d Diagnostic) -> d.Id == "GS0330")
        let iface = FindInterface(tree, "ICounter")
        Assert.Equal(3, iface.StaticFields.Length)
    }

    shared {
        private func FindInterface(tree SyntaxTree, name string) InterfaceDeclarationSyntax {
            let root = cast[CompilationUnitSyntax](tree.Root)
            for member in root.Members {
                if member is InterfaceDeclarationSyntax iface && iface.Identifier.Text == name {
                    return iface
                }
            }
            throw XunitException("interface $name not found")
        }
    }
}
