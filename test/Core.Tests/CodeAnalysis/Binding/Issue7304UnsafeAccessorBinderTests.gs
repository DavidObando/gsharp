// <copyright file="Issue7304UnsafeAccessorBinderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Issue #7304: runtime-owned `@UnsafeAccessor` declarations are extern
/// methods, not P/Invoke stubs or abstract methods.
open class Issue7304UnsafeAccessorBinderTests {
    @Fact
    func TopLevelUnsafeAccessor_IsExtern() {
        const source = `
package P
import System.Runtime.CompilerServices

@UnsafeAccessor(UnsafeAccessorKind.Method, Name = "Hidden")
func Access(target object, value int32) int32;
`
        let globalScope = BindSource(source)
        let function = globalScope.Functions.Single((f FunctionSymbol) -> f.Name == "Access")
        Assert.True(function.IsUnsafeAccessor)
        Assert.True(function.IsExtern)
        Assert.False(function.IsPInvoke)
        Assert.DoesNotContain(GetDiagnostics(globalScope), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    @Fact
    func SharedUnsafeAccessor_IsExtern() {
        const source = `
package P
import System.Runtime.CompilerServices

class Accessors {
    shared {
        @UnsafeAccessor(UnsafeAccessorKind.Method, Name = "Hidden")
        func Access(target object, value int32) int32;
    }
}
`
        let globalScope = BindSource(source)
        let owner = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Accessors")
        let function = owner.StaticMethods.Single((f FunctionSymbol) -> f.Name == "Access")
        Assert.True(function.IsUnsafeAccessor)
        Assert.True(function.IsExtern)
        Assert.DoesNotContain(GetDiagnostics(globalScope), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    @Fact
    func UnsafeAccessorWithBody_ReportsInvalidShape() {
        const source = `
package P
import System.Runtime.CompilerServices

@UnsafeAccessor(UnsafeAccessorKind.Method)
func Access() void {}
`
        let diagnostics = GetEmitDiagnostics(source)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0326")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0325")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS9998")
    }

    @Fact
    func InstanceUnsafeAccessor_ReportsInvalidShapeWithoutAbstractDiagnostic() {
        const source = `
package P
import System.Runtime.CompilerServices

class C {
    @UnsafeAccessor(UnsafeAccessorKind.Method)
    func Access() void;
}
`
        let diagnostics = GetEmitDiagnostics(source)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0326")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0388")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS9998")
    }

    shared {
        private func BindSource(source string) BoundGlobalScope {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        }

        private func GetDiagnostics(globalScope BoundGlobalScope) IEnumerable[Diagnostic] ->
        globalScope.Diagnostics

        private func GetEmitDiagnostics(source string) IEnumerable[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(tree)
            using let peStream = MemoryStream()
            return compilation.Emit(peStream).Diagnostics
        }
    }
}
