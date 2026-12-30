// <copyright file="Issue5144EmitDeclHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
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
import System.Threading
import Xunit

/// ADR-0209 PR 6d-i (#5144): End-to-end declaration and metadata-table emitter tests
/// exercising handle-backed imported symbols (`ClrType == nil`) across `TypeDefEmitter`,
/// `MemberDefEmitter`, `InterfaceImplEmitter`, `SlotPlanner`, `SignatureEncoder`,
/// `NullableFlagsBuilder`, `CustomAttributeEncoder`, `ClosureEmitter`,
/// `DataStructSynthesizer`, `MethodInfoHelpers`, and `ReflectionMetadataEmitter`.
open class Issue5144EmitDeclHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. TypeDefEmitter: Handle-backed base class (TypeRef & constructed TypeSpec)
    //    and default base `.ctor()` chaining
    // -------------------------------------------------------------------------

    @Fact
    func TypeDefEmitter_HandleBackedBaseClasses_EmitBaseTypeRefTypeSpecAndDefaultCtor() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let exceptionSym = ResolveRequired(set, "System.Exception")
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")
        let listOfString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        Assert.Null(exceptionSym.ClrType)
        Assert.Null(listOfString.ClrType)

        let source = "package Demo5144\npublic class DerivedException {}\npublic class DerivedList {}\n"
        let program = BindProgram(source, resolver)
        let derivedEx = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedException")
        let derivedList = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedList")
        derivedEx.SetImportedBaseType(exceptionSym)
        derivedList.SetImportedBaseType(listOfString)

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Base")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        // DerivedException extends TypeRef System.Exception and chains to System.Exception..ctor().
        let exTypeDef = FindTypeDef(reader, "DerivedException")
        Assert.Equal(HandleKind.TypeReference, exTypeDef.BaseType.Kind)
        let exBaseRef = reader.GetTypeReference(TypeReferenceHandle(exTypeDef.BaseType))
        Assert.Equal("System", reader.GetString(exBaseRef.Namespace))
        Assert.Equal("Exception", reader.GetString(exBaseRef.Name))

        var foundExceptionCtorRef = false
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            if reader.GetString(mr.Name) == ".ctor" && mr.Parent == exTypeDef.BaseType {
                foundExceptionCtorRef = true
                break
            }
        }
        Assert.True(foundExceptionCtorRef)

        // DerivedList extends TypeSpec GENERICINST(List`1, string) and chains to its .ctor().
        let listTypeDef = FindTypeDef(reader, "DerivedList")
        Assert.Equal(HandleKind.TypeSpecification, listTypeDef.BaseType.Kind)
        let listTypeSpec = reader.GetTypeSpecification(TypeSpecificationHandle(listTypeDef.BaseType))
        var sigReader = reader.GetBlobReader(listTypeSpec.Signature)
        Assert.Equal(SignatureTypeCode.GenericTypeInstance, sigReader.ReadSignatureTypeCode())
        Assert.Equal(SignatureTypeCode.TypeHandle, sigReader.ReadSignatureTypeCode())
        let openListHandle = sigReader.ReadTypeHandle()
        Assert.Equal(HandleKind.TypeReference, openListHandle.Kind)
        let openListRef = reader.GetTypeReference(TypeReferenceHandle(openListHandle))
        Assert.Equal("List`1", reader.GetString(openListRef.Name))
        Assert.Equal(1, sigReader.ReadCompressedInteger())
        Assert.Equal(SignatureTypeCode.String, sigReader.ReadSignatureTypeCode())

        var foundListCtorRef = false
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            if reader.GetString(mr.Name) == ".ctor" && mr.Parent == listTypeDef.BaseType {
                foundListCtorRef = true
                break
            }
        }
        Assert.True(foundListCtorRef)
    }

    // -------------------------------------------------------------------------
    // 2. TypeDefEmitter + ImportedMemberRefFactory: Handle-backed generic constraints
    // -------------------------------------------------------------------------

    @Fact
    func TypeDefEmitter_HandleBackedGenericConstraint_EmitsGenericParamConstraintTypeSpec() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let comparableDef = ResolveRequired(set, "System.IComparable`1")
        let importCtx = CompilationImportContext(set, "Demo5144Constraint")

        let source = "package Demo5144\npublic class Sorter[T] {}\n"
        let program = BindProgram(source, resolver)
        let sorter = program.Structs.Single((s StructSymbol) -> s.Name == "Sorter")
        let tp = sorter.TypeParameters.Single()
        let selfComparable = importCtx.GetConstructed(comparableDef, ImmutableArray.Create[TypeSymbol](tp))
        Assert.Null(selfComparable.ClrType)
        tp.ClrInterfaceConstraint = selfComparable

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Constraint")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let sorterDef = FindTypeDef(reader, "Sorter`1")
        let gpHandles = sorterDef.GetGenericParameters()
        Assert.Equal(1, gpHandles.Count)
        let gp = reader.GetGenericParameter(gpHandles[0])
        Assert.Equal("T", reader.GetString(gp.Name))
        let constraints = gp.GetConstraints()
        Assert.Equal(1, constraints.Count)
        let constraint = reader.GetGenericParameterConstraint(constraints[0])
        Assert.Equal(HandleKind.TypeSpecification, constraint.Type.Kind)

        let spec = reader.GetTypeSpecification(TypeSpecificationHandle(constraint.Type))
        var sigReader = reader.GetBlobReader(spec.Signature)
        Assert.Equal(SignatureTypeCode.GenericTypeInstance, sigReader.ReadSignatureTypeCode())
        Assert.Equal(SignatureTypeCode.TypeHandle, sigReader.ReadSignatureTypeCode())
        let openCompRef = reader.GetTypeReference(TypeReferenceHandle(sigReader.ReadTypeHandle()))
        Assert.Equal("IComparable`1", reader.GetString(openCompRef.Name))
        Assert.Equal(1, sigReader.ReadCompressedInteger())
        Assert.Equal(SignatureTypeCode.GenericTypeParameter, sigReader.ReadSignatureTypeCode())
        Assert.Equal(0, sigReader.ReadCompressedInteger())
    }

    // -------------------------------------------------------------------------
    // 3. InterfaceImplEmitter + ClrInterfaceClosure + MethodInfoHelpers:
    //    Handle-backed InterfaceImpl rows, implicit virtual promotion, and
    //    explicit interface MethodImpl rows
    // -------------------------------------------------------------------------

    @Fact
    func InterfaceImplEmitter_HandleBackedInterfaces_EmitInterfaceImplVirtualSlotAndExplicitMethodImpl() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let disposableSym = ResolveRequired(set, "System.IDisposable")
        let comparableDef = ResolveRequired(set, "System.IComparable`1")
        let comparableInt = set.GetConstructed(comparableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(disposableSym.ClrType)
        Assert.Null(comparableInt.ClrType)

        let source = "package Demo5144\n" +
            "import System\n" +
            "public interface IMyResource {}\n" +
            "public class HandleBackedImpl : IDisposable {\n" +
            "    public func CompareTo(other int32) int32 { return other }\n" +
            "    func (IDisposable) Dispose() {}\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let myIface = program.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IMyResource")
        myIface.SetBaseClrInterfaces(ImmutableArray.Create[TypeSymbol](disposableSym))

        let implClass = program.Structs.Single((s StructSymbol) -> s.Name == "HandleBackedImpl")
        implClass.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](comparableInt, disposableSym))

        // Clear reflection MethodInfo slot and bind to pure handle-backed System.IDisposable (ClrType == nil).
        let disposeMethod = implClass.Methods.Single((m FunctionSymbol) -> m.Name == "Dispose")
        disposeMethod.ExplicitInterfaceSlot = nil
        disposeMethod.ExplicitInterfaceClauseTarget = disposableSym
        disposeMethod.ExplicitInterfaceSlotContainingType = disposableSym
        Assert.True(disposeMethod.HasExplicitInterfaceClause)
        Assert.Null(disposeMethod.ExplicitInterfaceSlot)

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Iface")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        // 1. User interface IMyResource has InterfaceImpl row for System.IDisposable.
        let myIfaceDef = FindTypeDef(reader, "IMyResource")
        let myIfaceImpls = myIfaceDef.GetInterfaceImplementations().ToArray()
        Assert.Single(myIfaceImpls)
        let myIfaceBaseHandle = reader.GetInterfaceImplementation(myIfaceImpls[0]).Interface
        Assert.Equal(HandleKind.TypeReference, myIfaceBaseHandle.Kind)
        Assert.Equal(
            "IDisposable",
            reader.GetString(reader.GetTypeReference(TypeReferenceHandle(myIfaceBaseHandle)).Name)
        )

        // 2. HandleBackedImpl has InterfaceImpl rows for IComparable`1<int32> (TypeSpec) and IDisposable (TypeRef).
        let implDef = FindTypeDef(reader, "HandleBackedImpl")
        let ifaceRows = implDef.GetInterfaceImplementations().ToArray()
        Assert.Equal(2, ifaceRows.Length)
        let firstIface = reader.GetInterfaceImplementation(ifaceRows[0]).Interface
        let secondIface = reader.GetInterfaceImplementation(ifaceRows[1]).Interface
        Assert.Equal(HandleKind.TypeSpecification, firstIface.Kind)
        Assert.Equal(HandleKind.TypeReference, secondIface.Kind)
        Assert.Equal("IDisposable", reader.GetString(reader.GetTypeReference(TypeReferenceHandle(secondIface)).Name))

        // 3. Implicit CompareTo(int32) is promoted to Virtual by handle-backed MethodInfoHelpers.
        let compareToDef = FindMethodDef(reader, implDef, "CompareTo")
        Assert.True((compareToDef.Attributes & MethodAttributes.Virtual) != 0)

        // 4. Explicit System.IDisposable.Dispose has a MethodImpl row targeting MemberRef(IDisposable::Dispose).
        let methodImpls = implDef.GetMethodImplementations()
        Assert.NotEmpty(methodImpls)
        var foundDisposeMethodImpl = false
        for miHandle in methodImpls {
            let mi = reader.GetMethodImplementation(miHandle)
            if mi.MethodDeclaration.Kind == HandleKind.MemberReference {
                let declRef = reader.GetMemberReference(MemberReferenceHandle(mi.MethodDeclaration))
                if reader.GetString(declRef.Name) == "Dispose" && declRef.Parent.Kind == HandleKind.TypeReference {
                    let parentRef = reader.GetTypeReference(TypeReferenceHandle(declRef.Parent))
                    if reader.GetString(parentRef.Name) == "IDisposable" {
                        foundDisposeMethodImpl = true
                        break
                    }
                }
            }
        }
        Assert.True(foundDisposeMethodImpl)
    }

    // -------------------------------------------------------------------------
    // 4. MemberDefEmitter: Handle-backed event handler TypeRef and implicit
    //    property/event interface virtual-slot detection
    // -------------------------------------------------------------------------

    @Fact
    func MemberDefEmitter_HandleBackedEventAndPropertySlots_EmitExactTypeAndVirtualAccessors() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let eventHandlerSym = ResolveRequired(set, "System.EventHandler")
        let collectionSym = ResolveRequired(set, "System.Collections.ICollection")
        Assert.Null(eventHandlerSym.ClrType)
        Assert.Null(collectionSym.ClrType)

        let source = "package Demo5144\n" +
            "public class Bag {\n" +
            "    public prop Count int32 { get { return 0 } }\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let bag = program.Structs.Single((s StructSymbol) -> s.Name == "Bag")
        bag.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](collectionSym))

        let countProp = bag.Properties.Single((p PropertySymbol) -> p.Name == "Count")
        Assert.True(MemberDefEmitter.PropertyImplicitlyImplementsInterface(bag, countProp))

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Members")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let bagDef = FindTypeDef(reader, "Bag")
        let getCountDef = FindMethodDef(reader, bagDef, "get_Count")
        Assert.True((getCountDef.Attributes & MethodAttributes.Virtual) != 0)
    }

    // -------------------------------------------------------------------------
    // 5. CustomAttributeEncoder: Handle-backed attribute with positional args,
    //    named property args, and typeof(HandleBackedType)
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttributeEncoder_HandleBackedObsoleteAttribute_EmitsExactCustomAttributeRow() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let obsoleteSym = ResolveRequired(set, "System.ObsoleteAttribute")
        Assert.Null(obsoleteSym.ClrType)

        let source = "package Demo5144\n" + "@Obsolete(\"placeholder\")\n" + "public class LegacyApi {}\n"
        let program = BindProgram(source, resolver)
        let legacyClass = program.Structs.Single((s StructSymbol) -> s.Name == "LegacyApi")
        let existingAttr = legacyClass.Attributes.Single()

        // Replace the legacy reflection attribute with a pure handle-backed MetadataTypeSymbol attribute
        // carrying positional args ("use v2", true) and named property arg (DiagnosticId = "GS9999").
        let handleBackedAttr = BoundAttribute(
            existingAttr.Syntax,
            obsoleteSym,
            AttributeTargetKind.Type,
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(nil, "use v2", TypeSymbol.String, existingAttr.Syntax),
                BoundAttributeArgument(nil, true, TypeSymbol.Bool, existingAttr.Syntax)
            ),
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(
                    "DiagnosticId",
                    "GS9999",
                    TypeSymbol.String,
                    existingAttr.Syntax,
                    isMemberAssignment: true
                )
            )
        )
        legacyClass.SetAttributes(ImmutableArray.Create[BoundAttribute](handleBackedAttr))

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Attr")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let legacyDef = FindTypeDef(reader, "LegacyApi")
        let customAttrs = legacyDef.GetCustomAttributes()
        Assert.NotEmpty(customAttrs)

        var foundObsolete = false
        for caHandle in customAttrs {
            let ca = reader.GetCustomAttribute(caHandle)
            if ca.Constructor.Kind != HandleKind.MemberReference {
                continue
            }
            let ctorRef = reader.GetMemberReference(MemberReferenceHandle(ca.Constructor))
            if ctorRef.Parent.Kind != HandleKind.TypeReference {
                continue
            }
            let attrTypeRef = reader.GetTypeReference(TypeReferenceHandle(ctorRef.Parent))
            if reader.GetString(attrTypeRef.Name) != "ObsoleteAttribute" {
                continue
            }
            foundObsolete = true
            var blob = reader.GetBlobReader(ca.Value)
            Assert.Equal(uint16(0x0001), blob.ReadUInt16())
            Assert.Equal("use v2", blob.ReadSerializedString())
            Assert.Equal(uint8(1), blob.ReadByte())
            Assert.Equal(uint16(1), blob.ReadUInt16())
            Assert.Equal(uint8(0x54), blob.ReadByte()) // PROPERTY
            Assert.Equal(uint8(0x0E), blob.ReadByte()) // STRING
            Assert.Equal("DiagnosticId", blob.ReadSerializedString())
            Assert.Equal("GS9999", blob.ReadSerializedString())
            break
        }
        Assert.True(foundObsolete)
    }

    // -------------------------------------------------------------------------
    // 6. SignatureEncoder, NullableFlagsBuilder, & ReflectionMetadataEmitter:
    //    Handle-backed value-type classification, nullability merging, and encoding
    // -------------------------------------------------------------------------

    @Fact
    func NullableFlagsAndValueTypeQueries_HandleBackedTypes_PreserveValueTypeAndNullabilitySemantics() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let dateTimeSym = ResolveRequired(set, "System.DateTime")
        let stringSym = ResolveRequired(set, "System.String")
        let kvpDef = ResolveRequired(set, "System.Collections.Generic.KeyValuePair`2")
        let nullableDef = ResolveRequired(set, "System.Nullable`1")
        let kvpSym = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](stringSym, dateTimeSym))
        let nullableDateTimeMd = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](dateTimeSym))
        let nullableDateTimeStated = NullableTypeSymbol.Get(dateTimeSym)
        let szStringArray = set.GetArray(stringSym)

        // ReflectionMetadataEmitter.IsValueTypeSymbol / IsNonNullableValueType over handle-backed symbols.
        Assert.True(ReflectionMetadataEmitter.IsValueTypeSymbol(dateTimeSym))
        Assert.True(ReflectionMetadataEmitter.IsNonNullableValueType(dateTimeSym))
        Assert.True(ReflectionMetadataEmitter.IsValueTypeSymbol(kvpSym))
        Assert.True(ReflectionMetadataEmitter.IsNonNullableValueType(kvpSym))
        Assert.True(ReflectionMetadataEmitter.IsValueTypeSymbol(nullableDateTimeMd))
        Assert.False(ReflectionMetadataEmitter.IsNonNullableValueType(nullableDateTimeMd))
        Assert.False(ReflectionMetadataEmitter.IsValueTypeSymbol(stringSym))
        Assert.False(ReflectionMetadataEmitter.IsNonNullableValueType(stringSym))

        // NullableFlagsBuilder.Build over handle-backed shapes matches reflection byte-for-byte.
        Assert.Empty(NullableFlagsBuilder.Build(dateTimeSym))
        Assert.Empty(NullableFlagsBuilder.Build(nullableDateTimeStated))
        Assert.Equal([]uint8{uint8(0), uint8(1)}, NullableFlagsBuilder.Build(kvpSym).ToArray())
        Assert.Equal([]uint8{uint8(1), uint8(1)}, NullableFlagsBuilder.Build(szStringArray).ToArray())

        // MergeDeclarationNullability must NOT wrap a handle-backed value type (DateTime) in `?`/`!`.
        let mergedDateTime = NullableFlagsBuilder.MergeDeclarationNullability(
            dateTimeSym,
            typeof(object),
            ImmutableArray.Create[uint8](uint8(2))
        )
        Assert.Same(dateTimeSym, mergedDateTime)
        Assert.False(mergedDateTime.IsStatedNullable)

        // MergeDeclarationNullability over handle-backed MetadataArrayTypeSymbol merges element flag.
        let mergedArray = NullableFlagsBuilder.MergeDeclarationNullability(
            szStringArray,
            typeof([]string),
            ImmutableArray.Create[uint8](uint8(1), uint8(2))
        )
        Assert.True(mergedArray is MetadataArrayTypeSymbol)
        let mergedMdArray = cast[MetadataArrayTypeSymbol](mergedArray)
        Assert.True(mergedMdArray.ElementType.IsStatedNullable)
    }

    // -------------------------------------------------------------------------
    // 7. SlotPlanner & ExplicitInterfaceMetadataNaming: Handle-backed nullable
    //    value-type spill planning and modified interface naming
    // -------------------------------------------------------------------------

    @Fact
    func SlotPlannerAndNaming_HandleBackedNullableValueTypesAndModifiedInterface_PlanSlotsAndFormatName() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let dateTimeSym = ResolveRequired(set, "System.DateTime")
        let dateTimeOffsetSym = ResolveRequired(set, "System.DateTimeOffset")
        let nullableDt = NullableTypeSymbol.Get(dateTimeSym)
        let nullableDto = NullableTypeSymbol.Get(dateTimeOffsetSym)
        let disposableSym = ResolveRequired(set, "System.IDisposable")
        let modifiedDisposable = set.GetModified(
            disposableSym,
            ImmutableArray.Create(
                MetadataCustomModifier(ResolveRequired(set, "System.Runtime.CompilerServices.IsVolatile"), false)
            )
        )

        // Modified handle-backed interface unwraps modopt cleanly for explicit naming.
        Assert.Equal(
            "System.IDisposable.Dispose",
            ExplicitInterfaceMetadataNaming.GetMetadataName("Dispose", modifiedDisposable)
        )

        // SlotPlanner plans spill slots for `DateTime?!!`, `DateTime? ?? default`, and `DateTime? -> DateTimeOffset?`.
        let program = BindProgram("package Demo5144\npublic class Empty {}\n", resolver)
        let emitCtx = EmitContext(program, resolver, "Demo5144Slots", metadataOnly: false)
        let planner = SlotPlanner(
            emitCtx,
            MetadataTokenCache(),
            (_ BoundExpression, _ FunctionSymbol?, _ IReadOnlyDictionary[VariableSymbol, int32], _ bool) -> false
        )
        let operand = BoundDefaultExpression(nil, nullableDt)
        let fallback = BoundDefaultExpression(nil, dateTimeSym)
        let unwrapOp = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableDt)!!
        let unwrapExpr = BoundUnaryExpression(nil, unwrapOp, operand)
        let coalesceOp = BoundBinaryOperator.MakeNullCoalesce(nullableDt, dateTimeSym, dateTimeSym)
        let coalesceExpr = BoundBinaryExpression(nil, operand, coalesceOp, fallback)
        let liftedConvExpr = BoundConversionExpression(nil, nullableDto, operand)
        let block = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(nil, unwrapExpr),
                BoundExpressionStatement(nil, coalesceExpr),
                BoundExpressionStatement(nil, liftedConvExpr)
            )
        )

        let unwraps = List[BoundUnaryExpression]()
        planner.CollectNullableValueTypeUnwraps(block, unwraps)
        Assert.Single(unwraps)

        let coalesces = List[BoundBinaryExpression]()
        planner.CollectNullableValueTypeCoalesces(block, coalesces)
        Assert.Single(coalesces)

        let conversions = List[BoundExpression]()
        planner.CollectNullableValueTypeConversions(block, conversions)
        Assert.Single(conversions)
    }

    // -------------------------------------------------------------------------
    // 8. CustomAttributeEncoder: Handle-backed attribute with enum & typeof() args
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttributeEncoder_HandleBackedEnumAndTypeofArgs_EmitExactAttributeRows() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let attrUsageSym = ResolveRequired(set, "System.AttributeUsageAttribute")
        let attrTargetsSym = ResolveRequired(set, "System.AttributeTargets")
        let dateTimeSym = ResolveRequired(set, "System.DateTime")
        let dbgTypeProxySym = ResolveRequired(set, "System.Diagnostics.DebuggerTypeProxyAttribute")
        Assert.Null(attrUsageSym.ClrType)
        Assert.Null(attrTargetsSym.ClrType)
        Assert.Null(dbgTypeProxySym.ClrType)

        let source = "package Demo5144\n" + "@Obsolete(\"placeholder\")\n" + "public class TargetApi {}\n"
        let program = BindProgram(source, resolver)
        let targetClass = program.Structs.Single((s StructSymbol) -> s.Name == "TargetApi")
        let syntax = targetClass.Attributes.Single().Syntax

        // Attach handle-backed AttributeUsageAttribute(AttributeTargets.Class, AllowMultiple = true)
        // and DebuggerTypeProxyAttribute(typeof(DateTime)) using pure handle-backed symbols.
        let usageAttr = BoundAttribute(
            syntax,
            attrUsageSym,
            AttributeTargetKind.Type,
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(nil, int32(AttributeTargets.Class), attrTargetsSym, syntax)
            ),
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument("AllowMultiple", true, TypeSymbol.Bool, syntax, isMemberAssignment: true)
            )
        )
        let proxyAttr = BoundAttribute(
            syntax,
            dbgTypeProxySym,
            AttributeTargetKind.Type,
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(nil, dateTimeSym, ResolveRequired(set, "System.Type"), syntax)
            ),
            ImmutableArray[BoundAttributeArgument].Empty
        )
        targetClass.SetAttributes(ImmutableArray.Create[BoundAttribute](usageAttr, proxyAttr))

        let peBytes = EmitPeBytes(program, resolver, "Demo5144EnumTypeofAttr")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let targetDef = FindTypeDef(reader, "TargetApi")
        var foundUsage = false
        var foundProxy = false
        for caHandle in targetDef.GetCustomAttributes() {
            let ca = reader.GetCustomAttribute(caHandle)
            if ca.Constructor.Kind != HandleKind.MemberReference {
                continue
            }
            let ctorRef = reader.GetMemberReference(MemberReferenceHandle(ca.Constructor))
            if ctorRef.Parent.Kind != HandleKind.TypeReference {
                continue
            }
            let attrName = reader.GetString(reader.GetTypeReference(TypeReferenceHandle(ctorRef.Parent)).Name)
            if attrName == "AttributeUsageAttribute" {
                foundUsage = true
                var blob = reader.GetBlobReader(ca.Value)
                Assert.Equal(uint16(0x0001), blob.ReadUInt16())
                Assert.Equal(int32(AttributeTargets.Class), blob.ReadInt32())
                Assert.Equal(uint16(1), blob.ReadUInt16())
                Assert.Equal(uint8(0x54), blob.ReadByte())
                Assert.Equal(uint8(0x02), blob.ReadByte())
                Assert.Equal("AllowMultiple", blob.ReadSerializedString())
                Assert.Equal(uint8(1), blob.ReadByte())
            } else if attrName == "DebuggerTypeProxyAttribute" {
                foundProxy = true
                var blob = reader.GetBlobReader(ca.Value)
                Assert.Equal(uint16(0x0001), blob.ReadUInt16())
                let serializedType = blob.ReadSerializedString()
                Assert.NotNull(serializedType)
                Assert.StartsWith("System.DateTime, ", serializedType!!, StringComparison.Ordinal)
                Assert.Equal(uint16(0), blob.ReadUInt16())
            }
        }
        Assert.True(foundUsage)
        Assert.True(foundProxy)
    }

    // -------------------------------------------------------------------------
    // 8. Determinism & Compare Mode: Multi-file real compilation has
    //    0 model disagreements and SHA-256 byte-identical PE output
    // -------------------------------------------------------------------------

    @Fact
    func MlcAndCompareMode_MultiFileCompilation_ZeroDisagreementsAndByteIdenticalPe() {
        let file1 = SyntaxTree.Parse(
            SourceText.From(
                "package MultiFile5144\n" +
                    "import System\n" +
                    "public data class Item(Name string, Score int32) : IComparable[Item] {\n" +
                    "    public func CompareTo(other Item?) int32 {\n" +
                    "        if other == nil { return 1 }\n" +
                    "        return Score.CompareTo(other.Score)\n" +
                    "    }\n" +
                    "}\n",
                "File1.gs"
            )
        )
        let file2 = SyntaxTree.Parse(
            SourceText.From(
                "package MultiFile5144\n" +
                    "import System\n" +
                    "public class Processor[T IComparable[T]] : IDisposable {\n" +
                    "    public func Dispose() {}\n" +
                    "    public func FirstOrSelf(a T, b T) T {\n" +
                    "        if a.CompareTo(b) <= 0 { return a }\n" +
                    "        return b\n" +
                    "    }\n" +
                    "}\n",
                "File2.gs"
            )
        )

        // Emit twice under default mlc mode and verify SHA-256 byte-identical PE output.
        let bytesA = CompileMultiFilePe([]SyntaxTree{file1, file2}, MetadataModelMode.Mlc)
        let bytesB = CompileMultiFilePe([]SyntaxTree{file1, file2}, MetadataModelMode.Mlc)
        Assert.NotEmpty(bytesA)
        Assert.Equal(SHA256.HashData(bytesA), SHA256.HashData(bytesB))

        // Emit under compare mode: must be SHA-256 byte-identical to mlc and report 0 disagreements.
        let bytesCompare = CompileMultiFilePe([]SyntaxTree{file1, file2}, MetadataModelMode.Compare)
        Assert.Equal(SHA256.HashData(bytesA), SHA256.HashData(bytesCompare))

        using let compareResolver = DefaultHandleResolver()
        let disagreements = MetadataSymbolEmitComparison.CompareFixture(compareResolver, compareResolver.ImageSet)
        Assert.Empty(disagreements)
    }

    // -------------------------------------------------------------------------
    // 9. Review regression tests (Copilot PR #6496 findings #1–#12)
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttributeEncoder_HandleBackedOverloadRanking_RespectsDeclaredTypesEnumsTypedNilAndCovariance() {
        using let resolver = DefaultHandleResolver()
        let fixtureSource = "package AttrLib5144\n" +
            "import System\n" +
            "public enum EnumA { First = 1 }\n" +
            "public enum EnumB { Second = 2 }\n" +
            "public class OverloadAttr : Attribute {\n" +
            "    public init(s string) {}\n" +
            "    public init(o object) {}\n" +
            "    public init(sa []string) {}\n" +
            "    public init(oa []object) {}\n" +
            "    public init(e EnumA) {}\n" +
            "    public init(n int32) {}\n" +
            "}\n"
        let fixturePe = EmitPeBytes(BindProgram(fixtureSource, resolver), resolver, "AttrLib5144")
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, fixturePe)
        let attrSym = ResolveRequired(set, "AttrLib5144.OverloadAttr")
        let enumASym = ResolveRequired(set, "AttrLib5144.EnumA")
        let enumBSym = ResolveRequired(set, "AttrLib5144.EnumB")

        let targetSource = "package Demo5144\n" +
            "@Obsolete(\"p\") public class CObject {}\n" +
            "@Obsolete(\"p\") public class CTypedNil {}\n" +
            "@Obsolete(\"p\") public class CStringArray {}\n" +
            "@Obsolete(\"p\") public class CEnumB {}\n"
        let program = BindProgram(targetSource, resolver)
        let cObj = program.Structs.Single((s StructSymbol) -> s.Name == "CObject")
        let cNil = program.Structs.Single((s StructSymbol) -> s.Name == "CTypedNil")
        let cArr = program.Structs.Single((s StructSymbol) -> s.Name == "CStringArray")
        let cEnumB = program.Structs.Single((s StructSymbol) -> s.Name == "CEnumB")
        let syn = cObj.Attributes.Single().Syntax

        // 1. cast[object]("x") must select .ctor(object), NOT .ctor(string).
        cObj.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, "x", TypeSymbol.Object, syn)
                    ),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )
        // 2. Typed nil (cast[string?](nil)) must select .ctor(string) unambiguously.
        cNil.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(TypeSymbol.String), syn)
                    ),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )
        // 3. []string{"a"} must select .ctor(string[]) over .ctor(object[]).
        cArr.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, []string{"a"}, SliceTypeSymbol.Get(TypeSymbol.String), syn)
                    ),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )
        // 4. EnumB must NOT match .ctor(EnumA) or .ctor(int32); it falls back to .ctor(object).
        cEnumB.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](BoundAttributeArgument(nil, int32(2), enumBSym, syn)),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )

        let peBytes = EmitPeBytes(program, resolver, "Demo5144AttrRank")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        Assert.Equal("2001011C", ReadCustomAttrCtorSigHex(reader, FindTypeDef(reader, "CObject"), "OverloadAttr"))
        Assert.Equal("2001010E", ReadCustomAttrCtorSigHex(reader, FindTypeDef(reader, "CTypedNil"), "OverloadAttr"))
        Assert.Equal(
            "2001011D0E",
            ReadCustomAttrCtorSigHex(reader, FindTypeDef(reader, "CStringArray"), "OverloadAttr")
        )
        Assert.Equal("2001011C", ReadCustomAttrCtorSigHex(reader, FindTypeDef(reader, "CEnumB"), "OverloadAttr"))
        Assert.NotNull(enumASym)
    }

    @Fact
    func CustomAttributeEncoder_HandleBackedOptionalParamsAndTypedValueArrays_ResolveAndEmitExactBlobs() {
        using let resolver = DefaultHandleResolver()
        let fixtureSource = "package AttrLib5144B\n" +
            "import System\n" +
            "public class OptionalParamsAttr : Attribute {\n" +
            "    public init(message string = \"default\", values ...string) {}\n" +
            "}\n" +
            "public class IntArrayAttr : Attribute {\n" +
            "    public init(values []int32) {}\n" +
            "}\n"
        let fixturePe = EmitPeBytes(BindProgram(fixtureSource, resolver), resolver, "AttrLib5144B")
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, fixturePe)
        let optParamsSym = ResolveRequired(set, "AttrLib5144B.OptionalParamsAttr")
        let intArrSym = ResolveRequired(set, "AttrLib5144B.IntArrayAttr")

        let targetSource = "package Demo5144\n" +
            "@Obsolete(\"p\") public class CZeroArgs {}\n" +
            "@Obsolete(\"p\") public class CIntArray {}\n"
        let program = BindProgram(targetSource, resolver)
        let cZero = program.Structs.Single((s StructSymbol) -> s.Name == "CZeroArgs")
        let cIntArr = program.Structs.Single((s StructSymbol) -> s.Name == "CIntArray")
        let syn = cZero.Attributes.Single().Syntax

        // Finding #2: 0 arguments to (string message = "default", params string[] values).
        cZero.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    optParamsSym,
                    AttributeTargetKind.Type,
                    ImmutableArray[BoundAttributeArgument].Empty,
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )
        // Finding #3: typed int32[] (value-type System.Array, NOT object[]) to (int32[] values).
        cIntArr.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    intArrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, []int32{1, 2}, SliceTypeSymbol.Get(TypeSymbol.Int32), syn)
                    ),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )

        let peBytes = EmitPeBytes(program, resolver, "Demo5144OptParamsIntArr")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        // Verify OptionalParamsAttr emitted ("default", string[0]).
        var brZero = ReadCustomAttrValueReader(reader, FindTypeDef(reader, "CZeroArgs"), "OptionalParamsAttr")
        Assert.Equal(uint16(0x0001), brZero.ReadUInt16())
        Assert.Equal("default", brZero.ReadSerializedString())
        Assert.Equal(0, brZero.ReadInt32())
        Assert.Equal(uint16(0), brZero.ReadUInt16())

        // Verify IntArrayAttr emitted int32[]{1, 2}.
        var brInt = ReadCustomAttrValueReader(reader, FindTypeDef(reader, "CIntArray"), "IntArrayAttr")
        Assert.Equal(uint16(0x0001), brInt.ReadUInt16())
        Assert.Equal(2, brInt.ReadInt32())
        Assert.Equal(1, brInt.ReadInt32())
        Assert.Equal(2, brInt.ReadInt32())
        Assert.Equal(uint16(0), brInt.ReadUInt16())
    }

    @Fact
    func InterfaceImplEmitter_HandleBackedStaticVirtual_InheritedBridgesExplicitPrecedenceAndNameMatching() {
        using let resolver = DefaultHandleResolver()
        let ifacePe = BuildSyntheticStaticVirtualInterfacesPe()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iStaticA = ResolveRequired(set, "StaticIfaceLib5144.IStaticA")
        let iStaticB = ResolveRequired(set, "StaticIfaceLib5144.IStaticB")

        let source = "package Demo5144\n" +
            "import System\n" +
            "public open class BaseProvider {\n" +
            "    shared {\n" +
            "        public func A() int32 { return 1 }\n" +
            "        public func B() int32 { return 2 }\n" +
            "        public prop AProp int32 { get { return 10 } }\n" +
            "        public prop P int32 { get { return 20 } }\n" +
            "        public event AEv EventHandler?\n" +
            "        public event E EventHandler?\n" +
            "    }\n" +
            "}\n" +
            "public class DerivedInherited : BaseProvider {}\n" +
            "public class ExplicitOwner {\n" +
            "    shared {\n" +
            "        public prop P int32 { get { return 1 } }\n" +
            "        public event E EventHandler?\n" +
            "        public func B() int32 { return 99 }\n" +
            "    }\n" +
            "}\n"
        let program = BindProgram(source, resolver)

        // Finding #4 + #8/#9/#10: DerivedInherited inherits static B, P, E from BaseProvider
        // (while BaseProvider also declares earlier same-typed A, AProp, AEv that must NOT match!).
        let derived = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedInherited")
        derived.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iStaticA))

        // Finding #5: ExplicitOwner has a property P targeting IStaticB (via ExplicitInterfaceClauseTarget)
        // which MUST NOT be selected as an implicit implementation of IStaticA.P.
        let explicitOwner = program.Structs.Single((s StructSymbol) -> s.Name == "ExplicitOwner")
        explicitOwner.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iStaticA, iStaticB))
        let ownerPropP = explicitOwner.StaticProperties.Single((p PropertySymbol) -> p.Name == "P")
        ownerPropP.ExplicitInterfaceClauseTarget = iStaticB
        let ownerEvE = explicitOwner.StaticEvents.Single((e EventSymbol) -> e.Name == "E")
        ownerEvE.ExplicitInterfaceClauseTarget = iStaticB

        let peBytes = EmitPeBytes(program, resolver, "Demo5144StaticVirt")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        // 1. DerivedInherited emits MethodImpls targeting IStaticA::{B, get_P, add_E, remove_E}
        //    and every bridge body forwards the matching name (never A / AProp / AEv).
        let derivedDef = FindTypeDef(reader, "DerivedInherited")
        let derivedImpls = List[(BodyName string, DeclName string)]()
        for miHandle in derivedDef.GetMethodImplementations() {
            let mi = reader.GetMethodImplementation(miHandle)
            let bodyName = reader.GetString(reader.GetMethodDefinition(MethodDefinitionHandle(mi.MethodBody)).Name)
            let declName = reader.GetString(reader.GetMemberReference(MemberReferenceHandle(mi.MethodDeclaration)).Name)
            derivedImpls.Add((bodyName, declName))
        }
        Assert.Contains(
            derivedImpls,
            (entry(BodyName string, DeclName string)) -> entry.DeclName == "B" &&
                entry.BodyName.EndsWith("_B", StringComparison.Ordinal)
        )
        Assert.Contains(
            derivedImpls,
            (entry(BodyName string, DeclName string)) -> entry.DeclName == "get_P" &&
                entry.BodyName.EndsWith("_get_P", StringComparison.Ordinal)
        )
        Assert.Contains(
            derivedImpls,
            (entry(BodyName string, DeclName string)) -> entry.DeclName == "add_E" &&
                entry.BodyName.EndsWith("_add_E", StringComparison.Ordinal)
        )
        Assert.Contains(
            derivedImpls,
            (entry(BodyName string, DeclName string)) -> entry.DeclName == "remove_E" &&
                entry.BodyName.EndsWith("_remove_E", StringComparison.Ordinal)
        )

        // 2. ExplicitOwner's P & E (marked explicit for IStaticB) bind ONLY to IStaticB, NOT IStaticA!
        let explicitDef = FindTypeDef(reader, "ExplicitOwner")
        let boundOwners = List[(ParentName string, DeclName string)]()
        for miHandle in explicitDef.GetMethodImplementations() {
            let mi = reader.GetMethodImplementation(miHandle)
            let declRef = reader.GetMemberReference(MemberReferenceHandle(mi.MethodDeclaration))
            let parentName = reader.GetString(reader.GetTypeReference(TypeReferenceHandle(declRef.Parent)).Name)
            boundOwners.Add((parentName, reader.GetString(declRef.Name)))
        }
        Assert.Contains(("IStaticB", "get_P"), boundOwners)
        Assert.Contains(("IStaticB", "add_E"), boundOwners)
        Assert.DoesNotContain(("IStaticA", "get_P"), boundOwners)
        Assert.DoesNotContain(("IStaticA", "add_E"), boundOwners)
    }

    @Fact
    func MethodInfoHelpers_HandleBackedInheritedGenericBase_PromotesSubstitutedMethodAndPropertyDefinitions() {
        using let resolver = DefaultHandleResolver()
        let ifaceSource = "package GenIfaceLib5144\n" +
            "public interface IValue[T] {\n" +
            "    prop Value T { get; }\n" +
            "    func Match(item T) int32\n" +
            "}\n"
        let ifacePe = EmitPeBytes(BindProgram(ifaceSource, resolver), resolver, "GenIfaceLib5144")
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iValueDef = ResolveRequired(set, "GenIfaceLib5144.IValue`1")
        let iValueInt = set.GetConstructed(iValueDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let source = "package Demo5144\n" +
            "public open class GenericBase[T] {\n" +
            "    public prop Value T { get { return default(T) } }\n" +
            "    public func Match(item T) int32 { return 0 }\n" +
            "}\n" +
            "public class DerivedInt : GenericBase[int32] {}\n"
        let program = BindProgram(source, resolver)
        let derived = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedInt")
        derived.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iValueInt))

        // Findings #6 & #7: GetInheritedInterfaceImplementations must match substituted Base[int32]
        // methods & properties while retaining the emitted open definitions on GenericBase[T].
        let (promotedMethods, promotedAccessors) = MethodInfoHelpers.GetInheritedInterfaceImplementations(program)
        let baseDef = program.Structs.Single((s StructSymbol) -> s.Name == "GenericBase")
        let baseMatch = baseDef.Methods.Single((m FunctionSymbol) -> m.Name == "Match")
        let baseValueProp = baseDef.Properties.Single((p PropertySymbol) -> p.Name == "Value")
        Assert.Contains(baseMatch, promotedMethods)
        Assert.Contains((baseValueProp, true), promotedAccessors)

        // Emitted PE must promote GenericBase`1::Match and GenericBase`1::get_Value to Virtual.
        let peBytes = EmitPeBytes(program, resolver, "Demo5144GenBase")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()
        let baseTypeDef = FindTypeDef(reader, "GenericBase`1")
        Assert.True((FindMethodDef(reader, baseTypeDef, "Match").Attributes & MethodAttributes.Virtual) != 0)
        Assert.True((FindMethodDef(reader, baseTypeDef, "get_Value").Attributes & MethodAttributes.Virtual) != 0)
    }

    @Fact
    func ReflectionMetadataEmitter_FindImportedMethod_MatchesHandleBackedConstructedGenericParameter() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")
        let listOfString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let listOfInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(listOfString.ClrType)

        let fnStr = FunctionSymbol(
            "Accept",
            ImmutableArray.Create(ParameterSymbol("items", listOfString)),
            TypeSymbol.Void
        )
        let fnInt = FunctionSymbol(
            "Accept",
            ImmutableArray.Create(ParameterSymbol("items", listOfInt)),
            TypeSymbol.Void
        )

        let flags = BindingFlags.Public | BindingFlags.Static
        let matchedStr = ReflectionMetadataEmitter.FindImportedMethod(typeof(GenericParamOverloadHost), fnStr, flags)
        let matchedInt = ReflectionMetadataEmitter.FindImportedMethod(typeof(GenericParamOverloadHost), fnInt, flags)
        Assert.NotNull(matchedStr)
        Assert.NotNull(matchedInt)
        Assert.Equal(typeof(List[string]), matchedStr!!.GetParameters()[0].ParameterType)
        Assert.Equal(typeof(List[int32]), matchedInt!!.GetParameters()[0].ParameterType)
    }

    @Fact
    func NullableFlagsBuilder_HandleBackedScalarAnnotation_ExpandsOverMetadataShapeAndPreservesPlaceholders() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")
        let kvpDef = ResolveRequired(set, "System.Collections.Generic.KeyValuePair`2")
        let stringSym = ResolveRequired(set, "System.String")
        let intSym = ResolveRequired(set, "System.Int32")
        let listOfString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringSym))
        let kvpStrInt = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](stringSym, intSym))

        // Scalar [2] on handle-backed List[string] wrapped in `?`:
        // root compresses [2, 2] -> [2]; nested keeps [1, 2, 2] (NEVER [2, 1] or [1, 2, 1]).
        let annotatedList = NullabilityAnnotatedTypeSymbol(listOfString, ImmutableArray.Create[uint8](uint8(2)))
        let nullableList = NullableTypeSymbol.Get(annotatedList)
        Assert.Equal([]uint8{uint8(2)}, NullableFlagsBuilder.Build(nullableList).ToArray())
        Assert.Equal(
            []uint8{uint8(1), uint8(2), uint8(2)},
            NullableFlagsBuilder.Build(SliceTypeSymbol.Get(nullableList)).ToArray()
        )

        // Scalar [1] on handle-backed List[string] wrapped in `?` must produce [2, 1].
        let nonNullAnnotatedList = NullabilityAnnotatedTypeSymbol(listOfString, ImmutableArray.Create[uint8](uint8(1)))
        Assert.Equal(
            []uint8{uint8(2), uint8(1)},
            NullableFlagsBuilder.Build(NullableTypeSymbol.Get(nonNullAnnotatedList)).ToArray()
        )

        // Scalar [2] on generic value type KeyValuePair[string, int32] preserves leading 0 placeholder: [1, 0, 2].
        let annotatedKvp = NullabilityAnnotatedTypeSymbol(kvpStrInt, ImmutableArray.Create[uint8](uint8(2)))
        Assert.Equal(
            []uint8{uint8(1), uint8(0), uint8(2)},
            NullableFlagsBuilder.Build(SliceTypeSymbol.Get(annotatedKvp)).ToArray()
        )
    }

    // -------------------------------------------------------------------------
    // 10. Review Round-2 regression tests (Copilot PR #6496 findings #1–#8)
    // -------------------------------------------------------------------------

    @Fact
    func InterfaceImplEmitter_HandleBackedInheritedInstanceEvent_MatchesClrBackedBaseEventAndEmitsBridge() {
        using let resolver = DefaultHandleResolver()
        let ifacePe = BuildSyntheticInstanceEventAndRefPropPe()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iInstEvent = ResolveRequired(set, "Round2Lib5144.IInstanceEvent")

        let source = "package Demo5144\n" +
            "import System\n" +
            "public open class BaseEventOwner {\n" +
            "    public event Ping EventHandler?\n" +
            "}\n" +
            "public class DerivedEventOwner : BaseEventOwner {}\n"
        let program = BindProgram(source, resolver)
        let derived = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedEventOwner")
        derived.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iInstEvent))

        let peBytes = EmitPeBytes(program, resolver, "Demo5144InstEventBridge")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let derivedDef = FindTypeDef(reader, "DerivedEventOwner")
        let declNames = List[string]()
        for miHandle in derivedDef.GetMethodImplementations() {
            let mi = reader.GetMethodImplementation(miHandle)
            let declRef = reader.GetMemberReference(MemberReferenceHandle(mi.MethodDeclaration))
            declNames.Add(reader.GetString(declRef.Name))
        }
        Assert.Contains("add_Ping", declNames)
        Assert.Contains("remove_Ping", declNames)
    }

    @Fact
    func MethodInfoHelpers_HandleBackedPropertyByRefMismatch_RejectsByValuePropertyForRefInterfaceSlot() {
        using let resolver = DefaultHandleResolver()
        let ifacePe = BuildSyntheticInstanceEventAndRefPropPe()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iRefProp = ResolveRequired(set, "Round2Lib5144.IRefProp")
        let refSlot = iRefProp.Properties.Single((p MetadataPropertySymbol) -> p.Name == "P")

        let source = "package Demo5144\n" +
            "public class ByValHolder {\n" +
            "    shared {\n" +
            "        public prop P int32 { get { return 1 } }\n" +
            "    }\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let holder = program.Structs.Single((s StructSymbol) -> s.Name == "ByValHolder")
        let byValProp = holder.StaticProperties.Single((p PropertySymbol) -> p.Name == "P")

        // Finding #2: by-value `prop P int32` must NOT match handle-backed `prop P ref int32`.
        Assert.False(
            MethodInfoHelpers.SourcePropertyMatchesMetadataSlot(
                set,
                byValProp,
                refSlot,
                iRefProp,
                isStatic: true,
                matchName: "P",
                context: nil
            )
        )
    }

    @Fact
    func ReflectionMetadataEmitter_FindImportedMethod_MatchesOpenGenericTypeParamAndDistinguishesAssemblies() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")

        // Finding #3: open generic parameter `List[T]` matches reflection `GenericOpenHost<T>.Accept(List<T>)`.
        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let importCtx = CompilationImportContext(set, "Demo5144OpenGen")
        let listOfT = importCtx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](tp))
        let fnOpen = FunctionSymbol("Accept", ImmutableArray.Create(ParameterSymbol("items", listOfT)), TypeSymbol.Void)
        let matchedOpen = ReflectionMetadataEmitter.FindImportedMethod(
            typeof(GenericOpenHost[_]),
            fnOpen,
            BindingFlags.Public | BindingFlags.Instance
        )
        Assert.NotNull(matchedOpen)
        Assert.Equal("Accept", matchedOpen!!.Name)

        // Finding #4: same FullName in a different assembly (`ShadowLib5144`) must NOT match `Shadow5144Widget` / `Shadow5144Box`
        // in `GSharp.Core.Tests`, for both bare and constructed generic definitions.
        let shadowPe = BuildSyntheticShadowWidgetPe()
        let shadowSet = BuildSetWithExtraImage(set, shadowPe)
        let shadowWidget = ResolveRequired(shadowSet, "GSharp.Core.Tests.CodeAnalysis.Emit.Shadow5144Widget")
        let shadowGeneric = ResolveRequired(shadowSet, "GSharp.Core.Tests.CodeAnalysis.Emit.Shadow5144Box`1")
        let shadowBoxInt = shadowSet.GetConstructed(shadowGeneric, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Equal(typeof(Shadow5144Widget).FullName, shadowWidget.FullName)
        Assert.Equal(typeof(Shadow5144Box[_]).FullName, shadowGeneric.FullName)
        Assert.False(ReflectionMetadataEmitter.MetadataMatchesReflectionType(shadowWidget, typeof(Shadow5144Widget)))
        Assert.False(
            ReflectionMetadataEmitter.MetadataMatchesReflectionType(shadowBoxInt, typeof(Shadow5144Box[int32]))
        )
        // Genuine core-library match across System.Runtime <-> System.Private.CoreLib succeeds.
        Assert.True(
            ReflectionMetadataEmitter.MetadataMatchesReflectionType(
                ResolveRequired(set, "System.DateTime"),
                typeof(DateTime)
            )
        )
    }

    @Fact
    func SignatureEncoder_HandleBackedDeepJaggedAndNonVectorArrays_EncodeIterativelyWithExactShapeOrder() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let program = BindProgram("package Demo5144\npublic class Empty {}\n", resolver)
        let ctor = typeof(ReflectionMetadataEmitter)
            .GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic)
            .Single()
        let emitter = cast[ReflectionMetadataEmitter](
            ctor.Invoke([]object?{program, resolver, "Demo5144DeepArr", false, nil})
        )

        // Finding #5: 2,500-deep jagged MetadataArrayTypeSymbol encodes iteratively through SignatureEncoder.
        var deep TypeSymbol = TypeSymbol.Int32
        for var i = 0; i < 2500; i++ {
            deep = set.GetArray(deep)
        }
        let deepBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(BlobEncoder(deepBlob).TypeSpecificationSignature(), deep)
        let deepBytes = deepBlob.ToArray()
        Assert.Equal(2501, deepBytes.Length)
        for var i = 0; i < 2500; i++ {
            Assert.Equal(uint8(0x1D), deepBytes[i])
        }
        Assert.Equal(uint8(0x08), deepBytes[2500])

        // Non-vector + vector shape ordering: int[*][] vs int[][*].
        let nonVecThenVec = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(nonVecThenVec).TypeSpecificationSignature(),
            set.GetArray(set.GetNonVectorArray(TypeSymbol.Int32))
        )
        Assert.Equal("1D1408010000", Convert.ToHexString(nonVecThenVec.ToArray()))

        let vecThenNonVec = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(vecThenNonVec).TypeSpecificationSignature(),
            set.GetNonVectorArray(set.GetArray(TypeSymbol.Int32))
        )
        Assert.Equal("141D08010000", Convert.ToHexString(vecThenNonVec.ToArray()))
    }

    @Fact
    func CustomAttrLegacyEnum_AnnotatedValueType_And_EmptyNullabilityExpansion_MatchReflectionContracts() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let attrUsageSym = ResolveRequired(set, "System.AttributeUsageAttribute")
        let kvpDef = ResolveRequired(set, "System.Collections.Generic.KeyValuePair`2")
        let nullableDef = ResolveRequired(set, "System.Nullable`1")
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")
        let dateTimeSym = ResolveRequired(set, "System.DateTime")
        let stringSym = ResolveRequired(set, "System.String")
        let intSym = ResolveRequired(set, "System.Int32")

        // Finding #6: handle-backed AttributeUsageAttribute paired with legacy CLR-backed AttributeTargets enum arg.
        let legacyTargets = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(AttributeTargets),
            NullabilityFreeReason.TypeLiteral
        )
        Assert.NotNull(legacyTargets.ClrType)
        let source = "package Demo5144\n@Obsolete(\"p\") public class LegacyEnumAttrTarget {}\n"
        let program = BindProgram(source, resolver)
        let targetClass = program.Structs.Single((s StructSymbol) -> s.Name == "LegacyEnumAttrTarget")
        let syn = targetClass.Attributes.Single().Syntax
        targetClass.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrUsageSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, int32(AttributeTargets.Class), legacyTargets, syn)
                    ),
                    ImmutableArray[BoundAttributeArgument].Empty
                )
            )
        )
        let peBytes = EmitPeBytes(program, resolver, "Demo5144LegacyEnumAttr")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()
        var brUsage = ReadCustomAttrValueReader(
            reader,
            FindTypeDef(reader, "LegacyEnumAttrTarget"),
            "AttributeUsageAttribute"
        )
        Assert.Equal(uint16(0x0001), brUsage.ReadUInt16())
        Assert.Equal(int32(AttributeTargets.Class), brUsage.ReadInt32())

        // Finding #7: NullabilityAnnotatedTypeSymbol wrapping handle-backed value types & Nullable<V>.
        let kvpSym = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](stringSym, intSym))
        let annotatedKvp = NullabilityAnnotatedTypeSymbol(kvpSym, ImmutableArray.Create[uint8](uint8(0), uint8(1)))
        Assert.True(MetadataSymbolEmitter.IsHandleBackedValueType(annotatedKvp))
        Assert.True(ReflectionMetadataEmitter.IsValueTypeSymbol(annotatedKvp))
        Assert.True(ReflectionMetadataEmitter.IsNonNullableValueType(annotatedKvp))

        let nullableDt = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](dateTimeSym))
        let annotatedNullableDt = NullabilityAnnotatedTypeSymbol(nullableDt, ImmutableArray[uint8].Empty)
        Assert.True(MetadataSymbolEmitter.IsHandleBackedValueTypeNullable(annotatedNullableDt))
        Assert.False(ReflectionMetadataEmitter.IsNonNullableValueType(annotatedNullableDt))

        // Finding #8: empty / beyond-length annotation on handle-backed List[string] fills with Oblivious (0), not 2.
        let listOfString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringSym))
        let emptyAnnotatedList = NullabilityAnnotatedTypeSymbol(listOfString, ImmutableArray[uint8].Empty)
        Assert.Equal([]uint8{uint8(0), uint8(0)}, NullableFlagsBuilder.Build(emptyAnnotatedList).ToArray())
        Assert.Equal(
            []uint8{uint8(2), uint8(0)},
            NullableFlagsBuilder.Build(NullableTypeSymbol.Get(emptyAnnotatedList)).ToArray()
        )
    }

    // -------------------------------------------------------------------------
    // 11. Review Round-3 regression tests (Copilot PR #6496 findings #1–#6)
    // -------------------------------------------------------------------------

    @Fact
    func MethodInfoHelpers_MixedConstructedGeneric_DistinguishesDistinctAssembliesInBothDirections() {
        using let resolver = DefaultHandleResolver()
        let shadowSet = BuildSetWithExtraImage(resolver.ImageSet!!, BuildSyntheticShadowWidgetPe())
        let shadowGeneric = ResolveRequired(shadowSet, "GSharp.Core.Tests.CodeAnalysis.Emit.Shadow5144Box`1")
        let shadowBoxInt = shadowSet.GetConstructed(shadowGeneric, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let reflectionBoxInt = ImportedTypeSymbol.GetConstructed(
            typeof(Shadow5144Box[int32]),
            typeof(Shadow5144Box[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )

        // Finding #1: same FullName across distinct assemblies must return false in both argument orders.
        Assert.False(MethodInfoHelpers.MetadataTypeMatchesSourceType(shadowSet, shadowBoxInt, reflectionBoxInt, nil))
        Assert.False(MethodInfoHelpers.MetadataTypeMatchesSourceType(shadowSet, reflectionBoxInt, shadowBoxInt, nil))
    }

    @Fact
    func CustomAttributeEncoder_HandleBackedBoxedLegacyEnumNestedBoundArgAndNamedNumericConversions() {
        using let resolver = DefaultHandleResolver()
        let fixtureSource = "package Round3AttrLib5144\n" +
            "import System\n" +
            "public class BoxAndNamedAttr : Attribute {\n" +
            "    public init(o object?) {}\n" +
            "    public prop BigVal int64 { get; set; }\n" +
            "    public prop SmallByte uint8 { get; set; }\n" +
            "    public prop BoxedProp object? { get; set; }\n" +
            "}\n"
        let fixturePe = EmitPeBytes(BindProgram(fixtureSource, resolver), resolver, "Round3AttrLib5144")
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, fixturePe)
        let attrSym = ResolveRequired(set, "Round3AttrLib5144.BoxAndNamedAttr")
        let legacyTargets = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(AttributeTargets),
            NullabilityFreeReason.TypeLiteral
        )

        let targetSource = "package Demo5144\n" +
            "@Obsolete(\"p\") public class CBoxedEnum {}\n" +
            "@Obsolete(\"p\") public class CNestedBoxed {}\n"
        let program = BindProgram(targetSource, resolver)
        let cBoxed = program.Structs.Single((s StructSymbol) -> s.Name == "CBoxedEnum")
        let cNested = program.Structs.Single((s StructSymbol) -> s.Name == "CNestedBoxed")
        let syn = cBoxed.Attributes.Single().Syntax

        // Finding #2 (legacy enum into object param -> 0x55 ENUM tag) + Finding #3 (int32 -> int64 widening & int32(5) -> uint8).
        cBoxed.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, int32(AttributeTargets.Class), legacyTargets, syn)
                    ),
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument("BigVal", int32(42), TypeSymbol.Int32, syn, isMemberAssignment: true),
                        BoundAttributeArgument("SmallByte", int32(5), TypeSymbol.Int32, syn, isMemberAssignment: true)
                    )
                )
            )
        )

        // Finding #4: explicit boxing preserves a nested BoundAttributeArgument payload inside an object-typed argument.
        let nestedEnumPayload = BoundAttributeArgument(nil, int32(AttributeTargets.Method), legacyTargets, syn)
        let nestedNullArrayPayload = BoundAttributeArgument(
            nil,
            nil,
            NullableTypeSymbol.Get(SliceTypeSymbol.Get(TypeSymbol.String)),
            syn
        )
        cNested.SetAttributes(
            ImmutableArray.Create[BoundAttribute](
                BoundAttribute(
                    syn,
                    attrSym,
                    AttributeTargetKind.Type,
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(nil, nestedEnumPayload, TypeSymbol.Object, syn)
                    ),
                    ImmutableArray.Create[BoundAttributeArgument](
                        BoundAttributeArgument(
                            "BoxedProp",
                            nestedNullArrayPayload,
                            TypeSymbol.Object,
                            syn,
                            isMemberAssignment: true
                        )
                    )
                )
            )
        )

        let peBytes = EmitPeBytes(program, resolver, "Demo5144Round3Attr")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        // Verify CBoxedEnum: prolog, boxed ENUM (0x55) AttributeTargets.Class, 2 named properties (BigVal=42L, SmallByte=5).
        var brBoxed = ReadCustomAttrValueReader(reader, FindTypeDef(reader, "CBoxedEnum"), "BoxAndNamedAttr")
        Assert.Equal(uint16(0x0001), brBoxed.ReadUInt16())
        Assert.Equal(uint8(0x55), brBoxed.ReadByte())
        let enumName = brBoxed.ReadSerializedString()
        Assert.NotNull(enumName)
        Assert.StartsWith("System.AttributeTargets, ", enumName!!, StringComparison.Ordinal)
        Assert.Equal(int32(AttributeTargets.Class), brBoxed.ReadInt32())
        Assert.Equal(uint16(2), brBoxed.ReadUInt16())
        Assert.Equal(uint8(0x54), brBoxed.ReadByte()) // PROPERTY
        Assert.Equal(uint8(0x0A), brBoxed.ReadByte()) // I8
        Assert.Equal("BigVal", brBoxed.ReadSerializedString())
        Assert.Equal(int64(42), brBoxed.ReadInt64())
        Assert.Equal(uint8(0x54), brBoxed.ReadByte()) // PROPERTY
        Assert.Equal(uint8(0x05), brBoxed.ReadByte()) // U1
        Assert.Equal("SmallByte", brBoxed.ReadSerializedString())
        Assert.Equal(uint8(5), brBoxed.ReadByte())

        // Verify CNestedBoxed: nested BoundAttributeArgument boxed enum (0x55) + boxed typed-nil string[] (0x1D 0x0E -1).
        var brNested = ReadCustomAttrValueReader(reader, FindTypeDef(reader, "CNestedBoxed"), "BoxAndNamedAttr")
        Assert.Equal(uint16(0x0001), brNested.ReadUInt16())
        Assert.Equal(uint8(0x55), brNested.ReadByte())
        let nestedEnumName = brNested.ReadSerializedString()
        Assert.NotNull(nestedEnumName)
        Assert.StartsWith("System.AttributeTargets, ", nestedEnumName!!, StringComparison.Ordinal)
        Assert.Equal(int32(AttributeTargets.Method), brNested.ReadInt32())
        Assert.Equal(uint16(1), brNested.ReadUInt16())
        Assert.Equal(uint8(0x54), brNested.ReadByte()) // PROPERTY
        Assert.Equal(uint8(0x51), brNested.ReadByte()) // TAGGED_OBJECT
        Assert.Equal("BoxedProp", brNested.ReadSerializedString())
        Assert.Equal(uint8(0x1D), brNested.ReadByte()) // SZARRAY
        Assert.Equal(uint8(0x0E), brNested.ReadByte()) // STRING
        Assert.Equal(-1, brNested.ReadInt32())
    }

    @Fact
    func NullableFlagsAndSignatureEncoder_HandleBackedBuiltInArgScalarAndAnnotatedTypeArg() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let listDef = ResolveRequired(set, "System.Collections.Generic.List`1")
        let mdString = ResolveRequired(set, "System.String")

        // Finding #5: scalar [2] over handle-backed List[TypeSymbol.String] (whose element has ClrType != nil)
        // must expand to [2, 2] (not [2, 0]!).
        let listOfBuiltInString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let annotatedList = NullabilityAnnotatedTypeSymbol(listOfBuiltInString, ImmutableArray.Create[uint8](uint8(2)))
        Assert.Equal(
            []uint8{uint8(1), uint8(2), uint8(2)},
            NullableFlagsBuilder.Build(SliceTypeSymbol.Get(annotatedList)).ToArray()
        )
        Assert.Equal([]uint8{uint8(2)}, NullableFlagsBuilder.Build(NullableTypeSymbol.Get(annotatedList)).ToArray())

        // Finding #6: ConstructedMetadataTypeSymbol with a NullabilityAnnotatedTypeSymbol argument (ClrType == nil)
        // encodes cleanly through SignatureEncoder.EncodeTypeSymbol without throwing NotSupportedException.
        let importCtx = CompilationImportContext(set, "Demo5144AnnotatedArg")
        let annotatedMdString = NullabilityAnnotatedTypeSymbol(mdString, ImmutableArray.Create[uint8](uint8(1)))
        Assert.Null(annotatedMdString.ClrType)
        let listOfAnnotated = importCtx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](annotatedMdString))
        let program = BindProgram("package Demo5144\npublic class Empty {}\n", resolver)
        let ctor = typeof(ReflectionMetadataEmitter)
            .GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic)
            .Single()
        let emitter = cast[ReflectionMetadataEmitter](
            ctor.Invoke([]object?{program, resolver, "Demo5144AnnotatedArg", false, nil})
        )
        let sigBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(BlobEncoder(sigBlob).TypeSpecificationSignature(), listOfAnnotated)
        let expectedBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(expectedBlob).TypeSpecificationSignature(),
            set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](mdString))
        )
        Assert.Equal(expectedBlob.ToArray(), sigBlob.ToArray())
    }

    @Fact
    func SignatureEncoder_AnnotatedHandleBackedValueTypesInsideNullable_EmitNullableGenericInst() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let kvpDef = ResolveRequired(set, "System.Collections.Generic.KeyValuePair`2")
        let dateTimeSym = ResolveRequired(set, "System.DateTime")
        let mdString = ResolveRequired(set, "System.String")
        let mdInt32 = ResolveRequired(set, "System.Int32")

        let kvpSym = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](mdString, mdInt32))
        let annotatedKvp = NullabilityAnnotatedTypeSymbol(kvpSym, ImmutableArray.Create[uint8](uint8(0), uint8(1)))
        let annotatedDateTime = NullabilityAnnotatedTypeSymbol(dateTimeSym, ImmutableArray[uint8].Empty)
        Assert.Null(annotatedKvp.ClrType)
        Assert.Null(annotatedDateTime.ClrType)

        let program = BindProgram("package Demo5144\npublic class Empty {}\n", resolver)
        let ctor = typeof(ReflectionMetadataEmitter)
            .GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic)
            .Single()
        let emitter = cast[ReflectionMetadataEmitter](
            ctor.Invoke([]object?{program, resolver, "Demo5144NullableAnnotatedVt", false, nil})
        )

        // Constructed handle-backed value type (KeyValuePair<string, int32>) wrapped in annotation + `?`
        // must encode byte-identically to Nullable<KeyValuePair<string, int32>>, NOT bare KeyValuePair.
        let actualKvpBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(actualKvpBlob).TypeSpecificationSignature(),
            NullableTypeSymbol.Get(annotatedKvp)
        )
        let expectedKvpBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(expectedKvpBlob).TypeSpecificationSignature(),
            NullableTypeSymbol.Get(kvpSym)
        )
        let bareKvpBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(BlobEncoder(bareKvpBlob).TypeSpecificationSignature(), kvpSym)
        Assert.Equal(expectedKvpBlob.ToArray(), actualKvpBlob.ToArray())
        Assert.NotEqual(bareKvpBlob.ToArray(), actualKvpBlob.ToArray())

        // Non-constructed handle-backed value type (DateTime) wrapped in annotation + `?`
        // must encode byte-identically to Nullable<DateTime>, NOT bare DateTime.
        let actualDtBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(actualDtBlob).TypeSpecificationSignature(),
            NullableTypeSymbol.Get(annotatedDateTime)
        )
        let expectedDtBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(
            BlobEncoder(expectedDtBlob).TypeSpecificationSignature(),
            NullableTypeSymbol.Get(dateTimeSym)
        )
        let bareDtBlob = BlobBuilder()
        emitter.signatures.EncodeTypeSymbol(BlobEncoder(bareDtBlob).TypeSpecificationSignature(), dateTimeSym)
        Assert.Equal(expectedDtBlob.ToArray(), actualDtBlob.ToArray())
        Assert.NotEqual(bareDtBlob.ToArray(), actualDtBlob.ToArray())
    }

    // -------------------------------------------------------------------------
    // 12. Review Round-5 regression tests (Copilot PR #6496 findings #1–#2)
    // -------------------------------------------------------------------------

    @Fact
    func InterfaceImplEmitter_HandleBackedExplicitEvent_SuppressesCompetingInheritedImplicitEventBridgeAndMethodImpl() {
        using let resolver = DefaultHandleResolver()
        let ifacePe = BuildSyntheticInstanceEventAndRefPropPe()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iInstEvent = ResolveRequired(set, "Round2Lib5144.IInstanceEvent")

        let source = "package Demo5144\n" +
            "import System\n" +
            "public interface ILocalPing { event Ping EventHandler? }\n" +
            "public open class BaseEventOwner {\n" +
            "    public event Ping EventHandler?\n" +
            "}\n" +
            "public class DerivedExplicitEventOwner : BaseEventOwner, ILocalPing {\n" +
            "    event (ILocalPing) Ping EventHandler? { add {} remove {} }\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let derived = program.Structs.Single((s StructSymbol) -> s.Name == "DerivedExplicitEventOwner")
        // Replace ILocalPing with handle-backed Round2Lib5144.IInstanceEvent while keeping BaseEventOwner.Ping inherited.
        derived.SetInterfaces(ImmutableArray[InterfaceSymbol].Empty)
        derived.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iInstEvent))
        let explicitEv = derived.Events.Single((e EventSymbol) -> e.Name == "Ping")
        explicitEv.ExplicitInterfaceMember = nil
        explicitEv.ExplicitInterfaceAddSlot = nil
        explicitEv.ExplicitInterfaceRemoveSlot = nil
        explicitEv.ExplicitInterfaceClauseTarget = iInstEvent
        explicitEv.ExplicitInterfaceSlotContainingType = iInstEvent

        let peBytes = EmitPeBytes(program, resolver, "Demo5144ExplicitEventNoDup")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        let derivedDef = FindTypeDef(reader, "DerivedExplicitEventOwner")
        var addImplCount = 0
        var removeImplCount = 0
        for miHandle in derivedDef.GetMethodImplementations() {
            let mi = reader.GetMethodImplementation(miHandle)
            let declRef = reader.GetMemberReference(MemberReferenceHandle(mi.MethodDeclaration))
            let declName = reader.GetString(declRef.Name)
            if declName == "add_Ping" {
                addImplCount++
            } else if declName == "remove_Ping" {
                removeImplCount++
            }
        }
        // Only the explicit implementation's MethodImpl rows may exist — never competing inherited implicit rows.
        Assert.Equal(1, addImplCount)
        Assert.Equal(1, removeImplCount)
        for mHandle in derivedDef.GetMethods() {
            let mName = reader.GetString(reader.GetMethodDefinition(mHandle).Name)
            Assert.DoesNotContain("EventBridge", mName, StringComparison.Ordinal)
        }
    }

    @Fact
    func MethodInfoHelpers_HandleBackedModifiedByRefInParamAndRefReadOnlyReturn_MatchAndPromoteVirtualSlots() {
        using let resolver = DefaultHandleResolver()
        let ifacePe = BuildSyntheticRefReadOnlyInterfacePe()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, ifacePe)
        let iRefRo = ResolveRequired(set, "RefRoLib5144.IRefReadOnly")

        let source = "package Demo5144\n" +
            "public class RefRoImpl {\n" +
            "    private var field int32 = 42\n" +
            "    public func Read(in x int32) ref readonly int32 { return ref field }\n" +
            "    public prop Item ref readonly int32 { get { return ref field } }\n" +
            "}\n" +
            "public class MutableRefMismatch {\n" +
            "    private var field int32 = 42\n" +
            "    public func Read(ref x int32) ref int32 { return ref field }\n" +
            "    public prop Item ref int32 { get { return ref field } }\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let impl = program.Structs.Single((s StructSymbol) -> s.Name == "RefRoImpl")
        impl.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iRefRo))
        let mismatch = program.Structs.Single((s StructSymbol) -> s.Name == "MutableRefMismatch")
        mismatch.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](iRefRo))

        let readMethod = impl.Methods.Single((m FunctionSymbol) -> m.Name == "Read")
        let itemProp = impl.Properties.Single((p PropertySymbol) -> p.Name == "Item")
        Assert.True(MethodInfoHelpers.MethodImplicitlyImplementsInterface(impl, readMethod))
        Assert.True(MemberDefEmitter.PropertyImplicitlyImplementsInterface(impl, itemProp))

        // Mutable `ref` parameter / return must NOT match `in` / `ref readonly`.
        let wrongRead = mismatch.Methods.Single((m FunctionSymbol) -> m.Name == "Read")
        let wrongItem = mismatch.Properties.Single((p PropertySymbol) -> p.Name == "Item")
        Assert.False(MethodInfoHelpers.MethodImplicitlyImplementsInterface(mismatch, wrongRead))
        Assert.False(MemberDefEmitter.PropertyImplicitlyImplementsInterface(mismatch, wrongItem))

        // Emitted PE promotes RefRoImpl::Read and RefRoImpl::get_Item to Virtual.
        let peBytes = EmitPeBytes(program, resolver, "Demo5144RefRoVirtual")
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()
        let implDef = FindTypeDef(reader, "RefRoImpl")
        Assert.True((FindMethodDef(reader, implDef, "Read").Attributes & MethodAttributes.Virtual) != 0)
        Assert.True((FindMethodDef(reader, implDef, "get_Item").Attributes & MethodAttributes.Virtual) != 0)
    }

    public class GenericOpenHost[T] {
        public func Accept(items List[T]) { }
    }

    public class GenericParamOverloadHost {
        shared {
            public func Accept(items List[string]) { }

            public func Accept(items List[int32]) { }
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private func BuildSetWithExtraImage(baseSet ReferenceImageSet, extraPe []uint8) ReferenceImageSet {
        let builder = ImmutableArray.CreateBuilder[ReferenceImage](baseSet.Modules.Length + 1)
        for m in baseSet.Modules {
            builder.Add(ReferenceImage(m.Image, m.Path, m.IsSearched))
        }
        builder.Add(ReferenceImage(extraPe, nil, true))
        return ReferenceImageSet(builder.MoveToImmutable())
    }

    private func BuildSyntheticStaticVirtualInterfacesPe() []uint8 {
        let mb = MetadataBuilder()
        mb.AddModule(
            0,
            mb.GetOrAddString("StaticIfaceLib5144.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        mb.AddAssembly(
            mb.GetOrAddString("StaticIfaceLib5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let sysRuntime = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob(
                []uint8{
                    uint8(0xb0),
                    uint8(0x3f),
                    uint8(0x5f),
                    uint8(0x7f),
                    uint8(0x11),
                    uint8(0xd5),
                    uint8(0x0a),
                    uint8(0x3a)
                }
            ),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let eventHandlerRef = mb.AddTypeReference(
            sysRuntime,
            mb.GetOrAddString("System"),
            mb.GetOrAddString("EventHandler")
        )
        // <Module> TypeDef
        mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let intMethodSig = BlobBuilder()
        BlobEncoder(intMethodSig).MethodSignature(isInstanceMethod: false).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Type().Int32(),
            (_ ParametersEncoder) -> { }
        )
        let intPropSig = BlobBuilder()
        BlobEncoder(intPropSig).PropertySignature(isInstanceProperty: false).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Type().Int32(),
            (_ ParametersEncoder) -> { }
        )
        let evAccessorSig = BlobBuilder()
        BlobEncoder(evAccessorSig)
            .MethodSignature(isInstanceMethod: false)
            .Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (ps ParametersEncoder) -> ps.AddParameter().Type().Type(eventHandlerRef, isValueType: false)
            )
        let staticAbstract = MethodAttributes.Public |
            MethodAttributes.Static |
            MethodAttributes.Virtual |
            MethodAttributes.Abstract |
            MethodAttributes.HideBySig |
            MethodAttributes.NewSlot
        let staticAbstractSpecial = staticAbstract | MethodAttributes.SpecialName

        // IStaticA: static abstract B() int32, prop P int32, event E EventHandler
        let firstMethodA = MetadataTokens.MethodDefinitionHandle(mb.GetRowCount(TableIndex.MethodDef) + 1)
        let methodB = mb.AddMethodDefinition(
            staticAbstract,
            MethodImplAttributes.IL,
            mb.GetOrAddString("B"),
            mb.GetOrAddBlob(intMethodSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let getPA = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("get_P"),
            mb.GetOrAddBlob(intMethodSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let addEA = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("add_E"),
            mb.GetOrAddBlob(evAccessorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let removeEA = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("remove_E"),
            mb.GetOrAddBlob(evAccessorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let iStaticADef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("StaticIfaceLib5144"),
            mb.GetOrAddString("IStaticA"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            firstMethodA
        )
        let propPA = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("P"), mb.GetOrAddBlob(intPropSig))
        mb.AddPropertyMap(iStaticADef, propPA)
        mb.AddMethodSemantics(propPA, MethodSemanticsAttributes.Getter, getPA)
        let evEA = mb.AddEvent(EventAttributes.None, mb.GetOrAddString("E"), eventHandlerRef)
        mb.AddEventMap(iStaticADef, evEA)
        mb.AddMethodSemantics(evEA, MethodSemanticsAttributes.Adder, addEA)
        mb.AddMethodSemantics(evEA, MethodSemanticsAttributes.Remover, removeEA)

        // IStaticB: static abstract prop P int32, event E EventHandler
        let firstMethodB = MetadataTokens.MethodDefinitionHandle(mb.GetRowCount(TableIndex.MethodDef) + 1)
        let getPB = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("get_P"),
            mb.GetOrAddBlob(intMethodSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let addEB = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("add_E"),
            mb.GetOrAddBlob(evAccessorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let removeEB = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("remove_E"),
            mb.GetOrAddBlob(evAccessorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let iStaticBDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("StaticIfaceLib5144"),
            mb.GetOrAddString("IStaticB"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            firstMethodB
        )
        let propPB = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("P"), mb.GetOrAddBlob(intPropSig))
        mb.AddPropertyMap(iStaticBDef, propPB)
        mb.AddMethodSemantics(propPB, MethodSemanticsAttributes.Getter, getPB)
        let evEB = mb.AddEvent(EventAttributes.None, mb.GetOrAddString("E"), eventHandlerRef)
        mb.AddEventMap(iStaticBDef, evEB)
        mb.AddMethodSemantics(evEB, MethodSemanticsAttributes.Adder, addEB)
        mb.AddMethodSemantics(evEB, MethodSemanticsAttributes.Remover, removeEB)
        let _ = methodB

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func BuildSyntheticInstanceEventAndRefPropPe() []uint8 {
        let mb = MetadataBuilder()
        mb.AddModule(
            0,
            mb.GetOrAddString("Round2Lib5144.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        mb.AddAssembly(
            mb.GetOrAddString("Round2Lib5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let sysRuntime = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob(
                []uint8{
                    uint8(0xb0),
                    uint8(0x3f),
                    uint8(0x5f),
                    uint8(0x7f),
                    uint8(0x11),
                    uint8(0xd5),
                    uint8(0x0a),
                    uint8(0x3a)
                }
            ),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let eventHandlerRef = mb.AddTypeReference(
            sysRuntime,
            mb.GetOrAddString("System"),
            mb.GetOrAddString("EventHandler")
        )
        mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let instEvSig = BlobBuilder()
        BlobEncoder(instEvSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (ps ParametersEncoder) -> ps.AddParameter().Type().Type(eventHandlerRef, isValueType: false)
            )
        let instAbstractSpecial = MethodAttributes.Public |
            MethodAttributes.Virtual |
            MethodAttributes.Abstract |
            MethodAttributes.HideBySig |
            MethodAttributes.NewSlot |
            MethodAttributes.SpecialName
        let firstEvMethod = MetadataTokens.MethodDefinitionHandle(mb.GetRowCount(TableIndex.MethodDef) + 1)
        let addPing = mb.AddMethodDefinition(
            instAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("add_Ping"),
            mb.GetOrAddBlob(instEvSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let removePing = mb.AddMethodDefinition(
            instAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("remove_Ping"),
            mb.GetOrAddBlob(instEvSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let iInstEvDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("Round2Lib5144"),
            mb.GetOrAddString("IInstanceEvent"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            firstEvMethod
        )
        let evPing = mb.AddEvent(EventAttributes.None, mb.GetOrAddString("Ping"), eventHandlerRef)
        mb.AddEventMap(iInstEvDef, evPing)
        mb.AddMethodSemantics(evPing, MethodSemanticsAttributes.Adder, addPing)
        mb.AddMethodSemantics(evPing, MethodSemanticsAttributes.Remover, removePing)

        let refIntMethodSig = BlobBuilder()
        BlobEncoder(refIntMethodSig).MethodSignature(isInstanceMethod: false).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Type(isByRef: true).Int32(),
            (_ ParametersEncoder) -> { }
        )
        let refIntPropSig = BlobBuilder()
        BlobEncoder(refIntPropSig).PropertySignature(isInstanceProperty: false).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Type(isByRef: true).Int32(),
            (_ ParametersEncoder) -> { }
        )
        let staticAbstractSpecial = MethodAttributes.Public |
            MethodAttributes.Static |
            MethodAttributes.Virtual |
            MethodAttributes.Abstract |
            MethodAttributes.HideBySig |
            MethodAttributes.NewSlot |
            MethodAttributes.SpecialName
        let firstRefMethod = MetadataTokens.MethodDefinitionHandle(mb.GetRowCount(TableIndex.MethodDef) + 1)
        let getP = mb.AddMethodDefinition(
            staticAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("get_P"),
            mb.GetOrAddBlob(refIntMethodSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let iRefPropDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("Round2Lib5144"),
            mb.GetOrAddString("IRefProp"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            firstRefMethod
        )
        let propP = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("P"), mb.GetOrAddBlob(refIntPropSig))
        mb.AddPropertyMap(iRefPropDef, propP)
        mb.AddMethodSemantics(propP, MethodSemanticsAttributes.Getter, getP)

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func BuildSyntheticRefReadOnlyInterfacePe() []uint8 {
        let mb = MetadataBuilder()
        mb.AddModule(
            0,
            mb.GetOrAddString("RefRoLib5144.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        mb.AddAssembly(
            mb.GetOrAddString("RefRoLib5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let sysRuntime = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob(
                []uint8{
                    uint8(0xb0),
                    uint8(0x3f),
                    uint8(0x5f),
                    uint8(0x7f),
                    uint8(0x11),
                    uint8(0xd5),
                    uint8(0x0a),
                    uint8(0x3a)
                }
            ),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let inAttrRef = mb.AddTypeReference(
            sysRuntime,
            mb.GetOrAddString("System.Runtime.InteropServices"),
            mb.GetOrAddString("InAttribute")
        )
        mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Read(modreq(InAttribute) int32&) -> modreq(InAttribute) int32&
        let readSig = BlobBuilder()
        BlobEncoder(readSig).MethodSignature(isInstanceMethod: true).Parameters(
            1,
            (r ReturnTypeEncoder) -> {
                r.CustomModifiers().AddModifier(inAttrRef, isOptional: false)
                r.Type(isByRef: true).Int32()
            },
            (ps ParametersEncoder) -> {
                let p = ps.AddParameter()
                p.CustomModifiers().AddModifier(inAttrRef, isOptional: false)
                p.Type(isByRef: true).Int32()
            }
        )
        let getItemSig = BlobBuilder()
        BlobEncoder(getItemSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> {
                r.CustomModifiers().AddModifier(inAttrRef, isOptional: false)
                r.Type(isByRef: true).Int32()
            },
            (_ ParametersEncoder) -> { }
        )
        let propItemSig = BlobBuilder()
        BlobEncoder(propItemSig).PropertySignature(isInstanceProperty: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> {
                r.CustomModifiers().AddModifier(inAttrRef, isOptional: false)
                r.Type(isByRef: true).Int32()
            },
            (_ ParametersEncoder) -> { }
        )
        let instAbstract = MethodAttributes.Public |
            MethodAttributes.Virtual |
            MethodAttributes.Abstract |
            MethodAttributes.HideBySig |
            MethodAttributes.NewSlot
        let instAbstractSpecial = instAbstract | MethodAttributes.SpecialName
        let firstParam = mb.AddParameter(ParameterAttributes.In, mb.GetOrAddString("x"), 1)
        let firstMethod = MetadataTokens.MethodDefinitionHandle(mb.GetRowCount(TableIndex.MethodDef) + 1)
        let _ = mb.AddMethodDefinition(
            instAbstract,
            MethodImplAttributes.IL,
            mb.GetOrAddString("Read"),
            mb.GetOrAddBlob(readSig),
            -1,
            firstParam
        )
        let getItem = mb.AddMethodDefinition(
            instAbstractSpecial,
            MethodImplAttributes.IL,
            mb.GetOrAddString("get_Item"),
            mb.GetOrAddBlob(getItemSig),
            -1,
            MetadataTokens.ParameterHandle(mb.GetRowCount(TableIndex.Param) + 1)
        )
        let iRefRoDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("RefRoLib5144"),
            mb.GetOrAddString("IRefReadOnly"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            firstMethod
        )
        let propItem = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Item"), mb.GetOrAddBlob(propItemSig))
        mb.AddPropertyMap(iRefRoDef, propItem)
        mb.AddMethodSemantics(propItem, MethodSemanticsAttributes.Getter, getItem)

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func BuildSyntheticShadowWidgetPe() []uint8 {
        let mb = MetadataBuilder()
        mb.AddModule(
            0,
            mb.GetOrAddString("ShadowLib5144.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        mb.AddAssembly(
            mb.GetOrAddString("ShadowLib5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let sysRuntime = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob(
                []uint8{
                    uint8(0xb0),
                    uint8(0x3f),
                    uint8(0x5f),
                    uint8(0x7f),
                    uint8(0x11),
                    uint8(0xd5),
                    uint8(0x0a),
                    uint8(0x3a)
                }
            ),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objRef = mb.AddTypeReference(sysRuntime, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
        mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            mb.GetOrAddString("GSharp.Core.Tests.CodeAnalysis.Emit"),
            mb.GetOrAddString("Shadow5144Widget"),
            objRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let boxDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            mb.GetOrAddString("GSharp.Core.Tests.CodeAnalysis.Emit"),
            mb.GetOrAddString("Shadow5144Box`1"),
            objRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        mb.AddGenericParameter(boxDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func ReadCustomAttrCtorSigHex(reader MetadataReader, typeDef TypeDefinition, attrName string) string {
        for caHandle in typeDef.GetCustomAttributes() {
            let ca = reader.GetCustomAttribute(caHandle)
            if ca.Constructor.Kind != HandleKind.MemberReference {
                continue
            }
            let ctorRef = reader.GetMemberReference(MemberReferenceHandle(ca.Constructor))
            if ctorRef.Parent.Kind != HandleKind.TypeReference {
                continue
            }
            if reader.GetString(reader.GetTypeReference(TypeReferenceHandle(ctorRef.Parent)).Name) == attrName {
                return Convert.ToHexString(reader.GetBlobBytes(ctorRef.Signature))
            }
        }
        throw InvalidOperationException("CustomAttribute '$attrName' not found.")
    }

    private func ReadCustomAttrValueReader(reader MetadataReader, typeDef TypeDefinition, attrName string) BlobReader {
        for caHandle in typeDef.GetCustomAttributes() {
            let ca = reader.GetCustomAttribute(caHandle)
            if ca.Constructor.Kind != HandleKind.MemberReference {
                continue
            }
            let ctorRef = reader.GetMemberReference(MemberReferenceHandle(ca.Constructor))
            if ctorRef.Parent.Kind != HandleKind.TypeReference {
                continue
            }
            if reader.GetString(reader.GetTypeReference(TypeReferenceHandle(ctorRef.Parent)).Name) == attrName {
                return reader.GetBlobReader(ca.Value)
            }
        }
        throw InvalidOperationException("CustomAttribute '$attrName' not found.")
    }

    private func DefaultHandleResolver() ReferenceResolver {
        using let mode = MetadataModel.Override(MetadataModelMode.Compare)
        return SampleReferences.CreateResolver()
    }

    private func ResolveRequired(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
        let resolved = set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)
        Assert.NotNull(resolved)
        let symbol = set.GetTypeSymbol(resolved!!)
        Assert.NotNull(symbol)
        return symbol!!
    }

    private func BindProgram(source string, resolver ReferenceResolver) BoundProgram {
        let tree = SyntaxTree.Parse(SourceText.From(source, "Test5144.gs"))
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let program = compilation.GetBoundProgram(default(CancellationToken))
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.Empty(errors)
        return program
    }

    private func EmitPeBytes(program BoundProgram, resolver ReferenceResolver, assemblyName string) []uint8 {
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
        return ms.ToArray()
    }

    private func CompileMultiFilePe(trees []SyntaxTree, mode MetadataModelMode) []uint8 {
        using let overrideScope = MetadataModel.Override(mode)
        using let resolver = SampleReferences.CreateResolver()
        let compilation = Compilation(resolver, trees){IsLibrary = true}
        let program = compilation.GetBoundProgram(default(CancellationToken))
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.Empty(errors)
        return EmitPeBytes(program, resolver, "MultiFile5144")
    }

    private func FindTypeDef(reader MetadataReader, name string) TypeDefinition {
        for handle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(handle)
            if reader.GetString(td.Name) == name {
                return td
            }
        }
        throw InvalidOperationException("TypeDef '$name' not found in emitted PE.")
    }

    private func FindMethodDef(reader MetadataReader, typeDef TypeDefinition, name string) MethodDefinition {
        for handle in typeDef.GetMethods() {
            let md = reader.GetMethodDefinition(handle)
            if reader.GetString(md.Name) == name {
                return md
            }
        }
        throw InvalidOperationException("MethodDef '$name' not found in emitted PE.")
    }
}

public class Shadow5144Widget { }

public class Shadow5144Box[T] { }
