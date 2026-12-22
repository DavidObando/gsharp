// <copyright file="ImportedAttributeBindingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests.Fixtures
import GSharp.Tests
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import Xunit

/// Regression tests for issue #288: applying an attribute defined in a
/// referenced/imported assembly must not crash binding. Attribute types loaded
/// through a (cref:System.Reflection.MetadataLoadContext) cannot be read
/// with runtime reflection (`Attribute.GetCustomAttribute` throws
/// (cref:System.InvalidOperationException)), so
/// (cref:KnownAttributes.GetAttributeUsage) must read
/// `[AttributeUsage]` via (cref:System.Reflection.CustomAttributeData).
open class ImportedAttributeBindingTests {
    @Fact
    func Imported_Attribute_With_Usage_Binds_Without_Crash() {
        let source = `package Demo
import GSharp.Core.Tests.Fixtures

@ImportedMarker
class Hello {
}`
        let globalScope = BindWithFixtures(source)
        let hello = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Hello")
        let attr = Assert.Single(hello.Attributes)
        Assert.Equal("GSharp.Core.Tests.Fixtures.ImportedMarkerAttribute", attr.AttributeType.Name)
        Assert.Equal(AttributeTargetKind.Type, attr.Target)
        // The attribute's [AttributeUsage] permits Class targets, so there must
        // be no invalid-use-site (GS0201) diagnostic.
        Assert.DoesNotContain(globalScope.Diagnostics, (d Diagnostic) -> d.Id == "GS0201")
    }

    @Fact
    func Imported_Attribute_On_Method_Binds_Without_Crash() {
        let source = `package Demo
import GSharp.Core.Tests.Fixtures

class Hello {
    @ImportedMarker
    func Index() string {
        return "hi"
    }
}`
        let globalScope = BindWithFixtures(source)
        Assert.DoesNotContain(globalScope.Diagnostics, (d Diagnostic) -> d.Id == "GS0201")
    }

    @Fact
    func Imported_Attribute_Without_Usage_Defaults_To_All() {
        // ImportedDefaultAttribute carries no [AttributeUsage]; the CLR default
        // (AttributeTargets.All) must apply, so applying it to a type is valid.
        let source = `package Demo
import GSharp.Core.Tests.Fixtures

@ImportedDefault
class Hello {
}`
        let globalScope = BindWithFixtures(source)
        let hello = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Hello")
        Assert.Single(hello.Attributes)
        Assert.DoesNotContain(globalScope.Diagnostics, (d Diagnostic) -> d.Id == "GS0201")
    }

    @Fact
    func NamedConstructorArguments_UseTheCompleteAllocatedParameterScope() {
        let globalScope = BindWithIssue4503Contracts(`package Demo
import Issue4503.Contracts

@ImportedReservedNamed(params__: "a", params_: "b")
class Hello {
}`)
        let attribute = Assert.Single(globalScope.Structs.Single((s StructSymbol) -> s.Name == "Hello").Attributes)
        Assert.Equal("a", attribute.GetConstructorArgument(0, "params")?.Value)
        Assert.Equal("b", attribute.GetConstructorArgument(1, "params_")?.Value)
    }

    @Fact
    func NamedConstructorMetadataName_ComesFromTheSelectedOverload() {
        let globalScope = BindWithIssue4503Contracts(`package Demo
import Issue4503.Contracts

@ImportedOverloadedReserved(params_: 1)
class Hello {
}`)
        let attribute = Assert.Single(globalScope.Structs.Single((s StructSymbol) -> s.Name == "Hello").Attributes)
        let argument = Assert.Single(attribute.PositionalArguments)
        Assert.Equal("params", attribute.GetConstructorParameterMetadataName(argument))
    }

