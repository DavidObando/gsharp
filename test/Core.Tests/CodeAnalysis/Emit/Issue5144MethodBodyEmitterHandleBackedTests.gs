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
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Runtime.Loader
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import System.Threading.Tasks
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

        // Finding 5: MetadataFunctionPointerTypeSymbol is a value type (projected to IntPtr),
        // while arrays remain reference types.
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            0,
            TypeSymbol.Void,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        Assert.Null(mdFnPtr.ClrType)
        Assert.True(MethodBodyHandleQueries.IsValueType(mdFnPtr))
        Assert.False(MethodBodyHandleQueries.IsValueType(vecArr))
        Assert.False(MethodBodyHandleQueries.IsValueType(nonVecArr))
    }

    // -------------------------------------------------------------------------
    // 3. Cross-context foreign-CoreLib value type (Finding 6 / #3764 parity)
    // -------------------------------------------------------------------------

    @Fact
    func IsValueType_Preserves_CrossContext_ForeignCoreLib_ValueType_Safety() {
        let fakeCoreBytes = BuildFakeCoreLibImage("FakeCoreLib5144")
        let hostCoreLocation = typeof(object).Assembly.Location
        let inMemoryResolver = SingleExtraAssemblyResolver("FakeCoreLib5144", fakeCoreBytes, hostCoreLocation)
        using let mlc = MetadataLoadContext(inMemoryResolver, coreAssemblyName: "FakeCoreLib5144")
        let hostCoreAsm = mlc.LoadFromAssemblyPath(hostCoreLocation)
        let foreignDateTime = hostCoreAsm.GetType("System.DateTime", throwOnError: true)!!

        // Anti-vacuity: raw Type.IsValueType is FALSE because the asking context's core assembly
        // is FakeCoreLib5144, not System.Private.CoreLib — the exact #3764 failure mode.
        Assert.False(foreignDateTime.IsValueType)
        Assert.True(ClrTypeUtilities.IsValueTypeSafe(foreignDateTime))

        let foreignSym = TypeSymbol.FromClrTypeWithoutNullability(foreignDateTime, NullabilityFreeReason.TypeStructure)
        Assert.False(foreignSym.IsValueType)
        Assert.True(MethodBodyHandleQueries.IsValueType(foreignSym))
    }

    // -------------------------------------------------------------------------
    // 4. Nested enum inside constructed generic owner (Finding 7) & conversion precedence (Finding 8)
    // -------------------------------------------------------------------------

    @Fact
    func Constructed_Generic_Nested_Enum_Underlying_And_Conversion_Emit_Proper_Truncation() {
        let nestedEnumBytes = BuildGenericNestedEnumImage("NestedEnum5144")
        let corePath = typeof(object).Assembly.Location
        let runtimePath = Path.Combine(Path.GetDirectoryName(corePath)!!, "System.Runtime.dll")
        let set = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(File.ReadAllBytes(corePath), corePath, true),
                ReferenceImage(File.ReadAllBytes(runtimePath), runtimePath, true),
                ReferenceImage(nestedEnumBytes, nil, true)
            )
        )
        let outerDef = set.GetTypeSymbol(set.TryResolveNameInAssembly("NestedEnum5144", "N5144.Outer`1")!!)!!
        let colorDef = set.GetTypeSymbol(set.TryResolveNameInAssembly("NestedEnum5144", "N5144.Outer`1+Color")!!)!!
        let constructedColor = set.GetConstructed(colorDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.NotNull(outerDef)
        Assert.Null(constructedColor.ClrType)
        Assert.True(MethodBodyHandleQueries.IsValueType(constructedColor))

        let underlying = MethodBodyHandleQueries.GetEnumUnderlyingTypeSymbol(constructedColor)
        Assert.NotNull(underlying)
        Assert.True(MethodBodyHandleQueries.TryGetEnumUnderlyingSpecialType(constructedColor, out var special))
        Assert.Equal(SpecialType.Byte, special)

        using let resolver = HandleResolver()
        let p = ParameterSymbol("x", TypeSymbol.Int32)
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(
                    nil,
                    BoundConversionExpression(nil, constructedColor, BoundVariableExpression(nil, p))
                )
            )
        )
        let (instrs, _) = EmitSingleFunctionAndDecode(
            resolver,
            "ToNestedByteEnum",
            []ParameterSymbol{p},
            constructedColor,
            body
        )
        Assert.Contains(instrs, (ins DecodedInstruction) -> ins.OpCode == ILOpCode.Conv_u1)
    }

    @Fact
    func HandleBacked_Conversion_Operator_Prefers_Target_Implicit_Over_Source_Explicit() {
        let convBytes = BuildConversionPrecedenceImage("ConvPrec5144")
        let corePath = typeof(object).Assembly.Location
        let runtimePath = Path.Combine(Path.GetDirectoryName(corePath)!!, "System.Runtime.dll")
        let set = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(File.ReadAllBytes(corePath), corePath, true),
                ReferenceImage(File.ReadAllBytes(runtimePath), runtimePath, true),
                ReferenceImage(convBytes, nil, true)
            )
        )
        let srcType = set.GetTypeSymbol(set.TryResolveNameInAssembly("ConvPrec5144", "N5144.ConvSource5144")!!)!!
        let tgtType = set.GetTypeSymbol(set.TryResolveNameInAssembly("ConvPrec5144", "N5144.ConvTarget5144")!!)!!
        Assert.Null(srcType.ClrType)
        Assert.Null(tgtType.ClrType)

        // Source defines op_Explicit(Source) -> Target; Target defines op_Implicit(Source) -> Target.
        // Even with allowExplicit: true, op_Implicit on Target MUST win over op_Explicit on Source.
        Assert.True(
            MethodBodyHandleQueries.TryResolveHandleBackedConversionOperator(
                srcType,
                tgtType,
                allowExplicit: true,
                context: nil,
                out var resolvedMethod,
                out var resolvedOwner
            )
        )
        Assert.Equal("op_Implicit", resolvedMethod.Name)
        Assert.Same(tgtType, resolvedOwner)

        using let resolver = HandleResolver()
        let p = ParameterSymbol("s", srcType)
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundConversionExpression(nil, tgtType, BoundVariableExpression(nil, p)))
            )
        )
        let (instrs, reader) = EmitSingleFunctionAndDecode(
            resolver,
            "ConvertWithPrecedence",
            []ParameterSymbol{p},
            tgtType,
            body
        )
        let calls = instrs.Where((ins DecodedInstruction) -> ins.OpCode == ILOpCode.Call).ToArray()
        Assert.Single(calls)
        let callDesc = DescribeToken(reader, calls[0].Token)
        Assert.Contains("ConvTarget5144::op_Implicit", callDesc)
        Assert.DoesNotContain("op_Explicit", callDesc)
    }

    // -------------------------------------------------------------------------
    // 5. Conversions (real PE + decoded IL + tokens + live execution) — including Finding 3
    // -------------------------------------------------------------------------

    @Fact
    func Conversions_Emit_Verified_IL_And_Execute_For_HandleBacked_Symbols() {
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
        Assert.Null(charVector.ClrType)

        let pkg = PackageSymbol("ConvSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        // Box handle-backed DateTime -> object, and annotated KeyValuePair<string, int32> -> object
        let dtParam = ParameterSymbol("dt", dateTime)
        let boxDtFn = FunctionSymbol("BoxDateTime", ImmutableArray.Create(dtParam), objectType, $package: pkg)
        functions[boxDtFn] = ReturnBlock(
            BoundConversionExpression(nil, objectType, BoundVariableExpression(nil, dtParam))
        )

        let kvpParam = ParameterSymbol("kvp", annotatedKvp)
        let boxKvpFn = FunctionSymbol("BoxAnnotatedKvp", ImmutableArray.Create(kvpParam), objectType, $package: pkg)
        functions[boxKvpFn] = ReturnBlock(
            BoundConversionExpression(nil, objectType, BoundVariableExpression(nil, kvpParam))
        )

        let boxComparableFn = FunctionSymbol(
            "BoxDateTimeComparable",
            ImmutableArray.Create(dtParam),
            comparableType,
            $package: pkg
        )
        functions[boxComparableFn] = ReturnBlock(
            BoundConversionExpression(nil, comparableType, BoundVariableExpression(nil, dtParam))
        )

        // Unbox handle-backed object -> DateTime & Nullable<DateTime>
        let objParam = ParameterSymbol("obj", objectType)
        let unboxDtFn = FunctionSymbol("UnboxDateTime", ImmutableArray.Create(objParam), dateTime, $package: pkg)
        functions[unboxDtFn] = ReturnBlock(
            BoundConversionExpression(nil, dateTime, BoundVariableExpression(nil, objParam))
        )

        let unboxNullDtFn = FunctionSymbol(
            "UnboxNullableDateTime",
            ImmutableArray.Create(objParam),
            nullableDateTime,
            $package: pkg
        )
        functions[unboxNullDtFn] = ReturnBlock(
            BoundConversionExpression(nil, nullableDateTime, BoundVariableExpression(nil, objParam))
        )

        // Castclass object -> StringBuilder
        let castSbFn = FunctionSymbol(
            "CastStringBuilder",
            ImmutableArray.Create(objParam),
            stringBuilderType,
            $package: pkg
        )
        functions[castSbFn] = ReturnBlock(
            BoundConversionExpression(nil, stringBuilderType, BoundVariableExpression(nil, objParam))
        )

        // Numeric & checked numeric conversions + enum underlying
        let i32Param = ParameterSymbol("i", int32Type)
        let i64Param = ParameterSymbol("l", int64Type)
        let dayParam = ParameterSymbol("d", dayOfWeek)
        let widenFn = FunctionSymbol("WidenInt", ImmutableArray.Create(i32Param), int64Type, $package: pkg)
        functions[widenFn] = ReturnBlock(
            BoundConversionExpression(nil, int64Type, BoundVariableExpression(nil, i32Param))
        )

        let checkedNarrowFn = FunctionSymbol("CheckedNarrow", ImmutableArray.Create(i64Param), int32Type, $package: pkg)
        functions[checkedNarrowFn] = ReturnBlock(
            BoundConversionExpression(nil, int32Type, BoundVariableExpression(nil, i64Param), isChecked: true)
        )

        let enumWidenFn = FunctionSymbol("EnumToInt64", ImmutableArray.Create(dayParam), int64Type, $package: pkg)
        functions[enumWidenFn] = ReturnBlock(
            BoundConversionExpression(nil, int64Type, BoundVariableExpression(nil, dayParam))
        )

        // Lift DateTime -> Nullable<DateTime>
        let liftDtFn = FunctionSymbol("LiftDateTime", ImmutableArray.Create(dtParam), nullableDateTime, $package: pkg)
        functions[liftDtFn] = ReturnBlock(
            BoundConversionExpression(nil, nullableDateTime, BoundVariableExpression(nil, dtParam))
        )

        // Finding 3: handle-backed char[] -> BOTH handle-backed System.String AND built-in TypeSymbol.String!
        let charsParam = ParameterSymbol("cs", charVector)
        let charsToHandleStrFn = FunctionSymbol(
            "CharsToHandleString",
            ImmutableArray.Create(charsParam),
            stringType,
            $package: pkg
        )
        functions[charsToHandleStrFn] = ReturnBlock(
            BoundConversionExpression(nil, stringType, BoundVariableExpression(nil, charsParam))
        )

        let charsToBuiltInStrFn = FunctionSymbol(
            "CharsToBuiltInString",
            ImmutableArray.Create(charsParam),
            TypeSymbol.String,
            $package: pkg
        )
        functions[charsToBuiltInStrFn] = ReturnBlock(
            BoundConversionExpression(nil, TypeSymbol.String, BoundVariableExpression(nil, charsParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "ConvSuite5144")

        // Verify decoded IL opcodes AND resolved metadata tokens.
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let boxDtInstrs = DecodeMethodIl(pe, reader, "BoxDateTime")
        let boxDtOp = Assert.Single(boxDtInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Box))
        Assert.Contains("System.DateTime", DescribeToken(reader, boxDtOp.Token))

        let boxKvpInstrs = DecodeMethodIl(pe, reader, "BoxAnnotatedKvp")
        let boxKvpOp = Assert.Single(boxKvpInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Box))
        Assert.Contains("KeyValuePair`2", DescribeToken(reader, boxKvpOp.Token))

        let unboxDtInstrs = DecodeMethodIl(pe, reader, "UnboxDateTime")
        let unboxDtOp = Assert.Single(unboxDtInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Unbox_any))
        Assert.Contains("System.DateTime", DescribeToken(reader, unboxDtOp.Token))

        let unboxNullDtInstrs = DecodeMethodIl(pe, reader, "UnboxNullableDateTime")
        let unboxNullOp = Assert.Single(
            unboxNullDtInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Unbox_any)
        )
        Assert.Contains("Nullable`1", DescribeToken(reader, unboxNullOp.Token))

        let castSbInstrs = DecodeMethodIl(pe, reader, "CastStringBuilder")
        let castSbOp = Assert.Single(castSbInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Castclass))
        Assert.Contains("StringBuilder", DescribeToken(reader, castSbOp.Token))

        Assert.Contains(DecodeMethodIl(pe, reader, "WidenInt"), (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_i8)
        Assert.Contains(
            DecodeMethodIl(pe, reader, "CheckedNarrow"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_ovf_i4
        )
        Assert.Contains(
            DecodeMethodIl(pe, reader, "EnumToInt64"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_i8
        )

        let liftInstrs = DecodeMethodIl(pe, reader, "LiftDateTime")
        let liftCtor = Assert.Single(liftInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        Assert.Contains("Nullable`1", DescribeToken(reader, liftCtor.Token))
        Assert.Contains("::.ctor", DescribeToken(reader, liftCtor.Token))

        for name in[]string{"CharsToHandleString", "CharsToBuiltInString"} {
            let strInstrs = DecodeMethodIl(pe, reader, name)
            let strCtor = Assert.Single(strInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
            Assert.Contains("System.String::.ctor", DescribeToken(reader, strCtor.Token))
        }

        // Execute representative emitted methods on the live runtime!
        let sampleDate = DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc)
        let sampleKvp = KeyValuePair[string, int32]("k", 7)
        ExecuteInCollectibleAssembly(
            peBytes,
            "ConvSuite5144",
            (host Type) -> {
                Assert.Equal(object(sampleDate), host.GetMethod("BoxDateTime")!!.Invoke(nil, []object? {sampleDate}))
                Assert.Equal(object(sampleKvp), host.GetMethod("BoxAnnotatedKvp")!!.Invoke(nil, []object? {sampleKvp}))
                Assert.Equal(sampleDate, host.GetMethod("UnboxDateTime")!!.Invoke(nil, []object? {object(sampleDate)}))
                Assert.Equal(sampleDate, host.GetMethod("LiftDateTime")!!.Invoke(nil, []object? {sampleDate}))
                Assert.Equal(int64(3), host.GetMethod("EnumToInt64")!!.Invoke(nil, []object? {DayOfWeek.Wednesday}))
                Assert.Equal("ok", host.GetMethod("CharsToHandleString")!!.Invoke(nil, []object? {[]char{'o', 'k'}}))
                Assert.Equal("ok", host.GetMethod("CharsToBuiltInString")!!.Invoke(nil, []object? {[]char{'o', 'k'}}))
            }
        )
    }

    // -------------------------------------------------------------------------
    // 6. Expressions, Operators & MethodBodyPlanner default(DateTime) (Finding 4)
    // -------------------------------------------------------------------------

    @Fact
    func Expressions_Operators_And_Planner_DefaultDateTime_Emit_Verified_IL_And_Execute() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let objectType = RequireType(coreLib, "System.Object")
        let stringBuilder = RequireType(coreLib, "System.Text.StringBuilder")
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)
        let vecArr = MetadataArrayTypeSymbol(dateTime, isVector: true, ownerImageSet: set)
        let nonVecArr = MetadataArrayTypeSymbol(dateTime, isVector: false, ownerImageSet: set)

        let pkg = PackageSymbol("ExprSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        // Finding 4: MethodBodyPlanner MUST allocate a scratch local for default(handle-backed DateTime)
        // and emit initobj System.DateTime (NEVER ldnull)!
        let defaultDtFn = FunctionSymbol(
            "DefaultDateTime",
            ImmutableArray[ParameterSymbol].Empty,
            dateTime,
            $package: pkg
        )
        functions[defaultDtFn] = ReturnBlock(BoundDefaultExpression(nil, dateTime))

        let defaultSbFn = FunctionSymbol(
            "DefaultStringBuilder",
            ImmutableArray[ParameterSymbol].Empty,
            stringBuilder,
            $package: pkg
        )
        functions[defaultSbFn] = ReturnBlock(BoundDefaultExpression(nil, stringBuilder))

        let typeOfDtFn = FunctionSymbol(
            "TypeOfDateTime",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Object,
            $package: pkg
        )
        functions[typeOfDtFn] = ReturnBlock(BoundTypeOfExpression(nil, dateTime, TypeSymbol.Object))

        let sizeOfDtFn = FunctionSymbol(
            "SizeOfDateTime",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Int32,
            $package: pkg
        )
        functions[sizeOfDtFn] = ReturnBlock(BoundSizeOfExpression(nil, dateTime))

        let newArrFn = FunctionSymbol(
            "NewDateTimeArr",
            ImmutableArray[ParameterSymbol].Empty,
            SliceTypeSymbol.Get(dateTime),
            $package: pkg
        )
        functions[newArrFn] = ReturnBlock(
            BoundArrayCreationExpression(
                nil,
                SliceTypeSymbol.Get(dateTime),
                BoundLiteralExpression(nil, 4, TypeSymbol.Int32)
            )
        )

        let vecParam = ParameterSymbol("v", vecArr)
        let lenVecFn = FunctionSymbol("LenVec", ImmutableArray.Create(vecParam), TypeSymbol.Int32, $package: pkg)
        functions[lenVecFn] = ReturnBlock(BoundLenExpression(nil, BoundVariableExpression(nil, vecParam)))

        let nonVecParam = ParameterSymbol("nv", nonVecArr)
        let lenNonVecFn = FunctionSymbol(
            "LenNonVec",
            ImmutableArray.Create(nonVecParam),
            TypeSymbol.Int32,
            $package: pkg
        )
        functions[lenNonVecFn] = ReturnBlock(BoundLenExpression(nil, BoundVariableExpression(nil, nonVecParam)))

        let sbArrParam = ParameterSymbol("sbs", SliceTypeSymbol.Get(stringBuilder))
        let loadRefElemFn = FunctionSymbol(
            "LoadRefElem",
            ImmutableArray.Create(sbArrParam),
            stringBuilder,
            $package: pkg
        )
        functions[loadRefElemFn] = ReturnBlock(
            BoundIndexExpression(
                nil,
                BoundVariableExpression(nil, sbArrParam),
                BoundLiteralExpression(nil, 0, TypeSymbol.Int32),
                stringBuilder
            )
        )

        let dtArrParam = ParameterSymbol("dts", SliceTypeSymbol.Get(dateTime))
        let loadStructElemFn = FunctionSymbol(
            "LoadStructElem",
            ImmutableArray.Create(dtArrParam),
            dateTime,
            $package: pkg
        )
        functions[loadStructElemFn] = ReturnBlock(
            BoundIndexExpression(
                nil,
                BoundVariableExpression(nil, dtArrParam),
                BoundLiteralExpression(nil, 0, TypeSymbol.Int32),
                dateTime
            )
        )

        let ndtParam = ParameterSymbol("ndt", nullableDateTime)
        let unwrapOp = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableDateTime)!!
        let unwrapFn = FunctionSymbol(
            "UnwrapNullableDateTime",
            ImmutableArray.Create(ndtParam),
            dateTime,
            $package: pkg
        )
        functions[unwrapFn] = ReturnBlock(BoundUnaryExpression(nil, unwrapOp, BoundVariableExpression(nil, ndtParam)))

        let coalesceOp = BoundBinaryOperator.MakeNullCoalesce(nullableDateTime, objectType, objectType)
        let coalesceFn = FunctionSymbol(
            "CoalesceNullableDateTime",
            ImmutableArray.Create(ndtParam),
            objectType,
            $package: pkg
        )
        functions[coalesceFn] = ReturnBlock(
            BoundBinaryExpression(
                nil,
                BoundVariableExpression(nil, ndtParam),
                coalesceOp,
                BoundDefaultExpression(nil, objectType)
            )
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "ExprSuite5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let defDtInstrs = DecodeMethodIl(pe, reader, "DefaultDateTime")
        let initObjOp = Assert.Single(defDtInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Initobj))
        Assert.Contains("System.DateTime", DescribeToken(reader, initObjOp.Token))
        Assert.DoesNotContain(defDtInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldnull)

        Assert.Contains(
            DecodeMethodIl(pe, reader, "DefaultStringBuilder"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldnull
        )

        let typeOfInstrs = DecodeMethodIl(pe, reader, "TypeOfDateTime")
        let ldtokenOp = Assert.Single(typeOfInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Ldtoken))
        Assert.Contains("System.DateTime", DescribeToken(reader, ldtokenOp.Token))

        let sizeOfInstrs = DecodeMethodIl(pe, reader, "SizeOfDateTime")
        let sizeOfOp = Assert.Single(sizeOfInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Sizeof))
        Assert.Contains("System.DateTime", DescribeToken(reader, sizeOfOp.Token))

        let newArrInstrs = DecodeMethodIl(pe, reader, "NewDateTimeArr")
        let newArrOp = Assert.Single(newArrInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newarr))
        Assert.Contains("System.DateTime", DescribeToken(reader, newArrOp.Token))

        Assert.Contains(DecodeMethodIl(pe, reader, "LenVec"), (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldlen)
        let lenNonVecCall = Assert.Single(
            DecodeMethodIl(pe, reader, "LenNonVec").Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt)
        )
        Assert.Contains("Array::get_Length", DescribeToken(reader, lenNonVecCall.Token))

        Assert.Contains(
            DecodeMethodIl(pe, reader, "LoadRefElem"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldelem_ref
        )
        let ldelemOp = Assert.Single(
            DecodeMethodIl(pe, reader, "LoadStructElem").Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Ldelem)
        )
        Assert.Contains("System.DateTime", DescribeToken(reader, ldelemOp.Token))

        let unwrapInstrs = DecodeMethodIl(pe, reader, "UnwrapNullableDateTime")
        Assert.Contains(
            unwrapInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Call && DescribeToken(reader, i.Token).Contains("get_Value")
        )

        let coalesceInstrs = DecodeMethodIl(pe, reader, "CoalesceNullableDateTime")
        Assert.Contains(
            coalesceInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Box && DescribeToken(reader, i.Token).Contains(
                "System.DateTime"
            )
        )

        // Finding 4 negative guard: emitting default(DateTime) WITHOUT a planned slot must throw loudly (NEVER emit ldnull).
        let missingSlotDefault = BoundDefaultExpression(nil, dateTime)
        Assert.Throws[InvalidOperationException](
            () -> EmitRawExpressions(
                resolver,
                Dictionary[VariableSymbol, int32](),
                []BoundExpression{missingSlotDefault}
            )
        )

        // Execute representative emitted methods on the live runtime!
        let sampleDate = DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc)
        ExecuteInCollectibleAssembly(
            peBytes,
            "ExprSuite5144",
            (host Type) -> {
                Assert.Equal(default(DateTime), host.GetMethod("DefaultDateTime")!!.Invoke(nil, nil))
                Assert.Null(host.GetMethod("DefaultStringBuilder")!!.Invoke(nil, nil))
                Assert.Equal(typeof(DateTime), host.GetMethod("TypeOfDateTime")!!.Invoke(nil, nil))
                Assert.Equal(4, (cast[[]DateTime](host.GetMethod("NewDateTimeArr")!!.Invoke(nil, nil)!!)).Length)
                Assert.Equal(
                    2,
                    host.GetMethod("LenVec")!!.Invoke(nil, []object? {[]DateTime{default(DateTime), sampleDate}})
                )
                Assert.Equal(sampleDate, host.GetMethod("UnwrapNullableDateTime")!!.Invoke(nil, []object? {sampleDate}))
                Assert.Equal(
                    object(sampleDate),
                    host.GetMethod("CoalesceNullableDateTime")!!.Invoke(nil, []object? {sampleDate})
                )
                Assert.Null(host.GetMethod("CoalesceNullableDateTime")!!.Invoke(nil, []object? {nil}))
            }
        )
    }

    // -------------------------------------------------------------------------
    // 7. Delegates: Construction + Indirect Call (Finding 2) & Identity Reuse (Finding 9)
    // -------------------------------------------------------------------------

    @Fact
    func HandleBacked_Delegate_Construction_IndirectCall_And_IdentityReuse_Emit_Verified_IL_And_Execute() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let func1Def = RequireType(coreLib, "System.Func`1")
        let func2Def = RequireType(coreLib, "System.Func`2")
        let actionDef = RequireType(coreLib, "System.Action")
        let delegateDef = RequireType(coreLib, "System.Delegate")
        let threadStartDef = RequireType(coreLib, "System.Threading.ThreadStart")

        let funcDtToInt = set.GetConstructed(func2Def, ImmutableArray.Create[TypeSymbol](dateTime, TypeSymbol.Int32))
        let funcToDt = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](dateTime))
        let arrowDtToInt = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](dateTime), TypeSymbol.Int32)
        let arrowToDt = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, dateTime)
        let voidArrow = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void)

        Assert.Null(dateTime.ClrType)
        Assert.Null(funcDtToInt.ClrType)
        Assert.Null(funcToDt.ClrType)
        Assert.Null(actionDef.ClrType)

        let pkg = PackageSymbol("DelSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        // Finding 2a: Construct `(DateTime) -> int32` function literal AND invoke it via BoundIndirectCallExpression!
        let dtInput = ParameterSymbol("dt", dateTime)
        let lambdaParam = ParameterSymbol("x", dateTime)
        let lambdaSym = FunctionSymbol(
            "lambdaDtToInt",
            ImmutableArray.Create(lambdaParam),
            TypeSymbol.Int32,
            $package: pkg
        )
        let lambdaBody = ReturnBlock(BoundLiteralExpression(nil, 42, TypeSymbol.Int32))
        let lambdaExpr = BoundFunctionLiteralExpression(
            nil,
            lambdaSym,
            arrowDtToInt,
            lambdaBody,
            ImmutableArray[VariableSymbol].Empty
        )
        let fnLocal = LocalVariableSymbol("f", isReadOnly: true, arrowDtToInt)
        let createAndInvoke1 = FunctionSymbol(
            "CreateAndInvokeDtToInt",
            ImmutableArray.Create(dtInput),
            TypeSymbol.Int32,
            $package: pkg
        )
        functions[createAndInvoke1] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(nil, fnLocal, lambdaExpr),
                BoundReturnStatement(
                    nil,
                    BoundIndirectCallExpression(
                        nil,
                        BoundVariableExpression(nil, fnLocal),
                        arrowDtToInt,
                        ImmutableArray.Create[BoundExpression](BoundVariableExpression(nil, dtInput))
                    )
                )
            )
        )

        // Finding 2b: Construct `() -> DateTime` function literal AND invoke it via BoundIndirectCallExpression!
        let lambdaRetDtSym = FunctionSymbol(
            "lambdaRetDt",
            ImmutableArray[ParameterSymbol].Empty,
            dateTime,
            $package: pkg
        )
        let lambdaRetDtBody = ReturnBlock(BoundDefaultExpression(nil, dateTime))
        let lambdaRetDtExpr = BoundFunctionLiteralExpression(
            nil,
            lambdaRetDtSym,
            arrowToDt,
            lambdaRetDtBody,
            ImmutableArray[VariableSymbol].Empty
        )
        let fnRetDtLocal = LocalVariableSymbol("g", isReadOnly: true, arrowToDt)
        let createAndInvoke2 = FunctionSymbol(
            "CreateAndInvokeRetDt",
            ImmutableArray[ParameterSymbol].Empty,
            dateTime,
            $package: pkg
        )
        functions[createAndInvoke2] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(nil, fnRetDtLocal, lambdaRetDtExpr),
                BoundReturnStatement(
                    nil,
                    BoundIndirectCallExpression(
                        nil,
                        BoundVariableExpression(nil, fnRetDtLocal),
                        arrowToDt,
                        ImmutableArray[BoundExpression].Empty
                    )
                )
            )
        )

        // Finding 9a: Already-materialized `(DateTime) -> int32` -> handle-backed `Func<DateTime, int32>` (NO wrapper!)
        let arrowParam = ParameterSymbol("f", arrowDtToInt)
        let reuseToFuncFn = FunctionSymbol(
            "ReuseArrowToHandleFunc",
            ImmutableArray.Create(arrowParam),
            funcDtToInt,
            $package: pkg
        )
        functions[reuseToFuncFn] = ReturnBlock(
            BoundConversionExpression(nil, funcDtToInt, BoundVariableExpression(nil, arrowParam))
        )

        // Finding 9b: Already-materialized `(DateTime) -> int32` -> handle-backed `System.Delegate` (NO wrapper!)
        let reuseToBaseFn = FunctionSymbol(
            "ReuseArrowToHandleDelegate",
            ImmutableArray.Create(arrowParam),
            delegateDef,
            $package: pkg
        )
        functions[reuseToBaseFn] = ReturnBlock(
            BoundConversionExpression(nil, delegateDef, BoundVariableExpression(nil, arrowParam))
        )

        // Finding 9c: Already-materialized handle-backed `Func<DateTime, int32>` -> `(DateTime) -> int32` (NO wrapper!)
        let funcParam = ParameterSymbol("d", funcDtToInt)
        let reuseFromFuncFn = FunctionSymbol(
            "ReuseHandleFuncToArrow",
            ImmutableArray.Create(funcParam),
            arrowDtToInt,
            $package: pkg
        )
        functions[reuseFromFuncFn] = ReturnBlock(
            BoundConversionExpression(nil, arrowDtToInt, BoundVariableExpression(nil, funcParam))
        )

        // Finding 9d: Already-materialized handle-backed `System.Action` -> `() -> void` (NO wrapper!)
        let actionParam = ParameterSymbol("a", actionDef)
        let reuseActionFn = FunctionSymbol(
            "ReuseHandleActionToVoidArrow",
            ImmutableArray.Create(actionParam),
            voidArrow,
            $package: pkg
        )
        functions[reuseActionFn] = ReturnBlock(
            BoundConversionExpression(nil, voidArrow, BoundVariableExpression(nil, actionParam))
        )

        // Distinct named handle-backed delegate (`ThreadStart`) -> `() -> void` STILL adapts via ldvirtftn + newobj!
        let tsParam = ParameterSymbol("ts", threadStartDef)
        let adaptTsFn = FunctionSymbol(
            "AdaptThreadStartToVoidArrow",
            ImmutableArray.Create(tsParam),
            voidArrow,
            $package: pkg
        )
        functions[adaptTsFn] = ReturnBlock(
            BoundConversionExpression(nil, voidArrow, BoundVariableExpression(nil, tsParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "DelSuite5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        // Finding 2: Both construction (.ctor) AND indirect invocation (Invoke) MUST target Func<DateTime, int32> / Func<DateTime>,
        // NEVER erased Func<object, int32> / Func<object>!
        let invoke1Instrs = DecodeMethodIl(pe, reader, "CreateAndInvokeDtToInt")
        let ctor1 = Assert.Single(invoke1Instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        let call1 = Assert.Single(invoke1Instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt))
        let ctor1Desc = DescribeToken(reader, ctor1.Token)
        let call1Desc = DescribeToken(reader, call1.Token)
        Assert.Contains("Func`2<System.DateTime, int32>::.ctor", ctor1Desc)
        Assert.Contains("Func`2<System.DateTime, int32>::Invoke", call1Desc)

        let invoke2Instrs = DecodeMethodIl(pe, reader, "CreateAndInvokeRetDt")
        let ctor2 = Assert.Single(invoke2Instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        let call2 = Assert.Single(invoke2Instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt))
        Assert.Contains("Func`1<System.DateTime>::.ctor", DescribeToken(reader, ctor2.Token))
        Assert.Contains("Func`1<System.DateTime>::Invoke", DescribeToken(reader, call2.Token))

        // Finding 9: Identity-preserving conversions MUST emit ZERO newobj / ldvirtftn instructions!
        for reuseName in[]string{
            "ReuseArrowToHandleFunc",
            "ReuseArrowToHandleDelegate",
            "ReuseHandleFuncToArrow",
            "ReuseHandleActionToVoidArrow"
        } {
            let reuseInstrs = DecodeMethodIl(pe, reader, reuseName)
            Assert.DoesNotContain(reuseInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj)
            Assert.DoesNotContain(reuseInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldvirtftn)
        }

        // Non-natural named delegate ThreadStart -> () -> void DOES adapt via ldvirtftn + newobj.
        let adaptInstrs = DecodeMethodIl(pe, reader, "AdaptThreadStartToVoidArrow")
        let ldvirt = Assert.Single(adaptInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Ldvirtftn))
        let adaptCtor = Assert.Single(adaptInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        Assert.Contains("ThreadStart::Invoke", DescribeToken(reader, ldvirt.Token))
        Assert.Contains("Action::.ctor", DescribeToken(reader, adaptCtor.Token))

        // Execute on the live runtime!
        let sampleDate = DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc)
        let originalFunc Func[DateTime, int32] = (d DateTime) -> d.Year
        let originalAction Action = () -> { }
        ExecuteInCollectibleAssembly(
            peBytes,
            "DelSuite5144",
            (host Type) -> {
                Assert.Equal(42, host.GetMethod("CreateAndInvokeDtToInt")!!.Invoke(nil, []object? {sampleDate}))
                Assert.Equal(default(DateTime), host.GetMethod("CreateAndInvokeRetDt")!!.Invoke(nil, nil))
                let reusedToFunc = host.GetMethod("ReuseArrowToHandleFunc")!!.Invoke(nil, []object? {originalFunc})
                Assert.Same(originalFunc, reusedToFunc)
                let reusedToBase = host.GetMethod("ReuseArrowToHandleDelegate")!!.Invoke(nil, []object? {originalFunc})
                Assert.Same(originalFunc, reusedToBase)
                let reusedFromFunc = host.GetMethod("ReuseHandleFuncToArrow")!!.Invoke(nil, []object? {originalFunc})
                Assert.Same(originalFunc, reusedFromFunc)
                let reusedAction = host.GetMethod("ReuseHandleActionToVoidArrow")!!.Invoke(
                    nil,
                    []object? {originalAction}
                )
                Assert.Same(originalAction, reusedAction)
            }
        )
    }

    // -------------------------------------------------------------------------
    // 8. Patterns (including Finding 5: MetadataFunctionPointerTypeSymbol), Tuples, Indirect Access, Map, Custom Modifiers
    // -------------------------------------------------------------------------

    @Fact
    func Patterns_FnPtrBoxing_Tuples_IndirectAccess_Map_And_Modifiers_Emit_Verified_IL() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let stringBuilder = RequireType(coreLib, "System.Text.StringBuilder")
        let objectType = RequireType(coreLib, "System.Object")
        let int32Type = RequireType(coreLib, "System.Int32")
        let byteType = RequireType(coreLib, "System.Byte")
        let isExternalInit = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)
        let modifiedDateTime = MetadataModifiedTypeSymbol(
            dateTime,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInit, isRequired: true))
        )
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            0,
            TypeSymbol.Void,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let tupleType = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, dateTime))
        let mapType = MapTypeSymbol.Get(TypeSymbol.String, dateTime)

        let pkg = PackageSymbol("MiscSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let objParam = ParameterSymbol("obj", objectType)
        let isDtFn = FunctionSymbol("IsDateTime", ImmutableArray.Create(objParam), TypeSymbol.Bool, $package: pkg)
        functions[isDtFn] = ReturnBlock(BoundIsExpression(nil, BoundVariableExpression(nil, objParam), dateTime))

        let asNullDtFn = FunctionSymbol(
            "AsNullableDateTime",
            ImmutableArray.Create(objParam),
            nullableDateTime,
            $package: pkg
        )
        functions[asNullDtFn] = ReturnBlock(
            BoundAsExpression(nil, BoundVariableExpression(nil, objParam), nullableDateTime)
        )

        // Finding 5: MetadataFunctionPointerTypeSymbol MUST box as IntPtr before isinst!
        let fnPtrParam = ParameterSymbol("fp", mdFnPtr)
        let fnPtrIsFn = FunctionSymbol(
            "FnPtrIsStringBuilder",
            ImmutableArray.Create(fnPtrParam),
            TypeSymbol.Bool,
            $package: pkg
        )
        functions[fnPtrIsFn] = ReturnBlock(
            BoundIsExpression(nil, BoundVariableExpression(nil, fnPtrParam), stringBuilder)
        )

        let fnPtrAsFn = FunctionSymbol(
            "FnPtrAsStringBuilder",
            ImmutableArray.Create(fnPtrParam),
            stringBuilder,
            $package: pkg
        )
        functions[fnPtrAsFn] = ReturnBlock(
            BoundAsExpression(nil, BoundVariableExpression(nil, fnPtrParam), stringBuilder)
        )

        // Tuple creation & element access
        let dtParam = ParameterSymbol("dt", dateTime)
        let makeTupleFn = FunctionSymbol("MakeTuple", ImmutableArray.Create(dtParam), tupleType, $package: pkg)
        functions[makeTupleFn] = ReturnBlock(
            BoundTupleLiteralExpression(
                nil,
                tupleType,
                ImmutableArray.Create[BoundExpression](
                    BoundLiteralExpression(nil, 42, TypeSymbol.Int32),
                    BoundVariableExpression(nil, dtParam)
                )
            )
        )

        let tupParam = ParameterSymbol("tup", tupleType)
        let readTupleFn = FunctionSymbol("ReadTupleItem2", ImmutableArray.Create(tupParam), dateTime, $package: pkg)
        functions[readTupleFn] = ReturnBlock(
            BoundTupleElementAccessExpression(nil, BoundVariableExpression(nil, tupParam), tupleType, 1)
        )

        // Indirect dereference (`ldind.i4`, `ldind.u1`, `ldobj`, `ldind.ref`) + `Unsafe.NullRef<T>` default(ref T)
        let derefIntFn = FunctionSymbol("DerefInt", ImmutableArray[ParameterSymbol].Empty, int32Type, $package: pkg)
        functions[derefIntFn] = ReturnBlock(
            BoundDereferenceExpression(nil, BoundDefaultExpression(nil, ByRefTypeSymbol.Get(int32Type)))
        )
        let derefByteFn = FunctionSymbol("DerefByte", ImmutableArray[ParameterSymbol].Empty, byteType, $package: pkg)
        functions[derefByteFn] = ReturnBlock(
            BoundDereferenceExpression(nil, BoundDefaultExpression(nil, ByRefTypeSymbol.Get(byteType)))
        )
        let derefDtFn = FunctionSymbol("DerefDateTime", ImmutableArray[ParameterSymbol].Empty, dateTime, $package: pkg)
        functions[derefDtFn] = ReturnBlock(
            BoundDereferenceExpression(nil, BoundDefaultExpression(nil, ByRefTypeSymbol.Get(dateTime)))
        )
        let derefSbFn = FunctionSymbol("DerefSb", ImmutableArray[ParameterSymbol].Empty, stringBuilder, $package: pkg)
        functions[derefSbFn] = ReturnBlock(
            BoundDereferenceExpression(nil, BoundDefaultExpression(nil, ByRefTypeSymbol.Get(stringBuilder)))
        )

        // Map literal + index + len + byref default + custom-modified struct box
        let mapLitFn = FunctionSymbol("MakeMap", ImmutableArray[ParameterSymbol].Empty, mapType, $package: pkg)
        functions[mapLitFn] = ReturnBlock(
            BoundMapLiteralExpression(
                nil,
                mapType,
                ImmutableArray.Create(
                    BoundMapEntry(
                        BoundLiteralExpression(nil, "k", TypeSymbol.String),
                        BoundDefaultExpression(nil, dateTime)
                    )
                )
            )
        )

        let mapParam = ParameterSymbol("m", mapType)
        let mapReadFn = FunctionSymbol("ReadMap", ImmutableArray.Create(mapParam), dateTime, $package: pkg)
        functions[mapReadFn] = ReturnBlock(
            BoundIndexExpression(
                nil,
                BoundVariableExpression(nil, mapParam),
                BoundLiteralExpression(nil, "k", TypeSymbol.String),
                dateTime
            )
        )

        let mapLenFn = FunctionSymbol("LenMap", ImmutableArray.Create(mapParam), TypeSymbol.Int32, $package: pkg)
        functions[mapLenFn] = ReturnBlock(BoundLenExpression(nil, BoundVariableExpression(nil, mapParam)))

        let modDtParam = ParameterSymbol("mdt", modifiedDateTime)
        let boxModDtFn = FunctionSymbol(
            "BoxModifiedDateTime",
            ImmutableArray.Create(modDtParam),
            objectType,
            $package: pkg
        )
        functions[boxModDtFn] = ReturnBlock(
            BoundConversionExpression(nil, objectType, BoundVariableExpression(nil, modDtParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "MiscSuite5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let isDtInstrs = DecodeMethodIl(pe, reader, "IsDateTime")
        let isDtOp = Assert.Single(isDtInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Isinst))
        Assert.Contains("System.DateTime", DescribeToken(reader, isDtOp.Token))

        let asNullInstrs = DecodeMethodIl(pe, reader, "AsNullableDateTime")
        Assert.Contains(asNullInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Isinst)
        let asUnbox = Assert.Single(asNullInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Unbox_any))
        Assert.Contains("Nullable`1", DescribeToken(reader, asUnbox.Token))

        // Finding 5: BOTH `is` and `as` on MetadataFunctionPointerTypeSymbol emit `box IntPtr` BEFORE `isinst`!
        for fnPtrMethod in[]string{"FnPtrIsStringBuilder", "FnPtrAsStringBuilder"} {
            let fpInstrs = DecodeMethodIl(pe, reader, fnPtrMethod)
            let boxIdx = Array.FindIndex(fpInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Box)
            let isinstIdx = Array.FindIndex(fpInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Isinst)
            Assert.True(boxIdx >= 0, "Expected box before isinst for MetadataFunctionPointerTypeSymbol in $fnPtrMethod")
            Assert.True(isinstIdx > boxIdx, "Expected isinst after box in $fnPtrMethod")
            Assert.Contains("IntPtr", DescribeToken(reader, fpInstrs[boxIdx].Token))
        }

        let makeTupInstrs = DecodeMethodIl(pe, reader, "MakeTuple")
        let tupCtor = Assert.Single(makeTupInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        Assert.Contains("ValueTuple`2", DescribeToken(reader, tupCtor.Token))

        let readTupInstrs = DecodeMethodIl(pe, reader, "ReadTupleItem2")
        let tupFld = Assert.Single(readTupInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Ldfld))
        Assert.Contains("Item2", DescribeToken(reader, tupFld.Token))

        Assert.Contains(DecodeMethodIl(pe, reader, "DerefInt"), (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldind_i4)
        Assert.Contains(
            DecodeMethodIl(pe, reader, "DerefByte"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldind_u1
        )
        let ldobjOp = Assert.Single(
            DecodeMethodIl(pe, reader, "DerefDateTime").Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Ldobj)
        )
        Assert.Contains("System.DateTime", DescribeToken(reader, ldobjOp.Token))
        Assert.Contains(DecodeMethodIl(pe, reader, "DerefSb"), (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldind_ref)

        let mapLitInstrs = DecodeMethodIl(pe, reader, "MakeMap")
        Assert.Contains(
            mapLitInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj && DescribeToken(reader, i.Token).Contains(
                "Dictionary`2"
            )
        )
        Assert.Contains(
            mapLitInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Initobj && DescribeToken(reader, i.Token).Contains(
                "System.DateTime"
            )
        )
        Assert.Contains(
            mapLitInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt && DescribeToken(reader, i.Token).Contains(
                "set_Item"
            )
        )

        let mapReadInstrs = DecodeMethodIl(pe, reader, "ReadMap")
        Assert.Contains(
            mapReadInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt && DescribeToken(reader, i.Token).Contains(
                "TryGetValue"
            )
        )

        let mapLenInstrs = DecodeMethodIl(pe, reader, "LenMap")
        Assert.Contains(
            mapLenInstrs,
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt && DescribeToken(reader, i.Token).Contains(
                "get_Count"
            )
        )

        let boxModInstrs = DecodeMethodIl(pe, reader, "BoxModifiedDateTime")
        let boxModOp = Assert.Single(boxModInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Box))
        Assert.Contains("System.DateTime", DescribeToken(reader, boxModOp.Token))

        // Negative guard: Nullable<HandleBackedStruct> type pattern target must throw loudly.
        let objLocal = LocalVariableSymbol("obj", isReadOnly: false, objectType)
        let dtLocal = LocalVariableSymbol("dt", isReadOnly: false, dateTime)
        let badPattern = BoundTypePattern(nil, objectType, nullableDateTime, dtLocal)
        let badIs = BoundIsExpression(nil, BoundVariableExpression(nil, objLocal), badPattern)
        let rawLocals = Dictionary[VariableSymbol, int32]()
        rawLocals[objLocal] = 0
        rawLocals[dtLocal] = 1
        rawLocals[badIs.InputVariable] = 2
        let tpSlots = Dictionary[BoundTypePattern, int32]()
        tpSlots[badPattern] = 3
        Assert.Throws[InvalidOperationException](
            () -> EmitRawExpressions(resolver, rawLocals, []BoundExpression{badIs}, typePatternScratchSlots: tpSlots)
        )
    }

    // -------------------------------------------------------------------------
    // 9. Runtime Async: PlanRuntimeAsyncAwaits + Emit with valid AsyncHelpers (Findings 1 & 10)
    // -------------------------------------------------------------------------

    @Fact
    func RuntimeAsync_Plans_And_Emits_HandleBacked_Task_And_DuckTyped_YieldAwaitable() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let caps = CreateValidRuntimeAsyncCapabilities()

        let taskType = RequireType(coreLib, "System.Threading.Tasks.Task")
        let taskGenericDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let valueTaskType = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let valueTaskGenericDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let yieldAwaitable = RequireType(coreLib, "System.Runtime.CompilerServices.YieldAwaitable")
        let taskInt = set.GetConstructed(taskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let valueTaskStr = set.GetConstructed(valueTaskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        Assert.Null(taskType.ClrType)
        Assert.Null(taskInt.ClrType)
        Assert.Null(yieldAwaitable.ClrType)

        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(taskType, caps, out var kTask))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.Task, kTask)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(taskInt, caps, out var kTaskInt))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericTask, kTaskInt)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(valueTaskType, caps, out var kVt))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.ValueTask, kVt)
        Assert.True(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(valueTaskStr, caps, out var kVtStr))
        Assert.Equal(MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericValueTask, kVtStr)
        Assert.False(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(yieldAwaitable, caps, out _))

        // Non-corlib namesake `System.Threading.Tasks.Task` MUST NOT classify as specialized core-BCL Task.
        let fakeTaskImage = BuildSimpleClassImage("FakeTasksLib5144", "System.Threading.Tasks", "Task")
        let fakeSet = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(fakeTaskImage, nil, true)))
        let fakeTask = fakeSet.GetTypeSymbol(
            fakeSet.TryResolveNameInAssembly("FakeTasksLib5144", "System.Threading.Tasks.Task")!!
        )!!
        Assert.Null(fakeTask.ClrType)
        Assert.False(MethodBodyEmitter.TryClassifySpecializedRuntimeAwaitable(fakeTask, caps, out _))

        // Finding 1: Exercise REAL ReflectionMetadataEmitter.MethodBodyEmitSession.PlanRuntimeAsyncAwaits
        // (NO manually pre-populated runtimeAsyncAwaitSlots!) on a body with BOTH specialized handle-backed
        // Task<int32> and duck-typed handle-backed YieldAwaitable, then emit with CreateEmitter and verify
        // decoded IL + resolved tokens against MetadataReader!
        let pkg = PackageSymbol("AsyncSuite5144", declaration: nil)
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
        let outer = ReflectionMetadataEmitter(program, resolver, "AsyncSuite5144", metadataOnly: false)
        outer.emitCtx.RuntimeAsyncCapabilities = caps

        let yieldParam = ParameterSymbol("ya", yieldAwaitable)
        let taskIntParam = ParameterSymbol("ti", taskInt)
        let awaitYield = BoundAwaitExpression(nil, BoundVariableExpression(nil, yieldParam), TypeSymbol.Void)
        let awaitTaskInt = BoundAwaitExpression(nil, BoundVariableExpression(nil, taskIntParam), TypeSymbol.Int32)
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(nil, awaitYield),
                BoundReturnStatement(nil, awaitTaskInt)
            )
        )

        let codeBuilder = BlobBuilder()
        let il = InstructionEncoder(codeBuilder, ControlFlowBuilder())
        using let session = ReflectionMetadataEmitter.MethodBodyEmitSession(outer, il, pooled: false)
        session.Plan(body, function: nil, isRuntimeAsync: true)
        session.PlanRuntimeAsyncAwaits(body)
        let localsSig = session.BuildLocalsSignature()
        Assert.False(
            localsSig.IsNil,
            "Expected PlanRuntimeAsyncAwaits to allocate awaitable+awaiter locals for YieldAwaitable."
        )

        let paramMap = Dictionary[ParameterSymbol, int32]()
        paramMap[yieldParam] = 0
        paramMap[taskIntParam] = 1
        let emitter = session.CreateEmitter(paramMap, isRuntimeAsync: true)
        emitter.EmitBlock(body)

        // Serialize MetadataBuilder to a real PE image so MetadataReader can resolve every emitted token!
        let mdBuilder = outer.emitCtx.Metadata
        let _ = mdBuilder.AddModule(
            0,
            mdBuilder.GetOrAddString("AsyncSuite5144.dll"),
            mdBuilder.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let _ = mdBuilder.AddAssembly(
            mdBuilder.GetOrAddString("AsyncSuite5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let _ = mdBuilder.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mdBuilder.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(mdBuilder),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        using let pe = PEReader(ImmutableArray.Create(peBlob.ToArray()))
        let reader = pe.GetMetadataReader()

        let instrs = DecodeIl(codeBuilder.ToArray())
        let callDescs = instrs
            .Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Call || i.OpCode == ILOpCode.Callvirt)
            .Select((i DecodedInstruction) -> DescribeToken(reader, i.Token))
            .ToArray()
        let initObjDescs = instrs
            .Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Initobj)
            .Select((i DecodedInstruction) -> DescribeToken(reader, i.Token))
            .ToArray()

        Assert.Contains(callDescs, (d string) -> d.Contains("YieldAwaitable::GetAwaiter"))
        Assert.Contains(callDescs, (d string) -> d.Contains("YieldAwaiter::get_IsCompleted"))
        Assert.Contains(callDescs, (d string) -> d.Contains("UnsafeAwaitAwaiter") && d.Contains("YieldAwaiter"))
        Assert.Contains(callDescs, (d string) -> d.Contains("YieldAwaiter::GetResult"))
        Assert.Contains(callDescs, (d string) -> d.Contains("ValidAsyncHelpersFixture::Await") && d.Contains("int32"))
        Assert.Contains(initObjDescs, (d string) -> d.Contains("YieldAwaiter"))
        Assert.Contains(initObjDescs, (d string) -> d.Contains("YieldAwaitable"))
    }

    // -------------------------------------------------------------------------
    // 10. Round-2 Review Regressions: Variant Delegate Reuse, Nullable FnPtr `!!`,
    //     Zero-Alloc Leaf Fast-Path, and Annotated Nullable ValueType Identity
    // -------------------------------------------------------------------------

    @Fact
    func HandleBacked_Variant_Delegate_Reuse_Preserves_Identity_And_Enforces_Directionality() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let objectType = RequireType(coreLib, "System.Object")
        let stringType = RequireType(coreLib, "System.String")
        let func1Def = RequireType(coreLib, "System.Func`1")
        let action1Def = RequireType(coreLib, "System.Action`1")

        let handleFuncObj = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](objectType))
        let handleFuncStr = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](stringType))
        let handleActionStr = set.GetConstructed(action1Def, ImmutableArray.Create[TypeSymbol](stringType))
        let handleActionObj = set.GetConstructed(action1Def, ImmutableArray.Create[TypeSymbol](objectType))

        let arrowToStr = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.String)
        let arrowToObj = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Object)
        let arrowToInt = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Int32)
        let arrowObjVoid = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Object), TypeSymbol.Void)
        let arrowStrVoid = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.String), TypeSymbol.Void)

        // Directional checks: covariant return & contravariant param allowed; reverse & value boxing rejected.
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowToStr, handleFuncObj))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(handleFuncStr, arrowToObj))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowObjVoid, handleActionStr))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(handleActionObj, arrowStrVoid))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(handleFuncObj, arrowToStr))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowToObj, handleFuncStr))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowToInt, handleFuncObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowStrVoid, handleActionObj))

        let pkg = PackageSymbol("VarDelSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let strArrowParam = ParameterSymbol("f", arrowToStr)
        let covFn = FunctionSymbol(
            "CovariantArrowToHandleFunc",
            ImmutableArray.Create(strArrowParam),
            handleFuncObj,
            $package: pkg
        )
        functions[covFn] = ReturnBlock(
            BoundConversionExpression(nil, handleFuncObj, BoundVariableExpression(nil, strArrowParam))
        )

        let objActionParam = ParameterSymbol("a", arrowObjVoid)
        let contraFn = FunctionSymbol(
            "ContravariantArrowToHandleAction",
            ImmutableArray.Create(objActionParam),
            handleActionStr,
            $package: pkg
        )
        functions[contraFn] = ReturnBlock(
            BoundConversionExpression(nil, handleActionStr, BoundVariableExpression(nil, objActionParam))
        )

        let handleFuncStrParam = ParameterSymbol("hf", handleFuncStr)
        let revCovFn = FunctionSymbol(
            "CovariantHandleFuncToArrow",
            ImmutableArray.Create(handleFuncStrParam),
            arrowToObj,
            $package: pkg
        )
        functions[revCovFn] = ReturnBlock(
            BoundConversionExpression(nil, arrowToObj, BoundVariableExpression(nil, handleFuncStrParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "VarDelSuite5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        for methodName in[]string{
            "CovariantArrowToHandleFunc",
            "ContravariantArrowToHandleAction",
            "CovariantHandleFuncToArrow"
        } {
            let instrs = DecodeMethodIl(pe, reader, methodName)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldvirtftn)
        }

        // Execute live: verify identity preservation AND that casting back to Func<string> succeeds!
        let originalStrFunc Func[string] = () -> "covariant-ok"
        let originalObjAction Action[object] = (_ object) -> { }
        ExecuteInCollectibleAssembly(
            peBytes,
            "VarDelSuite5144",
            (host Type) -> {
                let asObjFunc = host.GetMethod("CovariantArrowToHandleFunc")!!.Invoke(nil, []object? {originalStrFunc})
                Assert.Same(originalStrFunc, asObjFunc)
                let roundTripped = Assert.IsType[Func[string]](asObjFunc)
                Assert.Equal("covariant-ok", roundTripped())

                let asStrAction = host.GetMethod("ContravariantArrowToHandleAction")!!.Invoke(
                    nil,
                    []object? {originalObjAction}
                )
                Assert.Same(originalObjAction, asStrAction)

                let revObjFunc = host.GetMethod("CovariantHandleFuncToArrow")!!.Invoke(nil, []object? {originalStrFunc})
                Assert.Same(originalStrFunc, revObjFunc)
            }
        )
    }

    @Fact
    func Nullable_MetadataFunctionPointer_BangBang_Plans_Encodes_Emits_And_Executes() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            0,
            TypeSymbol.Void,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let nullableMdFnPtr = NullableTypeSymbol.Get(mdFnPtr)
        Assert.Null(mdFnPtr.ClrType)
        Assert.Null(nullableMdFnPtr.ClrType)
        Assert.True(MetadataSymbolEmitter.IsHandleBackedValueType(mdFnPtr))
        Assert.True(MethodBodyHandleQueries.IsValueType(mdFnPtr))
        Assert.True(MethodBodyHandleQueries.IsValueType(nullableMdFnPtr))

        let pkg = PackageSymbol("NullFnPtrSuite5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
        let p = ParameterSymbol("fp", nullableMdFnPtr)
        let unwrapOp = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableMdFnPtr)!!
        let unwrapFn = FunctionSymbol("UnwrapNullableMdFnPtr", ImmutableArray.Create(p), TypeSymbol.NInt, $package: pkg)
        functions[unwrapFn] = ReturnBlock(
            BoundConversionExpression(
                nil,
                TypeSymbol.NInt,
                BoundUnaryExpression(nil, unwrapOp, BoundVariableExpression(nil, p))
            )
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "NullFnPtrSuite5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let instrs = DecodeMethodIl(pe, reader, "UnwrapNullableMdFnPtr")
        let calls = instrs
            .Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Call)
            .Select((i DecodedInstruction) -> DescribeToken(reader, i.Token))
            .ToArray()
        Assert.Contains(calls, (d string) -> d.Contains("Nullable`1<System.IntPtr>::get_Value"))

        // Execute live: non-null Nullable<nint> unwraps to nint(1234); null throws InvalidOperationException.
        ExecuteInCollectibleAssembly(
            peBytes,
            "NullFnPtrSuite5144",
            (host Type) -> {
                let method = host.GetMethod("UnwrapNullableMdFnPtr")!!
                Assert.Equal(nint(1234), method.Invoke(nil, []object? {nint(1234)}))
                let ex = Assert.Throws[TargetInvocationException](() -> method.Invoke(nil, []object? {nil}))
                Assert.IsType[InvalidOperationException](ex.InnerException)
            }
        )
    }

    @Fact
    func ContainsHandleBackedMetadataSymbol_And_TryFindAnyOwnerImageSet_ZeroAlloc_On_BuiltIn_Leaves() {
        let probes = []TypeSymbol{
            TypeSymbol.Int32,
            TypeSymbol.Object,
            TypeSymbol.String,
            TypeSymbol.Bool,
            SliceTypeSymbol.Get(TypeSymbol.Int32),
            NullableTypeSymbol.Get(TypeSymbol.Int32),
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        }

        // Warm up JIT before measuring allocations.
        for t in probes {
            Assert.False(MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(t))
            Assert.False(MethodBodyHandleQueries.TryFindAnyOwnerImageSet(t, out _))
        }

        let before = GC.GetAllocatedBytesForCurrentThread()
        for var iter = 0; iter < 500; iter++ {
            for t in probes {
                if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(t) {
                    Assert.Fail("Built-in leaf or wrapper unexpectedly reported handle-backed.")
                }
                if MethodBodyHandleQueries.TryFindAnyOwnerImageSet(t, out _) {
                    Assert.Fail("Built-in leaf or wrapper unexpectedly reported owner image set.")
                }
            }
        }
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before
        Assert.Equal(int64(0), allocated)
    }

    @Fact
    func AreSameRuntimeType_Does_Not_Equate_Nullable_Annotated_ValueType_With_NonNullable() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTime = RequireType(coreLib, "System.DateTime")
        let nullableDef = RequireType(coreLib, "System.Nullable`1")
        let annotatedDateTime = NullabilityAnnotatedTypeSymbol(dateTime, ImmutableArray.Create[uint8](uint8(0)))
        let nullableAnnotatedDateTime = NullableTypeSymbol.Get(annotatedDateTime)
        let nullableDateTime = NullableTypeSymbol.Get(dateTime)
        let constructedNullableDateTime = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](dateTime))

        Assert.False(MethodBodyHandleQueries.AreSameRuntimeType(nullableAnnotatedDateTime, dateTime))
        Assert.False(MethodBodyHandleQueries.AreSameRuntimeType(dateTime, nullableAnnotatedDateTime))
        Assert.False(MethodBodyHandleQueries.AreSameRuntimeType(nullableAnnotatedDateTime, annotatedDateTime))
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(nullableAnnotatedDateTime, nullableDateTime))
        Assert.True(MethodBodyHandleQueries.AreSameRuntimeType(nullableAnnotatedDateTime, constructedNullableDateTime))
    }

    // -------------------------------------------------------------------------
    // 11. Round-3 Review Regressions: TypeParam Delegate Variance, Nullable FnPtr
    //     Lift/Default (`NullableLifting.IsValueTypeNullable`), and FnPtr Numerics
    // -------------------------------------------------------------------------

    @Fact
    func Unconstrained_And_InterfaceConstrained_TypeParam_Delegate_Variance_Is_Rejected() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let objectType = RequireType(coreLib, "System.Object")
        let comparableType = RequireType(coreLib, "System.IComparable")
        let func1Def = RequireType(coreLib, "System.Func`1")
        let handleFuncObj = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](objectType))

        let unconstrainedT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let ifaceConstrainedT = TypeParameterSymbol(
            "TIface",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        ifaceConstrainedT.ClrInterfaceConstraint = comparableType
        let classConstrainedT = TypeParameterSymbol(
            "TClass",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        classConstrainedT.HasReferenceTypeConstraint = true

        let arrowUnconstrained = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, unconstrainedT)
        let arrowIface = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, ifaceConstrainedT)
        let arrowClass = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, classConstrainedT)

        // Unconstrained T and interface-constrained T may close over a struct, so () -> T
        // MUST NOT be reused OR adapted into Func<object>!
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowUnconstrained, handleFuncObj))
        Assert.False(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowUnconstrained, handleFuncObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowIface, handleFuncObj))
        Assert.False(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowIface, handleFuncObj))

        // Class-constrained T is provably a reference type, so () -> T IS covariantly reusable as Func<object>.
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowClass, handleFuncObj))
        Assert.True(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowClass, handleFuncObj))

        // Emit-side guard: rejected cases MUST throw InvalidOperationException rather than falling through
        // to an invalid `ldvirtftn / newobj` delegate adapter!
        let fUnconstrainedVar = LocalVariableSymbol("fu", isReadOnly: true, arrowUnconstrained)
        let fIfaceVar = LocalVariableSymbol("fi", isReadOnly: true, arrowIface)
        let locals = Dictionary[VariableSymbol, int32]()
        locals[fUnconstrainedVar] = 0
        locals[fIfaceVar] = 1

        Assert.Throws[InvalidOperationException](
            () -> EmitRawExpressions(
                resolver,
                locals,
                []BoundExpression{
                    BoundConversionExpression(nil, handleFuncObj, BoundVariableExpression(nil, fUnconstrainedVar))
                }
            )
        )
        Assert.Throws[InvalidOperationException](
            () -> EmitRawExpressions(
                resolver,
                locals,
                []BoundExpression{
                    BoundConversionExpression(nil, handleFuncObj, BoundVariableExpression(nil, fIfaceVar))
                }
            )
        )
    }

    @Fact
    func Nullable_MetadataFunctionPointer_Lift_And_Default_Emit_Newobj_And_Initobj_And_Execute() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            0,
            TypeSymbol.Void,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let nullableMdFnPtr = NullableTypeSymbol.Get(mdFnPtr)

        Assert.True(NullableLifting.IsValueTypeNullable(nullableMdFnPtr))
        Assert.True(nullableMdFnPtr.IsValueTypeNullable)

        let pkg = PackageSymbol("NullFnPtrLift5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let p = ParameterSymbol("fp", mdFnPtr)
        let liftFn = FunctionSymbol("LiftMdFnPtr", ImmutableArray.Create(p), nullableMdFnPtr, $package: pkg)
        functions[liftFn] = ReturnBlock(
            BoundConversionExpression(nil, nullableMdFnPtr, BoundVariableExpression(nil, p))
        )

        let defaultFn = FunctionSymbol(
            "DefaultNullableMdFnPtr",
            ImmutableArray[ParameterSymbol].Empty,
            nullableMdFnPtr,
            $package: pkg
        )
        functions[defaultFn] = ReturnBlock(BoundDefaultExpression(nil, nullableMdFnPtr))

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "NullFnPtrLift5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let liftInstrs = DecodeMethodIl(pe, reader, "LiftMdFnPtr")
        let liftCtor = Assert.Single(liftInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        Assert.Contains("Nullable`1<System.IntPtr>::.ctor", DescribeToken(reader, liftCtor.Token))

        let defInstrs = DecodeMethodIl(pe, reader, "DefaultNullableMdFnPtr")
        let initObj = Assert.Single(defInstrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Initobj))
        Assert.Contains("Nullable`1<System.IntPtr>", DescribeToken(reader, initObj.Token))
        Assert.DoesNotContain(defInstrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldnull)

        // Defensive guard: unlowered `nil -> fnptr?` conversion MUST throw loudly (NEVER emit ldnull).
        Assert.Throws[InvalidOperationException](
            () -> EmitRawExpressions(
                resolver,
                Dictionary[VariableSymbol, int32](),
                []BoundExpression{
                    BoundConversionExpression(nil, nullableMdFnPtr, BoundLiteralExpression(nil, nil, TypeSymbol.Null))
                }
            )
        )

        // Execute live!
        ExecuteInCollectibleAssembly(
            peBytes,
            "NullFnPtrLift5144",
            (host Type) -> {
                Assert.Equal(nint(5678), host.GetMethod("LiftMdFnPtr")!!.Invoke(nil, []object? {nint(5678)}))
                Assert.Null(host.GetMethod("DefaultNullableMdFnPtr")!!.Invoke(nil, nil))
            }
        )
    }

    @Fact
    func MetadataFunctionPointer_Numeric_Conversions_Emit_IntPtr_Shape_And_Execute() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            0,
            TypeSymbol.Void,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )

        Assert.Equal(SpecialType.IntPtr, MethodBodyHandleQueries.TryGetBuiltInPrimitiveSpecialType(mdFnPtr))

        let pkg = PackageSymbol("FnPtrNum5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let fpParam = ParameterSymbol("fp", mdFnPtr)
        let i32Param = ParameterSymbol("x", TypeSymbol.Int32)

        let toI64Fn = FunctionSymbol("FnPtrToInt64", ImmutableArray.Create(fpParam), TypeSymbol.Int64, $package: pkg)
        functions[toI64Fn] = ReturnBlock(
            BoundConversionExpression(nil, TypeSymbol.Int64, BoundVariableExpression(nil, fpParam))
        )

        let fromI32Fn = FunctionSymbol("Int32ToFnPtr", ImmutableArray.Create(i32Param), mdFnPtr, $package: pkg)
        functions[fromI32Fn] = ReturnBlock(
            BoundConversionExpression(nil, mdFnPtr, BoundVariableExpression(nil, i32Param))
        )

        let toI32Fn = FunctionSymbol("FnPtrToInt32", ImmutableArray.Create(fpParam), TypeSymbol.Int32, $package: pkg)
        functions[toI32Fn] = ReturnBlock(
            BoundConversionExpression(nil, TypeSymbol.Int32, BoundVariableExpression(nil, fpParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "FnPtrNum5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        Assert.Contains(
            DecodeMethodIl(pe, reader, "FnPtrToInt64"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_i8
        )
        Assert.Contains(
            DecodeMethodIl(pe, reader, "Int32ToFnPtr"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_i
        )
        Assert.Contains(
            DecodeMethodIl(pe, reader, "FnPtrToInt32"),
            (i DecodedInstruction) -> i.OpCode == ILOpCode.Conv_i4
        )

        ExecuteInCollectibleAssembly(
            peBytes,
            "FnPtrNum5144",
            (host Type) -> {
                Assert.Equal(int64(42), host.GetMethod("FnPtrToInt64")!!.Invoke(nil, []object? {nint(42)}))
                Assert.Equal(nint(99), host.GetMethod("Int32ToFnPtr")!!.Invoke(nil, []object? {99}))
                Assert.Equal(77, host.GetMethod("FnPtrToInt32")!!.Invoke(nil, []object? {nint(77)}))
            }
        )
    }

    @Fact
    func SourceClass_And_BuiltInObject_HandleBacked_Delegate_Covariance_Reuses_Delegate() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let func1Def = RequireType(coreLib, "System.Func`1")
        let comparableType = RequireType(coreLib, "System.IComparable")

        let pkg = PackageSymbol("SrcCov5144", declaration: nil)
        let baseClass = StructSymbol(
            "Base5144",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "SrcCov5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            true,
            nil
        )
        let derivedClass = StructSymbol(
            "Derived5144",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "SrcCov5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            baseClass
        )
        let valueStruct = StructSymbol(
            "Val5144",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "SrcCov5144",
            false,
            false,
            false
        )

        let classConstrainedT = TypeParameterSymbol(
            "TClass",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        classConstrainedT.HasReferenceTypeConstraint = true
        let unconstrainedT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let ifaceConstrainedT = TypeParameterSymbol(
            "TIface",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        ifaceConstrainedT.ClrInterfaceConstraint = comparableType

        // Handle-backed Func<TResult> closed over built-in TypeSymbol.Object and source classes (NO metadata-owned slots!).
        let importCtx = CompilationImportContext(set, "SrcCov5144")
        let handleFuncBuiltInObj = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let handleFuncBase = importCtx.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](baseClass))
        let handleFuncDerived = importCtx.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](derivedClass))

        let arrowDerived = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, derivedClass)
        let arrowBase = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, baseClass)
        let arrowVal = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, valueStruct)
        let arrowClassT = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, classConstrainedT)
        let arrowUnconstrainedT = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, unconstrainedT)
        let arrowIfaceT = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, ifaceConstrainedT)

        // Valid source-class and class-constrained-T covariance MUST reuse without throwing or wrapping.
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowDerived, handleFuncBuiltInObj))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowDerived, handleFuncBase))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowClassT, handleFuncBuiltInObj))
        Assert.True(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowDerived, handleFuncBuiltInObj))
        Assert.True(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowDerived, handleFuncBase))
        Assert.True(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowClassT, handleFuncBuiltInObj))

        // Unconstrained T, interface-only T, value structs, and reverse Base -> Derived MUST stay rejected.
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowUnconstrainedT, handleFuncBuiltInObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowIfaceT, handleFuncBuiltInObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowVal, handleFuncBuiltInObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowBase, handleFuncDerived))
        Assert.False(
            MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowUnconstrainedT, handleFuncBuiltInObj)
        )
        Assert.False(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowIfaceT, handleFuncBuiltInObj))
        Assert.False(MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(arrowVal, handleFuncBuiltInObj))

        // Emit complete PE assembly verifying ZERO newobj/ldvirtftn wrapper for () -> Derived => Func<object> and Func<Base>.
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
        let derivedParam = ParameterSymbol("f", arrowDerived)
        let toObjFn = FunctionSymbol(
            "DerivedArrowToHandleFuncObj",
            ImmutableArray.Create(derivedParam),
            handleFuncBuiltInObj,
            $package: pkg
        )
        functions[toObjFn] = ReturnBlock(
            BoundConversionExpression(nil, handleFuncBuiltInObj, BoundVariableExpression(nil, derivedParam))
        )
        let toBaseFn = FunctionSymbol(
            "DerivedArrowToHandleFuncBase",
            ImmutableArray.Create(derivedParam),
            handleFuncBase,
            $package: pkg
        )
        functions[toBaseFn] = ReturnBlock(
            BoundConversionExpression(nil, handleFuncBase, BoundVariableExpression(nil, derivedParam))
        )

        let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutableDictionary(),
            entryPoint: nil,
            statement: emptyBlock,
            structs: ImmutableArray.Create(baseClass, derivedClass),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: "SrcCov5144")
        let peBytes = ms.ToArray()
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        for methodName in[]string{"DerivedArrowToHandleFuncObj", "DerivedArrowToHandleFuncBase"} {
            let instrs = DecodeMethodIl(pe, reader, methodName)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldvirtftn)
        }
    }

    @Fact
    func MixedModel_ReflectionBacked_And_HandleBacked_Delegate_Variance_Reuses_Delegate() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let objectHandle = RequireType(coreLib, "System.Object")
        let sbHandle = RequireType(coreLib, "System.Text.StringBuilder")
        let func1Def = RequireType(coreLib, "System.Func`1")
        let action1Def = RequireType(coreLib, "System.Action`1")

        // Reflection-backed ImportedTypeSymbol slots (non-nil ClrType, no OwnerImageSet).
        let sbLegacy = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(StringBuilder),
            NullabilityFreeReason.TypeStructure
        )
        let dtLegacy = TypeSymbol.FromClrTypeWithoutNullability(typeof(DateTime), NullabilityFreeReason.TypeStructure)
        Assert.NotNull(sbLegacy.ClrType)
        Assert.Null(objectHandle.ClrType)
        Assert.Null(sbHandle.ClrType)

        let handleFuncObj = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](objectHandle))
        let handleFuncBuiltInObj = set.GetConstructed(func1Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let handleActionSb = set.GetConstructed(action1Def, ImmutableArray.Create[TypeSymbol](sbHandle))
        let handleActionObj = set.GetConstructed(action1Def, ImmutableArray.Create[TypeSymbol](objectHandle))

        let arrowLegacySb = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, sbLegacy)
        let arrowLegacyDt = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, dtLegacy)
        let arrowObjVoid = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Object), TypeSymbol.Void)
        let arrowLegacySbVoid = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](sbLegacy), TypeSymbol.Void)

        // Covariant return & contravariant parameter across mixed reflection-backed + handle-backed slots.
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowLegacySb, handleFuncObj))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowLegacySb, handleFuncBuiltInObj))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowObjVoid, handleActionSb))
        Assert.True(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(handleActionObj, arrowLegacySbVoid))

        // Value-type boxing and wrong variance direction MUST remain rejected.
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowLegacyDt, handleFuncObj))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(handleFuncObj, arrowLegacySb))
        Assert.False(MethodBodyHandleQueries.CanReuseHandleBackedDelegate(arrowLegacySbVoid, handleActionObj))

        let pkg = PackageSymbol("MixedVar5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let sbArrowParam = ParameterSymbol("f", arrowLegacySb)
        let covToObjFn = FunctionSymbol(
            "LegacySbArrowToHandleFuncObj",
            ImmutableArray.Create(sbArrowParam),
            handleFuncObj,
            $package: pkg
        )
        functions[covToObjFn] = ReturnBlock(
            BoundConversionExpression(nil, handleFuncObj, BoundVariableExpression(nil, sbArrowParam))
        )

        let handleActObjParam = ParameterSymbol("a", handleActionObj)
        let contraToLegacySbFn = FunctionSymbol(
            "HandleActionObjToLegacySbArrow",
            ImmutableArray.Create(handleActObjParam),
            arrowLegacySbVoid,
            $package: pkg
        )
        functions[contraToLegacySbFn] = ReturnBlock(
            BoundConversionExpression(nil, arrowLegacySbVoid, BoundVariableExpression(nil, handleActObjParam))
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "MixedVar5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        for methodName in[]string{"LegacySbArrowToHandleFuncObj", "HandleActionObjToLegacySbArrow"} {
            let instrs = DecodeMethodIl(pe, reader, methodName)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj)
            Assert.DoesNotContain(instrs, (i DecodedInstruction) -> i.OpCode == ILOpCode.Ldvirtftn)
        }

        let originalSbFunc Func[StringBuilder] = () -> StringBuilder("mixed-ok")
        let originalObjAction Action[object] = (_ object) -> { }
        ExecuteInCollectibleAssembly(
            peBytes,
            "MixedVar5144",
            (host Type) -> {
                let covRes = host.GetMethod("LegacySbArrowToHandleFuncObj")!!.Invoke(nil, []object? {originalSbFunc})
                Assert.Same(originalSbFunc, covRes)
                let contraRes = host.GetMethod("HandleActionObjToLegacySbArrow")!!.Invoke(
                    nil,
                    []object? {originalObjAction}
                )
                Assert.Same(originalObjAction, contraRes)
            }
        )
    }

    @Fact
    func Erased_Generic_Delegate_Downcast_Emits_Castclass_And_Throws_InvalidCastException_At_Runtime() {
        let source = string.Join(
            "\n",
            []string{
                "package Downcast5144",
                "import System.Collections.Generic",
                "public func Downcast[T class](f () -> IEnumerable[object]) () -> IEnumerable[T] {",
                "    return cast[() -> IEnumerable[T]](f)",
                "}"
            }
        )
        let peBytes = EmitProgramWithMode(source, MetadataModelMode.Mlc, out _)
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let instrs = DecodeMethodIl(pe, reader, "Downcast")
        let castOp = Assert.Single(instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Castclass))
        let castDesc = DescribeToken(reader, castOp.Token)
        Assert.Contains("Func`1", castDesc)
        Assert.Contains("IEnumerable`1<!!0>", castDesc)

        // Execute live: calling Downcast<string> on a Func<IEnumerable<object>> MUST throw InvalidCastException!
        let objSeqFunc Func[IEnumerable[object]] = () -> []object{"a"}
        ExecuteInCollectibleAssembly(
            peBytes,
            "Downcast5144",
            (host Type) -> {
                let openMethod = host.GetMethod("Downcast")!!
                let strMethod = openMethod.MakeGenericMethod([]Type{typeof(string)})
                let ex = Assert.Throws[TargetInvocationException](() -> strMethod.Invoke(nil, []object? {objSeqFunc}))
                Assert.IsType[InvalidCastException](ex.InnerException)

                let objMethod = openMethod.MakeGenericMethod([]Type{typeof(object)})
                let same = objMethod.Invoke(nil, []object? {objSeqFunc})
                Assert.Same(objSeqFunc, same)
            }
        )
    }

    @Fact
    func Mixed_HandleBacked_And_ReflectionBacked_Delegate_Construction_And_Invocation_Emit_Verified_IL_And_Execute() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTimeHandle = RequireType(coreLib, "System.DateTime")
        let sbLegacy = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(StringBuilder),
            NullabilityFreeReason.TypeStructure
        )
        Assert.Null(dateTimeHandle.ClrType)
        Assert.NotNull(sbLegacy.ClrType)

        let mixedFnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](dateTimeHandle, sbLegacy), sbLegacy)

        let pkg = PackageSymbol("MixedDel5144", declaration: nil)
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()

        let dtParam = ParameterSymbol("dt", dateTimeHandle)
        let sbParam = ParameterSymbol("sb", sbLegacy)
        let lambdaDt = ParameterSymbol("ldt", dateTimeHandle)
        let lambdaSb = ParameterSymbol("lsb", sbLegacy)
        let lambdaSym = FunctionSymbol(
            "mixedLambda",
            ImmutableArray.Create(lambdaDt, lambdaSb),
            sbLegacy,
            $package: pkg
        )
        let lambdaExpr = BoundFunctionLiteralExpression(
            nil,
            lambdaSym,
            mixedFnType,
            ReturnBlock(BoundVariableExpression(nil, lambdaSb)),
            ImmutableArray[VariableSymbol].Empty
        )
        let fnLocal = LocalVariableSymbol("f", isReadOnly: true, mixedFnType)
        let caller = FunctionSymbol(
            "ConstructAndInvokeMixedDelegate",
            ImmutableArray.Create(dtParam, sbParam),
            sbLegacy,
            $package: pkg
        )
        functions[caller] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(nil, fnLocal, lambdaExpr),
                BoundReturnStatement(
                    nil,
                    BoundIndirectCallExpression(
                        nil,
                        BoundVariableExpression(nil, fnLocal),
                        mixedFnType,
                        ImmutableArray.Create[BoundExpression](
                            BoundVariableExpression(nil, dtParam),
                            BoundVariableExpression(nil, sbParam)
                        )
                    )
                )
            )
        )

        let peBytes = EmitProgramAssembly(resolver, pkg, functions, "MixedDel5144")
        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()

        let instrs = DecodeMethodIl(pe, reader, "ConstructAndInvokeMixedDelegate")
        let ctorOp = Assert.Single(instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        let invokeOp = Assert.Single(instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt))
        Assert.Contains(
            "Func`3<System.DateTime, System.Text.StringBuilder, System.Text.StringBuilder>::.ctor",
            DescribeToken(reader, ctorOp.Token)
        )
        Assert.Contains(
            "Func`3<System.DateTime, System.Text.StringBuilder, System.Text.StringBuilder>::Invoke",
            DescribeToken(reader, invokeOp.Token)
        )

        let sampleDate = DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc)
        let sampleSb = StringBuilder("mixed-delegate-ok")
        ExecuteInCollectibleAssembly(
            peBytes,
            "MixedDel5144",
            (host Type) -> {
                let res = host.GetMethod("ConstructAndInvokeMixedDelegate")!!.Invoke(
                    nil,
                    []object? {sampleDate, sampleSb}
                )
                Assert.Same(sampleSb, res)
            }
        )
    }

    @Fact
    func Async_FunctionLiteral_With_HandleBacked_Parameter_Constructs_And_Invokes_With_Exact_Task_Delegate() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTimeHandle = RequireType(coreLib, "System.DateTime")
        let taskGenericDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let taskOfIntHandle = set.GetConstructed(taskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(dateTimeHandle.ClrType)
        Assert.Null(taskOfIntHandle.ClrType)

        let pkg = PackageSymbol("AsyncDel5144", declaration: nil)
        let lambdaParam = ParameterSymbol("dt", dateTimeHandle)
        let asyncLambdaSym = FunctionSymbol(
            "asyncDtLambda",
            ImmutableArray.Create(lambdaParam),
            TypeSymbol.Int32,
            $package: pkg
        )
        asyncLambdaSym.IsAsync = true
        let asyncLambdaBody = ReturnBlock(BoundLiteralExpression(nil, 42, TypeSymbol.Int32))

        // Logical async function type has Task<int32> return; physical kickoff signature is (DateTime) -> Task<int32>.
        let physicalFnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](dateTimeHandle), taskOfIntHandle)
        let lambdaExpr = BoundFunctionLiteralExpression(
            nil,
            asyncLambdaSym,
            physicalFnType,
            asyncLambdaBody,
            ImmutableArray[VariableSymbol].Empty
        )

        let dtInput = ParameterSymbol("dt", dateTimeHandle)
        let fnLocal = LocalVariableSymbol("af", isReadOnly: true, physicalFnType)
        let caller = FunctionSymbol(
            "ConstructAndInvokeAsyncHandleParamLambda",
            ImmutableArray.Create(dtInput),
            taskOfIntHandle,
            $package: pkg
        )
        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
        functions[caller] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(nil, fnLocal, lambdaExpr),
                BoundReturnStatement(
                    nil,
                    BoundIndirectCallExpression(
                        nil,
                        BoundVariableExpression(nil, fnLocal),
                        physicalFnType,
                        ImmutableArray.Create[BoundExpression](BoundVariableExpression(nil, dtInput))
                    )
                )
            )
        )

        let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutableDictionary(),
            entryPoint: nil,
            statement: emptyBlock,
            structs: ImmutableArray[StructSymbol].Empty,
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )
        let asyncResult = AsyncStateMachineRewriter.Rewrite(program, resolver)
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(
            program,
            ms,
            references: resolver,
            assemblyName: "AsyncDel5144",
            asyncRewriteResult: asyncResult
        )
        let peBytes = ms.ToArray()

        using let pe = PEReader(ImmutableArray.Create(peBytes))
        let reader = pe.GetMetadataReader()
        let instrs = DecodeMethodIl(pe, reader, "ConstructAndInvokeAsyncHandleParamLambda")
        let ctorOp = Assert.Single(instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Newobj))
        let invokeOp = Assert.Single(instrs.Where((i DecodedInstruction) -> i.OpCode == ILOpCode.Callvirt))
        let ctorDesc = DescribeToken(reader, ctorOp.Token)
        let invokeDesc = DescribeToken(reader, invokeOp.Token)
        Assert.Contains("Func`2<System.DateTime, System.Threading.Tasks.Task`1<int32>>::.ctor", ctorDesc)
        Assert.Contains("Func`2<System.DateTime, System.Threading.Tasks.Task`1<int32>>::Invoke", invokeDesc)
        Assert.DoesNotContain("Func`2<object", ctorDesc)

        // Execute live!
        let sampleDate = DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc)
        ExecuteInCollectibleAssembly(
            peBytes,
            "AsyncDel5144",
            (host Type) -> {
                let taskObj = host.GetMethod("ConstructAndInvokeAsyncHandleParamLambda")!!.Invoke(
                    nil,
                    []object? {sampleDate}
                )
                let task = Assert.IsAssignableFrom[Task[int32]](taskObj)
                Assert.Equal(42, task.GetAwaiter().GetResult())
            }
        )
    }

    // -------------------------------------------------------------------------
    // 12. End-to-end `mlc` vs `compare` SHA-256 byte-identical PE output + 0 disagreements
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

    private struct DecodedInstruction {
        internal var OpCode ILOpCode
        internal var Token int32

        internal init(opCode ILOpCode, token int32) {
            OpCode = opCode
            Token = token
        }
    }

    /// Valid generic/non-generic AsyncHelpers surface for Runtime Async emission tests (Finding 10).
    private class ValidAsyncHelpersFixture {
        shared {
            public func Await(task Task) { }

            public func Await[T](task Task[T]) T -> default(T)

            public func Await(task ValueTask) { }

            public func Await[T](task ValueTask[T]) T -> default(T)

            public func Await(awaitable ConfiguredTaskAwaitable) { }

            public func Await[T](awaitable ConfiguredTaskAwaitable[T]) T -> default(T)

            public func Await(awaitable ConfiguredValueTaskAwaitable) { }

            public func Await[T](awaitable ConfiguredValueTaskAwaitable[T]) T -> default(T)

            public func AwaitAwaiter[TAwaiter](awaiter TAwaiter) { }

            public func UnsafeAwaitAwaiter[TAwaiter](awaiter TAwaiter) { }
        }
    }

    private class SingleExtraAssemblyResolver : MetadataAssemblyResolver {
        private let extraName string
        private let extraBytes []uint8
        private let hostCorePath string

        internal init(extraName string, extraBytes []uint8, hostCorePath string) {
            this.extraName = extraName
            this.extraBytes = extraBytes
            this.hostCorePath = hostCorePath
        }

        public override func Resolve(context MetadataLoadContext, assemblyName AssemblyName) Assembly? {
            if string.Equals(assemblyName.Name, this.extraName, StringComparison.OrdinalIgnoreCase) {
                return context.LoadFromByteArray(this.extraBytes)
            }
            if string.Equals(assemblyName.Name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(assemblyName.Name, "System.Runtime", StringComparison.OrdinalIgnoreCase) {
                return context.LoadFromAssemblyPath(this.hostCorePath)
            }
            return nil
        }
    }

    private class CollectiblePeContext : AssemblyLoadContext {
        internal init() : base("PeTest5144", true) { }

        protected override func Load(assemblyName AssemblyName) Assembly? -> nil
    }

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)
        private let OpCodesByValue Dictionary[int16, OpCode] = typeof(OpCodes)
            .GetFields(BindingFlags.Public | BindingFlags.Static)
            .Select((field FieldInfo) -> OpCode(field.GetValue(nil)!!))
            .ToDictionary((opCode OpCode) -> opCode.Value)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.Default()
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type '$fullName'")
            return module.GetTypeSymbol(handle)
        }

        private func ReturnBlock(expr BoundExpression) BoundBlockStatement -> BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, expr))
        )

        private func EmitProgramAssembly(
            resolver ReferenceResolver,
            pkg PackageSymbol,
            functions Dictionary[FunctionSymbol, BoundBlockStatement],
            assemblyName string
        ) []uint8 {
            let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                functions.ToImmutableDictionary(),
                entryPoint: nil,
                statement: emptyBlock,
                structs: ImmutableArray[StructSymbol].Empty,
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
            return ms.ToArray()
        }

        private func EmitSingleFunctionAndDecode(
            resolver ReferenceResolver,
            name string,
            parameters []ParameterSymbol,
            returnType TypeSymbol,
            body BoundBlockStatement
        )([]DecodedInstruction, MetadataReader) {
            let pkg = PackageSymbol("Single5144", declaration: nil)
            let fn = FunctionSymbol(name, ImmutableArray.CreateRange(parameters), returnType, $package: pkg)
            let fnMap = Dictionary[FunctionSymbol, BoundBlockStatement]()
            fnMap[fn] = body
            let peBytes = EmitProgramAssembly(resolver, pkg, fnMap, "Single5144_" + name)
            let pe = PEReader(ImmutableArray.Create(peBytes))
            let reader = pe.GetMetadataReader()
            let instrs = DecodeMethodIl(pe, reader, name)
            return (instrs, reader)
        }

        private func ExecuteInCollectibleAssembly(peBytes []uint8, packageName string, run(Type) -> void) {
            let alc = CollectiblePeContext()
            try {
                using let ms = MemoryStream(peBytes, writable: false)
                let asm = alc.LoadFromStream(ms)
                let hostType = asm
                    .GetTypes()
                    .First(
                        (t Type) -> t
                            .GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly)
                            .Length >
                        0
                    )
                Assert.NotNull(packageName)
                run(hostType)
            } finally {
                alc.Unload()
            }
        }

        private func DecodeMethodIl(pe PEReader, reader MetadataReader, methodName string) []DecodedInstruction {
            for handle in reader.MethodDefinitions {
                let md = reader.GetMethodDefinition(handle)
                if reader.GetString(md.Name) == methodName {
                    let body = pe.GetMethodBody(md.RelativeVirtualAddress)
                    return DecodeIl(body.GetILBytes()!!)
                }
            }
            throw InvalidOperationException("Method '$methodName' not found in emitted PE.")
        }

        private func DecodeIl(il []uint8) []DecodedInstruction {
            let result = List[DecodedInstruction]()
            var offset = 0
            while offset < il.Length {
                let rawValue = if il[offset] == uint8(0xFE) && offset + 1 < il.Length {
                    int16(0xFE00 | int32(il[offset + 1]))
                } else {
                    int16(il[offset])
                }
                let opCode = OpCodesByValue[rawValue]
                let ilOp = ILOpCode(uint16(rawValue) & 0xFFFF)
                offset += opCode.Size
                var token = 0
                switch opCode.OperandType {
                    case OperandType.InlineField,
                    OperandType.InlineMethod,
                    OperandType.InlineSig,
                    OperandType.InlineString,
                    OperandType.InlineTok,
                    OperandType.InlineType {
                        token = BitConverter.ToInt32(il, offset)
                        offset += 4
                    }
                    case OperandType.InlineSwitch {
                        offset += 4 + (4 * BitConverter.ToInt32(il, offset))
                    }
                    case OperandType.InlineI8, OperandType.InlineR {
                        offset += 8
                    }
                    case OperandType.InlineBrTarget, OperandType.InlineI, OperandType.ShortInlineR {
                        offset += 4
                    }
                    case OperandType.InlineVar {
                        offset += 2
                    }
                    case OperandType.ShortInlineBrTarget, OperandType.ShortInlineI, OperandType.ShortInlineVar {
                        offset += 1
                    }
                    case OperandType.InlineNone { }
                    default {
                        throw InvalidOperationException(
                            "Unhandled IL operand type ${opCode.OperandType} for ${opCode.Name}."
                        )
                    }
                }
                result.Add(DecodedInstruction(ilOp, token))
            }
            return result.ToArray()
        }

        private func DescribeToken(reader MetadataReader, token int32) string {
            if token == 0 {
                return "<none>"
            }
            let handle = MetadataTokens.EntityHandle(token)
            return DescribeHandle(reader, handle)
        }

        private func DescribeHandle(reader MetadataReader, handle EntityHandle) string {
            switch handle.Kind {
                case HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(TypeReferenceHandle(handle))
                    let ns = reader.GetString(tr.Namespace)
                    let name = reader.GetString(tr.Name)
                    return if string.IsNullOrEmpty(ns) {
                        name
                    } else {
                        "$ns.$name"
                    }
                }
                case HandleKind.TypeDefinition {
                    let td = reader.GetTypeDefinition(TypeDefinitionHandle(handle))
                    let ns = reader.GetString(td.Namespace)
                    let name = reader.GetString(td.Name)
                    return if string.IsNullOrEmpty(ns) {
                        name
                    } else {
                        "$ns.$name"
                    }
                }
                case HandleKind.TypeSpecification {
                    let ts = reader.GetTypeSpecification(TypeSpecificationHandle(handle))
                    var blob = reader.GetBlobReader(ts.Signature)
                    return DecodeTypeSignature(reader, ref blob)
                }
                case HandleKind.MemberReference {
                    let mr = reader.GetMemberReference(MemberReferenceHandle(handle))
                    return "${DescribeHandle(reader, mr.Parent)}::${reader.GetString(mr.Name)}"
                }
                case HandleKind.MethodSpecification {
                    let ms = reader.GetMethodSpecification(MethodSpecificationHandle(handle))
                    var blob = reader.GetBlobReader(ms.Signature)
                    let _ = blob.ReadSignatureHeader()
                    let count = blob.ReadCompressedInteger()
                    let args = List[string](count)
                    for var i = 0; i < count; i++ {
                        args.Add(DecodeTypeSignature(reader, ref blob))
                    }
                    return "${DescribeHandle(reader, ms.Method)}<${string.Join(", ", args)}>"
                }
                case HandleKind.MethodDefinition {
                    let md = reader.GetMethodDefinition(MethodDefinitionHandle(handle))
                    let owner = DescribeHandle(reader, md.GetDeclaringType())
                    return "$owner::${reader.GetString(md.Name)}"
                }
                default {
                    return handle.Kind.ToString()
                }
            }
        }

        private func DecodeTypeSignature(reader MetadataReader, ref blob BlobReader) string {
            let code = blob.ReadSignatureTypeCode()
            switch code {
                case SignatureTypeCode.Void {
                    return "void"
                }
                case SignatureTypeCode.Boolean {
                    return "bool"
                }
                case SignatureTypeCode.Char {
                    return "char"
                }
                case SignatureTypeCode.SByte {
                    return "int8"
                }
                case SignatureTypeCode.Byte {
                    return "uint8"
                }
                case SignatureTypeCode.Int16 {
                    return "int16"
                }
                case SignatureTypeCode.UInt16 {
                    return "uint16"
                }
                case SignatureTypeCode.Int32 {
                    return "int32"
                }
                case SignatureTypeCode.UInt32 {
                    return "uint32"
                }
                case SignatureTypeCode.Int64 {
                    return "int64"
                }
                case SignatureTypeCode.UInt64 {
                    return "uint64"
                }
                case SignatureTypeCode.Single {
                    return "float32"
                }
                case SignatureTypeCode.Double {
                    return "float64"
                }
                case SignatureTypeCode.IntPtr {
                    return "System.IntPtr"
                }
                case SignatureTypeCode.UIntPtr {
                    return "System.UIntPtr"
                }
                case SignatureTypeCode.String {
                    return "string"
                }
                case SignatureTypeCode.Object {
                    return "object"
                }
                case SignatureTypeCode.TypeHandle {
                    return DescribeHandle(reader, blob.ReadTypeHandle())
                }
                case SignatureTypeCode.SZArray {
                    return DecodeTypeSignature(reader, ref blob) + "[]"
                }
                case SignatureTypeCode.GenericTypeInstance {
                    let _ = blob.ReadSignatureTypeCode()
                    let def = DescribeHandle(reader, blob.ReadTypeHandle())
                    let count = blob.ReadCompressedInteger()
                    let args = List[string](count)
                    for var i = 0; i < count; i++ {
                        args.Add(DecodeTypeSignature(reader, ref blob))
                    }
                    return "$def<${string.Join(", ", args)}>"
                }
                case SignatureTypeCode.RequiredModifier, SignatureTypeCode.OptionalModifier {
                    let _ = blob.ReadTypeHandle()
                    return DecodeTypeSignature(reader, ref blob)
                }
                case SignatureTypeCode.GenericTypeParameter {
                    return "!" + blob.ReadCompressedInteger().ToString()
                }
                case SignatureTypeCode.GenericMethodParameter {
                    return "!!" + blob.ReadCompressedInteger().ToString()
                }
                default {
                    return code.ToString()
                }
            }
        }

        private func EmitRawExpressions(
            resolver ReferenceResolver,
            locals Dictionary[VariableSymbol, int32],
            expressions []BoundExpression,
            typePatternScratchSlots Dictionary[BoundTypePattern, int32]? = nil
        ) []uint8 {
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
            let codeBuilder = BlobBuilder()
            let il = InstructionEncoder(codeBuilder, ControlFlowBuilder())
            let bodyEmitter = MethodBodyEmitter(
                outer,
                il,
                locals,
                Dictionary[ParameterSymbol, int32](),
                Dictionary[BoundLabel, LabelHandle](),
                Dictionary[BoundStructLiteralExpression, int32](),
                Dictionary[BoundDefaultExpression, int32](),
                Dictionary[BoundIndexExpression, int32](),
                Dictionary[BoundPatternSwitchStatement, int32](),
                typePatternScratchSlots ?? Dictionary[BoundTypePattern, int32](),
                Dictionary[BoundSwitchExpression, (Result int32, Discriminant int32)](),
                Dictionary[BoundNode, (VT int32, TA int32, Result int32, Spare int32)](),
                Dictionary[BoundExpression, int32](),
                Dictionary[BoundExpression, int32]()
            )
            let stmts = ImmutableArray.CreateBuilder[BoundStatement](expressions.Length)
            for expr in expressions {
                stmts.Add(BoundExpressionStatement(nil, expr))
            }
            bodyEmitter.EmitBlock(BoundBlockStatement(nil, stmts.ToImmutable()))
            return codeBuilder.ToArray()
        }

        private func CreateValidRuntimeAsyncCapabilities() RuntimeAsyncCapabilities {
            let t = typeof(ValidAsyncHelpersFixture)
            let methods = t.GetMethods(BindingFlags.Public | BindingFlags.Static)
            let findNonGeneric = func (name string, paramType Type) MethodInfo {
                return methods.Single(
                    (m MethodInfo) -> m.Name == name &&
                        !m.IsGenericMethodDefinition &&
                        m.GetParameters().Length == 1 &&
                        m.GetParameters()[0].ParameterType == paramType
                )
            }
            let findGeneric = func (name string, openParamDef Type?) MethodInfo {
                return methods.Single(
                    (m MethodInfo) -> m.Name == name &&
                        m.IsGenericMethodDefinition &&
                        m.GetGenericArguments().Length == 1 &&
                        m.GetParameters().Length == 1 &&
                        (
                            if openParamDef == nil {
                                m.GetParameters()[0].ParameterType.IsGenericParameter
                            } else {
                                m.GetParameters()[0].ParameterType.IsGenericType &&
                                    m.GetParameters()[0].ParameterType.GetGenericTypeDefinition() == openParamDef
                            }
                        )
                )
            }
            return RuntimeAsyncCapabilities(
                t,
                findNonGeneric("Await", typeof(Task)),
                findGeneric("Await", typeof(Task[_])),
                findNonGeneric("Await", typeof(ValueTask)),
                findGeneric("Await", typeof(ValueTask[_])),
                findNonGeneric("Await", typeof(ConfiguredTaskAwaitable)),
                findGeneric("Await", typeof(ConfiguredTaskAwaitable[_])),
                findNonGeneric("Await", typeof(ConfiguredValueTaskAwaitable)),
                findGeneric("Await", typeof(ConfiguredValueTaskAwaitable[_])),
                findGeneric("AwaitAwaiter", nil),
                findGeneric("UnsafeAwaitAwaiter", nil),
                nil,
                nil
            )
        }

        private func EmitProgramWithMode(source string, mode MetadataModelMode, out disagreements int64) []uint8 {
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

        private func BuildFakeCoreLibImage(assemblyName string) []uint8 {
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
            let objDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Object"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType"),
                objDef,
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

        private func BuildGenericNestedEnumImage(assemblyName string) []uint8 {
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
            let enumRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Enum"))

            let outerDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Outer`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(outerDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let valueSig = BlobBuilder()
            BlobEncoder(valueSig).FieldSignature().Byte()
            let valueField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                mb.GetOrAddBlob(valueSig)
            )
            let colorDef = mb.AddTypeDefinition(
                TypeAttributes.NestedPublic | TypeAttributes.Sealed,
                default(StringHandle),
                mb.GetOrAddString("Color"),
                enumRef,
                valueField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(colorDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            mb.AddNestedType(colorDef, outerDef)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildConversionPrecedenceImage(assemblyName string) []uint8 {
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
            let vtRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("ValueType"))

            let srcHandle = MetadataTokens.TypeDefinitionHandle(2)
            let tgtHandle = MetadataTokens.TypeDefinitionHandle(3)

            let convSig = BlobBuilder()
            BlobEncoder(convSig)
                .MethodSignature(isInstanceMethod: false)
                .Parameters(
                    1,
                    returnType: (r ReturnTypeEncoder) -> r.Type().Type(tgtHandle, isValueType: true),
                    parameters: (ps ParametersEncoder) -> ps.AddParameter().Type().Type(srcHandle, isValueType: true)
                )
            let convSigBlob = mb.GetOrAddBlob(convSig)

            let explicitMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("op_Explicit"),
                convSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let implicitMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("op_Implicit"),
                convSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ConvSource5144"),
                vtRef,
                MetadataTokens.FieldDefinitionHandle(1),
                explicitMethod
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ConvTarget5144"),
                vtRef,
                MetadataTokens.FieldDefinitionHandle(1),
                implicitMethod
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

        private func BuildSimpleClassImage(assemblyName string, ns string, typeName string) []uint8 {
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
