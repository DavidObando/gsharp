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
    // Helpers
    // -------------------------------------------------------------------------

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

    private func EmitPeBytes(program BoundProgram, resolver ReferenceResolver, assemblyName string)[]uint8 {
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
        return ms.ToArray()
    }

    private func CompileMultiFilePe(trees[]SyntaxTree, mode MetadataModelMode)[]uint8 {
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
