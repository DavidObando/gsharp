// <copyright file="Issue6578UnmanagedCallersOnlyFnPtrBinderTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Runtime.InteropServices
import Xunit

/// Issue #6578: binder coverage for taking the address (`&Method`) of a static
/// method annotated with `@UnmanagedCallersOnly` (with or without `CallConvs`)
/// and passing it directly to unmanaged function-pointer parameters.
open class Issue6578UnmanagedCallersOnlyFnPtrBinderTests {
    @Theory
    @InlineData("CallConvCdecl", "Cdecl")
    @InlineData("CallConvStdcall", "Stdcall")
    @InlineData("CallConvThiscall", "Thiscall")
    @InlineData("CallConvFastcall", "Fastcall")
    func UnmanagedCallersOnly_SingleLegacyCallConv_MatchesUnmanagedParameter(callConvType string, clauseName string) {
        let source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(` + callConvType + `)})
unsafe func Callback(x int32) int32 {
    return x + 1
}

class Host {
    shared {
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(` + callConvType + `)})
        unsafe func SharedCallback(x int32) int32 {
            return x + 2
        }
    }
}

@DllImport("native")
func Register(cb unmanaged[` + clauseName + `] (int32) -> int32) void;

unsafe func Take(cb unmanaged[` + clauseName + `] (int32) -> int32) int32 {
    return cb(41)
}

unsafe func Run() {
    let a unmanaged[` + clauseName + `] (int32) -> int32 = &Callback
    let b unmanaged[` + clauseName + `] (int32) -> int32 = &Host.SharedCallback
    let _ = Take(&Callback)
    let _ = Take(&Host.SharedCallback)
    Register(&Callback)
    Register(&Host.SharedCallback)
    let _ = a
    let _ = b
}
`
        let diagnostics = GetErrors(source)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("@UnmanagedCallersOnly")
    @InlineData("@UnmanagedCallersOnly()")
    @InlineData("@UnmanagedCallersOnly(CallConvs = nil)")
    @InlineData("@UnmanagedCallersOnly(CallConvs = []Type{})")
    @InlineData("@UnmanagedCallersOnly(EntryPoint = \"cb\")")
    func UnmanagedCallersOnly_BareOrEmptyCallConvs_MatchesPlatformDefaultUnmanaged(annotation string) {
        let source = `
package P
import System
import System.Runtime.InteropServices

` + annotation + `
unsafe func Callback(x int32) int32 {
    return x + 1
}

@DllImport("native")
func Register(cb unmanaged (int32) -> int32) void;

unsafe func Take(cb unmanaged (int32) -> int32) int32 {
    return cb(41)
}

