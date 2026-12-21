// <copyright file="Issue6478CallerInfoEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import System.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import GSharp.Compiler.Tests

/// Issue #6478: caller-info attributes (`CallerMemberName`, `CallerFilePath`,
/// `CallerLineNumber`, `CallerArgumentExpression`) must substitute caller-site
/// metadata for both G# and imported CLR callees across all call shapes and
/// enclosing member kinds, and round-trip in emitted metadata.
class Issue6478CallerInfoEmitTests {
    @Fact
    func Issue6478Repro_GSharpAndImportedObservableObjectSetProperty() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp(
                    ImportedObservableObjectSource,
                    Path.Combine(directory, "Issue6478.Observable.dll"),
                    nil
                )
                let caller = Path.Combine(directory, "Issue6478.Repro.dll")
                EmitGSharp(ReproGSharpSource, caller, "Issue6478.Repro", []string{imported}, fileName: "Repro.gs")
                Assert.Equal(
                    "FromMethod|Value|Explicit|Title|1 + 2|override|34:Repro.gs|999:custom",
                    Invoke([]string{imported}, caller, "Repro.Driver")
                )
            }
        )
    }

    @Fact
    func CallerMemberName_CoversAllEnclosingMemberKindsAndTopLevelStatements() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp(
                    ImportedCallerInfoLibrarySource,
                    Path.Combine(directory, "Issue6478.Imported.dll"),
                    nil
                )
                let caller = Path.Combine(directory, "Issue6478.Members.dll")
                EmitGSharp(
                    MemberKindsGSharpSource,
                    caller,
                    "Issue6478.Members",
                    []string{imported},
                    fileName: "Members.gs"
                )
                Assert.Equal(
                    "Method|Prop|Prop|InitProp|Item|Item|Named|Ev|Ev|.ctor|.ctor|.ctor|op_Addition|Bar|P|FromLocal|LambdaProp|FieldInit|StaticFieldInit|ImportedMethod|ImportedProp|ImportedFieldInit|Finalize",
                    Invoke([]string{imported}, caller, "Members.Driver")
                )
                let tlsOutput = Path.Combine(directory, "Issue6478.TopLevel.dll")
                EmitGSharp(
                    TopLevelGSharpSource,
                    tlsOutput,
                    "Issue6478.TopLevel",
                    []string{imported},
                    fileName: "TopLevel.gs",
                    isLibrary: false
                )
                Assert.Equal("<Main>$|<Main>$|<Main>$", InvokeTopLevel([]string{imported}, tlsOutput))
            }
        )
    }

    @Fact
    func CallerArgumentExpressionPrecedenceConversionsAndCallShapes_MatchCSharpSemantics() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp(
                    ImportedCallerInfoLibrarySource,
                    Path.Combine(directory, "Issue6478.ShapesImported.dll"),
                    nil
                )
                let caller = Path.Combine(directory, "Issue6478.Shapes.dll")
                EmitGSharp(ShapesGSharpSource, caller, "Issue6478.Shapes", []string{imported}, fileName: "Shapes.gs")
                Assert.Equal(
                    "1 + 2|1 + 2|a|var b|a|a + 1|def|def|def|1 + 2|def|Run|Run|True|Run|90|91|92|93|94|Run|Run|Run|Run|Run|Run|103|1 + 2|1 + 2|Run|a|var c|a|Run|True|Run|113|114|Run|117|Run|119|Run|.ctor",
                    Invoke([]string{imported}, caller, "Shapes.Driver")
                )
            }
        )
    }

    @Fact
    func CrossAssemblyGSharpCallerInfoAttributes_RoundTripForCSharpAndGSharpCallers() {
        WithDirectory(
            (directory string) -> {
                let library = Path.Combine(directory, "Issue6478.Library.dll")
                EmitGSharp(
                    CrossAssemblyLibrarySource,
                    library,
                    "Issue6478.Library",
                    Array.Empty[string](),
                    fileName: "Library.gs"
                )
                let csharpCaller = EmitCSharp(
                    CrossAssemblyCSharpCallerSource,
                    Path.Combine(directory, "Issue6478.CsCaller.dll"),
                    library
                )
                let gsharpCaller = Path.Combine(directory, "Issue6478.GsCaller.dll")
                EmitGSharp(
                    CrossAssemblyGSharpCallerSource,
                    gsharpCaller,
                    "Issue6478.GsCaller",
                    []string{library},
                    fileName: "GsCaller.gs"
                )
                Assert.Equal(
                    "CsCaller|CsProp|2 + 3|True|CsCaller",
                    Invoke([]string{library}, csharpCaller, "Issue6478CsCaller")
                )
                Assert.Equal(
                    "GsCaller|GsProp|4 + 5|16:GsCaller.gs|GsCaller",
                    Invoke([]string{library}, gsharpCaller, "CrossCaller.Driver")
                )
            }
        )
    }

    @Fact
    func ReviewRound2Regressions_ExtensionIndexerConvertedIndexSingleWriteGenericCtorUnsignedLineAndSpan() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp15(directory, "Issue6478.Round2Imported", ImportedRound2Source)
                let caller = Path.Combine(directory, "Issue6478.Round2.dll")
                EmitGSharp(Round2GSharpSource, caller, "Issue6478.Round2", []string{imported}, fileName: "Round2.gs")
                Assert.Equal(
                    "box|1 + 2|box|3 + 4|1 + 2|1 + 2|Run:0|Run:1 + 2|Run|Run|53|54|55|56|Run|1 + 2|Run|2 + 3",
                    Invoke([]string{imported}, caller, "Round2.Driver")
                )
            }
        )
    }

    @Fact
    func ReviewRound3Regressions_ReceiverSyntaxStandardConversionsMaxIntLineAndRunProcess() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp15(directory, "Issue6478.Round3Imported", ImportedRound3Source)
                let caller = Path.Combine(directory, "Issue6478.Round3.dll")
                EmitGSharp(Round3GSharpSource, caller, "Issue6478.Round3", []string{imported}, fileName: "Round3.gs")
                Assert.Equal(
                    "value|box.Value|value|box.Value|value|box.Value|h.Child|1|h.Child|2|default|Run|0|0|47|48|.Child.Value|.Child.Value|.Child|1",
                    Invoke([]string{imported}, caller, "Round3.Driver")
                )
            }
        )
    }

    @Fact
    func ReviewRound5Regressions_NativeProtocolRefDelegateCacheAndNullCondTrivia() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp15(directory, "Issue6478.Round5Imported", ImportedRound3Source)
                let caller = Path.Combine(directory, "Issue6478.Round5.dll")
                EmitGSharp(Round5GSharpSource, caller, "Issue6478.Round5", []string{imported}, fileName: "Round5.gs")
                Assert.Equal(
                    "nil|<null>|<null>|True|<null>|<null>|True|<null>|Run|./*x*/Child|1",
                    Invoke([]string{imported}, caller, "Round5.Driver")
                )
            }
        )
    }

    @Fact
    func ReviewRound7Regressions_ImplicitBaseCtorDefaultsAndLocalFunctionConsistency() {
        WithDirectory(
            (directory string) -> {
                let imported = EmitCSharp(
                    ImportedRound7Source,
                    Path.Combine(directory, "Issue6478.Round7Imported.dll"),
                    nil
                )
                let caller = Path.Combine(directory, "Issue6478.Round7.dll")
                EmitGSharp(Round7GSharpSource, caller, "Issue6478.Round7", []string{imported}, fileName: "Round7.gs")
                Assert.Equal(
                    "DEF:-1:NOFILE|DEF:-1:NOFILE|.ctor:24:Round7.gs|DEF:-1:NOFILE|DEF:-1:NOFILE|.ctor:34:Round7.gs|Run|cap:Run|cap:Run|Run|Run|cap:Run|cap:Run|cap:Run|cap:Run|cap:Run|cap:Run|DEF:-1:NOFILE|Run:71:Round7.gs|DEF:-1:NOFILE|Run:73:Round7.gs",
                    Invoke([]string{imported}, caller, "Round7.Driver")
                )
            }
        )
    }

    shared {
        private const ImportedObservableObjectSource string = `#nullable enable
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.CompilerServices;

namespace ImportedMvvm {
    public abstract class ObservableObject : INotifyPropertyChanged {
        public event PropertyChangedEventHandler? PropertyChanged;

        protected bool SetProperty<T>(
            ref T field,
            T newValue,
            [CallerMemberName] string? propertyName = null) {
            if (EqualityComparer<T>.Default.Equals(field, newValue)) {
                return false;
            }
            field = newValue;
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
            return true;
        }
    }
}
`

        private const ReproGSharpSource string = `package Repro
import System
import System.ComponentModel
import System.Runtime.CompilerServices
import ImportedMvvm

class Notifier {
    var last string? = "unset"
    func Changed(@CallerMemberName name string? = nil) { last = name }
    private var v int32 = 0
    prop Value int32 {
        get { return v }
        set {
            v = value
            Changed()
        }
    }
    func FromMethod() { Changed() }
    func Explicit() { Changed("Explicit") }
}

class Vm : ObservableObject {
    private var title string = ""
    prop Title string {
        get { return title }
        set { SetProperty(ref title, value) }
    }
}

class Expr {
    shared {
        func Show(value int32, @CallerArgumentExpression("value") expr string? = nil) string -> expr ?? "<null>"
        func Where(@CallerLineNumber line int32 = 0, @CallerFilePath file string? = nil) string -> "$line:" + (file ?? "<null>")
        func ProbeWhere() string -> Where()
    }
}

class Driver {
    shared {
        func Run() string {
            let n = Notifier()
            n.FromMethod()
            let r1 = n.last ?? "<null>"
            n.Value = 3
            let r2 = n.last ?? "<null>"
            n.Explicit()
            let r3 = n.last ?? "<null>"
            let vm = Vm()
            var seen = "<no event>"
            vm.PropertyChanged += (s object?, e PropertyChangedEventArgs) -> { seen = e.PropertyName ?? "<null>" }
            vm.Title = "x"
            let r5 = Expr.Show(1 + 2)
            let r6 = Expr.Show(1 + 2, "override")
            let r7 = Expr.ProbeWhere()
            let r8 = Expr.Where(999, "custom")
            return "$r1|$r2|$r3|$seen|$r5|$r6|$r7|$r8"
        }
    }
}
`

        private const ImportedCallerInfoLibrarySource string = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace ImportedCaller {
    public class BaseCtor {
        public string Name { get; }
        public BaseCtor([CallerMemberName] string? name = null) {
            Name = name ?? "<null>";
        }
        public string this[int i, [CallerMemberName] string? name = null] => name ?? "<null>";
    }

    public class Api {
        public static string Member([CallerMemberName] string? name = null) => name ?? "<null>";
        public static string Expr(int value, [CallerArgumentExpression("value")] string? expr = null) => expr ?? "<null>";
        public static string RefExpr(ref int value, [CallerArgumentExpression("value")] string? expr = null) => expr ?? "<null>";
        public static string OutExpr(out int value, [CallerArgumentExpression("value")] string? expr = null) {
            value = 7;
            return expr ?? "<null>";
        }
        public static string InExpr(in int value, [CallerArgumentExpression("value")] string? expr = null) => expr ?? "<null>";
        public static string PrecObj([CallerLineNumber, CallerFilePath, CallerMemberName] object? o = null) => o?.ToString() ?? "<null>";
        public static string PrecFile([CallerFilePath, CallerMemberName] string? s = "def") => s ?? "<null>";
        public static string PrecMember(int x, [CallerMemberName, CallerArgumentExpression("x")] string? s = "def") => s ?? "<null>";
        public static string LineLong([CallerLineNumber] long l = 0) => l.ToString();
        public static string LineNullable([CallerLineNumber] int? l = null) => l?.ToString() ?? "<null>";
        public static string ParamsWithCaller([CallerMemberName] string? name = null, params int[] xs) => (name ?? "<null>");
        public static string OptInLine([CallerLineNumber] in int line = 0) => line.ToString();
    }

    public static class ExtApi {
        public static string Ext(this int self, [CallerArgumentExpression("self")] string? expr = null) => expr ?? "<null>";
    }

    public delegate string CallerDelegate([CallerMemberName] string? name = null);
}

#nullable disable
namespace ImportedCallerOblivious {
    public static class ObliviousApi {
        public static string Member([CallerMemberName] string name = null) => name ?? "<null>";
    }
}
`

        private const MemberKindsGSharpSource string = `package Members
import System
import System.Runtime.CompilerServices
import ImportedCaller

interface IFoo {
    func Bar() string;
    prop P string { get; }
}

open class BaseWithCaller {
    var BaseName string
    init(@CallerMemberName name string? = nil) { BaseName = name ?? "<null>" }
}

class PrimaryDerived() : BaseWithCaller()

class NamedIndexerHolder {
    @IndexerName("Named")
    prop this[i int32] string {
        get { return Probe.Gs() }
    }
}

class FinalizerProbe {
    shared {
        var Last string = "<none>"
    }
    deinit {
        Last = Probe.Gs()
    }
}

class Probe {
    shared {
        func Gs(@CallerMemberName name string? = nil) string -> name ?? "<null>"
    }
}

class Subject : BaseWithCaller, IFoo {
    var FieldInit string = Probe.Gs()
    var ImportedFieldInit string = Api.Member()
    shared {
        var StaticFieldInit string = Probe.Gs()
    }
    var CtorName string
    var PropSetSeen string = ""
    var InitPropSeen string = ""
    var IndexerSetSeen string = ""
    var EventAddSeen string = ""
    var EventRemoveSeen string = ""

    init() : base() {
        CtorName = Probe.Gs()
    }

    func Method() string -> Probe.Gs()
    func ImportedMethod() string -> Api.Member()

    prop Prop string {
        get { return Probe.Gs() }
        set { PropSetSeen = Probe.Gs() }
    }

    prop ImportedProp string {
        get { return Api.Member() }
    }

    prop InitProp string {
        get { return InitPropSeen }
        init { InitPropSeen = Probe.Gs() }
    }

    prop this[i int32] string {
        get { return Probe.Gs() }
        set { IndexerSetSeen = Probe.Gs() }
    }

    event Ev Action {
        add { EventAddSeen = Probe.Gs() }
        remove { EventRemoveSeen = Probe.Gs() }
    }

    func (IFoo) Bar() string -> Probe.Gs()
    prop (IFoo) P string {
        get { return Probe.Gs() }
    }

    func FromLocal() string {
        let local = func() string { return Probe.Gs() }
        return local()
    }

    prop LambdaProp string {
        get {
            let f () -> string = () -> Probe.Gs()
            return f()
        }
    }
}

func (a Subject) operator +(b Subject) string -> Probe.Gs()

class Driver {
    shared {
        func AllocateFinalizer() {
            let _ = FinalizerProbe()
        }

        func Run() string {
            let s = Subject(){InitProp = "x"}
            s.Prop = "v"
            s[0] = "v"
            let h Action = () -> {}
            s.Ev += h
            s.Ev -= h
            let iface IFoo = s
            let primary = PrimaryDerived()
            let named = NamedIndexerHolder()
            AllocateFinalizer()
            GC.Collect()
            GC.WaitForPendingFinalizers()
            GC.Collect()
            return string.Join(
                "|",
                []string{
                    s.Method(),
                    s.Prop,
                    s.PropSetSeen,
                    s.InitProp,
                    s[0],
                    s.IndexerSetSeen,
                    named[0],
                    s.EventAddSeen,
                    s.EventRemoveSeen,
                    s.CtorName,
                    s.BaseName,
                    primary.BaseName,
                    s + s,
                    iface.Bar(),
                    iface.P,
                    s.FromLocal(),
                    s.LambdaProp,
                    s.FieldInit,
                    Subject.StaticFieldInit,
                    s.ImportedMethod(),
                    s.ImportedProp,
                    s.ImportedFieldInit,
                    FinalizerProbe.Last
                }
            )
        }
    }
}
`

        private const TopLevelGSharpSource string = `import System
import System.Runtime.CompilerServices
import ImportedCaller

func GsTop(@CallerMemberName name string? = nil) string -> name ?? "<null>"
let f () -> string = () -> GsTop()
Console.Write(GsTop() + "|" + f() + "|" + Api.Member())
`

        private const ShapesGSharpSource string = `package Shapes
import System
import System.Runtime.CompilerServices
import ImportedCaller
import ImportedCallerOblivious

delegate GsCallerDel(@CallerMemberName name string? = nil) string;

class GenericBox[T] {
    func Read(v T, @CallerMemberName name string? = nil) string -> name ?? "<null>"
}

class CtorHolder {
    var Name string
    init(@CallerMemberName name string? = nil) { Name = name ?? "<null>" }
}

class IndexerHolder {
    prop this[i int32, @CallerMemberName name string? = nil] string {
        get { return name ?? "<null>" }
    }
}

class GsApi {
    shared {
        func Expr(value int32, @CallerArgumentExpression("value") expr string? = nil) string -> expr ?? "<null>"
        func RefExpr(ref value int32, @CallerArgumentExpression("value") expr string? = nil) string -> expr ?? "<null>"
        func OutExpr(out value int32, @CallerArgumentExpression("value") expr string? = nil) string {
            value = 5
            return expr ?? "<null>"
        }
        func InExpr(in value int32, @CallerArgumentExpression("value") expr string? = nil) string -> expr ?? "<null>"
        func OptExpr(value int32 = 5, @CallerArgumentExpression("value") expr string? = "def") string -> expr ?? "<null>"
        func SelfExpr(@CallerArgumentExpression("expr") expr string? = "def") string -> expr ?? "<null>"
        func MissingExpr(@CallerArgumentExpression("nope") expr string? = "def") string -> expr ?? "<null>"
        func ParamsExpr(@CallerArgumentExpression("xs") expr string? = "def", xs ...int32) string -> expr ?? "<null>"
        func PrecObj(
            @CallerLineNumber
            @CallerFilePath
            @CallerMemberName
            o object? = nil
        ) string -> o?.ToString() ?? "<null>"
        func PrecFile(
            @CallerFilePath
            @CallerMemberName
            s string? = "def"
        ) string -> s ?? "<null>"
        func PrecMember(
            x int32,
            @CallerMemberName
            @CallerArgumentExpression("x")
            s string? = "def"
        ) string -> s ?? "<null>"
        func LineLong(@CallerLineNumber l int64 = 0) string -> l.ToString()
        func LineDouble(@CallerLineNumber l float64 = 0) string -> l.ToString()
        func LineDecimal(@CallerLineNumber l decimal = 0m) string -> l.ToString()
        func LineNullable(@CallerLineNumber l int32? = nil) string -> l?.ToString() ?? "<null>"
        func LineObject(@CallerLineNumber l object? = nil) string -> l?.ToString() ?? "<null>"
        func MemberObject(@CallerMemberName m object? = nil) string -> m?.ToString() ?? "<null>"
        func GenericMember[T](@CallerMemberName m T = default(T)) string -> m?.ToString() ?? "<null>"
        func ParamsWithCaller(@CallerMemberName name string? = nil, xs ...int32) string -> name ?? "<null>"
    }
}

func (self int32) GsExt(@CallerArgumentExpression("self") expr string? = nil) string -> expr ?? "<null>"

class DerivedFromClrBase : BaseCtor {
    init() : base() { }
}

class Driver {
    shared {
        func Run() string {
            var a = 1
            let g1 = GsApi.Expr(value: /*c*/ 1 + 2 )
            let g2 = GsApi.Expr((1 + 2))
            let g3 = GsApi.RefExpr(ref a)
            let g4 = GsApi.OutExpr(out var b)
            let g5 = GsApi.InExpr(in a)
            let g6 = GsApi.InExpr(a + 1)
            let g7 = GsApi.OptExpr()
            let g8 = GsApi.SelfExpr()
            let g9 = GsApi.MissingExpr()
            let g10 = (1 + 2).GsExt()
            let g11 = GsApi.ParamsExpr()
            let g12 = GsApi.ParamsWithCaller()
            let g13 = GsApi.PrecMember(1 + 2)
            let g14 = GsApi.PrecFile().EndsWith("Shapes.gs").ToString()
            let g15 = GsApi.MemberObject()
            let g16 = GsApi.LineLong()
            let g17 = GsApi.LineDouble()
            let g18 = GsApi.LineDecimal()
            let g19 = GsApi.LineNullable()
            let g20 = GsApi.LineObject()
            let g21 = GsApi.GenericMember[string]()
            let g22 = GenericBox[int32]().Read(1)
            let g23 = CtorHolder().Name
            let g24 = IndexerHolder()[0]
            let gsDel GsCallerDel = (name string?) -> name ?? "<null>"
            let g25 = gsDel()
            let gsDelOpt GsCallerDel? = gsDel
            let g26 = gsDelOpt?() ?? "<null>"
            let g27 = GsApi.PrecObj()
            let c1 = Api.Expr(value: 1 + 2)
            let c2 = (1 + 2).Ext()
            let c3 = ObliviousApi.Member()
            let c4 = Api.RefExpr(ref a)
            let c5 = Api.OutExpr(out var c)
            let c6 = Api.InExpr(in a)
            let c7 = Api.PrecMember(1 + 2)
            let c8 = Api.PrecFile().EndsWith("Shapes.gs").ToString()
            let c9 = BaseCtor().Name
            let c10 = Api.LineLong()
            let c11 = Api.LineNullable()
            let clrDel CallerDelegate = (name string?) -> name ?? "<null>"
            let c12 = clrDel()
            let c13 = Api.PrecObj()
            let c14 = Api.ParamsWithCaller(xs: []int32{1, 2})
            let c15 = Api.OptInLine()
            let c16 = BaseCtor()[0]
            let c17 = DerivedFromClrBase().Name
            let _ = b + c
            return string.Join(
                "|",
                []string{
                    g1, g2, g3, g4, g5, g6, g7, g8, g9, g10,
                    g11, g12, g13, g14, g15, g16, g17, g18, g19, g20,
                    g21, g22, g23, g24, g25, g26, g27,
                    c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17
                }
            )
        }
    }
}
`

        private const CrossAssemblyLibrarySource string = `package CrossLib
import System.Runtime.CompilerServices

class CrossApi {
    shared {
        func Member(@CallerMemberName name string? = nil) string -> name ?? "<null>"
        func Expr(v int32, @CallerArgumentExpression("v") expr string? = nil) string -> expr ?? "<null>"
        func Loc(@CallerLineNumber line int32 = 0, @CallerFilePath file string? = nil) string -> "$line:" + (file ?? "<null>")
    }
}
`

        private const CrossAssemblyCSharpCallerSource string = `#nullable enable
using CrossLib;

public static class Issue6478CsCaller {
    private static string CsProp => CrossApi.Member();
    private static string CsCaller() => CrossApi.Member();

    public static string Run() {
        var r1 = CsCaller();
        var r2 = CsProp;
        var r3 = CrossApi.Expr(2 + 3);
        var loc = CrossApi.Loc();
        var r4 = (loc.StartsWith("12:")).ToString();
        var r5 = CsCaller();
        return $"{r1}|{r2}|{r3}|{r4}|{r5}";
    }
}
`

        private const CrossAssemblyGSharpCallerSource string = `package CrossCaller
import CrossLib

class Driver {
    shared {
        prop GsProp string {
            get { return CrossApi.Member() }
        }

        func GsCaller() string -> CrossApi.Member()

        func Run() string {
            let r1 = GsCaller()
            let r2 = GsProp
            let r3 = CrossApi.Expr(4 + 5)
            let r4 = CrossApi.Loc()
            let r5 = GsCaller()
            return "$r1|$r2|$r3|$r4|$r5"
        }
    }
}
`

        private const ImportedRound2Source string = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace ImportedRound2 {
    public class ExtBox {
        public string LastWrite = "<unset>";
    }

    public static class ExtBoxExtensions {
        extension(ExtBox b) {
            public string this[long index, [CallerArgumentExpression("b")] string? recv = null, [CallerArgumentExpression("index")] string? expr = null] {
                get => (recv ?? "<null>") + "|" + (expr ?? "<null>");
                set => b.LastWrite = (recv ?? "<null>") + "|" + (expr ?? "<null>");
            }
        }
    }

    public class ClrConvertedIndexer {
        public string this[long value, [CallerArgumentExpression("value")] string? expr = null] => expr ?? "<null>";
    }

    public static class ClrRound2Api {
        public static string SpanMember([CallerMemberName] ReadOnlySpan<char> name = default) => name.ToString();
        public static string SpanExpr(int x, [CallerArgumentExpression("x")] ReadOnlySpan<char> expr = default) => expr.ToString();
    }
}
`

        private const Round2GSharpSource string = `package Round2
import System
import System.Runtime.CompilerServices
import ImportedRound2

class UserConvertedIndexer {
    var LastWrite string = "<unset>"
    prop this[value int64, @CallerMemberName caller string? = nil, @CallerArgumentExpression("value") expr string? = nil] string {
        get { return expr ?? "<null>" }
        set { LastWrite = (caller ?? "<null>") + ":" + (expr ?? "<null>") }
    }
}

class GenericExplicitCtor[T] {
    var Seen string
    init(@CallerMemberName name T = default(T)) {
        Seen = name?.ToString() ?? "<null>"
    }
}

class GenericPrimaryCtor[T](@CallerMemberName name T = default(T)) {
    var Seen string = name?.ToString() ?? "<null>"
}

class Round2Api {
    shared {
        func LineUInt32(@CallerLineNumber line uint32 = 0) string -> line.ToString()
        func LineUInt64(@CallerLineNumber line uint64 = 0) string -> line.ToString()
        func LineNullableUInt32(@CallerLineNumber line uint32? = nil) string -> line?.ToString() ?? "<null>"
        func LineNullableUInt64(@CallerLineNumber line uint64? = nil) string -> line?.ToString() ?? "<null>"
        func SpanMember(@CallerMemberName name ReadOnlySpan[char] = default(ReadOnlySpan[char])) string -> name.ToString()
        func SpanExpr(x int32, @CallerArgumentExpression("x") expr ReadOnlySpan[char] = default(ReadOnlySpan[char])) string -> expr.ToString()
    }
}

class Driver {
    shared {
        func Run() string {
            let box = ExtBox()
            let r1 = box[1 + 2]
            box[3 + 4] = "w"
            let r2 = box.LastWrite
            let userIdx = UserConvertedIndexer()
            let r3 = userIdx[1 + 2]
            let clrIdx = ClrConvertedIndexer()
            let r4 = clrIdx[1 + 2]
            userIdx[0] = "v"
            let r5 = userIdx.LastWrite
            userIdx[1 + 2] = "v2"
            let r6 = userIdx.LastWrite
            let r7 = GenericExplicitCtor[string]().Seen
            let r8 = GenericPrimaryCtor[string]().Seen
            let r9 = Round2Api.LineUInt32()
            let r10 = Round2Api.LineUInt64()
            let r11 = Round2Api.LineNullableUInt32()
            let r12 = Round2Api.LineNullableUInt64()
            let r13 = Round2Api.SpanMember()
            let r14 = Round2Api.SpanExpr(1 + 2)
            let r15 = ClrRound2Api.SpanMember()
            let r16 = ClrRound2Api.SpanExpr(2 + 3)
            return "$r1|$r2|$r3|$r4|$r5|$r6|$r7|$r8|$r9|$r10|$r11|$r12|$r13|$r14|$r15|$r16"
        }
    }
}
`

        private const ImportedRound3Source string = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace ImportedRound3 {
    public class ChildBox {
        public int Value = 7;
        public string LastWrite = "<unset>";
    }

    public class Holder {
        public ChildBox Child = new ChildBox();
    }

    public static class ChildBoxExtensions {
        extension(ChildBox b) {
            public string this[int i, [CallerArgumentExpression("b")] string? recv = null, [CallerArgumentExpression("i")] string? idx = null] {
                get => (recv ?? "<null>") + "|" + (idx ?? "<null>");
                set => b.LastWrite = (recv ?? "<null>") + "|" + (idx ?? "<null>");
            }
        }
    }

    public static class ExtMethods {
        public static string ClrExt(this int self, [CallerArgumentExpression("self")] string? expr = null) => expr ?? "<null>";
        public static string ClrExtParams(this int self, [CallerArgumentExpression("self")] string? expr = null, params int[] xs) => expr ?? "<null>";
    }

    public struct CustomStringWrapper {
        public string Text;
        public CustomStringWrapper(string text) { Text = text; }
        public static implicit operator CustomStringWrapper(string s) => new CustomStringWrapper(s);
    }
}
`

        private const Round3GSharpSource string = `package Round3
import System
import System.Runtime.CompilerServices
import ImportedRound3

class IntBox {
    var Value int32 = 10
}

struct GsWrapper {
    var Text string?
    init(text string?) { Text = text }
}

func (self int32) GsExtR3(@CallerArgumentExpression("self") expr string? = nil) string -> expr ?? "<null>"

class Round3Api {
    shared {
        func NarrowByte(@CallerLineNumber line uint8 = 0) string -> line.ToString()
        func NarrowShort(@CallerLineNumber line int16 = 0) string -> line.ToString()
        func WideUInt32(@CallerLineNumber line uint32 = 0) string -> line.ToString()
        func WideUInt64(@CallerLineNumber line uint64 = 0) string -> line.ToString()
        func SpanName(@CallerMemberName name ReadOnlySpan[char] = default(ReadOnlySpan[char])) string -> name.ToString()
        func CustomDefault(@CallerMemberName w CustomStringWrapper = default(CustomStringWrapper)) string -> w.Text ?? "default"
    }
}

class Driver {
    shared {
        func Run() string {
            let value int32? = 42
            let box = IntBox()
            let gNull = value?.GsExtR3() ?? "<null>"
            let gField = box.Value.GsExtR3()
            let cNull = value?.ClrExt() ?? "<null>"
            let cField = box.Value.ClrExt()
            let cpNull = value?.ClrExtParams(xs: []int32{1, 2}) ?? "<null>"
            let cpField = box.Value.ClrExtParams(xs: []int32{1, 2})
            let h = Holder()
            let extRead = h.Child[1]
            h.Child[2] = "w"
            let extWrite = h.Child.LastWrite
            let customWrap = Round3Api.CustomDefault()
            let spanName = Round3Api.SpanName()
            let narrowB = Round3Api.NarrowByte()
            let narrowS = Round3Api.NarrowShort()
            let wideU32 = Round3Api.WideUInt32()
            let wideU64 = Round3Api.WideUInt64()
            let nh Holder? = h
            let condGs = nh?.Child.Value.GsExtR3() ?? "<null>"
            let condClr = nh?.Child.Value.ClrExt() ?? "<null>"
            let condIdx = nh?.Child[1] ?? "<null>"
            return "$gNull|$gField|$cNull|$cField|$cpNull|$cpField|$extRead|$extWrite|$customWrap|$spanName|$narrowB|$narrowS|$wideU32|$wideU64|$condGs|$condClr|$condIdx"
        }
    }
}
`

        private const Round5GSharpSource string = `package Round5
import System
import System.Runtime.CompilerServices
import ImportedRound3

protocol EmptyP { }

delegate RefCallerDel(ref x int32, @CallerMemberName name string? = nil) string;

class Driver {
    shared {
        func TakeP(@CallerMemberName p EmptyP? = nil) string -> if p == nil { "nil" } else { "non-nil" }

        func OrderAnnotatedFirst() string {
            var n = 1
            var annotated = (ref x int32, @CallerMemberName name string? = nil) -> name ?? "<null>"
            let plain = (ref x int32, name string? = nil) -> name ?? "<null>"
            let r1 = annotated(ref n)
            let r2 = plain(ref n)
            let same = (cast[object](annotated).GetType() == cast[object](plain).GetType()).ToString()
            annotated = plain
            let _ = annotated(ref n)
            return "$r1|$r2|$same"
        }

        func OrderUnannotatedFirst() string {
            var m int64 = 1
            var plain = (ref y int64, name string? = nil) -> name ?? "<null>"
            let annotated = (ref y int64, @CallerMemberName name string? = nil) -> name ?? "<null>"
            let r1 = plain(ref m)
            let r2 = annotated(ref m)
            let same = (cast[object](plain).GetType() == cast[object](annotated).GetType()).ToString()
            plain = annotated
            let _ = plain(ref m)
            return "$r1|$r2|$same"
        }

        func Run() string {
            let pRes = TakeP()
            let o1 = OrderAnnotatedFirst()
            let o2 = OrderUnannotatedFirst()
            let nonRef = (@CallerMemberName name string? = nil) -> name ?? "<null>"
            let rNonRef = nonRef()
            var v = 1
            let declared RefCallerDel = (ref x int32, name string?) -> name ?? "<null>"
            let rDeclared = declared(ref v)
            let nh Holder? = Holder()
            let trivia = nh?./*x*/Child[1] ?? "<null>"
            return "$pRes|$o1|$o2|$rNonRef|$rDeclared|$trivia"
        }
    }
}
`

        private const ImportedRound7Source string = `#nullable enable
using System.Runtime.CompilerServices;

namespace ImportedRound7 {
    public class ClrBaseWithDefaults {
        public string Seen { get; }
        public ClrBaseWithDefaults(
            [CallerMemberName] string? name = "DEF",
            [CallerLineNumber] int line = -1,
            [CallerFilePath] string? file = "NOFILE") {
            Seen = $"{name ?? "<null>"}:{line}:{file ?? "<null>"}";
        }
    }
}
`

        private const Round7GSharpSource string = `package Round7
import System
import System.Runtime.CompilerServices
import ImportedRound7

open class GsBaseWithDefaults {
    var Seen string
    init(
        @CallerMemberName name string? = "DEF",
        @CallerLineNumber line int32 = -1,
        @CallerFilePath file string? = "NOFILE"
    ) {
        Seen = (name ?? "<null>") + ":$line:" + (file ?? "<null>")
    }
}

class GsDerivedSynth : GsBaseWithDefaults { }

class GsDerivedImplicit : GsBaseWithDefaults {
    init() { }
}

class GsDerivedExplicit : GsBaseWithDefaults {
    init() : base() { }
}

class ClrDerivedSynth : ClrBaseWithDefaults { }

class ClrDerivedImplicit : ClrBaseWithDefaults {
    init() { }
}

class ClrDerivedExplicit : ClrBaseWithDefaults {
    init() : base() { }
}

class Driver {
    shared {
        func Run() string {
            let b1 = GsDerivedSynth().Seen
            let b2 = GsDerivedImplicit().Seen
            let b3 = GsDerivedExplicit().Seen
            let b4 = ClrDerivedSynth().Seen
            let b5 = ClrDerivedImplicit().Seen
            let b6 = ClrDerivedExplicit().Seen
            let prefix = "cap:"
            let localPlain = func(@CallerMemberName n string? = nil) string {
                return n ?? "<null>"
            }
            let localCap = func(@CallerMemberName n string? = nil) string {
                return prefix + (n ?? "<null>")
            }
            var rx = 1
            let localRef = func(ref x int32, @CallerMemberName n string? = nil) string {
                return prefix + (n ?? "<null>")
            }
            let grpA = func(@CallerMemberName n string? = nil) string {
                return n ?? "<null>"
            }
            let grpB = func(@CallerMemberName n string? = nil) string {
                let _ = grpA("x")
                return n ?? "<null>"
            }
            let parenCap = (localCap)()
            let parenRef = (localRef)(ref rx)
            let nullParenCap = (localCap)?() ?? "<nil>"
            let nullInvokeCap = localCap?.Invoke() ?? "<nil>"
            let nullParenRef = (localRef)?(ref rx) ?? "<nil>"
            let nullInvokeRef = localRef?.Invoke(ref rx) ?? "<nil>"
            let anonImpl = object : GsBaseWithDefaults { }
            let anonExpl = object : GsBaseWithDefaults() { }
            let clrAnonImpl = object : ClrBaseWithDefaults { }
            let clrAnonExpl = object : ClrBaseWithDefaults() { }
            return "$b1|$b2|$b3|$b4|$b5|$b6|" +
                localPlain() + "|" + localCap() + "|" + localRef(ref rx) + "|" + grpA() + "|" + grpB() + "|" +
                parenCap + "|" + parenRef + "|" +
                nullParenCap + "|" + nullInvokeCap + "|" + nullParenRef + "|" + nullInvokeRef + "|" +
                anonImpl.Seen + "|" + anonExpl.Seen + "|" + clrAnonImpl.Seen + "|" + clrAnonExpl.Seen
        }
    }
}
`

        private func WithDirectory(action(string) -> void) {
            let directory = Path.Combine(AppContext.BaseDirectory, "Issue6478", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            try {
                action(directory)
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }

        private func EmitGSharp(
            source string,
            outputPath string,
            assemblyName string,
            references[]string,
            fileName string = "",
            isLibrary bool = true
        ) {
            using let resolver = ReferenceResolver.WithReferences(references)
            let compilation = GsCompilation(resolver, GsSyntaxTree.Parse(SourceText.From(source, fileName))){
                IsLibrary = isLibrary
            }
            var result GSharp.Core.CodeAnalysis.Compilation.EmitResult
            {
                using let output = File.Create(outputPath)
                result = compilation.Emit(output, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
            }
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            IlVerifier.Verify(outputPath, additionalReferences: references)
        }

        private func EmitCSharp15(directory string, assemblyName string, source string) string {
            let srcPath = Path.Combine(directory, assemblyName + ".cs")
            let libPath = Path.Combine(directory, assemblyName + ".dll")
            let rspPath = Path.Combine(directory, assemblyName + ".rsp")
            File.WriteAllText(srcPath, source)
            let rsp = StringBuilder()
            rsp.AppendLine("/nologo")
            rsp.AppendLine("/target:library")
            rsp.AppendLine("/langversion:15")
            rsp.AppendLine("/nullable:enable")
            rsp.AppendLine("/deterministic")
            rsp.AppendLine("/out:\"" + libPath + "\"")
            for path in(
                (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string)?.Split(Path.PathSeparator) ??
                    Array.Empty[string]()
            ).Where(File.Exists) {
                rsp.AppendLine("/r:\"" + path + "\"")
            }
            rsp.AppendLine("\"" + srcPath + "\"")
            File.WriteAllText(rspPath, rsp.ToString())
            let listPsi = ProcessStartInfo("dotnet", "--list-sdks"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            let listResult = IlVerifier.RunProcess(listPsi, "dotnet --list-sdks", 300_000)
            Assert.Equal(0, listResult.ExitCode)
            var cscDll string? = nil
            for rawLine in listResult.Stdout.Split('\n') {
                let line = rawLine.Trim()
                let bracket = line.IndexOf('[')
                let close = line.LastIndexOf(']')
                if bracket <= 0 || close <= bracket {
                    continue
                }
                let version = line.Substring(0, bracket).Trim()
                let sdkRoot = line.Substring(bracket + 1, close - bracket - 1).Trim()
                let candidate = Path.Combine(sdkRoot, version, "Roslyn", "bincore", "csc.dll")
                if File.Exists(candidate) {
                    cscDll = candidate
                    if version.StartsWith("11.", StringComparison.Ordinal) {
                        break
                    }
                }
            }
            Assert.False(string.IsNullOrEmpty(cscDll), "Could not locate SDK csc.dll for C# 15 fixture")
            let psi = ProcessStartInfo("dotnet", "\"" + cscDll!!+ "\" @\"" + rspPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = directory
            }
            let compileResult = IlVerifier.RunProcess(psi, libPath, 300_000)
            Assert.True(
                compileResult.ExitCode == 0 && File.Exists(libPath),
                compileResult.Stdout + compileResult.Stderr
            )
            return libPath
        }

        private func EmitCSharp(source string, outputPath string, reference string?) string {
            var references = (
                (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string)?.Split(Path.PathSeparator) ??
                    Array.Empty[string]()
            )
                .Where(File.Exists).Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
            if reference != nil {
                references = references.Append(MetadataReference.CreateFromFile(reference))
            }
            let compilation = CSharpCompilation.Create(
                Path.GetFileNameWithoutExtension(outputPath),
                []Microsoft
                    .CodeAnalysis
                    .SyntaxTree{CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Preview))},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            using let output = File.Create(outputPath)
            let result = compilation.Emit(output)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return outputPath
        }

        private func Invoke(dependencies[]string, entry string, typeName string) string {
            let loadContext = AssemblyLoadContext("Issue6478", isCollectible: true)
            let culture = CultureInfo.CurrentCulture
            CultureInfo.CurrentCulture = CultureInfo.InvariantCulture
            try {
                for dependency in dependencies {
                    using let dependencyStream = MemoryStream(File.ReadAllBytes(dependency))
                    loadContext.LoadFromStream(dependencyStream)
                }
                using let entryStream = MemoryStream(File.ReadAllBytes(entry))
                let assembly = loadContext.LoadFromStream(entryStream)
                return cast[string](
                    assembly.GetType(typeName, throwOnError: true)!!.GetMethod("Run")!!.Invoke(nil, nil)!!
                )
            } finally {
                CultureInfo.CurrentCulture = culture
                loadContext.Unload()
            }
        }

        private func InvokeTopLevel(dependencies[]string, entry string) string {
            let loadContext = AssemblyLoadContext("Issue6478Tls", isCollectible: true)
            let previousOut = Console.Out
            let writer = StringWriter(CultureInfo.InvariantCulture)
            Console.SetOut(writer)
            try {
                for dependency in dependencies {
                    using let dependencyStream = MemoryStream(File.ReadAllBytes(dependency))
                    loadContext.LoadFromStream(dependencyStream)
                }
                using let entryStream = MemoryStream(File.ReadAllBytes(entry))
                let assembly = loadContext.LoadFromStream(entryStream)
                let entryPoint = assembly.EntryPoint!!
                let args[]object? = if entryPoint.GetParameters().Length == 1 {
                    []object? {Array.Empty[string]()}
                } else {
                    Array.Empty[object?]()
                }
                let _ = entryPoint.Invoke(nil, args)
                return writer.ToString()
            } finally {
                Console.SetOut(previousOut)
                loadContext.Unload()
            }
        }
    }
}
