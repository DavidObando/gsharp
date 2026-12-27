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
}