unsafe func Run() {
    let fp unmanaged (int32) -> int32 = &Callback
    let _ = Take(&Callback)
    Register(&Callback)
    let _ = fp
}
`
        let diagnostics = GetErrors(source)
        Assert.Empty(diagnostics)
    }

    @Fact
    func UnmanagedCallersOnly_ComposableCallConvs_AcceptsEitherOrder() {
        const source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl), typeof(CallConvSuppressGCTransition)})
unsafe func ForwardOrder(x int32) int32 {
    return x + 1
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvSuppressGCTransition), typeof(CallConvCdecl)})
unsafe func ReverseOrder(x int32) int32 {
    return x + 2
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvSuppressGCTransition)})
unsafe func SuppressOnly(x int32) int32 {
    return x + 3
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl), typeof(CallConvCdecl)})
unsafe func DuplicateLegacy(x int32) int32 {
    return x + 4
}

unsafe func TakeForward(cb unmanaged[Cdecl, SuppressGCTransition] (int32) -> int32) int32 {
    return cb(10)
}

unsafe func TakeReverse(cb unmanaged[SuppressGCTransition, Cdecl] (int32) -> int32) int32 {
    return cb(10)
}

unsafe func TakeSuppress(cb unmanaged[SuppressGCTransition] (int32) -> int32) int32 {
    return cb(10)
}

unsafe func TakeCdecl(cb unmanaged[Cdecl] (int32) -> int32) int32 {
    return cb(10)
}

unsafe func Run() {
    let _ = TakeForward(&ForwardOrder)
    let _ = TakeForward(&ReverseOrder)
    let _ = TakeReverse(&ForwardOrder)
    let _ = TakeReverse(&ReverseOrder)
    let _ = TakeSuppress(&SuppressOnly)
    let _ = TakeCdecl(&DuplicateLegacy)
}
`
        let diagnostics = GetErrors(source)
        Assert.Empty(diagnostics)
    }

    @Fact
    func UnmanagedCallersOnly_MismatchedCallingConvention_ReportsGS0154() {
        const source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Take(cb unmanaged[Stdcall] (int32) -> int32) void {
}

unsafe func Run() {
    Take(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("&Callback", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func UnmanagedCallersOnly_BarePassedToExplicitCdecl_ReportsGS0154() {
        const source = `
package P
import System
import System.Runtime.InteropServices

@UnmanagedCallersOnly
unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Take(cb unmanaged[Cdecl] (int32) -> int32) void {
}

unsafe func Run() {
    Take(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("&Callback", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Theory
    @InlineData("unmanaged[Cdecl] (int32) -> int32")
    @InlineData("unmanaged (int32) -> int32")
    func PlainStaticMethod_PassedToUnmanagedParameter_ReportsGS0154(targetType string) {
        let source = `
package P
import System

unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Take(cb ` + targetType + `) void {
}

unsafe func Run() {
    Take(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("&Callback", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Theory
    @InlineData("@UnmanagedCallersOnly")
    @InlineData("@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})")
    func UnmanagedCallersOnly_PassedToManagedFunctionPointer_ReportsGS0154(annotation string) {
        let source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

` + annotation + `
unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Take(cb *func(int32) int32) void {
}

unsafe func Run() {
    Take(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("&Callback", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func UnmanagedCallersOnly_InvalidCallConvType_ReportsGS0405() {
        const source = `
package P
import System
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(int32)})
unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Run() {
    let _ = nint(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0405", diagnostic.Id)
        Assert.Equal("&", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func UnmanagedCallersOnly_ConflictingCallConvs_ReportsGS0405() {
        const source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl), typeof(CallConvStdcall)})
unsafe func Callback(x int32) int32 {
    return x
}

unsafe func Run() {
    let _ = nint(&Callback)
}
`
        let diagnostic = Assert.Single(GetErrors(source))
        Assert.Equal("GS0405", diagnostic.Id)
        Assert.Equal("&", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func UnmanagedCallersOnly_NullCallConvEntry_ReportsGS0405() {
        const source = `
package P
import System
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type?{nil})
unsafe func Callback(x int32) int32 {
    return x + 1
}

unsafe func Run() {
    let _ = nint(&Callback)
}
`
        let errors = GetErrors(source)
        let diagnostic = Assert.Single(errors)
        Assert.Equal("GS0405", diagnostic.Id)
        Assert.Equal("&", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func UnmanagedCallersOnly_NintCastWorkaround_StillCompiles() {
        const source = `
package P
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly
unsafe func Bare(x int32) int32 {
    return x + 1
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
unsafe func Cdecl(x int32) int32 {
    return x + 2
}

unsafe func Run() {
    let p1 = nint(&Bare)
    let p2 = cast[unmanaged[Cdecl] (int32) -> int32](nint(&Bare))
    let p3 = nint(&Cdecl)
    let _ = (p1, p2, p3)
}
`
        let diagnostics = GetErrors(source)
        Assert.Empty(diagnostics)
    }

    shared {
        private func GetErrors(source string)[]Diagnostic {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(tree)
            using let peStream = MemoryStream()
            return compilation
                .Emit(peStream)
                .Diagnostics
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }
    }
}
