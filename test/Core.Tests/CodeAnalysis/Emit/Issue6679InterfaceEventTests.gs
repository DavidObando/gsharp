// <copyright file="Issue6679InterfaceEventTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

open class Issue6679InterfaceEventTests {
    @Fact
    func DefaultAccessorsAreVirtualAndHaveBodies() {
        let asm = Compile(`import System
public interface I {
    event Changed Action { add { } remove { } }
}`, "Issue6679Metadata")
        let ev = asm.GetTypes().Single((t Type) -> t.Name == "I").GetEvent("Changed")!!
        Assert.True(ev.AddMethod!!.IsVirtual)
        Assert.False(ev.AddMethod!!.IsAbstract)
        Assert.NotNull(ev.AddMethod!!.GetMethodBody())
        Assert.True(ev.RemoveMethod!!.IsVirtual)
        Assert.False(ev.RemoveMethod!!.IsAbstract)
        Assert.NotNull(ev.RemoveMethod!!.GetMethodBody())
    }

    @Theory
    @InlineData("")
    @InlineData("{ add { } remove { } }")
    func MethodPseudoAttributesApplyToBothAccessorShapes(accessors string) {
        let asm = Compile(
            "import System\nimport System.Runtime.InteropServices\npublic interface I { @method:PreserveSig event Changed Action " +
                accessors +
                " }",
            "Issue6679Pseudo"
        )
        let ev = asm.GetTypes().Single((t Type) -> t.Name == "I").GetEvent("Changed")!!
        for method in[]MethodInfo{ev.AddMethod!!, ev.RemoveMethod!!} {
            Assert.True((method.GetMethodImplementationFlags() & MethodImplAttributes.PreserveSig) != 0)
            Assert.Equal(accessors.Length == 0, method.IsAbstract)
        }
    }

    @Fact
    func DefaultAccessorsDispatchThroughInterface() {
        let asm = Compile(`import System
public interface I {
    event Changed Action {
        add {
            Console.Write("add")
            value()
        }
        remove {
            Console.Write("remove")
            value()
        }
    }
}
class C : I { }
var c I = C()
var h = func() { Console.Write("handler") }
c.Changed += h
c.Changed -= h`, "Issue6679Dispatch")
        let entry = asm
            .GetTypes()
            .Single((t Type) -> t.Name == "<Program>")
            .GetMethod("<Main>$$", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)!!
        let previous = Console.Out
        using let output = StringWriter()
        Console.SetOut(output)
        try {
            entry.Invoke(
                nil,
                if entry.GetParameters().Length == 0 { default([]?object?) } else { []object? {Array.Empty[string]()} }
            )
        } finally {
            Console.SetOut(previous)
        }
        Assert.Equal("addhandlerremovehandler", output.ToString())
    }

    @Theory
    @InlineData("add")
    @InlineData("remove")
    func EditedAccessorMatchesFreshDiagnostics(accessor string) {
        let source = "import System\ninterface I { event Changed Action { add { } remove { } } }"
        let before = SyntaxTree.Parse(source)
        let after = SyntaxTree.Parse(source.Replace(accessor + " { }", accessor + " { Missing() }"))
        let original = Compilation(before){IsLibrary = true}
        Assert.DoesNotContain(original.GetDiagnostics(), (d Diagnostic) -> d.IsError)
        let fork = original.Fork(before, after)
        let actual = fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError).Select((d Diagnostic) -> d.Id).ToArray()
        let expected = Compilation(after){IsLibrary = true}
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.IsError)
            .Select((d Diagnostic) -> d.Id)
            .ToArray()
        Assert.NotEmpty(expected)
        Assert.Equal(expected, actual)
    }

    @Theory
    @InlineData("add { }", "Changed")
    @InlineData("add { } remove;", "Changed")
    @InlineData("add { } remove { } raise { }", "Changed")
    @InlineData("add { } add { } remove { }", "Changed")
    @InlineData("add { } add { }", "Changed")
    func UnsupportedAccessorShapesAreRejected(accessors string, name string) {
        let source = "import System\ninterface I { event " + name + " Action { " + accessors + " } }"
        using let pe = MemoryStream()
        let result = Compilation(SyntaxTree.Parse(source)).Emit(pe)
        Assert.False(result.Success)
        let diagnostic = Assert.Single(result.Diagnostics.Where((d Diagnostic) -> d.Id == "GS0699"))
        Assert.Equal(source.IndexOf(name, StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(
            "Interface event 'Changed' must not have an explicit interface qualifier, and an accessor list must contain exactly one 'add' and one 'remove', each with a body.",
            diagnostic.Message
        )
    }

    @Fact
    func ExplicitInterfaceQualifierIsRejected() {
        let source = "import System\ninterface I { event Changed Action }\ninterface J : I { event (I) Changed Action { add { } remove { } } }"
        using let pe = MemoryStream()
        let result = Compilation(SyntaxTree.Parse(source)).Emit(pe)
        Assert.False(result.Success)
        let diagnostic = Assert.Single(result.Diagnostics.Where((d Diagnostic) -> d.Id == "GS0699"))
        Assert.Equal(source.LastIndexOf("Changed", StringComparison.Ordinal), diagnostic.Location.Span.Start)
    }

    @Theory
    @InlineData("shared { event Changed Action { add { } remove { } } }", "GS0330", "event")
    @InlineData("private event Changed Action { add { } remove { } }", "GS0005", "private")
    @InlineData("sealed event Changed Action { add { } remove { } }", "GS0005", "sealed")
    func UnsupportedModifiersAreRejected(member string, id string, token string) {
        let source = "import System\ninterface I { " + member + " }"
        using let pe = MemoryStream()
        let result = Compilation(SyntaxTree.Parse(source)).Emit(pe)
        Assert.False(result.Success)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Id == id && d.Location.Span.Start == source.IndexOf(token, StringComparison.Ordinal)
        )
    }

    shared {
        private func Compile(source string, name string) Assembly {
            using let pe = MemoryStream()
            let result = Compilation(SyntaxTree.Parse(source)).Emit(pe)
            Assert.True(result.Success, string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Message)))
            pe.Position = 0
            return AssemblyLoadContext(name, isCollectible: true).LoadFromStream(pe)
        }
    }
}
