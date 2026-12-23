// <copyright file="Issue762MarshalAsBinderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Collections.Immutable
import System.Linq
import System.Runtime.InteropServices
import Xunit

/// Binder coverage for ADR-0096 / issue #762 — validation of
/// per-parameter `@MarshalAs(UnmanagedType.…)` overrides on
/// P/Invoke declarations. Confirms the accepted UnmanagedType values
/// flow into `ParameterSymbol.MarshalAsMetadata`, that the
/// type-compatibility table (§3) fires GS0358 on mismatches, that the
/// required-knob check fires GS0359 for ByValTStr and CustomMarshaler,
/// and that GS0360 rejects unsupported combinations.
open class Issue762MarshalAsBinderTests {
    @Fact
    func MarshalAs_NullableValue_IsNotUnwrapped() {
        let scope_ = BindSource(`import System.Runtime.InteropServices
struct Payload { @MarshalAs(UnmanagedType.I4) var Value int32? }
`)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0358")
    }

    @Fact
    func MarshalAs_LPWStr_OnStringParameter_IsAccepted() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("user32", EntryPoint: "MessageBoxW")
func MessageBoxW(
    hWnd nint,
    @MarshalAs(UnmanagedType.LPWStr) lpText string,
    @MarshalAs(UnmanagedType.LPWStr) lpCaption string,
    uType uint32) int32;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "MessageBoxW")
        Assert.Equal(UnmanagedType.LPWStr, fn.Parameters[1].MarshalAsMetadata!!.UnmanagedType)
        Assert.Equal(UnmanagedType.LPWStr, fn.Parameters[2].MarshalAsMetadata!!.UnmanagedType)
        Assert.Null(fn.Parameters[0].MarshalAsMetadata)
        Assert.Null(fn.Parameters[3].MarshalAsMetadata)
    }

    @Theory
    @InlineData("LPStr")
    @InlineData("LPWStr")
    @InlineData("LPUTF8Str")
    @InlineData("BStr")
    func MarshalAs_StringForms_OnString_Accept(form string) {
        let source = (`
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.` + "$form" + `) s string) void;
`)
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
    }

    @Fact
    func MarshalAs_I4_OnBool_Accept() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "set_flag")
func native_set_flag(@MarshalAs(UnmanagedType.I4) on bool) int32;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "native_set_flag")
        Assert.Equal(UnmanagedType.I4, fn.Parameters[0].MarshalAsMetadata!!.UnmanagedType)
    }

    @Fact
    func MarshalAs_LPArray_WithSizeParamIndex_OnSlice_Accept() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "sum_buf")
func native_sum_buf(
    @MarshalAs(UnmanagedType.LPArray, SizeParamIndex: 1) buf []int32,
    count int32) int64;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "native_sum_buf")
        let meta MarshalAsMetadata? = fn.Parameters[0].MarshalAsMetadata
        Assert.Equal(UnmanagedType.LPArray, meta!!.UnmanagedType)
        Assert.Equal(1, meta!!.SizeParamIndex)
    }

    @Fact
    func MarshalAs_ByValArray_WithSizeConst_OnSlice_Accept() {
        const source = `
package P
import System.Runtime.InteropServices

struct Payload { @MarshalAs(UnmanagedType.ByValArray, SizeConst: 16) var buf []uint8 }
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let field = scope_.Structs.Single((t StructSymbol) -> t.Name == "Payload").Fields.Single()
        let meta MarshalAsMetadata? = field.MarshalAsMetadata
        Assert.Equal(UnmanagedType.ByValArray, meta!!.UnmanagedType)
        Assert.Equal(16, meta!!.SizeConst)
    }

    @Fact
    func MarshalAs_ByValTStr_WithSizeConst_OnString_Accept() {
        const source = `
package P
import System.Runtime.InteropServices

struct Payload { @MarshalAs(UnmanagedType.ByValTStr, SizeConst: 8) var s string }
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let field = scope_.Structs.Single((t StructSymbol) -> t.Name == "Payload").Fields.Single()
        Assert.Equal(8, field.MarshalAsMetadata!!.SizeConst)
    }

    @Fact
    func MarshalAs_SafeArray_WithSafeArraySubType_Accept() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "take_sa")
func native_take_sa(@MarshalAs(UnmanagedType.SafeArray, SafeArraySubType: VarEnum.VT_I4) sa []int32) void;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "native_take_sa")
        Assert.Equal(VarEnum.VT_I4, fn.Parameters[0].MarshalAsMetadata!!.SafeArraySubType)
    }

    @Fact
    func MarshalAs_CustomMarshalerWithoutType_ReportsGS0359() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.CustomMarshaler) p int32) void;
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0359")
    }

    @Fact
    func MarshalAs_LPWStr_OnIntParameter_ReportsGS0358() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.LPWStr) p int32) void;
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0358")
    }

    /// Issue #6639: every string-only native type is rejected on a non-string
    /// parameter, return, and field, not only the forms the table listed first.
    @Theory
    @InlineData("LPTStr")
    @InlineData("AnsiBStr")
    @InlineData("TBStr")
    @InlineData("VBByRefStr")
    func MarshalAs_StringOnlyForm_OnNonString_ReportsGS0358(form string) {
        let source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.` + form + `) p int32) void;

@DllImport("libfoo", EntryPoint: "y")
@return:MarshalAs(UnmanagedType.` + form + `)
func native_y() int64;

