package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System.Linq
import Xunit

open class Issue6866TrimIntrinsicUseSiteTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func OnlyDirectCallsUseTheIntrinsicRule(mode MetadataModelMode) {
        using let _ = MetadataModel.Override(mode)
        let compilation = Compilation(SyntaxTree.Parse(`import System
import System.Linq.Expressions
func Direct(n string) Type? -> Type.GetType(n)
func Group() Func[string, Type?] -> Type.GetType
func Delegate(n string) Func[Type?] -> () -> Type.GetType(n)
func Tree(n string) Expression[Func[Type?]] -> () -> Type.GetType(n)
`))
        compilation.EnableTrimAnalyzer = true
        let diagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        Assert.Equal(
            []int32{3, 5},
            diagnostics
                .Where((d Diagnostic) -> d.Id == "IL2026")
                .Select((d Diagnostic) -> d.Location.GetLineRange().StartLine)
                .OrderBy((line int32) -> line)
                .ToArray()
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, "net11.0")
    @InlineData(MetadataModelMode.Handles, "net11.0")
    @InlineData(MetadataModelMode.Handles, "")
    func AssemblyGetTypeMatchesTheTargetLinker(mode MetadataModelMode, target string) {
        using let _ = MetadataModel.Override(mode)
        using let references = if target.Length != 0 {
            ReferenceResolver.ForReferencePack(target)
        } else {
            default(ReferenceResolver?)
        }
        using let compilation = Compilation(references, SyntaxTree.Parse(`import System
import System.Reflection
func Known() Type? -> typeof(string).Assembly.GetType("System.Int32")
func Unknown(n string) Type? -> typeof(string).Assembly.GetType(n)
func IgnoreCase() Type? -> typeof(string).Assembly.GetType("SYSTEM.INT32", false, true)
func UnknownAssembly(a Assembly) Type? -> a.GetType("System.Int32")
func Open[T]() Type? -> typeof(T).Assembly.GetType("System.Int32")
func Group(a Assembly) Func[string, Type?] -> a.GetType
func Slice() Type? -> typeof([]string).Assembly.GetType("System.Int32")
func Optional() Type? -> typeof(int32?).Assembly.GetType("System.Int32")
func UserOptional() Type? -> typeof(Item?).Assembly.GetType("Item")
func Constant() Type? -> typeof(string).Assembly.GetType(Names.Int32)
struct Item { var Value int32 }
shared class Names { public const Int32 string = "System.Int32" }
`))
        compilation.EnableTrimAnalyzer = true
        let diagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        Assert.Equal(
            if target == "net11.0" {
                []int32{3, 4, 5, 6, 7, 8, 9, 10}
            } else {
                []int32{2, 3, 4, 5, 6, 7, 8, 9, 10, 11}
            },
            diagnostics
                .Where((d Diagnostic) -> d.Id == "IL2026")
                .Select((d Diagnostic) -> d.Location.GetLineRange().StartLine)
                .OrderBy((line int32) -> line)
                .ToArray()
        )
    }
}
