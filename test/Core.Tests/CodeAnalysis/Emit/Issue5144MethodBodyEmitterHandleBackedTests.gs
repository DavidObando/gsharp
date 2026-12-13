// <copyright file="Issue5144MethodBodyEmitterHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6d-ii (#5144): regression guard and handle-backed IL-emission tests covering all
/// 11 `MethodBodyEmitter*.gs` partials and `MethodBodyHandleQueries.gs`.
open class Issue5144MethodBodyEmitterHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` code reads across all 11 files + helper
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_All_MethodBodyEmitter_Files_And_Helper() {
        let offenders = List[string]()
        var scannedFiles = 0

        let emitDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis", "Emit")
        let files = Directory
            .GetFiles(emitDir, "MethodBodyEmitter*.gs", SearchOption.TopDirectoryOnly)
            .Concat([]string{Path.Combine(emitDir, "MethodBodyHandleQueries.gs")})
            .OrderBy((p string) -> p, StringComparer.Ordinal)
            .ToArray()

        for file in files {
            Assert.True(File.Exists(file), "Expected source file not found: $file")
            scannedFiles++
            ScanFileForClrType(file, offenders)
        }

        Assert.Equal(13, scannedFiles)
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6d-ii regression: found ${offenders.Count} `ClrType` code reference(s) in MethodBodyEmitter*:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Value-type, Nullable<V>, modifier/annotation unwrapping, assembly identity, and array shapes
    // -------------------------------------------------------------------------

    @Fact
    func Queries_Distinguish_HandleBacked_ValueTypes_Nullables_Modifiers_Annotations_And_Assemblies() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        let dateTimeDef = RequireType(coreLib, "System.DateTime")
        let dayOfWeekDef = RequireType(coreLib, "System.DayOfWeek")
        let stringDef = RequireType(coreLib, "System.String")
        let objectDef = RequireType(coreLib, "System.Object")
        let valueTypeBase = RequireType(coreLib, "System.ValueType")
        let enumBase = RequireType(coreLib, "System.Enum")
        let int32Def = RequireType(coreLib, "System.Int32")
        let isExternalInitDef = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")

        let kvpStrInt = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let annotatedKvp = NullabilityAnnotatedTypeSymbol(kvpStrInt, ImmutableArray.Create[uint8](2, 1))
        let nullableKvp = NullableTypeSymbol.Get(kvpStrInt)
        let modifiedDateTime = MetadataModifiedTypeSymbol(
            dateTimeDef,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInitDef, isRequired: true))
        )
        let modifiedString = MetadataModifiedTypeSymbol(
            stringDef,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInitDef, isRequired: false))
        )
        let nullableString = NullableTypeSymbol.Get(stringDef)

        Assert.Null(kvpStrInt.ClrType)
        Assert.Null(dateTimeDef.ClrType)
        Assert.Null(modifiedDateTime.ClrType)

        Assert.True(MethodBodyHandleQueries.IsValueType(kvpStrInt))
        Assert.True(MethodBodyHandleQueries.IsValueType(annotatedKvp))
        Assert.True(MethodBodyHandleQueries.IsValueType(nullableKvp))
        Assert.True(MethodBodyHandleQueries.IsValueType(dateTimeDef))
        Assert.True(MethodBodyHandleQueries.IsValueType(modifiedDateTime))
        Assert.True(MethodBodyHandleQueries.IsValueType(dayOfWeekDef))

        Assert.False(MethodBodyHandleQueries.IsValueType(stringDef))
        Assert.False(MethodBodyHandleQueries.IsValueType(modifiedString))
        Assert.False(MethodBodyHandleQueries.IsValueType(nullableString))
        Assert.False(MethodBodyHandleQueries.IsValueType(objectDef))
        Assert.False(MethodBodyHandleQueries.IsValueType(valueTypeBase))
        Assert.False(MethodBodyHandleQueries.IsValueType(enumBase))

        Assert.True(MethodBodyHandleQueries.IsValueTypeOrEnumBase(valueTypeBase))
        Assert.True(MethodBodyHandleQueries.IsValueTypeOrEnumBase(enumBase))
        Assert.False(MethodBodyHandleQueries.IsValueTypeOrEnumBase(dateTimeDef))
        Assert.True(MethodBodyHandleQueries.IsBoxingReferenceTarget(objectDef))
        Assert.True(MethodBodyHandleQueries.IsBoxingReferenceTarget(valueTypeBase))
        Assert.True(MethodBodyHandleQueries.IsBoxingReferenceTarget(enumBase))

        // Nullable<V> must never be equated with V.
        Assert.False(MethodBodyHandleQueries.AreSameRuntimeType(nullableKvp, kvpStrInt))
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(kvpStrInt, annotatedKvp))
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(dateTimeDef, modifiedDateTime))
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(stringDef, nullableString))

        // Enum underlying type without reflection.
        Assert.True(MethodBodyHandleQueries.TryGetEnumUnderlyingSpecialType(dayOfWeekDef, out var dayUnderlying))
        Assert.Equal(SpecialType.Int32, dayUnderlying)
        Assert.Equal(SpecialType.Int32, MethodBodyHandleQueries.TryGetBuiltInPrimitiveSpecialType(int32Def))
        Assert.Equal(SpecialType.None, MethodBodyHandleQueries.TryGetBuiltInPrimitiveSpecialType(dayOfWeekDef))

        // Assembly-aware identity: two assemblies defining N.Widget must remain distinct.
        let asmA = BuildSimpleClassImage("WidgetAsmA5144", "N5144", "Widget")
        let asmB = BuildSimpleClassImage("WidgetAsmB5144", "N5144", "Widget")
        let twoAsmSet = ReferenceImageSet(
            ImmutableArray.Create(ReferenceImage(asmA, nil, true), ReferenceImage(asmB, nil, true))
        )
        let widgetA = twoAsmSet.GetTypeSymbol(twoAsmSet.TryResolveNameInAssembly("WidgetAsmA5144", "N5144.Widget")!!)!!
        let widgetB = twoAsmSet.GetTypeSymbol(twoAsmSet.TryResolveNameInAssembly("WidgetAsmB5144", "N5144.Widget")!!)!!
        Assert.Null(widgetA.ClrType)
        Assert.Null(widgetB.ClrType)
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(widgetA, widgetA))
        Assert.False(MethodBodyHandleQueries.AreSameRuntimeType(widgetA, widgetB))

        // Vector (`[]`), non-vector rank-1 (`[*]`), and rectangular (`[,]`) array shapes remain distinct.
        let vecArr = MetadataArrayTypeSymbol(dateTimeDef, isVector: true, ownerImageSet: set)
        let nonVecArr = MetadataArrayTypeSymbol(dateTimeDef, isVector: false, ownerImageSet: set)
        let rectArr = RectangularArrayTypeSymbol.Get(dateTimeDef, 2)

        Assert.True(MethodBodyHandleQueries.IsSzArrayType(vecArr))
        Assert.False(MethodBodyHandleQueries.IsSzArrayType(nonVecArr))
        Assert.False(MethodBodyHandleQueries.IsSzArrayType(rectArr))

        Assert.False(MethodBodyEmitter.TryGetNonSzArrayShape(vecArr, out _, out _, out _))
        Assert.True(
            MethodBodyEmitter.TryGetNonSzArrayShape(nonVecArr, out var nonSzType, out var nonSzElem, out var nonSzRank)
        )
        Assert.Same(nonVecArr, nonSzType)
        Assert.Same(dateTimeDef, nonSzElem)
        Assert.Equal(1, nonSzRank)
        Assert.True(MethodBodyEmitter.TryGetNonSzArrayShape(rectArr, out _, out var rectElem, out var rectRank))
        Assert.Same(dateTimeDef, rectElem)
        Assert.Equal(2, rectRank)
    }

    // -------------------------------------------------------------------------
    // 3. Conversions: box, unbox.any, castclass, numeric, enum, Nullable<V> lift, char[] -> string
    // -------------------------------------------------------------------------

    @Fact
    func Conversions_Emit_Valid_IL_For_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let dayOfWeek = RequireType(coreLib, "System.DayOfWeek")
        let objectType = RequireType(coreLib, "System.Object")
        let stringType = RequireType(coreLib, "System.String")
        let int32Type = RequireType(coreLib, "System.Int32")
        let int64Type = RequireType(coreLib, "System.Int64")
        let charType = RequireType(coreLib, "System.Char")
        let comparableType = RequireType(coreLib, "System.IComparable")
        let stringBuilderType = RequireType(coreLib, "System.Text.StringBuilder")
        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        let kvpStrInt = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let annotatedKvp = NullabilityAnnotatedTypeSymbol(kvpStrInt, ImmutableArray.Create[uint8](2, 1))
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)
        let charVector = MetadataArrayTypeSymbol(charType, isVector: true, ownerImageSet: set)

        Assert.Null(dateTime.ClrType)
        Assert.Null(annotatedKvp.ClrType)
        Assert.Null(nullableDateTime.ClrType)

        let dtLocal = LocalVariableSymbol("dt", isReadOnly: false, dateTime)
        let kvpLocal = LocalVariableSymbol("kvp", isReadOnly: false, annotatedKvp)
        let objLocal = LocalVariableSymbol("obj", isReadOnly: false, objectType)
        let i32Local = LocalVariableSymbol("i", isReadOnly: false, int32Type)
        let i64Local = LocalVariableSymbol("l", isReadOnly: false, int64Type)
        let dayLocal = LocalVariableSymbol("d", isReadOnly: false, dayOfWeek)
        let charsLocal = LocalVariableSymbol("cs", isReadOnly: false, charVector)

        let locals = Dictionary[VariableSymbol, int32]()
        locals[dtLocal] = 0
        locals[kvpLocal] = 1
        locals[objLocal] = 2
        locals[i32Local] = 3
        locals[i64Local] = 4
        locals[dayLocal] = 5
        locals[charsLocal] = 6

        // 1. Box handle-backed struct and annotated KeyValuePair<string, int32> to handle-backed object & interface
        let boxStructIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundConversionExpression(nil, objectType, BoundVariableExpression(nil, dtLocal)),
                BoundConversionExpression(nil, comparableType, BoundVariableExpression(nil, kvpLocal))
            }
        )
        Assert.Contains(uint8(ILOpCode.Box), boxStructIl)

        // 2. Unbox from handle-backed object to handle-backed struct and Nullable<HandleBackedStruct>
        let unboxIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundConversionExpression(nil, dateTime, BoundVariableExpression(nil, objLocal)),
                BoundConversionExpression(nil, nullableDateTime, BoundVariableExpression(nil, objLocal))
            }
        )
        Assert.Contains(uint8(ILOpCode.Unbox_any), unboxIl)

        // 3. Castclass from handle-backed object to handle-backed class
        let castIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{BoundConversionExpression(nil, stringBuilderType, BoundVariableExpression(nil, objLocal))}
        )
        Assert.Contains(uint8(ILOpCode.Castclass), castIl)

        // 4. Numeric and checked numeric conversions on handle-backed primitives + enum underlying
        let numIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundConversionExpression(nil, int64Type, BoundVariableExpression(nil, i32Local)),
                BoundConversionExpression(nil, int32Type, BoundVariableExpression(nil, i64Local), isChecked: true),
                BoundConversionExpression(nil, int64Type, BoundVariableExpression(nil, dayLocal))
            }
        )
        Assert.Contains(uint8(ILOpCode.Conv_i8), numIl)
        Assert.Contains(uint8(ILOpCode.Conv_ovf_i4), numIl)

        // 5. Value-type Nullable<HandleBackedStruct> lift + char[] -> string ctor
        let liftAndStrIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundConversionExpression(nil, nullableDateTime, BoundVariableExpression(nil, dtLocal)),
                BoundConversionExpression(nil, stringType, BoundVariableExpression(nil, charsLocal))
            }
        )
        Assert.Contains(uint8(ILOpCode.Newobj), liftAndStrIl)
    }

    // -------------------------------------------------------------------------
    // 4. Expressions & Operators: typeof, sizeof, default, newarr/ldelem/stelem, len, !!, ??
    // -------------------------------------------------------------------------

    @Fact
    func Expressions_And_Operators_Emit_Valid_IL_For_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let objectType = RequireType(coreLib, "System.Object")
        let stringBuilder = RequireType(coreLib, "System.Text.StringBuilder")
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)
        let vecArr = MetadataArrayTypeSymbol(dateTime, isVector: true, ownerImageSet: set)
        let nonVecArr = MetadataArrayTypeSymbol(dateTime, isVector: false, ownerImageSet: set)

        let dtVar = LocalVariableSymbol("dt", isReadOnly: false, dateTime)
        let ndtVar = LocalVariableSymbol("ndt", isReadOnly: false, nullableDateTime)
        let vecVar = LocalVariableSymbol("vec", isReadOnly: false, vecArr)
        let nonVecVar = LocalVariableSymbol("nonVec", isReadOnly: false, nonVecArr)
        let sbArrVar = LocalVariableSymbol("sbs", isReadOnly: false, SliceTypeSymbol.Get(stringBuilder))
        let dtArrVar = LocalVariableSymbol("dts", isReadOnly: false, SliceTypeSymbol.Get(dateTime))

        let locals = Dictionary[VariableSymbol, int32]()
        locals[dtVar] = 0
        locals[ndtVar] = 1
        locals[vecVar] = 2
        locals[nonVecVar] = 3
        locals[sbArrVar] = 4
        locals[dtArrVar] = 5

        let defaultDt = BoundDefaultExpression(nil, dateTime)
        let defaultSb = BoundDefaultExpression(nil, stringBuilder)
        let defaultSlots = Dictionary[BoundDefaultExpression, int32]()
        defaultSlots[defaultDt] = 6

        // typeof, sizeof, default(struct), default(class), newarr
        let exprIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundTypeOfExpression(nil, dateTime, TypeSymbol.Object),
                BoundSizeOfExpression(nil, dateTime),
                defaultDt,
                defaultSb,
                BoundArrayCreationExpression(
                    nil,
                    SliceTypeSymbol.Get(dateTime),
                    BoundLiteralExpression(nil, 4, TypeSymbol.Int32)
                )
            },
            defaultSlots: defaultSlots
        )
        Assert.Contains(uint8(ILOpCode.Ldtoken), exprIl)
        Assert.Contains(uint8(ILOpCode.Ldnull), exprIl)
        Assert.Contains(uint8(ILOpCode.Newarr), exprIl)
        // Two-byte opcodes: sizeof (0xFE 0x1C) and initobj (0xFE 0x15)
        Assert.True(ContainsTwoByteOpCode(exprIl, ILOpCode.Sizeof), "Expected sizeof opcode for handle-backed struct.")
        Assert.True(
            ContainsTwoByteOpCode(exprIl, ILOpCode.Initobj),
            "Expected initobj opcode for default(handle-backed struct)."
        )

        // len(vec) emits ldlen; len(nonVec) emits callvirt Array::get_Length
        let lenVecIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{BoundLenExpression(nil, BoundVariableExpression(nil, vecVar))}
        )
        Assert.Contains(uint8(ILOpCode.Ldlen), lenVecIl)
        let lenNonVecIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{BoundLenExpression(nil, BoundVariableExpression(nil, nonVecVar))}
        )
        Assert.Contains(uint8(ILOpCode.Callvirt), lenNonVecIl)

        // ldelem: reference element emits ldelem.ref; struct element emits ldelem <token>
        let loadRefElemIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundIndexExpression(
                    nil,
                    BoundVariableExpression(nil, sbArrVar),
                    BoundLiteralExpression(nil, 0, TypeSymbol.Int32),
                    stringBuilder
                )
            }
        )
        Assert.Contains(uint8(ILOpCode.Ldelem_ref), loadRefElemIl)
        let loadStructElemIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundIndexExpression(
                    nil,
                    BoundVariableExpression(nil, dtArrVar),
                    BoundLiteralExpression(nil, 0, TypeSymbol.Int32),
                    dateTime
                )
            }
        )
        Assert.Contains(uint8(ILOpCode.Ldelem), loadStructElemIl)

        // Null-assert `!!` and null-coalesce `??` on Nullable<HandleBackedStruct>
        let unwrapOperand = BoundVariableExpression(nil, ndtVar)
        let unwrapOp = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableDateTime)!!
        let unwrapExpr = BoundUnaryExpression(nil, unwrapOp, unwrapOperand)
        let spillSlots = Dictionary[BoundExpression, int32]()
        spillSlots[unwrapOperand] = 7
        let unwrapIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{unwrapExpr},
            receiverSpillSlots: spillSlots
        )
        Assert.Contains(uint8(ILOpCode.Call), unwrapIl)

        let coalesceOp = BoundBinaryOperator.MakeNullCoalesce(nullableDateTime, objectType, objectType)
        let coalesceExpr = BoundBinaryExpression(
            nil,
            BoundVariableExpression(nil, ndtVar),
            coalesceOp,
            BoundDefaultExpression(nil, objectType)
        )
        let coalesceSlots = Dictionary[BoundBinaryExpression, int32]()
        coalesceSlots[coalesceExpr] = 8
        let coalesceIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{coalesceExpr},
            nullableCoalesceSlots: coalesceSlots
        )
        Assert.Contains(uint8(ILOpCode.Call), coalesceIl)
        Assert.Contains(uint8(ILOpCode.Box), coalesceIl)
    }

    // -------------------------------------------------------------------------
    // 5. Patterns, Tuples, Delegates/Closures, and Indirect Load/Store
    // -------------------------------------------------------------------------

    @Fact
    func Patterns_Tuples_Delegates_And_Indirect_Access_Emit_Valid_IL_For_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let stringBuilder = RequireType(coreLib, "System.Text.StringBuilder")
        let objectType = RequireType(coreLib, "System.Object")
        let int32Type = RequireType(coreLib, "System.Int32")
        let byteType = RequireType(coreLib, "System.Byte")
        let actionDef = RequireType(coreLib, "System.Action")
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)

        let objVar = LocalVariableSymbol("obj", isReadOnly: false, objectType)
        let dtVar = LocalVariableSymbol("dt", isReadOnly: false, dateTime)
        let sbVar = LocalVariableSymbol("sb", isReadOnly: false, stringBuilder)
        let actionVar = LocalVariableSymbol("act", isReadOnly: false, actionDef)
        let refIntVar = LocalVariableSymbol("ri", isReadOnly: false, ByRefTypeSymbol.Get(int32Type))
        let refByteVar = LocalVariableSymbol("rb", isReadOnly: false, ByRefTypeSymbol.Get(byteType))
        let refDtVar = LocalVariableSymbol("rdt", isReadOnly: false, ByRefTypeSymbol.Get(dateTime))
        let refSbVar = LocalVariableSymbol("rsb", isReadOnly: false, ByRefTypeSymbol.Get(stringBuilder))
        let tupleType = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, dateTime))
        let tupleVar = LocalVariableSymbol("tup", isReadOnly: false, tupleType)

        let locals = Dictionary[VariableSymbol, int32]()
        locals[objVar] = 0
        locals[dtVar] = 1
        locals[sbVar] = 2
        locals[actionVar] = 3
        locals[refIntVar] = 4
        locals[refByteVar] = 5
        locals[refDtVar] = 6
        locals[refSbVar] = 7
        locals[tupleVar] = 8

        // Patterns: `obj is DateTime`, `obj as DateTime?`
        let patternIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundIsExpression(nil, BoundVariableExpression(nil, objVar), dateTime),
                BoundAsExpression(nil, BoundVariableExpression(nil, objVar), nullableDateTime)
            }
        )
        Assert.Contains(uint8(ILOpCode.Isinst), patternIl)
        Assert.Contains(uint8(ILOpCode.Unbox_any), patternIl)

        // Nullable<HandleBackedStruct> type pattern target must throw loudly (same guard as legacy).
        let badPattern = BoundTypePattern(nil, objectType, nullableDateTime, dtVar)
        let badIs = BoundIsExpression(nil, BoundVariableExpression(nil, objVar), badPattern)
        locals[badIs.InputVariable] = 9
        let tpSlots = Dictionary[BoundTypePattern, int32]()
        tpSlots[badPattern] = 10
        Assert.Throws[InvalidOperationException](
            () -> EmitExpressionsToIl(resolver, locals, []BoundExpression{badIs}, typePatternScratchSlots: tpSlots)
        )

        // Tuple literal + tuple element access with handle-backed struct element
        let tupleIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundTupleLiteralExpression(
                    nil,
                    tupleType,
                    ImmutableArray.Create[BoundExpression](
                        BoundLiteralExpression(nil, 42, TypeSymbol.Int32),
                        BoundVariableExpression(nil, dtVar)
                    )
                ),
                BoundTupleElementAccessExpression(nil, BoundVariableExpression(nil, tupleVar), tupleType, 1)
            }
        )
        Assert.Contains(uint8(ILOpCode.Newobj), tupleIl)
        Assert.Contains(uint8(ILOpCode.Ldfld), tupleIl)

        // Handle-backed delegate (`System.Action`) -> structural `() -> void` adaptation
        let voidFnType = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void)
        let delegateAdaptIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{BoundConversionExpression(nil, voidFnType, BoundVariableExpression(nil, actionVar))}
        )
        Assert.True(
            ContainsTwoByteOpCode(delegateAdaptIl, ILOpCode.Ldvirtftn),
            "Expected ldvirtftn for handle-backed Action.Invoke."
        )
        Assert.Contains(uint8(ILOpCode.Newobj), delegateAdaptIl)

        // Indirect dereference (`ldind.i4`, `ldind.u1`, `ldobj`, `ldind.ref`) over handle-backed types
        let derefIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundDereferenceExpression(nil, BoundVariableExpression(nil, refIntVar)),
                BoundDereferenceExpression(nil, BoundVariableExpression(nil, refByteVar)),
                BoundDereferenceExpression(nil, BoundVariableExpression(nil, refDtVar)),
                BoundDereferenceExpression(nil, BoundVariableExpression(nil, refSbVar))
            }
        )
        Assert.Contains(uint8(ILOpCode.Ldind_i4), derefIl)
        Assert.Contains(uint8(ILOpCode.Ldind_u1), derefIl)
        Assert.Contains(uint8(ILOpCode.Ldobj), derefIl)
        Assert.Contains(uint8(ILOpCode.Ldind_ref), derefIl)
    }

    // -------------------------------------------------------------------------
    // 6. Runtime Async classification & duck-typed await on handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func RuntimeAsync_Classifies_HandleBacked_CoreBcl_And_Rejects_NonCorlib_Namesakes() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let caps = CreateDummyRuntimeAsyncCapabilities()

        let taskType = RequireType(coreLib, "System.Threading.Tasks.Task")
        let taskGenericDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let valueTaskType = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let valueTaskGenericDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let taskInt = set.GetConstructed(taskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let valueTaskStr = set.GetConstructed(valueTaskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        Assert.Null(taskType.ClrType)
        Assert.Null(taskInt.ClrType)

        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(taskType, caps, out var kTask))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.Task, kTask)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(taskInt, caps, out var kTaskInt))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericTask, kTaskInt)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(valueTaskType, caps, out var kVt))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.ValueTask, kVt)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(valueTaskStr, caps, out var kVtStr))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericValueTask, kVtStr)

        // Non-corlib namesake `System.Threading.Tasks.Task` MUST NOT classify as specialized core-BCL Task.
        let fakeTaskImage = BuildSimpleClassImage("FakeTasksLib5144", "System.Threading.Tasks", "Task")
        let fakeSet = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(fakeTaskImage, nil, true)))
        let fakeTask = fakeSet.GetTypeSymbol(
            fakeSet.TryResolveNameInAssembly("FakeTasksLib5144", "System.Threading.Tasks.Task")!!
        )!!
        Assert.Null(fakeTask.ClrType)
        Assert.False(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(fakeTask, caps, out _))

        // Duck-typed runtime-async await over handle-backed `System.Runtime.CompilerServices.YieldAwaitable` (ClrType == nil).
        let yieldAwaitable = RequireType(coreLib, "System.Runtime.CompilerServices.YieldAwaitable")
        Assert.Null(yieldAwaitable.ClrType)
        Assert.False(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(yieldAwaitable, caps, out _))

        let yieldVar = LocalVariableSymbol("ya", isReadOnly: false, yieldAwaitable)
        let locals = Dictionary[VariableSymbol, int32]()
        locals[yieldVar] = 0
        let awaitExpr = BoundAwaitExpression(nil, BoundVariableExpression(nil, yieldVar), TypeSymbol.Void)
        let awaitSlots = Dictionary[BoundAwaitExpression, (AwaitableSlot int32, AwaiterSlot int32)]()
        awaitSlots[awaitExpr] = (1, 2)
        let awaitIl = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{awaitExpr},
            isRuntimeAsync: true,
            runtimeAsyncAwaitSlots: awaitSlots,
            runtimeAsyncCapabilities: caps
        )
        Assert.Contains(uint8(ILOpCode.Call), awaitIl)
        Assert.True(
            ContainsTwoByteOpCode(awaitIl, ILOpCode.Initobj),
            "Expected initobj clearing handle-backed YieldAwaitable/YieldAwaiter slots."
        )
    }

    @Fact
    func HandleBacked_Map_ByRefDefault_And_CustomModified_Struct_Emit_Valid_IL() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let objectType = RequireType(coreLib, "System.Object")
        let isExternalInit = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")
        let modifiedDateTime = MetadataModifiedTypeSymbol(
            dateTime,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInit, isRequired: true))
        )
        let mapType = MapTypeSymbol.Get(TypeSymbol.String, dateTime)
        let mapVar = LocalVariableSymbol("m", isReadOnly: false, mapType)
        let modDtVar = LocalVariableSymbol("mdt", isReadOnly: false, modifiedDateTime)
        let locals = Dictionary[VariableSymbol, int32]()
        locals[mapVar] = 0
        locals[modDtVar] = 1

        let mapIdx = BoundIndexExpression(
            nil,
            BoundVariableExpression(nil, mapVar),
            BoundLiteralExpression(nil, "k", TypeSymbol.String),
            dateTime
        )
        let mapIndexSlots = Dictionary[BoundIndexExpression, int32]()
        mapIndexSlots[mapIdx] = 2
        let defaultDateTime = BoundDefaultExpression(nil, dateTime)
        let defaultSlots = Dictionary[BoundDefaultExpression, int32]()
        defaultSlots[defaultDateTime] = 3

        let il = EmitExpressionsToIl(
            resolver,
            locals,
            []BoundExpression{
                BoundMapLiteralExpression(
                    nil,
                    mapType,
                    ImmutableArray.Create(
                        BoundMapEntry(BoundLiteralExpression(nil, "k", TypeSymbol.String), defaultDateTime)
                    )
                ),
                mapIdx,
                BoundLenExpression(nil, BoundVariableExpression(nil, mapVar)),
                BoundDefaultExpression(nil, ByRefTypeSymbol.Get(dateTime)),
                BoundConversionExpression(nil, objectType, BoundVariableExpression(nil, modDtVar))
            },
            defaultSlots: defaultSlots,
            mapIndexSlots: mapIndexSlots
        )
        Assert.Contains(uint8(ILOpCode.Newobj), il)
        Assert.Contains(uint8(ILOpCode.Callvirt), il)
        Assert.True(ContainsTwoByteOpCode(il, ILOpCode.Initobj), "Expected initobj for default(DateTime).")
        Assert.Contains(uint8(ILOpCode.Call), il)
        Assert.Contains(uint8(ILOpCode.Box), il)
    }

    // -------------------------------------------------------------------------
    // 7. End-to-end `mlc` vs `compare` SHA-256 byte-identical PE output + 0 disagreements
    // -------------------------------------------------------------------------

    @Fact
    func Mlc_And_Compare_Modes_Produce_Sha256_Identical_PE_Across_MethodBodyEmitter_Features() {
        let source = string.Join(
            "\n",
            []string{
                "package main",
                "import System",
                "import System.Collections.Generic",
                "import System.Threading.Tasks",
                "struct Counter {",
                "    var Value int32",
                "}",
                "func main() int32 {",
                "    let c = Counter{Value: 10}",
                "    let boxed object = c",
                "    let unboxed = if boxed is Counter matched { matched.Value } else { 0 }",
                "    let opt int32? = unboxed",
                "    let coalesced = opt ?? 0",
                "    let widened = int64(coalesced)",
                "    let mapVal = map[string, int32]{\"k\": int32(widened)}",
                "    let tupleVal = (mapVal[\"k\"], mapVal.Count)",
                "    let fn (int32) -> int32 = (x int32) -> x + tupleVal.Item1 + tupleVal.Item2",
                "    let t = typeof(DateTime)",
                "    let arr = []int32{fn(1), int32(t.Name.Length)}",
                "    return arr[0] + arr[1]",
                "}"
            }
        )
        let mlcBytes = EmitProgramWithMode(source, MetadataModelMode.Mlc, out _)
        let compareBytes = EmitProgramWithMode(source, MetadataModelMode.Compare, out var disagreements)
        Assert.Equal(int64(0), disagreements)
        let mlcHash = Convert.ToHexString(SHA256.HashData(mlcBytes))
        let compareHash = Convert.ToHexString(SHA256.HashData(compareBytes))
        Assert.Equal(mlcHash, compareHash)
        Assert.Equal(mlcBytes, compareBytes)
    }

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.Default()
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type '$fullName'")
            return module.GetTypeSymbol(handle)
        }

        private func EmitProgramWithMode(source string, mode MetadataModelMode, out disagreements int64)[]uint8 {
            using let modeOverride = MetadataModel.Override(mode)
            using let measurements = CompilationMeasurements.Start("test")
            using let resolver = SampleReferences.CreateResolver()
            let tree = SyntaxTree.Parse(SourceText.From(source, "main.gs"))
            using let comp = Compilation(resolver, ownsReferences: false, tree){
                DebugInformation = DebugInformationOptions{Deterministic: true}
            }
            using let stream = MemoryStream()
            let result = comp.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "MethodBodyParity5144",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d) -> d.ToString())))
            disagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            return stream.ToArray()
        }

        private func EmitExpressionsToIl(
            resolver ReferenceResolver,
            locals Dictionary[VariableSymbol, int32],
            expressions[]BoundExpression,
            defaultSlots Dictionary[BoundDefaultExpression, int32]? = nil,
            receiverSpillSlots Dictionary[BoundExpression, int32]? = nil,
            nullableCoalesceSlots Dictionary[BoundBinaryExpression, int32]? = nil,
            typePatternScratchSlots Dictionary[BoundTypePattern, int32]? = nil,
            mapIndexSlots Dictionary[BoundIndexExpression, int32]? = nil,
            isRuntimeAsync bool = false,
            runtimeAsyncAwaitSlots Dictionary[BoundAwaitExpression, (AwaitableSlot int32, AwaiterSlot int32)]? = nil,
            runtimeAsyncCapabilities RuntimeAsyncCapabilities? = nil
        )[]uint8 {
            let pkg = PackageSymbol("test5144", declaration: nil)
            let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Empty,
                entryPoint: nil,
                statement: emptyBlock,
                structs: ImmutableArray[StructSymbol].Empty,
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            let outer = ReflectionMetadataEmitter(program, resolver, "HandleBodyTest5144", metadataOnly: false)
            if runtimeAsyncCapabilities != nil {
                outer.emitCtx.RuntimeAsyncCapabilities = runtimeAsyncCapabilities
            }
            let codeBuilder = BlobBuilder()
            let il = InstructionEncoder(codeBuilder, ControlFlowBuilder())
            let bodyEmitter = MethodBodyEmitter(
                outer,
                il,
                locals,
                Dictionary[ParameterSymbol, int32](),
                Dictionary[BoundLabel, LabelHandle](),
                Dictionary[BoundStructLiteralExpression, int32](),
                defaultSlots ?? Dictionary[BoundDefaultExpression, int32](),
                mapIndexSlots ?? Dictionary[BoundIndexExpression, int32](),
                Dictionary[BoundPatternSwitchStatement, int32](),
                typePatternScratchSlots ?? Dictionary[BoundTypePattern, int32](),
                Dictionary[BoundSwitchExpression, (Result int32, Discriminant int32)](),
                Dictionary[BoundNode, (VT int32, TA int32, Result int32, Spare int32)](),
                receiverSpillSlots ?? Dictionary[BoundExpression, int32](),
                Dictionary[BoundExpression, int32](),
                nullableCoalesceSpillSlots: nullableCoalesceSlots,
                isRuntimeAsync: isRuntimeAsync,
                runtimeAsyncAwaitSlots: runtimeAsyncAwaitSlots
            )
            let stmts = ImmutableArray.CreateBuilder[BoundStatement](expressions.Length)
            for expr in expressions {
                stmts.Add(BoundExpressionStatement(nil, expr))
            }
            bodyEmitter.EmitBlock(BoundBlockStatement(nil, stmts.ToImmutable()))
            return codeBuilder.ToArray()
        }

        private func ContainsTwoByteOpCode(il[]uint8, opCode ILOpCode) bool {
            let raw = uint16(opCode)
            let hi = uint8(raw >> 8)
            let lo = uint8(raw & 0xFF)
            for var i = 0; i + 1 < il.Length; i++ {
                if il[i] == hi && il[i + 1] == lo {
                    return true
                }
            }
            return false
        }

        private func CreateDummyRuntimeAsyncCapabilities() RuntimeAsyncCapabilities {
            let dummy = typeof(object).GetMethod("ToString", Type.EmptyTypes)!!
            return RuntimeAsyncCapabilities(
                typeof(object),
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                nil,
                nil
            )
        }

        private func BuildSimpleClassImage(assemblyName string, ns string, typeName string)[]uint8 {
            let mb = MetadataBuilder()
            let _ = mb.AddModule(
                0,
                mb.GetOrAddString(assemblyName + ".dll"),
                mb.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let _ = mb.AddAssembly(
                mb.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.None
            )
            let _ = mb.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                mb.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let runtimeRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString(ns),
                mb.GetOrAddString(typeName),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func ScanFileForClrType(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            var inBlockComment = false
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i], ref inBlockComment)
                if DotClrTypePattern.IsMatch(code) || PatternClrTypePattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string, ref inBlockComment bool) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if inBlockComment {
                    if i + 1 < line.Length && line[i] == '*' && line[i + 1] == '/' {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '*' {
                    inBlockComment = true
                    i += 2
                    continue
                }
                if line[i] == '"' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '"' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                if line[i] == '\'' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '\'' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                sb.Append(line[i])
                i++
            }
            return sb.ToString()
        }
    }
}
