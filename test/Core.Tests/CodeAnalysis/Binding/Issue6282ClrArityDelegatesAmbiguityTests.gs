// <copyright file="Issue6282ClrArityDelegatesAmbiguityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Linq
import Xunit

/// Issues #6282, #6286, #6288, and #6291:
/// - CLR expected-arity helpers inspect metadata without a 16-parameter cap (#6282).
/// - Generic CLR conversions select the arity-matching imported type before checking conversions (#6286).
/// - Explicit-type CLR generic delegate construction binds through delegate conversion (#6288).
/// - Ambiguous imported source generics report GS0496 before CLR fallback (#6291).
open class Issue6282ClrArityDelegatesAmbiguityTests {
    // ── Issue #6282: CLR expected-arity helpers with 17+ type parameters ───

    @Fact
    func ClrGenericTypeWith17TypeParameters_ReportsExpectedArity17AcrossAllForms() {
        let librarySource = `namespace Issue6282Lib
{
    public class Big
    {
        public int X;
        public Big() { }
        public static int Make() => 0;
    }

    public class Big<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
    {
        public int X;
        public Big() { }
        public static int Make() => 17;
    }

    public class Big17<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
    {
        public int X;
        public Big17() { }
        public static int Make() => 17;
    }

    public class Multi<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
    {
        public Multi() { }
    }

    public class Multi<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17, T18, T19>
    {
        public Multi() { }
    }

    public class Hidden
    {
        public Hidden() { }
    }

    internal class Hidden<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
    {
        public Hidden() { }
    }

    public class BaseHost
    {
        public class Big<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
        {
            public int X;
            public Big() { }
            public static int Make() => 17;
        }
    }

    public class DerivedHost : BaseHost
    {
        public new class Big
        {
            public int X;
            public Big() { }
            public static int Make() => 0;
        }
    }

    public class Host
    {
        public class Big
        {
            public int X;
            public Big() { }
            public static int Make() => 0;
        }

        public class Big<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
        {
            public int X;
            public Big() { }
            public static int Make() => 17;
        }

        public class Big17<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
        {
            public int X;
            public Big17() { }
            public static int Make() => 17;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let args16 = string.Join(", ", Enumerable.Repeat("int32", 16))
        let args17 = string.Join(", ", Enumerable.Repeat("int32", 17))
        let args18 = string.Join(", ", Enumerable.Repeat("int32", 18))

        let validSource = `package App
import Issue6282Lib

func F() {
    let a = Big[` + args17 + `]()
    let b = Big17[` + args17 + `]()
    let c = Host.Big[` + args17 + `]()
    let d = Host.Big17[` + args17 + `]()
    let e = DerivedHost.Big[` + args17 + `]()
    let m = Big[` + args17 + `].Make()
    let hm = Host.Big[` + args17 + `].Make()
    let l = Big[` + args17 + `]{X: 1}
    let hl = Host.Big[` + args17 + `]{X: 1}
    var t Big[` + args17 + `]? = nil
    var ht Host.Big[` + args17 + `]? = nil
    var dt DerivedHost.Big[` + args17 + `]? = nil
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let wrongAritySource = `package App
import Issue6282Lib

class GsDerived : BaseHost {
    init() {}
}

func F() {
    let a = Big[` + args16 + `]()
    let b = Big17[` + args16 + `]()
    let c = Issue6282Lib.Big[` + args16 + `]()
    let d = Host.Big[` + args16 + `]()
    let e = Issue6282Lib.Host.Big[` + args16 + `]()
    let f = DerivedHost.Big[` + args16 + `]()
    let g = Multi[` + args16 + `]()
    let h = Multi[` + args18 + `]()
    var t1 Big[` + args16 + `]? = nil
    var t2 Issue6282Lib.Big[` + args16 + `]? = nil
    var t3 Host.Big[` + args16 + `]? = nil
    var t4 Issue6282Lib.Host.Big[` + args16 + `]? = nil
    var t5 DerivedHost.Big[` + args16 + `]? = nil
    var t6 GsDerived.Big[` + args16 + `]? = nil
    let m1 = Big[` + args16 + `].Make()
    let m2 = Issue6282Lib.Big[` + args16 + `].Make()
    let m3 = Host.Big[` + args16 + `].Make()
    let m4 = Issue6282Lib.Host.Big[` + args16 + `].Make()
    let l1 = Big[` + args16 + `]{X: 1}
    let l2 = Issue6282Lib.Big[` + args16 + `]{X: 1}
    let l3 = Host.Big[` + args16 + `]{X: 1}
    let vis = Hidden[` + args16 + `]()
}
`
        let errors = ErrorsOfWithResolver(wrongAritySource, resolver)
        Assert.Equal(22, errors.Length)
        for var i = 0; i < 21; i++ {
            Assert.Equal("GS0148", errors[i].Id)
            Assert.Contains("requires 17 type arguments", errors[i].Message, StringComparison.Ordinal)
        }
        // Inaccessible internal Hidden<T1..T17> does not leak its arity to a non-friend assembly.
        Assert.Equal("GS0643", errors[21].Id)
        Assert.Equal("'Hidden' is not generic and cannot be used with type arguments.", errors[21].Message)
    }

    @Fact
    func NestedClrGenericImportedByAliasOrEnclosingType_ReportsExpectedArityAndRespectsVisibility() {
        let librarySource = `namespace Issue6282NestedImportLib
{
    public class Host
    {
        public class Big
        {
            public Big() { }
        }

        public class Big<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
        {
            public Big() { }
        }

        public class Secret
        {
            public Secret() { }
        }

        internal class Secret<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17>
        {
            public Secret() { }
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let args16 = string.Join(", ", Enumerable.Repeat("int32", 16))
        let args17 = string.Join(", ", Enumerable.Repeat("int32", 17))

        let validAliasSource = `package App
import A = Issue6282NestedImportLib.Host.Big

func F() {
    let a0 = A()
    let a17 = A[` + args17 + `]()
}
`
        Assert.Empty(ErrorsOfWithResolver(validAliasSource, resolver))

        let wrongAliasSource = `package App
import A = Issue6282NestedImportLib.Host.Big
import S = Issue6282NestedImportLib.Host.Secret

func F() {
    let a2 = A[int32, int32]()
    let a16 = A[` + args16 + `]()
    let s2 = S[int32, int32]()
}
`
        let aliasErrors = ErrorsOfWithResolver(wrongAliasSource, resolver)
        Assert.Equal(3, aliasErrors.Length)
        Assert.Equal("GS0148", aliasErrors[0].Id)
        Assert.Contains("requires 17 type arguments", aliasErrors[0].Message, StringComparison.Ordinal)
        Assert.Equal("GS0148", aliasErrors[1].Id)
        Assert.Contains("requires 17 type arguments", aliasErrors[1].Message, StringComparison.Ordinal)
        Assert.Equal("GS0643", aliasErrors[2].Id)

        let validHostImportSource = `package App
import Issue6282NestedImportLib.Host

func F() {
    let b0 = Big()
    let b17 = Big[` + args17 + `]()
}
`
        Assert.Empty(ErrorsOfWithResolver(validHostImportSource, resolver))

        let wrongHostImportSource = `package App
import Issue6282NestedImportLib.Host

func F() {
    let b2 = Big[int32, int32]()
    let b16 = Big[` + args16 + `]()
    let s2 = Secret[int32, int32]()
}
`
        let hostErrors = ErrorsOfWithResolver(wrongHostImportSource, resolver)
        Assert.Equal(3, hostErrors.Length)
        Assert.Equal("GS0148", hostErrors[0].Id)
        Assert.Contains("requires 17 type arguments", hostErrors[0].Message, StringComparison.Ordinal)
        Assert.Equal("GS0148", hostErrors[1].Id)
        Assert.Contains("requires 17 type arguments", hostErrors[1].Message, StringComparison.Ordinal)
        Assert.Equal("GS0643", hostErrors[2].Id)
    }

    @Fact
    func ClrBackedTypeAliases_KeepClrConstructorAndDelegateRoutes() {
        let validSource = `package App
import System
import System.Collections
import System.Collections.Generic
import System.Text

type Builder = StringBuilder
type IntList = List[int32]
type MyAct = Action[int32]
type MyCmp = Comparer[int32]

func Nop(x int32) {}

func F(obj object) {
    let b0 = Builder()
    let b1 = Builder(16)
    let l0 = IntList()
    let l1 = IntList(4)
    let a = MyAct(Nop)
    let c = MyCmp(obj)
    a(1)
    let _ = b0.Length + b1.Capacity + l0.Count + l1.Capacity + c.Compare(1, 2)
}
`
        Assert.Empty(ErrorsOf(validSource))

        let rejectedAliasTypeArgs = Assert.Single(ErrorsOf(`package App
import System.Text

type Builder = StringBuilder

func F() {
    let b = Builder[int32]()
}
`))
        Assert.Equal("GS0643", rejectedAliasTypeArgs.Id)

        let rejectedNilComparer = Assert.Single(ErrorsOf(`package App
import System.Collections
import System.Collections.Generic

type MyCmp = Comparer[int32]

func F() {
    let c = MyCmp(nil)
}
`))
        Assert.Equal("GS0155", rejectedNilComparer.Id)
        Assert.Contains("System.Collections.Generic.Comparer", rejectedNilComparer.Message, StringComparison.Ordinal)
    }

    @Fact
    func ClrBackedTypeAliasesWithSourceTypeArguments_PreserveConstructedGenericIdentity() {
        let source = `package App
import System
import System.Collections
import System.Collections.Generic

class Item {
    let Value int32
    init(v int32) { Value = v }
}

type ItemComparer = Comparer[Item]
type ItemAction = Action[Item]
type ItemList = List[Item]

func HandleItem(item Item) {}

func F(raw object) {
    let cmp ItemComparer = ItemComparer(raw)
    let act ItemAction = ItemAction(HandleItem)
    let list ItemList = ItemList()
    list.Add(Item(1))
    let first Item = list[0]
    act(first)
    let _ = cmp.Compare(first, first)
}
`
        Assert.Empty(ErrorsOf(source))
    }

    // ── Issue #6286: Comparer[int32](nil) selects generic Comparer<T> ──────

    @Theory
    @InlineData("import System.Collections\nimport System.Collections.Generic")
    @InlineData("import System.Collections.Generic\nimport System.Collections")
    func ComparerAndIEnumerableWithTypeArguments_ResolveGenericTypeBeforeConversion(imports string) {
        let source = `package App
import System
` + imports + `

func F() {
    let c = Comparer[int32](nil)
    let e = IEnumerable[int32](nil)
    let qc = System.Collections.Generic.Comparer[int32](nil)
}
`
        let errors = ErrorsOf(source)
        Assert.Equal(3, errors.Length)
        for err in errors {
            Assert.Equal("GS0155", err.Id)
            Assert.Contains("System.Collections.Generic.", err.Message, StringComparison.Ordinal)
        }
        Assert.Contains("Comparer", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("IEnumerable", errors[1].Message, StringComparison.Ordinal)
        Assert.Contains("Comparer", errors[2].Message, StringComparison.Ordinal)
    }

    @Fact
    func ComparerAndGenericCollectionsWithNonGenericNamesakes_BindValidConversionsAndConstructions() {
        let source = `package App
import System
import System.Collections
import System.Collections.Generic

func F(obj object, xs List[int32]) {
    let c1 = Comparer[int32]?(nil)
    let c2 = Comparer[int32](obj)
    let c3 = Comparer[int32].Default
    let c4 = Comparer[int32](c3)
    let e1 = IEnumerable[int32](xs)
    let q = Queue[int32]()
    let s = Stack[int32]()
    let d = Dictionary[string, int32]()
    let n0 = Comparer(System.Globalization.CultureInfo.InvariantCulture)
    var tc Comparer[int32]? = nil
    var te IEnumerable[int32]? = nil
}
`
        Assert.Empty(ErrorsOf(source))
    }

    @Fact
    func ZeroArgGenericAbstractClrType_ReportsCannotInstantiateAbstractNotNotGeneric() {
        let source = `package App
import System.Collections
import System.Collections.Generic

func F() {
    let c = Comparer[int32]()
}
`
        let errors = ErrorsOf(source)
        Assert.Single(errors)
        Assert.Equal("GS0386", errors[0].Id)
        Assert.Contains("System.Collections.Generic.Comparer", errors[0].Message, StringComparison.Ordinal)
    }

    @Fact
    func AmbiguousArity1ClrGenericConversion_ReportsGS0547() {
        let librarySource = `namespace NsA
{
    public abstract class Box<T> { }
}
namespace NsB
{
    public abstract class Box<T> { }
}
namespace NsC
{
    public class Box { }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import NsC
import NsA
import NsB

func F(o object) {
    let b = Box[int32](o)
}
`
        let errors = ErrorsOfWithResolver(source, resolver)
        let error = Assert.Single(errors)
        Assert.Equal("GS0547", error.Id)
    }

    // ── Issue #6288: Action[int32](Nop) and EventHandler[int32](H) ─────────

    @Fact
    func ClrGenericDelegateConstruction_BindsFunctionsLambdasMethodsAndQualifiedForms() {
        let librarySource = `namespace Issue6288Lib
{
    public class Outer
    {
        public delegate int MyDel<T>(T value);
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import System
import Issue6288Lib

class Item {
    let Value int32
    init(v int32) { Value = v }
}

class Receiver {
    func OnInt(x int32) {}
    shared {
        func StaticOnInt(x int32) {}
    }
}

delegate SourceDel[T](x T) T;

func Nop0() {}
func Nop(x int32) {}
func H0(sender object?, e EventArgs) {}
func H(sender object?, e int32) {}
func Fmt(x int32) string -> x.ToString()
func Pred(x int32) bool -> x > 0
func Over(x int32) {}
func Over(s string) {}
func HandleItem(item Item) {}
func HandleItemEvent(sender object?, item Item) {}
func NestedFn(x int32) int32 -> x + 1
func Id(x int32) int32 -> x
func GenNop[T](x T) {}

func F(r Receiver) {
    let localNop = func(x int32) {}
    let a = Action[int32](Nop)
    let b = EventHandler[int32](H)
    let f = Func[int32, string](Fmt)
    let p = Predicate[int32](Pred)
    let l1 = Action[int32](x -> {})
    let l2 = Action[int32]((x int32) -> {})
    let l3 = Func[int32, int32](x -> x + 1)
    let ov = Action[int32](Over)
    let loc = Action[int32](localNop)
    let gen = Action[int32](GenNop)
    let inst = Action[int32](r.OnInt)
    let stat = Action[int32](Receiver.StaticOnInt)
    let clrMg = Action[int32](Console.WriteLine)
    let qa = System.Action[int32](Nop)
    let qb = System.EventHandler[int32](H)
    let nd = Outer.MyDel[int32](NestedFn)
    let qnd = Issue6288Lib.Outer.MyDel[int32](NestedFn)
    let u1 = Action[Item](HandleItem)
    let u2 = EventHandler[Item](HandleItemEvent)
    let sd = SourceDel[int32](Id)
    let ng1 = Action(Nop0)
    let ng2 = EventHandler(H0)
    a(1)
    b(nil, 2)
    loc(3)
    gen(4)
    let _ = f(3)
    let _ = p(4)
    let _ = nd(5)
    let _ = sd(6)
    ng1()
    ng2(nil, EventArgs.Empty)
}
`
        Assert.Empty(ErrorsOfWithResolver(source, resolver))

        // Verbatim #6288 repro without a package header.
        let verbatim = `import System

func Nop(x int32) {}
func H(sender object?, e int32) {}

func F() {
    let a = Action[int32](Nop)
    let b = EventHandler[int32](H)
}
`
        Assert.Empty(ErrorsOf(verbatim))
    }

    @Fact
    func NestedClrDelegateOnConstructedGenericOuter_TargetTypesUntypedLambdaAndRespectsStaticHiding() {
        let librarySource = `namespace Issue6288NestedGenLib
{
    public class Host<T>
    {
        public delegate U D<U>(U value);
        public delegate T OuterDel(T value);
    }

    public class DerivedHost : Host<int>
    {
        public static int D(int x) => x + 1;
    }

    public class DerivedGenericMethodHost : Host<int>
    {
        public static int D<U>(System.Func<U, U> f) => 1;
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let validSource = `package App
import System
import Issue6288NestedGenLib

class Item {
    let Value int32
    init(v int32) { Value = v }
}

func F() {
    let d1 = Host[int32].D[int32](x -> x + 1)
    let d2 = Host[string].D[int32](x -> x * 2)
    let d3 = Host[int32].OuterDel(x -> x + 3)
    let d4 = Host[Item].D[Item](x -> x)
    let m1 int32 = DerivedGenericMethodHost.D[int32](x -> x)
    let h1 int32 = DerivedHost.D(5)
    let _ = d1(1) + d2(2) + d3(3) + d4(Item(4)).Value + m1 + h1
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        // Static method D on DerivedHost hides inherited nested Host<int>.D<U>.
        let hiddenErrors = ErrorsOfWithResolver(`package App
import Issue6288NestedGenLib

func F() {
    let bad = DerivedHost.D[int32](x -> x)
}
`, resolver)
        Assert.Contains(hiddenErrors, (d Diagnostic) -> d.Id == "GS0643")

        // Unresolved type argument reports GS0113 once without duplicate type-argument binding.
        let missingTypeArgErrors = ErrorsOfWithResolver(`package App
import Issue6288NestedGenLib

func F() {
    let bad = Host[int32].D[MissingType6288](x -> x)
}
`, resolver)
        Assert.Equal(1, missingTypeArgErrors.Count((d Diagnostic) -> d.Id == "GS0113"))
    }

    @Fact
    func ConstrainedNestedClrDelegateFailure_RecoversArgumentsOnceAndPreservesSemanticModel() {
        let librarySource = `namespace Issue6288ConstrainedNestedLib
{
    public class Host<T>
    {
        public delegate U D<U>(U value) where U : struct;

        public class Box<U> where U : struct
        {
            public Box(int x) { }
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let missingArgSource = `package App
import Issue6288ConstrainedNestedLib

func F() {
    let badDel = Host[int32].D[string](missingDelArg)
    let badBox = Host[int32].Box[string](missingBoxArg)
}
`
        let errors = ErrorsOfWithResolver(missingArgSource, resolver)
        Assert.Equal(2, errors.Count((d Diagnostic) -> d.Id == "GS0152"))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingDelArg")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingBoxArg")))

        let semanticSource = `package App
import Issue6288ConstrainedNestedLib

func F() {
    let argLocal = 42
    let bad = Host[int32].D[string](argLocal)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(semanticSource, "issue6288_constrained_semantic.gs"))
        let compilation = Compilation(resolver, tree)
        let semanticErrors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(semanticErrors)
        Assert.Equal("GS0152", semanticErrors[0].Id)

        let model = compilation.GetSemanticModel(tree)
        let argNode = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .First((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "argLocal")
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(argNode).Type)
        let argSymbol = Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argNode).Symbol)
        Assert.Equal("argLocal", argSymbol.Name)
    }

    @Fact
    func SourceGenericDelegateShadowingClrDelegate_WinsAtMatchingArity() {
        let source = `package App
import System

delegate Action[T](x T) int32;

func Measure(x int32) int32 -> x * 2
func Nop0() {}

func F() int32 {
    let a = Action[int32](Measure)
    let b = Action(Nop0)
    b()
    return a(21)
}
`
        Assert.Empty(ErrorsOf(source))
    }

    @Fact
    func ClrGenericDelegateConstruction_RejectsMismatchedSignatureAndInvalidTypeArguments() {
        let header = `package App
import System

func Wrong(s string) {}
func H(sender object?, e int32) {}
func OnUnhandled(sender object, e UnhandledExceptionEventArgs) {}

func F() {
`
        let mismatch = Assert.Single(ErrorsOf(header + "    let a = Action[int32](Wrong)\n}\n"))
        Assert.Equal("GS0155", mismatch.Id)

        let wrongArity = Assert.Single(ErrorsOf(header + "    let b = EventHandler[int32, int32, int32](H)\n}\n"))
        Assert.Equal("GS0148", wrongArity.Id)
        Assert.Contains("requires 1 type arguments but was given 3", wrongArity.Message, StringComparison.Ordinal)

        let nonGeneric = Assert.Single(
            ErrorsOf(header + "    let c = UnhandledExceptionEventHandler[int32](OnUnhandled)\n}\n")
        )
        Assert.Equal("GS0643", nonGeneric.Id)

        let missingArg = Assert.Single(ErrorsOf(header + "    let d = Action[int32](missingFn)\n}\n"))
        Assert.Equal("GS0125", missingArg.Id)
    }

    // ── Issue #6291: Ambiguous imported generic reports GS0496 ─────────────

    @Theory
    @InlineData("let o = Range[int32]()", "GS0496")
    @InlineData("let o = Range[int32, int32]()", "GS0148")
    @InlineData("let m = Range[int32].Make()", "GS0496")
    @InlineData("var r Range[int32]? = nil", "GS0496")
    @InlineData("let s = Range[int32]{X: 1}", "GS0496")
    @InlineData("let o = Op[int32]()", "GS0496")
    @InlineData("let o = Op[int32, int32]()", "GS0148")
    @InlineData("let m = Op[int32].Make()", "GS0496")
    @InlineData("var r Op[int32]? = nil", "GS0496")
    @InlineData("let s = Op[int32]{X: 1}", "GS0496")
    @InlineData("let d = Del[int32](Nop)", "GS0496")
    func AmbiguousImportedGenericWithOrWithoutClrNamesake_ReportsGS0496OrWrongArity(
        statement string,
        expectedId string
    ) {
        let q1 = `package Q1
class Range[T] {
    var X int32
    init() {}
    shared { func Make() int32 -> 1 }
}
class Op[T] {
    var X int32
    init() {}
    shared { func Make() int32 -> 1 }
}
delegate Del[T](x T);
`
        let q2 = `package Q2
class Range[T] {
    var X int32
    init() {}
    shared { func Make() int32 -> 2 }
}
class Op[T] {
    var X int32
    init() {}
    shared { func Make() int32 -> 2 }
}
delegate Del[T](x T);
`
        let r = `package R
import Q1
import Q2
func Nop(x int32) {}
func Main() {
    ` + statement + `
}
`
        let errors = ErrorsOfTrees(q1, q2, r)
        Assert.Single(errors)
        Assert.Equal(expectedId, errors[0].Id)
    }

    @Fact
    func AmbiguousImportedGenericAndNonGenericPair_WrongArityStillReportsGS0148() {
        let q1 = `package Q1
class Range { init() {} }
class Range[T] {
    init() {}
    shared { func Make() int32 -> 1 }
}
`
        let q2 = `package Q2
class Range { init() {} }
class Range[T] {
    init() {}
    shared { func Make() int32 -> 2 }
}
`
        let r = `package R
import Q1
import Q2
func Main() {
    let a = Range()
    let b = Range[int32]()
    let c = Range[int32, int32]()
    var d Range[int32, int32]? = nil
    let e = Range[int32, int32].Make()
}
`
        let errors = ErrorsOfTrees(q1, q2, r)
        Assert.Equal(5, errors.Length)
        Assert.Equal("GS0496", errors[0].Id)
        Assert.Equal("GS0496", errors[1].Id)
        Assert.Equal("GS0148", errors[2].Id)
        Assert.Equal("GS0148", errors[3].Id)
        Assert.Equal("GS0148", errors[4].Id)
    }

    @Fact
    func AmbiguousImportedGeneric_BindsTypeArgumentsAndValueArgumentsForRecovery() {
        let q1 = `package Q1
class Range[T] {
    init() {}
    shared { func Make() int32 -> 1 }
}
`
        let q2 = `package Q2
class Range[T] {
    init() {}
    shared { func Make() int32 -> 2 }
}
`
        let r = `package R
import Q1
import Q2
func Main() {
    let a = Range[MissingType1](missingArg)
    let m = Range[MissingType2].Make()
    var v Range[MissingType3]? = nil
}
`
        let errors = ErrorsOfTrees(q1, q2, r)
        Assert.Equal(3, errors.Count((d Diagnostic) -> d.Id == "GS0496"))
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("MissingType1"))
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingArg"))
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("MissingType2"))
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("MissingType3"))
    }

    shared {
        private func ErrorsOf(source string) []Diagnostic {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6282.gs"))
            return Compilation(tree)
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }

        private func ErrorsOfWithResolver(source string, resolver ReferenceResolver) []Diagnostic {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6282_ref.gs"))
            return Compilation(resolver, tree)
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }

        private func ErrorsOfTrees(sources ...string) []Diagnostic {
            let trees = [sources.Length]SyntaxTree
            for var i = 0; i < sources.Length; i++ {
                trees[i] = SyntaxTree.Parse(SourceText.From(sources[i], "issue6282_${i}.gs"))
            }
            return Compilation(trees)
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }
    }
}
