// <copyright file="Issue6478CallerInfoEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.Globalization
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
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
                    .SyntaxTree{CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Latest))},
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