    @Fact
    func EscapedRawClrConstructorParameterName_IsRecognized() {
        let globalScope = BindWithIssue4503Contracts(`package Demo
import Issue4503.Contracts

@ImportedReservedNamed($params: "a", params_: "b")
class Hello {
}`)
        let attribute = Assert.Single(globalScope.Structs.Single((s StructSymbol) -> s.Name == "Hello").Attributes)
        Assert.Equal("a", attribute.GetConstructorArgument(0, "params")?.Value)
        Assert.Equal("b", attribute.GetConstructorArgument(1, "params_")?.Value)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func Imported_UseSiteAttributes_Report_InBothMetadataModes(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let resolver = FixtureResolver()
        let source = `import GSharp.Core.Tests.Fixtures
func Main() {
    ImportedUseSiteFixture.Old()
    ImportedUseSiteFixture.Experimental()
    ImportedUseSiteFixture.Trimmed()
    ImportedUseSiteFixture.Dynamic()
    ImportedUseSiteFixture.SingleFile()
}`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        let program = Binder.BindProgram(
            globalScope,
            resolver,
            BodyBindingOptions(
                nil,
                nil,
                EnableTrimAnalyzer: true,
                EnableAotAnalyzer: true,
                EnableSingleFileAnalyzer: true
            )
        )
        Assert.Contains(
            program.Diagnostics,
            (d Diagnostic) -> d.Id == "GS0204" && d.Severity == DiagnosticSeverity.Warning
        )
        Assert.Contains(
            program.Diagnostics,
            (d Diagnostic) -> d.Id == "FIXTUREEXP1" && d.Severity == DiagnosticSeverity.Error
        )
        Assert.Contains(program.Diagnostics, (d Diagnostic) -> d.Id == "IL2026")
        Assert.Contains(program.Diagnostics, (d Diagnostic) -> d.Id == "IL3050")
        Assert.Contains(program.Diagnostics, (d Diagnostic) -> d.Id == "IL3002")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func RefStructCompatibilityMarker_IsNotAUserObsoleteDiagnostic(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`namespace RefMarker;
public ref struct Current { }
[System.Obsolete("use Current", true)]
public ref struct Retired { }
`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `import RefMarker
func Valid(value Current) {}
func Invalid(value Retired) {}`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        let program = Binder.BindProgram(declarations, resolver)
        let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
        let obsolete = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.Equal(DiagnosticSeverity.Error, obsolete.Severity)
        Assert.Equal(source.IndexOf("Retired"), obsolete.Location.Span.Start)
        Assert.Contains("use Current", obsolete.Message)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, true)
    func UseSiteShapeMatrix_ReportsSelectedSymbol(mode MetadataModelMode, imported bool) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(UseSiteShapeClrSource)
        using let resolver = fixture.RuntimeReferences()
        let prefix = if imported {
            "import System\nimport System.Collections.Generic\nimport ShapeContracts\n"
        } else {
            UseSiteShapeSource
        }
        let cases = []string{
            "func Test() { UseTarget.Static() }",
            "func Test() { let target = UseTarget()\n target.Instance() }",
            "func Test() { let target = UseTarget()\n target.Extension() }",
            "func Test() { let target = UseTarget()\n let value = target.Value }",
            "func Test() { let target = UseTarget()\n target.Value = 1 }",
            "func Handler() {}\nfunc Test() { let target = UseTarget()\n target.Changed += Handler }",
            "func Test() { let target = CtorTarget() }",
            "func Test() { let target = CtorTarget{} }",
            "func Test() { let target = ValueCtorTarget{} }",
            "func Test(value Token) {}",
            "class Holder { var Value Token? }",
            "func Test() { var value Token? = nil }",
            "func Test(value List[Token]) {}",
            "@ShapeMarker\nclass Marked {}",
            "func Test() { let target = UseTarget()\n let callback Action = target.Instance }",
            "func Test() { let left = UseTarget()\n let right = left + left }",
            "func Test() { let target = UseTarget()\n let value = target[0] }",
            "func Test() { let target = UseTarget()\n target[0] = 1 }",
            "class Holder { var Value int32 = UseTarget.Static() }",
            "func Test(target UseTarget) int32 -> switch target { case { Value: > 0 }: 1 default: 0 }",
            "func Test(box FieldBox[int32]) int32 -> box.Value",
            "func Test(box FieldBox[int32]) { box.Value = 1 }",
            "func Test(box FieldBox[int32]) int32 -> box.Method(0)",
            "func Test(box FieldBox[int32]) int32 -> box.Property",
            "func Test(box Projected) int32 -> box.Value",
            "func Test(box Projected) { box.Value = 1 }",
            "func Test(box Projected) int32 -> box.Run()",
            "func Test(box Projected) int32 -> box.Property",
            "func Test(box Projected) { box.Write = 1 }",
            "@ConstructorMarker\nclass Marked {}",
            "@MemberMarker(Field = 1)\nclass Marked {}",
            "@MemberMarker(Property = 1)\nclass Marked {}",
            "@assembly:ShapeMarker",
            "@module:ShapeMarker"
        }
        let expectedAnchors = []string{
            "Static",
            "Instance",
            "Extension",
            "Value",
            "Value",
            "Changed",
            "CtorTarget",
            "CtorTarget",
            "ValueCtorTarget",
            "Token",
            "Token",
            "Token",
            "Token",
            "@ShapeMarker",
            "Instance",
            "left + left",
            "target[0]",
            "target[0]",
            "Static",
            "Value",
            "Value",
            "Value",
            "Method",
            "Property",
            "Value",
            "Value",
            "Run",
            "Property",
            "Write",
            "@ConstructorMarker",
            "Field",
            "Property",
            "@assembly:ShapeMarker",
            "@module:ShapeMarker"
        }
        for var caseIndex = 0; caseIndex < cases.Length; caseIndex++ {
            let use = cases[caseIndex]
            let isFileAttribute = use.StartsWith("@assembly:") || use.StartsWith("@module:")
            let start = if !isFileAttribute {
                prefix.Length + 1
            } else if imported {
                prefix.Length
            } else {
                prefix.IndexOf("class UseTarget")
            }
            let source = if isFileAttribute {
                prefix.Insert(start, use + "\n")
            } else {
                prefix + "\n" + use
            }
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
            let program = Binder.BindProgram(declarations, resolver)
            let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
            let reports = diagnostics.Where((diagnostic Diagnostic) -> diagnostic.Id == "SHAPE").ToArray()
            Assert.True(
                reports.Length > 0,
                use +
                    "\n" +
                    string.Join(
                        "\n",
                        diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id + ": " + diagnostic.Message)
                    )
            )
            Assert.All(
                reports,
                (diagnostic Diagnostic) -> {
                    Assert.Equal(DiagnosticSeverity.Error, diagnostic.Severity)
                    let expected = start + use.LastIndexOf(expectedAnchors[caseIndex])
                    Assert.Equal(expected, diagnostic.Location.Span.Start)
                }
            )
            Assert.DoesNotContain(
                diagnostics,
                (diagnostic Diagnostic) -> diagnostic.IsError && diagnostic.Id != "SHAPE"
            )
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func UseSiteBinding_RegistersQualifierConstructionAndBaseProperty(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
namespace BindingContracts {
[Experimental("QUALIFIER")] public static class Preview { public static void Run() {} public static int Field; }
[Experimental("CONSTRUCTION")] public class PreviewClass { public PreviewClass() {} }
[Obsolete("retired type")] public class RetiredClass { public RetiredClass() {} }
public class Base { [Experimental("BASE_PROPERTY")] public virtual int Value { get; set; } }
public interface IMarked { [Experimental("INTERFACE_PROPERTY")] int Value { get => 0; set {} } }
}`)
        using let resolver = fixture.RuntimeReferences()
        let prefix = "import BindingContracts\n"
        let cases = [](Source string, Id string, Anchor string){
            ("func Run() { Preview.Run() }", "QUALIFIER", "Preview"),
            ("func Run() int32 -> Preview.Field", "QUALIFIER", "Preview"),
            ("func Run() { let value = PreviewClass() }", "CONSTRUCTION", "PreviewClass"),
            ("func Run() { let value = RetiredClass() }", "GS0204", "RetiredClass"),
            ("class Derived : Base { func Run() int32 -> base.Value }", "BASE_PROPERTY", "Value"),
            ("class Derived : Base { func Run() { base.Value = 1 } }", "BASE_PROPERTY", "Value"),
            ("class Derived : IMarked { func Run() int32 -> base[IMarked].Value }", "INTERFACE_PROPERTY", "Value"),
            ("class Derived : IMarked { func Run() { base[IMarked].Value = 1 } }", "INTERFACE_PROPERTY", "Value")
        }
        for entry in cases {
            let source = prefix + entry.Source
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
            let program = Binder.BindProgram(declarations, resolver)
            let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
            let reports = diagnostics.Where((item Diagnostic) -> item.Id == entry.Id).ToArray()
            Assert.True(reports.Length == 1, entry.Source + "\n" + string.Join("\n", diagnostics))
            Assert.Equal(source.LastIndexOf(entry.Anchor), reports[0].Location.Span.Start)
            Assert.DoesNotContain(diagnostics, (item Diagnostic) -> item.IsError && item.Id != entry.Id)
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func SelectedAccessors_KeepRequirementsAndLiteralMessages(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
namespace Accessors;
public class AccessorTarget {
    public int Value {
        [RequiresUnreferencedCode("Uses {name} and {0}")] get => 0;
        [RequiresDynamicCode("setter")] set { }
    }
    public event Action Changed {
        [RequiresAssemblyFiles("add {handler}")] add { }
        remove { }
    }
    [Obsolete("ordinary")] public void Old() { }
    [Obsolete("error", true)] public void Removed() { }
    [Obsolete("custom {detail}", DiagnosticId = "CUSTOMOLD", UrlFormat = "https://example.test/{0}")] public void Custom() { }
}`)
        using let resolver = fixture.RuntimeReferences()
        let source = `import Accessors
func Handler() {}
func Main() {
    let target = AccessorTarget()
    let value = target.Value
    target.Value = 1
    target.Changed += Handler
    target.Changed -= Handler
    target.Old()
    target.Removed()
    target.Custom()
}`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        let program = Binder.BindProgram(
            declarations,
            resolver,
            BodyBindingOptions(
                nil,
                nil,
                EnableTrimAnalyzer: true,
                EnableAotAnalyzer: true,
                EnableSingleFileAnalyzer: true
            )
        )
        let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
        let trim = Assert.Single(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "IL2026")
        Assert.Contains("Uses {name} and {0}", trim.Message)
        let dynamic = Assert.Single(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "IL3050")
        Assert.Contains("setter", dynamic.Message)
        let files = Assert.Single(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "IL3002")
        Assert.Contains("add {handler}", files.Message)
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0204" && diagnostic.Severity == DiagnosticSeverity.Warning
        )
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0204" && diagnostic.Severity == DiagnosticSeverity.Error
        )
        let custom = Assert.Single(diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "CUSTOMOLD")
        Assert.Equal(DiagnosticSeverity.Warning, custom.Severity)
        Assert.Contains("custom {detail}", custom.Message)
        Assert.Equal("https://example.test/CUSTOMOLD", custom.Descriptor!!.HelpLinkUri)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func PropertyPatterns_CheckMemberAndSelectedGetter(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
namespace PatternAttributes;
public class Target {
    [Experimental("PATTERN")] public int Value { [RequiresUnreferencedCode("getter")] get => 1; }
    [Obsolete("old")] public int Old => 1;
}`)
        using let resolver = fixture.RuntimeReferences()
        let source = `import PatternAttributes
func Match(target Target) int32 -> switch target { case { Value: > 0, Old: > 0 }: 1 default: 0 }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        let program = Binder.BindProgram(declarations, resolver, BodyBindingOptions(nil, nil, EnableTrimAnalyzer: true))
        let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
        for id in[]string{"PATTERN", "IL2026", "GS0204"} {
            let diagnostic = Assert.Single(diagnostics, (item Diagnostic) -> item.Id == id)
            Assert.Equal(
                source.IndexOf(
                    if id == "GS0204" {
                        "Old:"
                    } else {
                        "Value:"
                    }
                ),
                diagnostic.Location.Span.Start
            )
        }
        Assert.DoesNotContain(diagnostics, (item Diagnostic) -> item.IsError && item.Id != "PATTERN")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, true)
    func BaseInitializers_CheckSelectedConstructorsAndPrimaryArguments(mode MetadataModelMode, imported bool) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System.Diagnostics.CodeAnalysis;
namespace BaseAttributes {
public class MarkedBase {
    public MarkedBase(int unused) {}
    [Experimental("BASE")] public MarkedBase() {}
}
public class ArgumentBase { public ArgumentBase(int seed) {} }
public static class Seeds { [Experimental("BASE")] public static int Next() => 0; }
}`)
        using let resolver = fixture.RuntimeReferences()
        let prefix = if imported {
            "import System.Diagnostics.CodeAnalysis\nimport BaseAttributes\n"
        } else {
            `import System.Diagnostics.CodeAnalysis
open class MarkedBase {
    init(unused int32) {}
    @Experimental("BASE") init() {}
}
open class ArgumentBase(seed int32) {}
class Seeds { shared { @Experimental("BASE") func Next() int32 -> 0 } }
`
        }
        let source = prefix + `class Explicit : MarkedBase { init() : base() {} }
class Primary(value int32) : ArgumentBase(Seeds.Next()) {}
class Implicit : MarkedBase {}
class ImplicitPrimary(value int32) : MarkedBase {}
class ExplicitBody : MarkedBase { init() {} }
class Delegating {
    @Experimental("BASE") init(value int32) {}
    convenience init() { init(1) }
}
@Experimental("BASE")
class Allowed : MarkedBase {}
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        let program = Binder.BindProgram(declarations, resolver)
        let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
        let reports = diagnostics.Where((item Diagnostic) -> item.Id == "BASE").ToArray()
        let uses = [](Context string, Anchor string){
            ("class Explicit", "base()"),
            ("class Primary", "Next()"),
            ("class Implicit :", "MarkedBase"),
            ("class ImplicitPrimary", "MarkedBase"),
            ("class ExplicitBody", "init()"),
            ("convenience init()", "init(1)")
        }
        Assert.Equal(uses.Length, reports.Length)
        for (context, anchor) in uses {
            let start = source.IndexOf(anchor, source.IndexOf(context))
            Assert.Contains(reports, (item Diagnostic) -> item.Location.Span.Start == start)
        }
        Assert.DoesNotContain(diagnostics, (item Diagnostic) -> item.IsError && item.Id != "BASE")
    }

    @Fact
    func BaseInitializers_EmitTheSelectedParameterlessOverload() {
        let result = EmittedOracle.Evaluate(`open class Base {
    var result int32
    init(wrong int32) { result = wrong }
    init() { result = 21 }
    func Read() int32 -> result
}
class DefaultDerived : Base {}
class PrimaryDerived(value int32) : Base {}
DefaultDerived().Read() + PrimaryDerived(0).Read()`)
        Assert.DoesNotContain(result.Diagnostics, (item Diagnostic) -> item.IsError)
        Assert.Null(result.UnhandledException)
        Assert.Equal(42, result.Value)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, true)
    func UseSite_RangeChecksItsSelectedProtocolMembers(mode MetadataModelMode, imported bool) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System.Diagnostics.CodeAnalysis;
