// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text
import Xunit

/// Verifies general enforcement of imported `CompilerFeatureRequiredAttribute` (#6331).
class Issue6331CompilerFeatureRequiredTests {
    @Theory
    @InlineData("ClosedBase()")
    @InlineData("ClosedBase(42)")
    @InlineData("ClosedBase{ Tag: 7 }")
    func ClosedClass_DirectConstruction_IsRejectedWithGS0644(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = " + expression + " }\n",
            "closed-direct-ctor",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0644") && output.Contains("ClosedClasses"), output)
    }

    @Theory
    @InlineData("class Evil : ClosedBase {}")
    @InlineData("class Evil : ClosedBase { init() {} }")
    @InlineData("class Evil : ClosedBase { init() : base(1) {} }")
    @InlineData("class Evil(x int32) : ClosedBase(x) {}")
    @InlineData("class Evil : ProtectedClosedBase {}")
    @InlineData("class Evil : ProtectedClosedBase { init() : base(1) {} }")
    func ClosedClass_Derivation_IsRejectedWithGS0644(declaration string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\n" + declaration + "\n",
            "closed-derive",
            executable: false,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0644") && output.Contains("ClosedClasses"), output)
    }

    @Fact
    func ClosedClass_TypeReferenceAndNonMarkedMembers_RemainAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(`import System
import System.Collections.Generic
import FeatureLib6331
func Describe(item ClosedBase) int32 {
    let list = List[ClosedBase]()
    list.Add(item)
    return item.Describe() + list.Count
}
let created = ClosedBase.Create()
Console.WriteLine(Describe(created))
`, "closed-allowed", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("11\n", fixture.Run(program))
    }

    @Theory
    @InlineData("func Use(x MarkedType?) {}")
    @InlineData("class Sub : MarkedBase {}")
    @InlineData("class Impl : IMarked {}")
    @InlineData("func Use() { let _ = typeof(MarkedType) }")
    @InlineData("func Use() { let _ = default(MarkedType?) }")
    @InlineData("func Use(o object?) { let _ = cast[MarkedType?](o) }")
    @InlineData("func Use(o object?) { let _ = o is MarkedType }")
    @InlineData("func Use(o object?) { let _ = o as MarkedType }")
    @InlineData("import System.Collections.Generic\nfunc Use(xs List[MarkedType]?) {}")
    @InlineData("func Use(x MarkedBox[int32]?) {}")
    @InlineData("func Use(x MarkedOuter.Inner?) {}")
    @InlineData("func Use(x PlainDerivedFromMarked?) {}")
    @InlineData("func Use(x PlainImplOfMarked?) {}")
    @InlineData("func Use(x PlainDerivedFromGenericMarked?) {}")
    @InlineData("func Use(x PlainImplOfGenericMarked?) {}")
    @InlineData("func Use() { MarkedType.StaticPing() }")
    @InlineData("func Use() { let _ = Factory.MakeMarked() }")
    @InlineData("func Use() { let _ = MarkedPlainStruct() }")
    @InlineData("type Alias = MarkedType")
    func TypeLevelRequiredFeature_IsRejectedWithGS0644(sourceBody string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\n" + sourceBody + "\n",
            "type-level-feature",
            executable: false,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0644") && output.Contains("FutureType"), output)
    }

    @Theory
    @InlineData("MemberHost.MarkedStatic()")
    @InlineData("MemberHost().MarkedInstance()")
    @InlineData("MemberHost.MarkedGeneric[int32](1)")
    @InlineData("MemberHost().MarkedExtension()")
    @InlineData("let f () -> void = MemberHost.MarkedStatic")
    @InlineData("let _ = MemberHost().MarkedField")
    @InlineData("let h = MemberHost()\nh.MarkedField = 1")
    @InlineData("let _ = MemberHost.MarkedConst")
    @InlineData("let _ uint8 = MemberHost.MarkedConst")
    @InlineData("let b uint8 = 1\nlet _ = b + MemberHost.MarkedConst")
    @InlineData("let b uint8 = 1\nlet _ = b is MemberHost.MarkedConst")
    @InlineData("let _ = MemberHost().MarkedProp")
    @InlineData("let h = MemberHost()\nh.MarkedProp = 1")
    @InlineData("let _ = MemberHost().GetterMarkedProp")
    @InlineData("let h = MemberHost()\nh.SetterMarkedProp = 1")
    @InlineData("let h = MemberHost()\nh.SetterMarkedProp += 1")
    @InlineData("let _ = MemberHost()[0]")
    @InlineData("let h = MemberHost()\nh[0] = 1")
    @InlineData("let h = MemberHost()\nh.MarkedEvent += () -> {}")
    @InlineData("let h = MemberHost()\nh.RemoveMarkedEvent -= () -> {}")
    @InlineData("let _ = MarkedOps(1) + MarkedOps(2)")
    @InlineData("let _ = -MarkedOps(1)")
    @InlineData("let _ int32 = MarkedOps(1)")
    @InlineData("DerivedHost().InheritedMarkedMethod()")
    @InlineData("let _ = DerivedHost().InheritedMarkedProp")
    @InlineData("GenericHost[int32]().MarkedMethod()")
    @InlineData("let _ = MarkedCtorStruct()")
    @InlineData("let _ = MarkedCtorStruct{ Value: 1 }")
    @InlineData("let h = MemberHost()\nlet _ = h is { MarkedProp: 1 }")
    @InlineData("let _ = MarkedLengthList() is [_]")
    @InlineData("let _ = MarkedLengthGetterList() is [_]")
    @InlineData("let _ = MarkedIndexerList() is [1]")
    @InlineData("let _ = MarkedIndexerGetterList() is [1]")
    @InlineData(`HandlerApi.LogCtor("hello ${1}")`)
    @InlineData(`HandlerApi.LogLiteral("hello ${1}")`)
    @InlineData(`HandlerApi.LogFormatted("hello ${1}")`)
    @InlineData("for x in MarkedEnumerable() { let _ = x }")
    @InlineData("for x in MarkedCurrentEnumerable() { let _ = x }")
    @InlineData("for k, v in MarkedDict() { let _ = k; let _ = v }")
    @InlineData("for x in InheritedMoveNextEnumerable() { let _ = x }")
    @InlineData("for x in FieldCurrentEnumerable() { let _ = x }")
    @InlineData("for x in MarkedStructDisposeEnumerable() { let _ = x }")
    @InlineData("switch MemberHost.MarkedConst { case 99 { } default { } }")
    @InlineData("switch 1 { case 1 { } case 2 { MemberHost.MarkedStatic() } }")
    func MemberLevelRequiredFeature_IsRejectedWithGS0644(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import System\nimport FeatureLib6331\nfunc Run() {\n" + body + "\n}\n",
            "member-level-feature",
            executable: false,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0644") && output.Contains("FutureMember"), output)
    }

    @Theory
    @InlineData("class Sub : VirtualHost { public override func MarkedVirtual() {} }")
    @InlineData("class Sub : VirtualHost { public override prop MarkedVirtualProp int32 { get -> 1 } }")
    @InlineData("import System\nclass Sub : VirtualHost { public override event MarkedVirtualEvent Action? }")
    @InlineData("class Impl : IMarkedMemberInterface { public func MarkedSlot() {} }")
    @InlineData("class Impl : IMarkedMemberInterface { func (IMarkedMemberInterface) MarkedSlot() {} }")
    @InlineData("class Impl : IMarkedPropInterface { public prop MarkedSlotProp int32 { get -> 1 } }")
    @InlineData("class Impl : IMarkedPropInterface { prop (IMarkedPropInterface) MarkedSlotProp int32 { get -> 1 } }")
    @InlineData("@MarkedCtorAttr()\nclass Tagged {}")
    @InlineData("@PlainAttr(MemberHost.MarkedConst)\nclass Tagged {}")
    @InlineData("@PlainAttr(Tag = MemberHost.MarkedConst)\nclass Tagged {}")
    @InlineData("@PlainArrayAttr([]int32{MemberHost.MarkedConst})\nclass Tagged {}")
    @InlineData("class ConstHolder { const X int32 = MemberHost.MarkedConst }")
    @InlineData("interface IConstHolder { shared { const X int32 = MemberHost.MarkedConst } }")
    @InlineData("func WithDefault(x int32 = MemberHost.MarkedConst) {}")
    @InlineData("switch 1 { case 1 { } case 2 { MemberHost.MarkedStatic() } }")
    @InlineData("import System.Threading.Tasks\nasync func Run() Task { await MarkedAwaitable() }")
    @InlineData("import System.Threading.Tasks\nasync func Run(a IDerivedMarkedAwaitable) Task { await a }")
    @InlineData("import System.Threading.Tasks\nasync func Run(a IInheritedAwaiterAwaitable) Task { await a }")
    @InlineData(
        "import System.Threading.Tasks\nasync func Run() Task { await for x in MarkedAsyncEnumerable() { let _ = x } }"
    )
    @InlineData(
        "import System.Threading.Tasks\nasync func Run() Task { await for x in MarkedFieldCurrentAsyncEnumerable() { let _ = x } }"
    )
    @InlineData(
        "import System.Threading.Tasks\nasync func Run() Task { await for x in MarkedMoveNextAwaitableEnumerable() { let _ = x } }"
    )
    @InlineData(
        "import System.Threading.Tasks\nasync func Run() Task { await for x in MarkedMoveNextIsCompletedEnumerable() { let _ = x } }"
    )
    @InlineData(
        "import System.Threading.Tasks\nasync func Run() Task { await for x in MarkedDisposeAwaitableEnumerable() { let _ = x } }"
    )
    func OverrideInterfaceAndAttributeRequiredFeature_IsRejectedWithGS0644(declaration string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\n" + declaration + "\n",
            "override-iface-attr-feature",
            executable: false,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0644") && output.Contains("FutureMember"), output)
    }

    @Fact
    func UnmarkedAccessorsOptionalFeaturesRefStructsAndDefaultStruct_RemainAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(`import System
import System.Threading.Tasks
import FeatureLib6331
async func Drain(items async sequence[DateTime]) Task[int32] {
    var count = 0
    await for _ in items { count++ }
    await for _ in DualOverloadAsyncEnumerable() { count++ }
    await for _ in IfaceWithUnusedMarkedPatternAsyncEnumerable() { count++ }
    return count
}
let h = MemberHost()
h.GetterMarkedProp = 5
let a = h.SetterMarkedProp
h.RemoveMarkedEvent += () -> {}
let opt = OptionalType()
let b = opt.OptionalMethod()
let d = default(MarkedCtorStruct)
let rs = RealRefStruct(3)
let reqOk = RealRequiredType(7)
for _ in UnusedDisposeClassEnumerable() { /* The loop header is under test. */ }
let _ = MarkedIndexerList() is [_]
let _ = MarkedIndexerGetterList() is [_, ..]
HandlerApi.LogLiteral("${1}")
Console.WriteLine(a + b + d.Value + rs.Value + reqOk.Value)
`, "allowed-features", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("15\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RealRequiredType{ Value: 7 }")
    @InlineData("RealRequiredType(){ Value = 7 }")
    @InlineData("RequiredArg(1){ Value = 7 }")
    @InlineData("RequiredArg(seed: 1){ Value = 7 }")
    @InlineData("RequiredRecord(1){ Value = 7 }")
    @InlineData("RequiredRecordStruct(1){ Value = 7 }")
    @InlineData("RequiredRecordStruct{ Id: 1, Value: 7 }")
    @InlineData("RequiredRecord{ Id: 1, Value: 7 }")
    @InlineData("RequiredRecordStruct{ Id: 1, Items: { 1 }, Value: 7 }")
    @InlineData("RequiredRecord{ Id: 1, Items: { 1 }, Value: 7 }")
    @InlineData("RequiredRecord{ Value: 7, Id: 1, Items: { 1 } }")
    @InlineData("RequiredRecord{ Id: 1, Value: 7, Items: { 1, 2 } }")
    @InlineData("RequiredPositional(7){ Value = 7 }")
    func RequiredMembers_CompleteInitializer_Executes(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nlet value = " + expression + "\nConsole.WriteLine(value.Value)\n",
            "required-complete",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RealRequiredType()")
    @InlineData("RealRequiredType{}")
    @InlineData("RealRequiredType(){ }")
    @InlineData("RequiredArg(1)")
    @InlineData("RequiredRecord(1)")
    @InlineData("RequiredRecordStruct(1)")
    @InlineData("RequiredRecordStruct{ Id: 1 }")
    @InlineData("RequiredRecord{ Id: 1 }")
    @InlineData("RequiredRecord{ Id: 1, Items: { 1 } }")
    @InlineData("RequiredPositional{ Value: 7 }")
    func RequiredMembers_MissingInitializer_ReportsMember(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = " + expression + " }\n",
            "required-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("Value"), output)
    }

    @Fact
    func ImportedPositionalRecord_BraceInputs_ConstructInSourceOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(`import System
import FeatureLib6331
func Say[T](label string, value T) T {
    Console.Write(label)
    return value
}
let a = OrderedRecord{ Value: Say("v", 3), Name: Say("n", "x"), Id: Say("i", 2) }
Console.WriteLine(" ${a.Id} ${a.Name} ${a.Value} ${a.Items.Count}")
let b = OrderedRecord{ Name: Say("n", "y"), Id: Say("i", 4), Nested: OrderedBox{ X: Say("x", 5), L: { 6 } }, Items: { Say("a", 1), 2 } }
Console.WriteLine(" ${b.Id} ${b.Name} ${b.Nested.X} ${b.Nested.L.Count} ${b.Items.Count}")
let c = OrderedRecord{ Items: { 7 }, Value: 8 }
Console.WriteLine("${c.Id} ${c.Name == nil} ${c.Items[0]} ${c.Value}")
`, "imported-positional-order", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("vni 2 x 3 0\nnixa 4 y 5 1 2\n0 True 7 8\n", fixture.Run(program))
    }

    @Fact
    func ImportedPositionalRecord_PositionalAfterCompositeElement_ReportsSourceOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = RequiredRecord{ Items: { 1 }, Id: 1, Value: 7 } }\n",
            "imported-positional-after-composite",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0622") && output.Contains("'Id'") && !output.Contains("GS9998"), output)
    }

    @Theory
    @InlineData("RequiredDerived{ BaseValue: 3, Other: 4 }")
    @InlineData("RequiredDerived(){ BaseValue = 3, Other = 4 }")
    func RequiredMembers_InheritedInitializer_Executes(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nlet value = " +
                expression +
                "\nConsole.WriteLine(value.BaseValue + value.Other)\n",
            "required-inherited",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Fact
    func RequiredMembers_InheritedMemberCannotBeOmitted() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = RequiredDerived{ Other: 4 } }\n",
            "required-base-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("BaseValue"), output)
    }

    @Fact
    func RequiredMembers_SetsRequiredMembersConstructor_Executes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nConsole.WriteLine(RealRequiredType(9).Value)\n",
            "required-constructor",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("9\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RequiredValue{ Value: 7 }")
    @InlineData("RequiredValue(){ Value = 7 }")
    @InlineData("RequiredOverride{ BaseValue: 7 }")
    func RequiredMembers_ValueAndOverriddenMembers_Execute(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let member = if expression.StartsWith("RequiredOverride") { "BaseValue" } else { "Value" }
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nlet value = " +
                expression +
                "\nConsole.WriteLine(value." +
                member +
                ")\n",
            "required-value",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RequiredOverride", "RequiredOverride.BaseValue")
    @InlineData("RequiredOverrideFurther", "RequiredOverrideFurther.BaseValue")
    func RequiredMembers_OverriddenPropertyIsReportedOnce(typeName string, memberName string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = " + typeName + "() }\n",
            "required-override-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Equal(1, output.Split("GS0651", StringSplitOptions.None).Length - 1)
        Assert.Contains(memberName, output)
    }

    @Theory
    @InlineData("RequiredValue()")
    @InlineData("RequiredValue{}")
    @InlineData("RequiredValue(){ }")
    func RequiredMembers_ImplicitStructConstructorRequiresInitializer(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = " + expression + " }\n",
            "required-value-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("Value"), output)
    }

    @Fact
    func RequiredMembers_ReusedFieldInitializerReportsEachMissingMemberOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = "import FeatureLib6331\nstruct Wrapper { var Value RequiredDerived = RequiredDerived() }\n" +
            "func A() { let a = Wrapper{}; let b = Wrapper{} }\n" +
            "func B() { let c = Wrapper{} }\nfunc Main() { A(); B() }\n"
        let (code, output) = fixture.TryCompile(source, "required-field-once", executable: true, "/r:" + library)
        Assert.NotEqual(0, code)
        Assert.Equal(2, output.Split("GS0651", StringSplitOptions.None).Length - 1)
        Assert.Equal(1, output.Split("RequiredBase.BaseValue", StringSplitOptions.None).Length - 1)
        Assert.Equal(1, output.Split("RequiredDerived.Other", StringSplitOptions.None).Length - 1)
        let requiredDiagnostics = output.Split('\n').Where((line string) -> line.Contains("GS0651")).ToArray()
        Assert.All(requiredDiagnostics, (line string) -> Assert.Contains("(2,46,2,", line))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func RequiredMembers_FieldInitializerDiagnosticsSurviveBodyEdits(removeConstruction bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        using let references = ReferenceResolver.WithReferences([]string{library})
        let declarations = SyntaxTree.Parse(
            SourceText.From(
                "package P\nimport FeatureLib6331\nstruct Wrapper { var Value RequiredDerived = RequiredDerived() }\n",
                "declarations.gs"
            )
        )
        let construction = "let value = Wrapper{}"
        let unrelated = "let value = 1"
        let beforeText = "package P\nfunc Use() { " + (if removeConstruction { construction } else { unrelated }) + " }"
        let afterText = "package P\nfunc Use() { " + (if removeConstruction { unrelated } else { construction }) + " }"
        let before = SyntaxTree.Parse(SourceText.From(beforeText, "body.gs"))
        let after = SyntaxTree.Parse(SourceText.From(afterText, "body.gs"))
        using let original = Compilation(references, declarations, before){IsLibrary = true}
        Assert.Equal(2, original.GetDiagnostics().Count((d Diagnostic) -> d.Id == "GS0651"))
        using let fork = original.Fork(before, after)
        using let fresh = Compilation(references, declarations, after){IsLibrary = true}
        let actual = fork
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0651")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        let expected = fresh
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0651")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal(2, expected.Length)
        Assert.Equal(expected, actual)
    }

    @Fact
    func RequiredMembers_DefaultStructRemainsLegal() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nConsole.WriteLine(default(RequiredValue).Value)\n",
            "required-default",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("0\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RequiredCollection{ Value: 7, 1 }")
    @InlineData("RequiredCollection(){ .Value: 7, 1 }")
    func RequiredMembers_MixedCollectionInitializer_Executes(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nlet value = " + expression + "\nConsole.WriteLine(value.Value)\n",
            "required-collection",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Fact
    func RequiredMembers_PopulatingACollectionIsNotAnAssignment() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = RequiredItems(){ Items = { 1 } } }\n",
            "required-collection-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("Items"), output)
    }

    @Theory
    @InlineData("RequiredProjectionClass")
    @InlineData("RequiredProjectionValue")
    func RequiredMembers_StructuralProjection_AssignsRequiredMember(target string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = "import System\nimport FeatureLib6331\nclass Source { var Value int32 = 7 }\n" +
            "let value = " +
            target +
            "{ ...Source() }\nConsole.WriteLine(value.Value)\n"
        let program = fixture.Compile(source, "required-projection", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Theory
    @InlineData("RequiredProjectionClass")
    @InlineData("RequiredProjectionValue")
    func RequiredMembers_StructuralProjection_MissingRequiredMemberIsRejected(target string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = "import FeatureLib6331\nclass Source { var Other int32 = 4 }\n" +
            "let value = " +
            target +
            "{ ...Source() }\n"
        let (code, output) = fixture.TryCompile(
            source,
            "required-projection-missing",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(3,41,3,49)") && output.Contains("GS0651") && output.Contains("Value"), output)
    }

    @Theory
    @InlineData("RequiredGeneric[string]{ Value: \"seven\" }")
    @InlineData("RequiredGeneric[string](){ Value = \"seven\" }")
    func RequiredMembers_GenericImportedType_Executes(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = "import System\nimport FeatureLib6331\nlet value = " +
            expression +
            "\nConsole.WriteLine(value.Value)\n"
        let program = fixture.Compile(source, "required-generic", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("seven\n", fixture.Run(program))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, "func Main() { let _ = Factory.Create[Target]() }", "(2,37,2,45)")
    @InlineData(MetadataModelMode.Handles, "func Main() { let _ = Factory.Create[Target]() }", "(2,37,2,45)")
    @InlineData(
        MetadataModelMode.Mlc,
        "func Invoke(value Target) { let _ = Factory.Echo(value) }\nfunc Main() {}",
        "(2,45,2,49)"
    )
    @InlineData(
        MetadataModelMode.Handles,
        "func Invoke(value Target) { let _ = Factory.Echo(value) }\nfunc Main() {}",
        "(2,45,2,49)"
    )
    func RequiredMembers_ImportedGenericMethodRejectsUnmarkedConstructor(
        mode MetadataModelMode,
        source string,
        location string
    ) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let shim = CompileMarkerShim(fixture)
        let library = fixture.CompileCSharp(`using System.Diagnostics.CodeAnalysis;
using RequiredConstraintShim;
namespace UnmarkedRequired {
    public class Target { public required int Value { get; init; } }
    public class Trusted {
        public required int Value { get; init; }
        [SetsRequiredMembers] public Trusted() { Value = 7; }
    }
    public static class Factory {
        public static T Create<T>() where T : new() => new T();
        public static T Echo<T>(T value) where T : new() => value;
        public static FeatureMarkerAttribute Marker => null!;
    }
}`, "UnmarkedRequired", shim)
        DemoteRequiredConstructorMarker(library)
        let good = fixture.Compile(
            "import UnmarkedRequired\nfunc Main() { let _ = Factory.Create[Trusted]() }\n",
            "required-method-valid",
            executable: true,
            "/r:" + library,
            "/r:" + shim
        )
        IlVerifier.Verify(good, []string{library, shim})
        let (code, output) = fixture.TryCompile(
            "import UnmarkedRequired\n" + source + "\n",
            "required-method-invalid",
            executable: true,
            "/r:" + library,
            "/r:" + shim
        )
        Assert.NotEqual(0, code)
        Assert.Contains(
            location +
                ": error GS0152: Type argument 'UnmarkedRequired.Target' for type parameter 'T' does not satisfy the " +
                "'new()' constraint.",
            output
        )
        Assert.DoesNotContain("GS0159", output)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, "func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[{0}]() }")
    @InlineData(MetadataModelMode.Handles, "func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[{0}]() }")
    @InlineData(MetadataModelMode.Mlc, "func Main() { let _ = Holder[{0}]() }")
    @InlineData(MetadataModelMode.Handles, "func Main() { let _ = Holder[{0}]() }")
    @InlineData(MetadataModelMode.Mlc, "func Main() { let _ = Factory.Create[{0}]() }")
    @InlineData(MetadataModelMode.Handles, "func Main() { let _ = Factory.Create[{0}]() }")
    func RequiredMembers_InheritedRequiredMemberFailsNewConstraint(mode MetadataModelMode, template string) {
        // #6674: `Derived` declares no required member and carries no RequiredMemberAttribute, so only a base-chain
        // walk sees the inherited one once the constructor's feature marker no longer names RequiredMembers.
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let shim = CompileMarkerShim(fixture)
        let library = fixture.CompileCSharp(`using System.Diagnostics.CodeAnalysis;
using RequiredConstraintShim;
namespace InheritedRequired {
    public class Base { public required int Value { get; init; } }
    public class Derived : Base { }
    public class TrustedDerived : Base { [SetsRequiredMembers] public TrustedDerived() { Value = 7; } }
    public class Holder<T> where T : new() { }
    public static class Factory {
        public static T Create<T>() where T : new() => new T();
        public static FeatureMarkerAttribute Marker => null!;
    }
}`, "InheritedRequired", shim)
        DemoteRequiredConstructorMarker(library)
        let good = fixture.Compile(
            "import InheritedRequired\n" + template.Replace("{0}", "TrustedDerived", StringComparison.Ordinal) + "\n",
            "inherited-required-valid",
            executable: true,
            "/r:" + library,
            "/r:" + shim
        )
        IlVerifier.Verify(good, []string{library, shim})
        let (code, output) = fixture.TryCompile(
            "import InheritedRequired\n" + template.Replace("{0}", "Derived", StringComparison.Ordinal) + "\n",
            "inherited-required-invalid",
            executable: true,
            "/r:" + library,
            "/r:" + shim
        )
        Assert.NotEqual(0, code)
        Assert.Contains(
            "error GS0152: Type argument 'InheritedRequired.Derived' for type parameter 'T' does not satisfy the " +
                "'new()' constraint.",
            output
        )
    }

    @Fact
    func RequiredMembers_RecordStructDoesNotSatisfyNewConstraint() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Make[T init()]() T -> T()\nlet value = Make[RequiredRecordStruct]()\n",
            "required-record-new",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains("constraint", output, StringComparison.OrdinalIgnoreCase)
    }

    @Fact
    func RequiredMembers_RecordStructProjection_AssignsRequiredMember() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = `import System
import FeatureLib6331
class Source {
    var Id int32 = 1
    var Value int32 = 7
}
let value = RequiredRecordStruct{ ...Source() }
Console.WriteLine(value.Value)`
        let program = fixture.Compile(source, "required-record-projection", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Fact
    func RequiredMembers_ProjectionConstructorArgumentIsNotAnAssignment() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\nclass Source { var Value int32 = 7 }\nlet value = RequiredPositional{ ...Source() }\n",
            "required-positional-projection",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("GS0651") && output.Contains("Value"), output)
    }

    @Fact
    func RequiredMembers_ClonedRecordLiteral_PreservesAssignments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let source = `import System
import FeatureLib6331
class Wrapper {
    var Item RequiredRecordStruct = RequiredRecordStruct{ Id: 1, Items: { 1 }, Value: 7 }
}
Console.WriteLine(Wrapper().Item.Value)`
        let program = fixture.Compile(source, "required-record-clone", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("7\n", fixture.Run(program))
    }

    @Fact
    func RequiredMembers_SetsRequiredMembersSatisfiesNewConstraint() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let program = fixture.Compile(
            "import System\nimport FeatureLib6331\nfunc Make[T init()]() T -> T()\nConsole.WriteLine(Make[RequiredSet]().Value)\n",
            "required-set-new",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal("42\n", fixture.Run(program))
    }

    @Fact
    func RequiredMembers_HiddenPropertyDoesNotSatisfyBaseProperty() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`namespace RequiredHidden {
    public class Base { public required int Original { get; init; } }
    public class Derived : Base { public int Distinct { get; set; } }
}`, "RequiredHidden")
        RenamePropertyInMetadata(library, "Distinct", "Original")
        let control = fixture.Compile(
            "import System\nimport RequiredHidden\nConsole.WriteLine(Base{ Original: 7 }.Original)\n",
            "required-hidden-control",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(control, []string{library})
        Assert.Equal("7\n", fixture.Run(control))
        let (code, output) = fixture.TryCompile(
            "import RequiredHidden\nfunc Main() { let _ = Derived{ Original: 7 } }\n",
            "required-hidden",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(
            output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("Base.Original"),
            output
        )
    }

    @Fact
    func RequiredMembers_InaccessibleSetterCannotSatisfyRequirement() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`namespace RequiredInaccessible {
    public class Target { public required int Value { get; init; } }
}`, "RequiredInaccessible")
        MakeSetterPrivate(library, "Value")
        let (code, output) = fixture.TryCompile(
            "import RequiredInaccessible\nfunc Main() { let _ = Target{ Value: 7 } }\n",
            "required-inaccessible",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("(2,23,2,") && output.Contains("GS0651") && output.Contains("Value"), output)
        Assert.True(output.Contains("GS0127"), output)
    }

    @Fact
    func RequiredMembers_DoesNotSuppressOtherFeatures() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (featureCode, featureOutput) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = RequiredAndFuture{ Value: 7 } }\n",
            "required-future",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, featureCode)
        Assert.True(
            featureOutput.Contains("(2,23,2,") &&
                featureOutput.Contains("GS0644") &&
                featureOutput.Contains("FutureMember"),
            featureOutput
        )
    }

    @Fact
    func RequiredMembers_DoesNotSuppressRealObsolete() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (obsoleteCode, obsoleteOutput) = fixture.TryCompile(
            "import FeatureLib6331\nfunc Main() { let _ = RequiredAndObsolete{ Value: 7 } }\n",
            "required-obsolete",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, obsoleteCode)
        Assert.True(
            obsoleteOutput.Contains("(2,23,2,") &&
                obsoleteOutput.Contains("GS0204") &&
                obsoleteOutput.Contains("genuine obsolete"),
            obsoleteOutput
        )
    }

    @Theory
    @InlineData("func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[ClosedBase]() }")
    @InlineData("func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[RealRequiredType]() }")
    @InlineData("func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[MarkedCtorStruct]() }")
    @InlineData("func Make[T init()]() T -> T()\nfunc Main() { let _ = Make[RequiredValue]() }")
    @InlineData("func Main() { let _ = NewFactory[RequiredValue]() }")
    @InlineData("func Main() { let _ = NewFactory[ClosedBase]() }")
    @InlineData("func Main() { let _ = NewFactory[MarkedCtorStruct]() }")
    func UnsupportedConstructorFeature_NewConstraintInstantiation_IsRejected(source string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileFeatureLibrary(fixture)
        let (code, output) = fixture.TryCompile(
            "import FeatureLib6331\n" + source + "\n",
            "unsupported-new-constraint",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.True(output.Contains("init()") || output.Contains("new()"), output)
    }

    shared {
        private func CompileFeatureLibrary(fixture NativeSliceLanguageTests.Fixture) string {
            let shim = fixture.CompileCSharp(`using System;
namespace FeatureShim6331 {
    [AttributeUsage(AttributeTargets.All, AllowMultiple = true, Inherited = false)]
    public sealed class FeatureMarkerAttribute : Attribute {
        public FeatureMarkerAttribute(string featureName) { FeatureName = featureName; }
        public string FeatureName { get; }
        public bool IsOptional { get; set; }
    }
}`, "FeatureShim6331")
            let library = fixture.CompileCSharp(`using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using FeatureShim6331;

namespace FeatureLib6331 {
    public static class BclAnchor {
        public static CompilerFeatureRequiredAttribute? Anchor => null;
    }

    public class ClosedBase {
        [FeatureMarker("ClosedClasses")]
        public ClosedBase() {}

        [FeatureMarker("ClosedClasses")]
        public ClosedBase(int x) { Tag = x; }

        public int Tag { get; set; }
        public int Describe() => 10;
        public static ClosedBase Create() => new ClosedBase();
    }

    public class ProtectedClosedBase {
        [FeatureMarker("ClosedClasses")]
        protected ProtectedClosedBase() {}

        [FeatureMarker("ClosedClasses")]
        protected ProtectedClosedBase(int x) {}
    }

    [FeatureMarker("FutureType")]
    public struct MarkedPlainStruct {
        public int Value;
    }

    [FeatureMarker("FutureType")]
    public class MarkedType {
        public static void StaticPing() {}
    }

    [FeatureMarker("FutureType")]
    public class MarkedBase {}

    [FeatureMarker("FutureType")]
    public interface IMarked {}

    public class PlainDerivedFromMarked : MarkedBase {}
    public class PlainImplOfMarked : IMarked {}
    public class PlainDerivedFromGenericMarked : List<MarkedType> {}
    public class PlainImplOfGenericMarked : IEnumerable<MarkedType> {
        public IEnumerator<MarkedType> GetEnumerator() => throw new NotImplementedException();
        IEnumerator IEnumerable.GetEnumerator() => throw new NotImplementedException();
    }

    [FeatureMarker("FutureType")]
    public class MarkedBox<T> {}

    [FeatureMarker("FutureType")]
    public class MarkedOuter {
        public class Inner {}
    }

    public static class Factory {
        public static MarkedType MakeMarked() => new MarkedType();
    }

    public class MemberHost {
        [FeatureMarker("FutureMember")]
        public static void MarkedStatic() {}

        [FeatureMarker("FutureMember")]
        public void MarkedInstance() {}

        [FeatureMarker("FutureMember")]
        public static T MarkedGeneric<T>(T value) => value;

        [FeatureMarker("FutureMember")]
        public int MarkedField;

        [FeatureMarker("FutureMember")]
        public const int MarkedConst = 99;

        [FeatureMarker("FutureMember")]
        public int MarkedProp { get; set; }

        public int GetterMarkedProp {
            [FeatureMarker("FutureMember")]
            get => 1;
            set {}
        }

        public int SetterMarkedProp {
            get => 2;
            [FeatureMarker("FutureMember")]
            set {}
        }

        [FeatureMarker("FutureMember")]
        public int this[int index] {
            get => index;
            set {}
        }

        [FeatureMarker("FutureMember")]
        public event Action? MarkedEvent { add {} remove {} }

        public event Action? RemoveMarkedEvent {
            add {}
            [FeatureMarker("FutureMember")]
            remove {}
        }

        [FeatureMarker("FutureMember")]
        public void InheritedMarkedMethod() {}

        [FeatureMarker("FutureMember")]
        public int InheritedMarkedProp => 1;
    }

    public class DerivedHost : MemberHost {}

    public static class MemberHostExtensions {
        [FeatureMarker("FutureMember")]
        public static void MarkedExtension(this MemberHost host) {}
    }

    public readonly struct MarkedOps {
        public int Value { get; }
        public MarkedOps(int value) { Value = value; }

        [FeatureMarker("FutureMember")]
        public static MarkedOps operator +(MarkedOps a, MarkedOps b) => new MarkedOps(a.Value + b.Value);

        [FeatureMarker("FutureMember")]
        public static MarkedOps operator -(MarkedOps a) => new MarkedOps(-a.Value);

        [FeatureMarker("FutureMember")]
        public static implicit operator int(MarkedOps a) => a.Value;
    }

    public class GenericHost<T> {
        [FeatureMarker("FutureMember")]
        public void MarkedMethod() {}
    }

    public struct MarkedCtorStruct {
        public int Value;

        [FeatureMarker("FutureMember")]
        public MarkedCtorStruct() { Value = 1; }
    }

    public class VirtualHost {
        [FeatureMarker("FutureMember")]
        public virtual void MarkedVirtual() {}

        [FeatureMarker("FutureMember")]
        public virtual int MarkedVirtualProp => 0;

        [FeatureMarker("FutureMember")]
        public virtual event Action? MarkedVirtualEvent;
    }

    public interface IMarkedMemberInterface {
        [FeatureMarker("FutureMember")]
        void MarkedSlot();
    }

    public interface IMarkedPropInterface {
        [FeatureMarker("FutureMember")]
        int MarkedSlotProp { get; }
    }

    public class MarkedEnumerable {
        [FeatureMarker("FutureMember")]
        public MarkedEnumerator GetEnumerator() => new MarkedEnumerator();
    }

    public struct MarkedEnumerator {
        public bool MoveNext() => false;
        public int Current => 0;
    }

    public class MarkedCurrentEnumerable {
        public MarkedCurrentEnumerator GetEnumerator() => new MarkedCurrentEnumerator();
    }

    public struct MarkedCurrentEnumerator {
        public bool MoveNext() => false;
        [FeatureMarker("FutureMember")]
        public int Current => 0;
    }

    public class MarkedDict : Dictionary<int, int> {
        [FeatureMarker("FutureMember")]
        public new Enumerator GetEnumerator() => base.GetEnumerator();
    }

    public interface IMarkedMoveNextBase {
        [FeatureMarker("FutureMember")]
        bool MoveNext();
    }

    public interface IMarkedMoveNextDerived : IMarkedMoveNextBase {
        int Current { get; }
    }

    public class InheritedMoveNextEnumerable {
        public IMarkedMoveNextDerived GetEnumerator() => throw new NotImplementedException();
    }

    public class FieldCurrentEnumerable {
        public FieldCurrentEnumerator GetEnumerator() => new FieldCurrentEnumerator();
    }

    public struct FieldCurrentEnumerator {
        public bool MoveNext() => false;
        [FeatureMarker("FutureMember")]
        public int Current;
    }

    public class MarkedStructDisposeEnumerable {
        public MarkedStructDisposeEnumerator GetEnumerator() => new MarkedStructDisposeEnumerator();
    }

    public struct MarkedStructDisposeEnumerator {
        public bool MoveNext() => false;
        public int Current => 0;
        [FeatureMarker("FutureMember")]
        public void Dispose() {}
    }

    public class UnusedDisposeClassEnumerable {
        public UnusedDisposeClassEnumerator GetEnumerator() => new UnusedDisposeClassEnumerator();
    }

    public sealed class UnusedDisposeClassEnumerator {
        public bool MoveNext() => false;
        public int Current => 0;
        [FeatureMarker("FutureMember")]
        public void Dispose() {}
    }

    public class MarkedAsyncEnumerable {
        [FeatureMarker("FutureMember")]
        public MarkedAsyncEnumerator GetAsyncEnumerator() => new MarkedAsyncEnumerator();
    }

    public sealed class MarkedAsyncEnumerator {
        public int Current => 0;
        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);
        public ValueTask DisposeAsync() => default;
    }

    public class MarkedFieldCurrentAsyncEnumerable {
        public MarkedFieldCurrentAsyncEnumerator GetAsyncEnumerator() => new MarkedFieldCurrentAsyncEnumerator();
    }

    public sealed class MarkedFieldCurrentAsyncEnumerator {
        [FeatureMarker("FutureMember")]
        public int Current;
        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);
    }

    public class DualOverloadAsyncEnumerable {
        [FeatureMarker("FutureMember")]
        public MarkedAsyncEnumerator GetAsyncEnumerator(CancellationToken cancellationToken) =>
            new MarkedAsyncEnumerator();
        public MarkedAsyncEnumerator GetAsyncEnumerator() => new MarkedAsyncEnumerator();
    }

    public class IfaceWithUnusedMarkedPatternAsyncEnumerable : IAsyncEnumerable<int> {
        [FeatureMarker("FutureMember")]
        public MarkedAsyncEnumerator GetAsyncEnumerator() => new MarkedAsyncEnumerator();
        IAsyncEnumerator<int> IAsyncEnumerable<int>.GetAsyncEnumerator(CancellationToken cancellationToken) =>
            new PlainInterfaceAsyncEnumerator();
    }

    public sealed class PlainInterfaceAsyncEnumerator : IAsyncEnumerator<int> {
        public int Current => 0;
        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);
        public ValueTask DisposeAsync() => default;
    }

    public interface IMarkedAwaitableBase {
        [FeatureMarker("FutureMember")]
        MarkedAwaiter GetAwaiter();
    }

    public interface IDerivedMarkedAwaitable : IMarkedAwaitableBase {}

    public interface IMarkedAwaiterBase : INotifyCompletion {
        bool IsCompleted { get; }
        [FeatureMarker("FutureMember")]
        void GetResult();
    }

    public interface IMarkedAwaiterDerived : IMarkedAwaiterBase {}

    public interface IInheritedAwaiterAwaitable {
        IMarkedAwaiterDerived GetAwaiter();
    }

    public struct MarkedAwaitable {
        [FeatureMarker("FutureMember")]
        public MarkedAwaiter GetAwaiter() => new MarkedAwaiter();
    }

    public struct MarkedAwaiter : INotifyCompletion {
        public bool IsCompleted => true;
        public void OnCompleted(Action continuation) {}
        public void GetResult() {}
    }

    [AttributeUsage(AttributeTargets.All)]
    public sealed class MarkedCtorAttrAttribute : Attribute {
        [FeatureMarker("FutureMember")]
        public MarkedCtorAttrAttribute() {}
    }

    [AttributeUsage(AttributeTargets.All)]
    public sealed class PlainAttrAttribute : Attribute {
        public PlainAttrAttribute() {}
        public PlainAttrAttribute(int value) {}
        public int Tag { get; set; }
    }

    [AttributeUsage(AttributeTargets.All)]
    public sealed class PlainArrayAttrAttribute : Attribute {
        public PlainArrayAttrAttribute(int[] values) {}
    }

    [FeatureMarker("OptionalFuture", IsOptional = true)]
    public class OptionalType {
        [FeatureMarker("OptionalFuture", IsOptional = true)]
        public OptionalType() {}

        [FeatureMarker("OptionalFuture", IsOptional = true)]
        public int OptionalMethod() => 3;
    }

    public ref struct RealRefStruct {
        public int Value;
        public RealRefStruct(int value) { Value = value; }
    }

    public class RealRequiredType {
        public required int Value { get; init; }
        public RealRequiredType() {}

        [SetsRequiredMembers]
        public RealRequiredType(int value) { Value = value; }
    }

    public class RequiredBase {
        public required int BaseValue { get; init; }
    }

    public class RequiredDerived : RequiredBase {
        public required int Other;
    }

    public struct RequiredValue {
        public required int Value { get; init; }
    }

    public class RequiredVirtualBase {
        public virtual required int BaseValue { get; init; }
    }

    public class RequiredOverride : RequiredVirtualBase {
        public override required int BaseValue { get; init; }
    }

    public class RequiredOverrideFurther : RequiredOverride {
        public override required int BaseValue { get; init; }
    }

    public class RequiredAndFuture {
        public required int Value { get; init; }
        [FeatureMarker("FutureMember")]
        public RequiredAndFuture() { }
    }

    public class RequiredAndObsolete {
        public required int Value { get; init; }
        [Obsolete("genuine obsolete", true)]
        public RequiredAndObsolete() { }
    }

    public class RequiredCollection {
        public required int Value { get; init; }
        public void Add(int item) { }
    }

    public class RequiredItems {
        public required List<int> Items { get; init; }
    }

    public class RequiredSet {
        public required int Value { get; init; }
        [SetsRequiredMembers]
        public RequiredSet() { Value = 42; }
    }

    public class RequiredArg {
        public required int Value { get; init; }
        public RequiredArg(int seed) { }
    }

    public class RequiredProjectionClass {
        public required int Value { get; init; }
        public int Other { get; set; }
    }

    public struct RequiredProjectionValue {
        public required int Value { get; init; }
        public int Other { get; set; }
    }

    public class RequiredGeneric<T> {
        public required T Value { get; init; }
    }

    public record RequiredRecord(int Id) {
        public required int Value { get; init; }
        public List<int> Items { get; init; } = new();
    }

    public record OrderedRecord(int Id, string Name) {
        public List<int> Items { get; init; } = new();
        public OrderedBox Nested { get; init; }
        public int Value { get; init; }
    }

    public class OrderedBox {
        public int X { get; set; }
        public List<int> L { get; } = new();
    }

    public record struct RequiredRecordStruct(int Id) {
        public required int Value { get; init; }
        public List<int> Items => new();
    }

    public record RequiredPositional(int Value) {
        public required int Value { get; init; } = Value;
    }

    public class NewFactory<T> where T : new() {
        public T Create() => new T();
    }

    public class MarkedLengthList {
        [FeatureMarker("FutureMember")]
        public int Length => 1;
        public int this[int index] => index;
    }

    public class MarkedLengthGetterList {
        public int Length {
            [FeatureMarker("FutureMember")]
            get => 1;
        }
        public int this[int index] => index;
    }

    public class MarkedIndexerList {
        public int Length => 1;
        [FeatureMarker("FutureMember")]
        public int this[int index] => index;
    }

    public class MarkedIndexerGetterList {
        public int Length => 1;
        public int this[int index] {
            [FeatureMarker("FutureMember")]
            get => index;
        }
    }

    [InterpolatedStringHandler]
    public ref struct MarkedCtorHandler {
        [FeatureMarker("FutureMember")]
        public MarkedCtorHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    [InterpolatedStringHandler]
    public ref struct MarkedLiteralHandler {
        public MarkedLiteralHandler(int literalLength, int formattedCount) {}
        [FeatureMarker("FutureMember")]
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    [InterpolatedStringHandler]
    public ref struct MarkedFormattedHandler {
        public MarkedFormattedHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        [FeatureMarker("FutureMember")]
        public void AppendFormatted<T>(T value) {}
    }

    public static class HandlerApi {
        public static void LogCtor(MarkedCtorHandler handler) {}
        public static void LogLiteral(MarkedLiteralHandler handler) {}
        public static void LogFormatted(MarkedFormattedHandler handler) {}
    }

    public struct MarkedBoolAwaitable {
        [FeatureMarker("FutureMember")]
        public PlainBoolAwaiter GetAwaiter() => new PlainBoolAwaiter();
    }

    public struct PlainBoolAwaiter : INotifyCompletion {
        public bool IsCompleted => true;
        public void OnCompleted(Action continuation) {}
        public bool GetResult() => false;
    }

    public class MarkedMoveNextAwaitableEnumerable {
        public MarkedMoveNextAwaitableEnumerator GetAsyncEnumerator() => new MarkedMoveNextAwaitableEnumerator();
    }

    public sealed class MarkedMoveNextAwaitableEnumerator {
        public int Current => 0;
        public MarkedBoolAwaitable MoveNextAsync() => new MarkedBoolAwaitable();
    }

    public struct MarkedIsCompletedBoolAwaitable {
        public MarkedIsCompletedBoolAwaiter GetAwaiter() => new MarkedIsCompletedBoolAwaiter();
    }

    public struct MarkedIsCompletedBoolAwaiter : INotifyCompletion {
        public bool IsCompleted {
            [FeatureMarker("FutureMember")]
            get => true;
        }
        public void OnCompleted(Action continuation) {}
        public bool GetResult() => false;
    }

    public class MarkedMoveNextIsCompletedEnumerable {
        public MarkedMoveNextIsCompletedEnumerator GetAsyncEnumerator() => new MarkedMoveNextIsCompletedEnumerator();
    }

    public sealed class MarkedMoveNextIsCompletedEnumerator {
        public int Current => 0;
        public MarkedIsCompletedBoolAwaitable MoveNextAsync() => new MarkedIsCompletedBoolAwaitable();
    }

    public struct MarkedGetResultVoidAwaitable {
        public MarkedGetResultVoidAwaiter GetAwaiter() => new MarkedGetResultVoidAwaiter();
    }

    public struct MarkedGetResultVoidAwaiter : INotifyCompletion {
        public bool IsCompleted => true;
        public void OnCompleted(Action continuation) {}
        [FeatureMarker("FutureMember")]
        public void GetResult() {}
    }

    public class MarkedDisposeAwaitableEnumerable {
        public MarkedDisposeAwaitableEnumerator GetAsyncEnumerator() => new MarkedDisposeAwaitableEnumerator();
    }

    public sealed class MarkedDisposeAwaitableEnumerator {
        public int Current => 0;
        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);
        public MarkedGetResultVoidAwaitable DisposeAsync() => new MarkedGetResultVoidAwaitable();
    }
}`, "FeatureLib6331", shim)
            PromoteShimToCompilerFeatureRequired(library)
            return library
        }

        private func RenamePropertyInMetadata(path string, oldName string, newName string) {
            Assert.Equal(oldName.Length, newName.Length)
            let bytes = File.ReadAllBytes(path)
            using let stream = MemoryStream(bytes)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let property = reader.PropertyDefinitions.Single(
                (handle PropertyDefinitionHandle) -> reader.GetString(reader.GetPropertyDefinition(handle).Name) ==
                    oldName
            )
            let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
            let section = pe
                .PEHeaders
                .SectionHeaders
                .Single(
                    (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
                )
            let offset = section.PointerToRawData +
                rva -
                section.VirtualAddress +
                reader.GetHeapMetadataOffset(HeapIndex.String) +
                MetadataTokens.GetHeapOffset(reader.GetPropertyDefinition(property).Name)
            let nameBytes = Encoding.UTF8.GetBytes(newName)
            Array.Copy(nameBytes, 0, bytes, offset, nameBytes.Length)
            File.WriteAllBytes(path, bytes)
        }

        private func MakeSetterPrivate(path string, name string) {
            let bytes = File.ReadAllBytes(path)
            using let stream = MemoryStream(bytes)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let property = reader.PropertyDefinitions.Single(
                (handle PropertyDefinitionHandle) -> reader.GetString(reader.GetPropertyDefinition(handle).Name) == name
            )
            let setter = reader.GetPropertyDefinition(property).GetAccessors().Setter
            Assert.False(setter.IsNil)
            let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
            let section = pe
                .PEHeaders
                .SectionHeaders
                .Single(
                    (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
                )
            let offset = section.PointerToRawData +
                rva -
                section.VirtualAddress +
                reader.GetTableMetadataOffset(TableIndex.MethodDef) +
                (MetadataTokens.GetRowNumber(setter) - 1) * reader.GetTableRowSize(TableIndex.MethodDef) +
                6
            bytes[offset] = cast[uint8]((cast[int32](bytes[offset]) & 0xF8) | 1)
            File.WriteAllBytes(path, bytes)
        }

        private func CompileMarkerShim(fixture NativeSliceLanguageTests.Fixture) string -> fixture.CompileCSharp(
            `using System;
namespace RequiredConstraintShim {
    [AttributeUsage(AttributeTargets.All)]
    public sealed class FeatureMarkerAttribute : Attribute {
        public FeatureMarkerAttribute(string name) { }
    }
}`,
            "RequiredConstraintShim"
        )

        private func DemoteRequiredConstructorMarker(path string) {
            let bytes = File.ReadAllBytes(path)
            using let stream = MemoryStream(bytes)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let replacement = reader.TypeReferences.Single(
                (handle TypeReferenceHandle) ->
                reader.GetString(reader.GetTypeReference(handle).Name) == "FeatureMarkerAttribute"
            )
            let constructor = reader.MemberReferences.Single(
                (handle MemberReferenceHandle) -> {
                    let member = reader.GetMemberReference(handle)
                    return member.Parent.Kind == HandleKind.TypeReference &&
                        reader.GetString(reader.GetTypeReference(cast[TypeReferenceHandle](member.Parent)).Name) ==
                            "CompilerFeatureRequiredAttribute" &&
                        reader.GetString(member.Name) == ".ctor"
                }
            )
            let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
            let section = pe
                .PEHeaders
                .SectionHeaders
                .Single(
                    (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
                )
            let rowSize = reader.GetTableRowSize(TableIndex.MemberRef)
            Assert.Equal(6, rowSize)
            let offset = section.PointerToRawData +
                rva -
                section.VirtualAddress +
                reader.GetTableMetadataOffset(TableIndex.MemberRef) +
                (MetadataTokens.GetRowNumber(constructor) - 1) * rowSize
            let parent = (MetadataTokens.GetRowNumber(replacement) << 3) | 1
            bytes[offset] = uint8(parent & 255)
            bytes[offset + 1] = uint8(parent >> 8)
            File.WriteAllBytes(path, bytes)
        }

        private func PromoteShimToCompilerFeatureRequired(path string) {
            let bytes = File.ReadAllBytes(path)
            using let stream = MemoryStream(bytes)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let feature = reader.TypeReferences.Single(
                (handle TypeReferenceHandle) ->
                reader.GetString(reader.GetTypeReference(handle).Name) == "CompilerFeatureRequiredAttribute"
            )
            let constructor = reader.MemberReferences.Single(
                (handle MemberReferenceHandle) -> {
                    let member = reader.GetMemberReference(handle)
                    return member.Parent.Kind == HandleKind.TypeReference &&
                        reader.GetString(reader.GetTypeReference(cast[TypeReferenceHandle](member.Parent)).Name) ==
                            "FeatureMarkerAttribute" &&
                        reader.GetString(member.Name) == ".ctor"
                }
            )
            let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
            let section = pe
                .PEHeaders
                .SectionHeaders
                .Single(
                    (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
                )
            let rowSize = reader.GetTableRowSize(TableIndex.MemberRef)
            Assert.Equal(6, rowSize)
            let offset = section.PointerToRawData +
                rva -
                section.VirtualAddress +
                reader.GetTableMetadataOffset(TableIndex.MemberRef) +
                (MetadataTokens.GetRowNumber(constructor) - 1) * rowSize
            let parent = (MetadataTokens.GetRowNumber(feature) << 3) | 1
            bytes[offset] = uint8(parent & 255)
            bytes[offset + 1] = uint8(parent >> 8)
            File.WriteAllBytes(path, bytes)
        }
    }
}