@StructLayout(LayoutKind.Sequential)
struct Holder { @MarshalAs(UnmanagedType.` + form + `) var Value uint16 }
`
        let scope_ = BindSource(source)
        Assert.Equal(3, scope_.Diagnostics.Count((d Diagnostic) -> d.Id == "GS0358"))
    }

    @Fact
    func MarshalAs_Bool_OnInt32_ReportsGS0358() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.Bool) p int32) void;
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0358")
    }

    @Fact
    func MarshalAs_ByValTStr_WithoutSizeConst_ReportsGS0359() {
        const source = `
package P
import System.Runtime.InteropServices

struct Payload { @MarshalAs(UnmanagedType.ByValTStr) var s string }
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0359")
    }

    @Fact
    func MarshalAs_ByValArray_WithoutSizeConst_IsAccepted() {
        const source = `
package P
import System.Runtime.InteropServices

struct Payload { @MarshalAs(UnmanagedType.ByValArray) var buf []uint8 }
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0359")
        let field = scope_.Structs.Single((t StructSymbol) -> t.Name == "Payload").Fields.Single()
        Assert.NotNull(field.MarshalAsMetadata)
        Assert.Null(field.MarshalAsMetadata!!.SizeConst)
    }

    @Fact
    func MarshalAs_LPArray_WithoutSize_IsAccepted() {
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("libfoo", EntryPoint: "x")
func native_x(@MarshalAs(UnmanagedType.LPArray) buf []int32) void;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0359")
    }

    @Theory
    @InlineData("ByValArray, SizeConst: 3", "[]int32")
    @InlineData("ByValTStr, SizeConst: 3", "string")
    func MarshalAs_InlineTypesOnParameters_AreRejected(form string, type string) {
        let source = `
package P
import System.Runtime.InteropServices
@DllImport("unused")
func Native(@MarshalAs(UnmanagedType.` + form + `) value ` + type + `);
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0360")
    }

    @Theory
    @InlineData("LPArray, SizeConst: -1", "[]int32")
    @InlineData("LPArray, SizeConst: 536870912", "[]int32")
    @InlineData("LPArray, SizeParamIndex: -1", "[]int32")
    @InlineData("Interface, IidParameterIndex: -1", "object?")
    @InlineData("Interface, IidParameterIndex: 536870912", "object?")
    func MarshalAs_InvalidDescriptorOperand_IsRejected(form string, fieldType string) {
        let source = `
package P
import System.Runtime.InteropServices
struct Bad { @MarshalAs(UnmanagedType.` + form + `) var Value ` + fieldType + ` }
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0360")
    }

    @Fact
    func MarshalAs_OnLibraryImportString_ReportsGS0360() {
        const source = `
package P
import System.Runtime.InteropServices

@LibraryImport("libfoo", EntryPoint: "x", StringMarshalling: StringMarshalling.Utf16)
func native_x(@MarshalAs(UnmanagedType.LPWStr) s string) void;
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0360")
    }

    @Fact
    func MarshalAs_OnLibraryImportNonString_IsAccepted() {
        const source = `
package P
import System.Runtime.InteropServices

@LibraryImport("libfoo", EntryPoint: "sum")
func native_sum(
    @MarshalAs(UnmanagedType.LPArray, SizeParamIndex: 1) buf []int32,
    count int32) int64;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
    }

    @Fact
    func MarshalAs_OnNonPInvokeFunction_IsAccepted() {
        const source = `
package P
import System.Runtime.InteropServices

func managed(@MarshalAs(UnmanagedType.LPWStr) s string) void {
}
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0360")
    }

    @Fact
    func MarshalAs_OnNonPInvoke_AttachesMetadata() {
        const source = `
package P
import System.Runtime.InteropServices

func managed(@MarshalAs(UnmanagedType.LPWStr) s string) void {
}
`
        let scope_ = BindSource(source)
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "managed")
        Assert.Equal(UnmanagedType.LPWStr, fn.Parameters[0].MarshalAsMetadata!!.UnmanagedType)
    }

    @Fact
    func MarshalAs_OnDllImport_AttachesMetadata_NoSpuriousCustomAttribute() {
        // ADR-0096 §5: the @MarshalAs annotation is pseudo-custom — the
        // emitter must not also write a CustomAttribute row for it. The
        // binder records the metadata on the symbol; the emit-side
        // assertion (no CustomAttribute on the Param row) lives in the
        // emit tests.
        const source = `
package P
import System.Runtime.InteropServices

@DllImport("user32", EntryPoint: "MessageBoxW")
func MessageBoxW(
    hWnd nint,
    @MarshalAs(UnmanagedType.LPWStr) lpText string,
    @MarshalAs(UnmanagedType.LPWStr) lpCaption string,
    uType uint32) int32;
`
        let scope_ = BindSource(source)
        Assert.DoesNotContain(
            scope_.Diagnostics,
            (d Diagnostic) -> (d.Id is "GS0357" or "GS0358" or "GS0359" or "GS0360")
        )
        let fn = scope_.Functions.Single((f FunctionSymbol) -> f.Name == "MessageBoxW")
        Assert.NotNull(fn.Parameters[1].MarshalAsMetadata)
        Assert.NotNull(fn.Parameters[2].MarshalAsMetadata)
    }

    shared {
        private func BindSource(source string) BoundGlobalScope {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        }
    }
}