namespace LoopContracts {
public class Iterable {
    [Experimental("GETENUM")] public Enumerator GetEnumerator() => new();
}
public class Enumerator {
    [RequiresUnreferencedCode("move")] public bool MoveNext() => false;
    public int Current { [Experimental("CURRENT")] get => 0; }
}
}`)
        using let resolver = fixture.RuntimeReferences()
        let prefix = if imported {
            "import LoopContracts\n"
        } else {
            `import System.Diagnostics.CodeAnalysis
@Oblivious
class Iterable {
    @Experimental("GETENUM")
    func GetEnumerator() Enumerator -> Enumerator()
}
class Enumerator {
    @RequiresUnreferencedCode("move")
    func MoveNext() bool -> false
    @Experimental("CURRENT")
    prop Current int32 { get { return 0 } }
}
`
        }
        for (body, anchor) in[](Body string, Anchor string){
            ("for value in values { }", "for value"),
            ("let result = List[int32](){ ...values }", "...values")
        } {
            let source = "import System.Collections.Generic\n" +
                prefix +
                "func Consume(values Iterable) {\n    " +
                body +
                "\n}\n"
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
            let program = Binder.BindProgram(
                declarations,
                resolver,
                BodyBindingOptions(nil, nil, EnableTrimAnalyzer: true, EnableAotAnalyzer: true)
            )
            let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
            for id in[]string{"GETENUM", "IL2026", "CURRENT"} {
                let reports = diagnostics.Where((item Diagnostic) -> item.Id == id).ToArray()
                Assert.True(reports.Length == 1, source + "\n" + string.Join("\n", diagnostics))
                Assert.Equal(source.LastIndexOf(anchor), reports[0].Location.Span.Start)
            }
            Assert.DoesNotContain(
                diagnostics,
                (item Diagnostic) -> item.IsError && item.Id != "GETENUM" && item.Id != "CURRENT"
            )
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func UseSite_ImplicitMemberMatrix(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
namespace ImplicitContracts {
public class Resource {
    [Experimental("SYNC_DISPOSE")] public void Dispose() {}
    [Experimental("ASYNC_DISPOSE")] public ValueTask DisposeAsync() => default;
}
public class RangeTarget {
    [Experimental("RANGE_LENGTH")] public int Length => 1;
    [Experimental("RANGE_INDEX")] public int this[int index] => 0;
    [Experimental("RANGE_SLICE")] public RangeTarget Slice(int start, int length) => this;
}
public class CountTarget {
    [Experimental("COUNT")] public int Count => 1;
    [Experimental("COUNT_INDEX")] public int this[int index] { get => 0; set {} }
    [Experimental("COUNT_SLICE")] public CountTarget Slice(int start, int length) => this;
}
public struct Pinned<T> {
    private static T storage;
    [Experimental("PIN"), RequiresUnreferencedCode("pin")]
    public ref T GetPinnableReference() => ref storage;
}
public class CloneTarget {
    public CloneTarget() {}
    protected CloneTarget(CloneTarget other) { Value = other.Value; }
    protected Type EqualityContract => typeof(CloneTarget);
    protected bool PrintMembers(System.Text.StringBuilder _) => false;
    public int Value { get; set; }
    [Experimental("CLONE")] public CloneTarget CloneFor() => new(this);
}
public class Pair {
    [Experimental("DECONSTRUCT")] public void Deconstruct(out int a, out int b) { a = 1; b = 2; }
}
public class ConversionInput {}
public class ConversionResult {
    [Experimental("CONVERSION")] public static implicit operator ConversionResult(ConversionInput value) => new();
}
public class Bag {
    [Experimental("BAG_ADD")] public void Add(int number) {}
}
public class Awaitable {
    [Experimental("AWAIT_GET")] public Awaiter GetAwaiter() => default;
}
public struct Awaiter : INotifyCompletion {
    [Experimental("AWAIT_READY")] public bool IsCompleted => true;
    [Experimental("AWAIT_RESULT")] public int GetResult() => 0;
    public void OnCompleted(Action continuation) => continuation();
}
public class Stream {
    [Experimental("STREAM_GET")] public AsyncEnumerator GetAsyncEnumerator() => new();
}
public class AsyncEnumerator {
    [Experimental("STREAM_NEXT")] public ValueTask<bool> MoveNextAsync() => default;
    [Experimental("STREAM_CURRENT")] public int Current => 0;
    [Experimental("STREAM_DISPOSE")] public ValueTask DisposeAsync() => default;
}
[InterpolatedStringHandler]
public struct Handler {
    [Experimental("HANDLER_CTOR")] public Handler(int literalLength, int formattedCount) {}
    [Experimental("HANDLER_LITERAL")] public void AppendLiteral(string text) {}
    [Experimental("HANDLER_FORMATTED")] public void AppendFormatted<T>(T value) {}
}
public static class Host { public static void Log(Handler handler) {} }
public class QuerySource {
    [Experimental("WHERE")] public QuerySource Where(Func<int, bool> predicate) => this;
    [Experimental("SELECT")] public QuerySource Select(Func<int, int> selector) => this;
}
}`)
        // C# cannot spell the clone name recognized by native and imported G# records.
        let image = File.ReadAllBytes(fixture.AssemblyPath)
        let name = Encoding.ASCII.GetBytes("CloneFor\0")
        let offset = image.AsSpan().IndexOf(name)
        Assert.True(offset >= 0)
        Assert.Equal(-1, image.AsSpan(offset + name.Length).IndexOf(name))
        Encoding.ASCII.GetBytes("<Clone>$$\0").CopyTo(image, offset)
        File.WriteAllBytes(fixture.AssemblyPath, image)
        using let resolver = fixture.RuntimeReferences()
        let cases = [](Source string, Ids[]string){
            ("func Run() { using let value = Resource() }", []string{"SYNC_DISPOSE"}),
            ("async func Run() { await using let value = Resource() }", []string{"ASYNC_DISPOSE"}),
            ("func Run(value RangeTarget) bool -> value is [1]", []string{"RANGE_LENGTH", "RANGE_INDEX"}),
            ("func Run(value RangeTarget) { let slice = value[0..^0] }", []string{"RANGE_LENGTH", "RANGE_SLICE"}),
            ("func Run(value CountTarget) int32 -> value[^1]", []string{"COUNT", "COUNT_INDEX"}),
            ("func Run(value CountTarget) { value[^1] = 4 }", []string{"COUNT", "COUNT_INDEX"}),
            (
                "func Run(value CountTarget, bounds System.Range) { let slice = value[bounds] }",
                []string{"COUNT", "COUNT_SLICE"}
            ),
            ("func Run(value CloneTarget) CloneTarget -> value with { Value = 7 }", []string{"CLONE"}),
            ("func Run(value Pinned[int32]) { unsafe { fixed p *int32 = value { *p = 1 } } }", []string{"PIN"}),
            (`@Experimental("PIN")
@RequiresUnreferencedCode("pin")
func Run(value Pinned[int32]) { unsafe { fixed p *int32 = value { *p = 1 } } }`, []string{}),
            (
                "func Run(value QuerySource) QuerySource -> value.Where((x int32) -> x > 0).Select((x int32) -> x)",
                []string{"WHERE", "SELECT"}
            ),
            ("func Run(value Pair) { let (a, b) = value }", []string{"DECONSTRUCT"}),
            ("func Run() { let bag = Bag(){1} }", []string{"BAG_ADD"}),
            ("func Run(value ConversionInput) { let result ConversionResult = value }", []string{"CONVERSION"}),
            (
                "async func Run(value Awaitable) { let result = await value }",
                []string{"AWAIT_GET", "AWAIT_READY", "AWAIT_RESULT"}
            ),
            (
                "async func Run(value Stream) { await for item in value {} }",
                []string{"STREAM_GET", "STREAM_NEXT", "STREAM_CURRENT", "STREAM_DISPOSE"}
            ),
            (
                `func Run(value int32) { Host.Log("value=${value}") }`,
                []string{"HANDLER_CTOR", "HANDLER_LITERAL", "HANDLER_FORMATTED"}
            )
        }
        for entry in cases {
            let source = "import System.Diagnostics.CodeAnalysis\nimport ImplicitContracts\n" + entry.Source
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let declarations = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
            let program = Binder.BindProgram(
                declarations,
                resolver,
                BodyBindingOptions(nil, nil, EnableTrimAnalyzer: true)
            )
            let diagnostics = declarations.Diagnostics.AddRange(program.Diagnostics)
            if entry.Ids.Contains("PIN") {
                let expectedLocation = source.IndexOf("value { *p")
                for id in[]string{"PIN", "IL2026"} {
                    let report = Assert.Single(diagnostics, (item Diagnostic) -> item.Id == id)
                    Assert.Equal(expectedLocation, report.Location.Span.Start)
                }
            } else {
                Assert.DoesNotContain(diagnostics, (item Diagnostic) -> item.Id == "IL2026")
            }
            let actual = diagnostics
                .Where((item Diagnostic) -> item.IsError)
                .Select((item Diagnostic) -> item.Id)
                .ToHashSet()
            Assert.True(actual.SetEquals(entry.Ids), entry.Source + "\n" + string.Join("\n", diagnostics))
        }
    }

    shared {
        private const UseSiteShapeSource string = `import System
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
class UseTarget {
    @Experimental("SHAPE")
    func Instance() {}
    @Experimental("SHAPE")
    prop Value int32 { get; set; }
    @Experimental("SHAPE")
    event Changed Action
    @Experimental("SHAPE")
    prop this[index int32] int32 { get { return 0 } set {} }
    shared {
        @Experimental("SHAPE")
        func Static() int32 -> 0
    }
}
class FieldBox[T] {
    @Experimental("SHAPE") var Value T
    @Experimental("SHAPE") func Method(value T) T -> value
    @Experimental("SHAPE") prop Property T { get { return Value } }
}
class Projected {
    @Experimental("SHAPE") var Value int32
    @Experimental("SHAPE") func Run() int32 -> 0
    @Experimental("SHAPE") prop Property int32 { get; set; }
    @Experimental("SHAPE") prop Write int32 { get; set; }
}
class ConstructorMarkerAttribute : Attribute {
    @Experimental("SHAPE") init() {}
}
class MemberMarkerAttribute : Attribute {
    @Experimental("SHAPE") var Field int32
    @Experimental("SHAPE") prop Property int32 { get; set; }
}
class CtorTarget {
    @Experimental("SHAPE")
    init() {}
}
data struct ValueCtorTarget {
    @Experimental("SHAPE")
    init() {}
}
@Experimental("SHAPE")
class Token {}
@Experimental("SHAPE")
class ShapeMarkerAttribute : Attribute {}
@Experimental("SHAPE")
func (target UseTarget) Extension() {}
@Experimental("SHAPE")
func (left UseTarget) operator +(right UseTarget) UseTarget { return left }
`

        private const UseSiteShapeClrSource string = `using System;
using System.Diagnostics.CodeAnalysis;
#pragma warning disable SHAPE
namespace ShapeContracts {
public class UseTarget {
    [Experimental("SHAPE")] public static int Static() => 0;
    [Experimental("SHAPE")] public void Instance() {}
    [Experimental("SHAPE")] public int Value { get; set; }
    [Experimental("SHAPE")] public event Action Changed { add {} remove {} }
    [Experimental("SHAPE")] public int this[int index] { get => 0; set {} }
    [Experimental("SHAPE")] public static UseTarget operator +(UseTarget left, UseTarget right) => left;
}
public class FieldBox<T> {
    [Experimental("SHAPE")] public T Value;
    [Experimental("SHAPE")] public T Method(T value) => value;
    [Experimental("SHAPE")] public T Property => Value;
}
public record Projected {
    [Experimental("SHAPE")] public int Value;
    [Experimental("SHAPE")] public int Run() => 0;
    public int Property { [Experimental("SHAPE")] get => 0; }
    public int Write { get => 0; [Experimental("SHAPE")] set {} }
}
public class ConstructorMarkerAttribute : Attribute {
    [Experimental("SHAPE")] public ConstructorMarkerAttribute() {}
}
public class MemberMarkerAttribute : Attribute {
    [Experimental("SHAPE")] public int Field;
    public int Property { get => 0; [Experimental("SHAPE")] set {} }
}
public class CtorTarget { [Experimental("SHAPE")] public CtorTarget() {} }
public struct ValueCtorTarget { [Experimental("SHAPE")] public ValueCtorTarget() {} }
[Experimental("SHAPE")] public class Token {}
[Experimental("SHAPE")] public class ShapeMarkerAttribute : Attribute {}
public static class Extensions { [Experimental("SHAPE")] public static void Extension(this UseTarget value) {} }
}`

        private func FixtureResolver() ReferenceResolver {
            // Supplying a real reference path forces the compiler to load attribute
            // types through a MetadataLoadContext, reproducing the issue #288 crash.
            let fixturePath = typeof(ImportedMarkerAttribute).Assembly.Location
            return ReferenceResolver.WithReferences([]string{fixturePath})
        }

        private func BindWithFixtures(source string) BoundGlobalScope {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), FixtureResolver())
        }

        private func BindWithIssue4503Contracts(source string) BoundGlobalScope {
            using let contracts = Issue4503ImportedAttributeContracts()
            let tree = SyntaxTree.Parse(SourceText.From(source))
            // The returned scope is inspected after this method returns, and its imported
            // types are read from the resolver's load context on first use, so the
            // resolver must outlive the call. It holds no file handles; the collector
            // reclaims it.
            let resolver = ReferenceResolver.WithReferences([]string{contracts.Path})
            return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        }
    }
}
