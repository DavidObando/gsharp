// <copyright file="Issue5144DeclarationBinderHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharpBinder = GSharp.Core.CodeAnalysis.Binding.Binder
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

/// ADR-0209 PR 6e-ii (#5144): regression guard and handle-backed (`ClrType == nil`) behavioral tests
/// covering all `DeclarationBinder*.gs` partials, `KnownAttributes.gs`, and `DeclarationBinderHandleQueries.gs`.
open class Issue5144DeclarationBinderHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_All_DeclarationBinder_Files_KnownAttributes_And_Helper() {
        let offenders = List[string]()
        var scannedFiles = 0

        let bindingDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis", "Binding")
        let incrementalDir = Path.Combine(bindingDir, "Incremental")
        let files = Directory
            .GetFiles(bindingDir, "DeclarationBinder*.gs", SearchOption.TopDirectoryOnly)
            .Concat(Directory.GetFiles(incrementalDir, "DeclarationBinder*.gs", SearchOption.TopDirectoryOnly))
            .Concat([]string{Path.Combine(bindingDir, "KnownAttributes.gs")})
            .OrderBy((p string) -> p, StringComparer.Ordinal)
            .ToArray()

        for file in files {
            Assert.True(File.Exists(file), "Expected source file not found: $file")
            scannedFiles++
            ScanFileForClrType(file, offenders)
        }

        Assert.Equal(10, scannedFiles)
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6e-ii regression: found ${offenders.Count} `ClrType` code reference(s) in DeclarationBinder*/KnownAttributes:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. KnownAttributes over handle-backed symbols (`ClrType == nil`)
    // -------------------------------------------------------------------------

    @Fact
    func KnownAttributes_Recognizes_HandleBacked_Bcl_Attributes_And_Rejects_NonPlatform_UnscopedRef() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let obsoleteDef = RequireType(coreLib, "System.ObsoleteAttribute")
        let dllImportDef = RequireType(coreLib, "System.Runtime.InteropServices.DllImportAttribute")
        let libImportDef = RequireType(coreLib, "System.Runtime.InteropServices.LibraryImportAttribute")
        let structLayoutDef = RequireType(coreLib, "System.Runtime.InteropServices.StructLayoutAttribute")
        let fieldOffsetDef = RequireType(coreLib, "System.Runtime.InteropServices.FieldOffsetAttribute")
        let marshalAsDef = RequireType(coreLib, "System.Runtime.InteropServices.MarshalAsAttribute")
        let methodImplDef = RequireType(coreLib, "System.Runtime.CompilerServices.MethodImplAttribute")
        let conditionalDef = RequireType(coreLib, "System.Diagnostics.ConditionalAttribute")
        let notNullWhenDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.NotNullWhenAttribute")
        let maybeNullWhenDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute")
        let memberNotNullDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.MemberNotNullAttribute")
        let memberNotNullWhenDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.MemberNotNullWhenAttribute")
        let allowNullDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.AllowNullAttribute")
        let unscopedRefDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.UnscopedRefAttribute")
        let callerLineDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallerLineNumberAttribute")
        let callerPathDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallerFilePathAttribute")
        let callerMemberDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallerMemberNameAttribute")
        let callerArgDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallerArgumentExpressionAttribute")
        let indexerNameDef = RequireType(coreLib, "System.Runtime.CompilerServices.IndexerNameAttribute")
        let enumCancelDef = RequireType(coreLib, "System.Runtime.CompilerServices.EnumeratorCancellationAttribute")
        let unmanagedFpDef = RequireType(coreLib, "System.Runtime.InteropServices.UnmanagedFunctionPointerAttribute")
        let suppressGcDef = RequireType(coreLib, "System.Runtime.InteropServices.SuppressGCTransitionAttribute")
        let extensionDef = RequireType(coreLib, "System.Runtime.CompilerServices.ExtensionAttribute")

        Assert.Null(obsoleteDef.ClrType)
        Assert.Null(unscopedRefDef.ClrType)
        Assert.Null(dllImportDef.ClrType)

        Assert.True(KnownAttributes.IsObsolete(MakeBoundAttr(obsoleteDef)))
        Assert.True(KnownAttributes.IsDllImport(MakeBoundAttr(dllImportDef)))
        Assert.True(KnownAttributes.IsLibraryImport(MakeBoundAttr(libImportDef)))
        Assert.True(KnownAttributes.IsStructLayout(MakeBoundAttr(structLayoutDef)))
        Assert.True(KnownAttributes.IsFieldOffset(MakeBoundAttr(fieldOffsetDef)))
        Assert.True(KnownAttributes.IsMarshalAs(MakeBoundAttr(marshalAsDef)))
        Assert.True(KnownAttributes.IsMethodImpl(MakeBoundAttr(methodImplDef)))
        Assert.True(KnownAttributes.IsPseudoCustomAttribute(MakeBoundAttr(structLayoutDef)))
        Assert.True(KnownAttributes.IsPseudoCustomAttribute(MakeBoundAttr(methodImplDef)))
        Assert.False(KnownAttributes.IsPseudoCustomAttribute(MakeBoundAttr(obsoleteDef)))
        Assert.True(KnownAttributes.IsConditional(MakeBoundAttr(conditionalDef)))
        Assert.True(KnownAttributes.IsNotNullWhen(MakeBoundAttr(notNullWhenDef)))
        Assert.True(KnownAttributes.IsMaybeNullWhen(MakeBoundAttr(maybeNullWhenDef)))
        Assert.True(KnownAttributes.IsMemberNotNull(MakeBoundAttr(memberNotNullDef)))
        Assert.True(KnownAttributes.IsMemberNotNullWhen(MakeBoundAttr(memberNotNullWhenDef)))
        Assert.True(KnownAttributes.HasAllowNull(ImmutableArray.Create(MakeBoundAttr(allowNullDef))))
        Assert.True(KnownAttributes.IsUnscopedRef(MakeBoundAttr(unscopedRefDef)))
        Assert.True(KnownAttributes.IsCallerLineNumber(MakeBoundAttr(callerLineDef)))
        Assert.True(KnownAttributes.IsCallerFilePath(MakeBoundAttr(callerPathDef)))
        Assert.True(KnownAttributes.IsCallerMemberName(MakeBoundAttr(callerMemberDef)))
        Assert.True(KnownAttributes.IsCallerArgumentExpression(MakeBoundAttr(callerArgDef)))
        Assert.True(KnownAttributes.IsEnumeratorCancellation(MakeBoundAttr(enumCancelDef)))
        Assert.True(KnownAttributes.IsUnmanagedFunctionPointer(MakeBoundAttr(unmanagedFpDef)))
        Assert.True(KnownAttributes.IsLibraryImportInnerMethodAttribute(MakeBoundAttr(suppressGcDef)))
        Assert.True(KnownAttributes.IsReservedForCompiler(extensionDef))
        Assert.False(KnownAttributes.IsReservedForCompiler(obsoleteDef))

        let indexerAttr = MakeBoundAttr(
            indexerNameDef,
            ImmutableArray.Create(BoundAttributeArgument(nil, "CustomItem", TypeSymbol.String))
        )
        Assert.True(KnownAttributes.TryGetIndexerName(ImmutableArray.Create(indexerAttr), out var customIndexerName))
        Assert.Equal("CustomItem", customIndexerName)

        // Spoofed UnscopedRefAttribute from a non-platform assembly must be rejected (ADR-0184 / #4584).
        let spoofedImage = BuildSimpleClassImage(
            "SpoofedUnscopedAsm5144",
            "System.Diagnostics.CodeAnalysis",
            "UnscopedRefAttribute"
        )
        let spoofedSet = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(spoofedImage, nil, true)))
        let spoofedUnscoped = spoofedSet.GetTypeSymbol(
            spoofedSet.TryResolveNameInAssembly(
                "SpoofedUnscopedAsm5144",
                "System.Diagnostics.CodeAnalysis.UnscopedRefAttribute"
            )!!
        )!!
        Assert.Null(spoofedUnscoped.ClrType)
        Assert.False(KnownAttributes.IsUnscopedRefType(spoofedUnscoped))
        Assert.False(KnownAttributes.IsUnscopedRef(MakeBoundAttr(spoofedUnscoped)))
    }

    @Fact
    func KnownAttributes_GetAttributeUsage_Decodes_HandleBacked_Blob_And_Inheritance() {
        let libBytes = EmitGSharpLibraryImage("AttrUsageLib5144", `
            package AttrUsageLib5144
            import System

            @AttributeUsage(AttributeTargets.Method | AttributeTargets.Property, AllowMultiple = true)
            open class MethodMultiAttribute : Attribute {
                init() {}
            }

            class DerivedInheritsAttribute : MethodMultiAttribute {
                init() : base() {}
            }

            @AttributeUsage(AttributeTargets.Class, AllowMultiple = true, Inherited = false)
            open class ClassOnlyNoInheritAttribute : Attribute {
                init() {}
            }

            class DerivedNoInheritAttribute : ClassOnlyNoInheritAttribute {
                init() : base() {}
            }
            `)

        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("AttrUsageLib5144")!!

        let methodMulti = RequireType(mod, "AttrUsageLib5144.MethodMultiAttribute")
        let derivedInherits = RequireType(mod, "AttrUsageLib5144.DerivedInheritsAttribute")
        let classNoInherit = RequireType(mod, "AttrUsageLib5144.ClassOnlyNoInheritAttribute")
        let derivedNoInherit = RequireType(mod, "AttrUsageLib5144.DerivedNoInheritAttribute")

        Assert.Null(methodMulti.ClrType)
        Assert.Null(derivedInherits.ClrType)
        Assert.Null(classNoInherit.ClrType)
        Assert.Null(derivedNoInherit.ClrType)

        KnownAttributes.GetAttributeUsage(methodMulti, out var validOn1, out var allowMulti1)
        Assert.Equal(AttributeTargets.Method | AttributeTargets.Property, validOn1)
        Assert.True(allowMulti1)

        KnownAttributes.GetAttributeUsage(derivedInherits, out var validOn2, out var allowMulti2)
        Assert.Equal(AttributeTargets.Method | AttributeTargets.Property, validOn2)
        Assert.True(allowMulti2)

        KnownAttributes.GetAttributeUsage(classNoInherit, out var validOn3, out var allowMulti3)
        Assert.Equal(AttributeTargets.Class, validOn3)
        Assert.True(allowMulti3)

        KnownAttributes.GetAttributeUsage(derivedNoInherit, out var validOn4, out var allowMulti4)
        Assert.Equal(AttributeTargets.All, validOn4)
        Assert.False(allowMulti4)
    }

    // -------------------------------------------------------------------------
    // 3. DeclarationBinder.Attributes over handle-backed symbols (`ClrType == nil`)
    // -------------------------------------------------------------------------

    @Fact
    func Attributes_Validate_HandleBacked_Parameter_Types_ConstructedNestedEnums_Arrays_And_Ctors() {
        let libBytes = EmitGSharpLibraryImage("AttrShapesLib5144", `
            package AttrShapesLib5144
            import System

            enum Kind {
                A = 1,
                B = 2
            }

            class GoodAttr : Attribute {
                init(label string, kind Kind) {}
            }

            class NotAnAttr {
                init() {}
            }
            `)
        let nestedEnumAndBadAttrBytes = BuildNestedByteEnumAndBadAttrImage("AttrMetaShapes5144")

        let set = BuildImageSetWithCustomImages(libBytes, nestedEnumAndBadAttrBytes)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let customMod = set.FindModule("AttrShapesLib5144")!!
        let metaMod = set.FindModule("AttrMetaShapes5144")!!

        let int32Def = RequireType(coreLib, "System.Int32")
        let stringDef = RequireType(coreLib, "System.String")
        let objectDef = RequireType(coreLib, "System.Object")
        let typeDef = RequireType(coreLib, "System.Type")
        let nintDef = RequireType(coreLib, "System.IntPtr")
        let decimalDef = RequireType(coreLib, "System.Decimal")
        let dateTimeDef = RequireType(coreLib, "System.DateTime")
        let dayOfWeekDef = RequireType(coreLib, "System.DayOfWeek")
        let isExternalInitDef = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")

        let kindDef = RequireType(customMod, "AttrShapesLib5144.Kind")
        let goodAttr = RequireType(customMod, "AttrShapesLib5144.GoodAttr")
        let notAnAttr = RequireType(customMod, "AttrShapesLib5144.NotAnAttr")

        let outerDef = RequireType(metaMod, "N5144.Outer`1")
        let nestedColorDef = RequireType(metaMod, "N5144.Outer`1+Color")
        let constructedOuter = set.GetConstructed(outerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let constructedNestedColor = set.GetConstructed(
            nestedColorDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let badDateAttr = RequireType(metaMod, "N5144.BadDateAttr")

        Assert.Null(int32Def.ClrType)
        Assert.Null(constructedNestedColor.ClrType)
        Assert.Null(goodAttr.ClrType)
        Assert.Null(badDateAttr.ClrType)

        // Valid scalar & 1D SZ array shapes.
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(int32Def))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(stringDef))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(objectDef))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(typeDef))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(dayOfWeekDef))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(kindDef))
        Assert.True(DeclarationBinder.IsValidAttributeParameterType(constructedNestedColor))
        Assert.True(
            DeclarationBinder.IsValidAttributeParameterType(
                MetadataArrayTypeSymbol(int32Def, isVector: true, ownerImageSet: set)
            )
        )
        Assert.True(
            DeclarationBinder.IsValidAttributeParameterType(
                MetadataArrayTypeSymbol(constructedNestedColor, isVector: true, ownerImageSet: set)
            )
        )

        // Invalid shapes: Nullable<V>, modified Nullable<V>, nint, decimal, DateTime, non-vector rank-1, rectangular 2D.
        let nullableInt = NullableTypeSymbol.Get(int32Def)
        let modNullableInt = MetadataModifiedTypeSymbol(
            nullableInt,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInitDef, isRequired: true))
        )
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(nullableInt))
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(modNullableInt))
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(NullableTypeSymbol.Get(dayOfWeekDef)))
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(nintDef))
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(decimalDef))
        Assert.False(DeclarationBinder.IsValidAttributeParameterType(dateTimeDef))
        Assert.False(
            DeclarationBinder.IsValidAttributeParameterType(
                MetadataArrayTypeSymbol(int32Def, isVector: false, ownerImageSet: set)
            )
        )
        Assert.False(
            DeclarationBinder.IsValidAttributeParameterType(RectangularArrayTypeSymbol.Get(TypeSymbol.Char, 2))
        )

        // DerivesFromSystemAttribute & container element type mapping (byte nested enum -> uint8).
        Assert.True(DeclarationBinderHandleQueries.DerivesFromSystemAttribute(goodAttr))
        Assert.True(DeclarationBinderHandleQueries.DerivesFromSystemAttribute(badDateAttr))
        Assert.False(DeclarationBinderHandleQueries.DerivesFromSystemAttribute(notAnAttr))
        Assert.True(
            DeclarationBinderHandleQueries.TryResolveRuntimeContainerElementType(
                constructedNestedColor,
                out var byteContainer
            )
        )
        Assert.True(byteContainer.IsSameAs(typeof(uint8)))
        Assert.True(
            DeclarationBinderHandleQueries.TryResolveRuntimeContainerElementType(kindDef, out var kindContainer)
        )
        Assert.True(kindContainer.IsSameAs(typeof(int32)))

        // Nested metadata type resolution preserves enclosing type arguments.
        Assert.True(
            DeclarationBinderHandleQueries.TryResolveNestedMetadataType(
                constructedOuter,
                "Color",
                preferredArity: -1,
                consumerAssemblyName: nil,
                out var resolvedNested
            )
        )
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(resolvedNested, constructedNestedColor))

        // Constructor parameter name discovery & invalid-ctor-parameter diagnostic (GS0585).
        Assert.True(DeclarationBinderHandleQueries.IsMetadataAttributeConstructorParameterName(goodAttr, "label"))
        Assert.True(DeclarationBinderHandleQueries.IsMetadataAttributeConstructorParameterName(goodAttr, "kind"))
        Assert.False(DeclarationBinderHandleQueries.IsMetadataAttributeConstructorParameterName(goodAttr, "missing"))

        let diagBag = DiagnosticBag()
        let dummyLoc = TextLocation(SourceText.From("class C {}"), TextSpan(0, 5))
        let goodBound = MakeBoundAttr(
            goodAttr,
            ImmutableArray.Create(
                BoundAttributeArgument(nil, "ok", TypeSymbol.String),
                BoundAttributeArgument(nil, 1, kindDef)
            )
        )
        Assert.True(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                goodAttr,
                goodBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                diagBag
            )
        )
        Assert.Empty(diagBag)

        let badBound = MakeBoundAttr(
            badDateAttr,
            ImmutableArray.Create(BoundAttributeArgument(nil, 0, TypeSymbol.Int32))
        )
        Assert.False(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                badDateAttr,
                badBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                diagBag
            )
        )
        Assert.Contains(diagBag, (d Diagnostic) -> d.Id == "GS0585")
    }

    // -------------------------------------------------------------------------
    // 4. DeclarationBinder.InterfaceVerification over handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func InterfaceVerification_ClrTypeImplementsInterface_Handles_SourceArgs_And_DistinctAssemblies() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let enumerableDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")

        let localWidget = MakeSourceClass("LocalWidget5144", ImmutableArray[TypeSymbol].Empty)
        let otherWidget = MakeSourceClass("OtherWidget5144", ImmutableArray[TypeSymbol].Empty)
        let ctx = CompilationImportContext(set)

        let listOfLocal = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](localWidget))
        let enumOfLocal = ctx.GetConstructed(enumerableDef, ImmutableArray.Create[TypeSymbol](localWidget))
        let enumOfOther = ctx.GetConstructed(enumerableDef, ImmutableArray.Create[TypeSymbol](otherWidget))
        let enumOfObject = set.GetConstructed(enumerableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))

        Assert.Null(listOfLocal.ClrType)
        Assert.Null(enumOfLocal.ClrType)

        Assert.True(DeclarationBinder.ClrTypeImplementsInterface(listOfLocal, enumOfLocal))
        Assert.False(DeclarationBinder.ClrTypeImplementsInterface(listOfLocal, enumOfOther))
        Assert.False(DeclarationBinder.ClrTypeImplementsInterface(listOfLocal, enumOfObject))

        // Assembly-aware identity: identical names in two assemblies must NOT match across assemblies.
        let asmA = EmitGSharpLibraryImage("IfaceAsmA5144", `
            package N5144
            interface IBox {
                func Get() int32;
            }
            open class BoxImpl : IBox {
                func Get() int32 -> 1
            }
            `)
        let asmB = EmitGSharpLibraryImage("IfaceAsmB5144", `
            package N5144
            interface IBox {
                func Get() int32;
            }
            `)
        let twoSet = BuildImageSetWithCustomImages(asmA, asmB)
        let modA = twoSet.FindModule("IfaceAsmA5144")!!
        let modB = twoSet.FindModule("IfaceAsmB5144")!!

        let implA = RequireType(modA, "N5144.BoxImpl")
        let ifaceA = RequireType(modA, "N5144.IBox")
        let ifaceB = RequireType(modB, "N5144.IBox")
        Assert.Null(implA.ClrType)
        Assert.Null(ifaceA.ClrType)
        Assert.Null(ifaceB.ClrType)

        Assert.True(DeclarationBinder.ClrTypeImplementsInterface(implA, ifaceA))
        Assert.False(DeclarationBinder.ClrTypeImplementsInterface(implA, ifaceB))
    }

    @Fact
    func InterfaceVerification_Verifies_HandleBacked_Implicit_Explicit_StaticVirtual_RefKinds_And_InheritedBase() {
        let libBytes = EmitGSharpLibraryImage("VerifyLib5144", `
            package VerifyLib5144
            import System

            interface IWorker {
                func Work(x int32) string;
            }

            interface IRefContract {
                func Peek(in value int32) ref readonly int32;
            }

            interface IInitContract {
                prop Tag string { get; init; }
            }

            interface IStaticFactory {
                shared {
                    func Create() int32;
                }
            }

            interface IGenericBox[T] {
                func Inspect(item T) int32;
            }

            open class BaseGeneric[T] : IGenericBox[T] {
                init() {}
                func Inspect(item T) int32 -> 42
            }
            `)

        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("VerifyLib5144")!!
        let iWorker = RequireType(mod, "VerifyLib5144.IWorker")
        let iRef = RequireType(mod, "VerifyLib5144.IRefContract")
        let iInit = RequireType(mod, "VerifyLib5144.IInitContract")
        let iStatic = RequireType(mod, "VerifyLib5144.IStaticFactory")
        let iGenBoxDef = RequireType(mod, "VerifyLib5144.IGenericBox`1")
        let baseGenDef = RequireType(mod, "VerifyLib5144.BaseGeneric`1")

        Assert.Null(iWorker.ClrType)
        Assert.Null(iRef.ClrType)
        Assert.Null(iInit.ClrType)
        Assert.Null(iStatic.ClrType)

        // 1) Missing method on handle-backed IWorker reports GS0187; adding implicit impl passes.
        let missingWorker = MakeSourceClass("MissingWorker", ImmutableArray.Create[TypeSymbol](iWorker))
        let missingDiags = RunInterfaceVerification(missingWorker)
        Assert.Contains(missingDiags, (d Diagnostic) -> d.Id == "GS0187")

        let goodWorker = MakeSourceClass("GoodWorker", ImmutableArray.Create[TypeSymbol](iWorker))
        goodWorker.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Work",
                    ImmutableArray.Create(ParameterSymbol("x", TypeSymbol.Int32)),
                    TypeSymbol.String,
                    Accessibility.Public
                )
            )
        )
        Assert.Empty(RunInterfaceVerification(goodWorker))

        // 2) Explicit interface implementation on handle-backed IWorker resolves & passes.
        let explicitWorker = MakeSourceClass("ExplicitWorker", ImmutableArray.Create[TypeSymbol](iWorker))
        let explicitDeclTree = SyntaxTree.Parse(
            SourceText.From(
                "package VerifyTest\nclass ExplicitWorker { func (IWorker) Work(x int32) string -> \"\" }",
                "explicit.gs"
            )
        )
        let explicitDecl = explicitDeclTree.Root.Members.OfType[StructDeclarationSyntax]().First().Methods[0]
        let explicitMethod = MakeMethod(
            "Work",
            ImmutableArray.Create(ParameterSymbol("x", TypeSymbol.Int32)),
            TypeSymbol.String,
            Accessibility.Private,
            declaration: explicitDecl
        )
        explicitMethod.ExplicitInterfaceClauseTarget = iWorker
        explicitWorker.SetMethods(ImmutableArray.Create(explicitMethod))
        Assert.Empty(RunInterfaceVerification(explicitWorker))
        Assert.Equal(iWorker, explicitMethod.ExplicitInterfaceSlotContainingType)

        // Mismatched explicit signature on handle-backed IWorker reports GS0494.
        let badExplicitWorker = MakeSourceClass("BadExplicitWorker", ImmutableArray.Create[TypeSymbol](iWorker))
        let badExplicitMethod = MakeMethod(
            "Work",
            ImmutableArray.Create(ParameterSymbol("x", TypeSymbol.String)),
            TypeSymbol.String,
            Accessibility.Private,
            declaration: explicitDecl
        )
        badExplicitMethod.ExplicitInterfaceClauseTarget = iWorker
        badExplicitWorker.SetMethods(ImmutableArray.Create(badExplicitMethod))
        let badExplicitDiags = RunInterfaceVerification(badExplicitWorker)
        Assert.Contains(badExplicitDiags, (d Diagnostic) -> d.Id == "GS0494")

        // 3) Static virtual member on handle-backed IStaticFactory: missing reports error; present passes.
        let missingStatic = MakeSourceClass("MissingStatic", ImmutableArray.Create[TypeSymbol](iStatic))
        let missingStaticDiags = RunInterfaceVerification(missingStatic)
        Assert.NotEmpty(missingStaticDiags)

        let goodStatic = MakeSourceClass("GoodStatic", ImmutableArray.Create[TypeSymbol](iStatic))
        goodStatic.SetStaticMethods(
            ImmutableArray.Create(
                MakeMethod("Create", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32, Accessibility.Public)
            )
        )
        Assert.Empty(RunInterfaceVerification(goodStatic))

        // 4) Inherited generic base (`Derived : BaseGeneric[int32], IGenericBox[int32]`) satisfies IGenericBox[int32].
        let iGenInt = set.GetConstructed(iGenBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let baseGenInt = set.GetConstructed(baseGenDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(iGenInt.ClrType)
        Assert.Null(baseGenInt.ClrType)
        let derived = MakeSourceClass("Derived", ImmutableArray.Create[TypeSymbol](iGenInt), importedBase: baseGenInt)
        Assert.Empty(RunInterfaceVerification(derived))

        // 5) `in` parameter & `ref readonly` return (`modreq(InAttribute)` / `[IsReadOnlyAttribute]`).
        let wrongRef = MakeSourceClass("WrongRef", ImmutableArray.Create[TypeSymbol](iRef))
        wrongRef.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Peek",
                    ImmutableArray.Create(ParameterSymbol("value", TypeSymbol.Int32, refKind: RefKind.Ref)),
                    TypeSymbol.Int32,
                    Accessibility.Public,
                    returnRefKind: RefKind.RefReadOnly
                )
            )
        )
        Assert.Contains(RunInterfaceVerification(wrongRef), (d Diagnostic) -> d.Id == "GS0187")

        let goodRef = MakeSourceClass("GoodRef", ImmutableArray.Create[TypeSymbol](iRef))
        goodRef.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Peek",
                    ImmutableArray.Create(ParameterSymbol("value", TypeSymbol.Int32, refKind: RefKind.In)),
                    TypeSymbol.Int32,
                    Accessibility.Public,
                    returnRefKind: RefKind.RefReadOnly
                )
            )
        )
        Assert.Empty(RunInterfaceVerification(goodRef))

        // 6) `init`-only setter (`modreq(IsExternalInit)`): regular setter rejected, init setter accepted.
        let wrongInit = MakeSourceClass("WrongInit", ImmutableArray.Create[TypeSymbol](iInit))
        wrongInit.SetProperties(
            ImmutableArray.Create(
                PropertySymbol(
                    "Tag",
                    TypeSymbol.String,
                    Accessibility.Public,
                    hasGetter: true,
                    hasSetter: true,
                    isAutoProperty: true,
                    isVirtual: false,
                    isOverride: false,
                    isInitOnly: false
                )
            )
        )
        Assert.Contains(RunInterfaceVerification(wrongInit), (d Diagnostic) -> d.Id == "GS0187")

        let goodInit = MakeSourceClass("GoodInit", ImmutableArray.Create[TypeSymbol](iInit))
        goodInit.SetProperties(
            ImmutableArray.Create(
                PropertySymbol(
                    "Tag",
                    TypeSymbol.String,
                    Accessibility.Public,
                    hasGetter: true,
                    hasSetter: true,
                    isAutoProperty: true,
                    isVirtual: false,
                    isOverride: false,
                    isInitOnly: true
                )
            )
        )
        Assert.Empty(RunInterfaceVerification(goodInit))

        // 7) Source-type generic argument (`IGenericBox[LocalItem]` via CompilationImportContext).
        let localItem = MakeSourceClass("LocalItem5144", ImmutableArray[TypeSymbol].Empty)
        let ctx = CompilationImportContext(set)
        let iGenLocal = ctx.GetConstructed(iGenBoxDef, ImmutableArray.Create[TypeSymbol](localItem))
        Assert.Null(iGenLocal.ClrType)

        let wrongErased = MakeSourceClass("WrongErased", ImmutableArray.Create[TypeSymbol](iGenLocal))
        wrongErased.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Inspect",
                    ImmutableArray.Create(ParameterSymbol("item", TypeSymbol.Object)),
                    TypeSymbol.Int32,
                    Accessibility.Public
                )
            )
        )
        Assert.Contains(RunInterfaceVerification(wrongErased), (d Diagnostic) -> d.Id == "GS0187")

        let goodSymbolic = MakeSourceClass("GoodSymbolic", ImmutableArray.Create[TypeSymbol](iGenLocal))
        goodSymbolic.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Inspect",
                    ImmutableArray.Create(ParameterSymbol("item", localItem)),
                    TypeSymbol.Int32,
                    Accessibility.Public
                )
            )
        )
        Assert.Empty(RunInterfaceVerification(goodSymbolic))
    }

    // -------------------------------------------------------------------------
    // 5. DeclarationBinder.Functions & Structs queries over handle-backed types
    // -------------------------------------------------------------------------

    @Fact
    func Functions_And_Structs_Queries_Handle_HandleBacked_Signatures_Constraints_And_Inheritance() {
        let libBytes = EmitGSharpLibraryImage("FuncStructLib5144", `
            package FuncStructLib5144
            import System

            open class OpenBase {
                init() {}
            }

            class SealedClass {
                init() {}
            }

            class GenericOpen[T] {
                init() {}
            }
            `)

        let set = BuildImageSetWithCustomImages(libBytes)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let customMod = set.FindModule("FuncStructLib5144")!!

        let int32Def = RequireType(coreLib, "System.Int32")
        let stringDef = RequireType(coreLib, "System.String")
        let objectDef = RequireType(coreLib, "System.Object")
        let tokenDef = RequireType(coreLib, "System.Threading.CancellationToken")
        let valueTaskDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let valueTask1Def = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let func2Def = RequireType(coreLib, "System.Func`2")
        let enumerableDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let isExternalInitDef = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")

        let openBase = RequireType(customMod, "FuncStructLib5144.OpenBase")
        let sealedClass = RequireType(customMod, "FuncStructLib5144.SealedClass")
        let genericOpen = RequireType(customMod, "FuncStructLib5144.GenericOpen`1")

        Assert.Null(tokenDef.ClrType)
        Assert.Null(openBase.ClrType)
        Assert.Null(sealedClass.ClrType)

        // CancellationToken & ValueTask recognition.
        Assert.True(DeclarationBinderHandleQueries.IsCancellationToken(tokenDef))
        Assert.False(DeclarationBinderHandleQueries.IsCancellationToken(int32Def))
        Assert.True(DeclarationBinderHandleQueries.IsValueTaskType(valueTaskDef))
        Assert.True(
            DeclarationBinderHandleQueries.IsValueTaskType(
                set.GetConstructed(valueTask1Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            )
        )
        Assert.False(DeclarationBinderHandleQueries.IsValueTaskType(stringDef))

        // Open generic arity & class constraint / inheritability checks.
        Assert.True(DeclarationBinderHandleQueries.TryGetOpenGenericArity(genericOpen, out var arity))
        Assert.Equal(1, arity)
        Assert.False(DeclarationBinderHandleQueries.TryGetOpenGenericArity(openBase, out _))

        Assert.True(DeclarationBinderHandleQueries.IsImportedReferenceClassConstraint(openBase))
        Assert.False(DeclarationBinderHandleQueries.IsImportedReferenceClassConstraint(int32Def))
        Assert.True(DeclarationBinderHandleQueries.IsImportedUnsealedClass(openBase))
        Assert.False(DeclarationBinderHandleQueries.IsImportedUnsealedClass(sealedClass))
        Assert.True(DeclarationBinderHandleQueries.IsInheritableImportedClass(openBase, references: nil))
        Assert.False(DeclarationBinderHandleQueries.IsInheritableImportedClass(sealedClass, references: nil))

        // TypeSignaturesEquivalent across handle-backed built-ins, arrays, modifiers, and Func<int, string>.
        Assert.True(DeclarationBinder.TypeSignaturesEquivalent(int32Def, TypeSymbol.Int32))
        let modInt32 = MetadataModifiedTypeSymbol(
            int32Def,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInitDef, isRequired: true))
        )
        Assert.True(DeclarationBinder.TypeSignaturesEquivalent(modInt32, int32Def))

        let vecInt = MetadataArrayTypeSymbol(int32Def, isVector: true, ownerImageSet: set)
        let nonVecInt = MetadataArrayTypeSymbol(int32Def, isVector: false, ownerImageSet: set)
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(vecInt, SliceTypeSymbol.Get(TypeSymbol.Int32)))
        Assert.False(DeclarationBinder.TypeSignaturesEquivalent(vecInt, nonVecInt))

        let funcIntStr = set.GetConstructed(
            func2Def,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        let gsharpFn = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.String)
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(funcIntStr, gsharpFn))

        // Non-universal reference bound & covariant generic constraint satisfaction on handle-backed symbols.
        Assert.True(DeclarationBinder.TypeBoundImpliesNonUniversalReferenceType(openBase))
        Assert.False(DeclarationBinder.TypeBoundImpliesNonUniversalReferenceType(objectDef))
        Assert.False(DeclarationBinder.TypeBoundImpliesNonUniversalReferenceType(int32Def))

        let enumStr = set.GetConstructed(enumerableDef, ImmutableArray.Create[TypeSymbol](stringDef))
        let enumObj = set.GetConstructed(enumerableDef, ImmutableArray.Create[TypeSymbol](objectDef))
        Assert.True(DeclarationBinder.ConstraintBoundSatisfies(enumStr, enumObj))
        Assert.False(DeclarationBinder.ConstraintBoundSatisfies(enumObj, enumStr))
    }

    // -------------------------------------------------------------------------
    // 6. End-to-end MLC vs Compare SHA-256 byte-identical PE parity
    // -------------------------------------------------------------------------

    @Fact
    func Mlc_And_Compare_Modes_Emit_ByteIdentical_Pe_For_Declarations_Attributes_And_Interfaces() {
        let source = `
            package Parity5144
            import System

            @AttributeUsage(AttributeTargets.Class | AttributeTargets.Method, AllowMultiple = true)
            class TagAttribute : Attribute {
                let label string
                init(label string) {
                    this.label = label
                }
            }

            @Tag("widget")
            class Widget : IComparable[Widget], IEquatable[Widget] {
                let id int32
                init(id int32) {
                    this.id = id
                }

                @Tag("compare")
                func CompareTo(other Widget?) int32 {
                    if other == nil {
                        return 1
                    }
                    return this.id.CompareTo(other.id)
                }

                func (IEquatable[Widget]) Equals(other Widget?) bool {
                    if other == nil {
                        return false
                    }
                    return this.id == other.id
                }
            }
            `
        let (mlcBytes, _) = EmitWithMetadataMode(source, MetadataModelMode.Mlc)
        let (compareBytes, disagreements) = EmitWithMetadataMode(source, MetadataModelMode.Compare)

        Assert.Equal(0, disagreements)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    shared {
        private let DotClrTypePattern Regex = Regex(`\.ClrType\b`, RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex(`\bClrType\s*:`, RegexOptions.Compiled)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            let resolver = ReferenceResolver.Default()
            Assert.NotNull(resolver.ImageSet)
            return resolver
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(
                module.TryGetDefinition(fullName, out var handle),
                "Missing type $fullName in ${module.Identity.Name}"
            )
            return module.GetTypeSymbol(handle)
        }

        private func MakeBoundAttr(
            attrType TypeSymbol,
            positional ImmutableArray[BoundAttributeArgument] = default(ImmutableArray[BoundAttributeArgument])
        ) BoundAttribute {
            let tree = SyntaxTree.Parse(SourceText.From("@Attr class C {}", "attr.gs"))
            let annotation = tree.Root.Members.OfType[StructDeclarationSyntax]().First().Annotations[0]
            return BoundAttribute(
                annotation,
                attrType,
                AttributeTargetKind.Type,
                if positional.IsDefault {
                    ImmutableArray[BoundAttributeArgument].Empty
                } else {
                    positional
                },
                ImmutableArray[BoundAttributeArgument].Empty
            )
        }

        private func MakeMethod(
            name string,
            parameters ImmutableArray[ParameterSymbol],
            returnType TypeSymbol,
            accessibility Accessibility,
            returnRefKind RefKind = RefKind.None,
            declaration FunctionDeclarationSyntax? = nil
        ) FunctionSymbol {
            let fn = FunctionSymbol(
                name,
                parameters,
                returnType,
                declaration: declaration,
                $package: nil,
                accessibility: accessibility
            )
            fn.ReturnRefKind = returnRefKind
            return fn
        }

        private func MakeSourceClass(
            name string,
            implementedClrInterfaces ImmutableArray[TypeSymbol],
            importedBase TypeSymbol? = nil
        ) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package VerifyTest\nclass $name {}", "verify.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            let sym = StructSymbol(
                name,
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                decl,
                "VerifyTest",
                isData: false,
                isInline: false,
                isClass: true
            )
            sym.SetImplementedClrInterfaces(implementedClrInterfaces)
            if importedBase != nil {
                sym.SetImportedBaseType(importedBase)
            }
            return sym
        }

        private func RunInterfaceVerification(structSymbol StructSymbol) ImmutableArray[Diagnostic] {
            using let resolver = ReferenceResolver.Default()
            let rootScope = BoundScope(parent: nil, references: resolver, preprocessorSymbols: nil)
            let realBinder = GSharpBinder(rootScope, function: nil)
            let declField = typeof(GSharpBinder).GetField(
                "declarations",
                BindingFlags.NonPublic | BindingFlags.Instance
            )!!
            let declarations = cast[DeclarationBinder](declField.GetValue(realBinder)!!)
            declarations.RegisterPendingInterfaceCheck(structSymbol.Declaration!!, structSymbol)
            declarations.VerifyInterfaceImplementations()
            return realBinder.Diagnostics.ToImmutableArray()
        }

        private func EmitGSharpLibraryImage(assemblyName string, source string)[]uint8 {
            using let resolver = ReferenceResolver.Default()
            let tree = SyntaxTree.Parse(SourceText.From(source, assemblyName + ".gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: assemblyName,
                assemblyVersion: "1.0.0.0"
            )
            if !result.Success {
                let messages = string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
                Assert.Fail("Failed to emit helper library '$assemblyName':\n$messages")
            }
            return stream.ToArray()
        }

        private func BuildImageSetWithCustomImages(customImages ...[]uint8) ReferenceImageSet {
            using let resolver = HandleResolver()
            let hostSet = resolver.ImageSet!!
            let builder = ImmutableArray.CreateBuilder[ReferenceImage](customImages.Length + hostSet.Modules.Length)
            for bytes in customImages {
                builder.Add(ReferenceImage(bytes, nil, true))
            }
            for mod in hostSet.Modules {
                builder.Add(ReferenceImage(mod.Image, mod.Path, mod.IsSearched))
            }
            return ReferenceImageSet(builder.MoveToImmutable())
        }

        private func EmitWithMetadataMode(source string, mode MetadataModelMode)([]uint8, int64) {
            using let modeOverride = MetadataModel.Override(mode)
            using let measurements = CompilationMeasurements.Start("test")
            using let resolver = SampleReferences.CreateResolver()
            let tree = SyntaxTree.Parse(SourceText.From(source, "parity.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree){
                DebugInformation = DebugInformationOptions{Deterministic: true}
            }
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "Parity5144",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            let disagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            return (stream.ToArray(), disagreements)
        }

        private func BuildNestedByteEnumAndBadAttrImage(assemblyName string)[]uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let dateTimeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("DateTime")
            )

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

            let whenParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("when"), 1)
            let badCtorSig = BlobBuilder()
            BlobEncoder(badCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (parms ParametersEncoder) -> parms.AddParameter().Type().Type(dateTimeRef, isValueType: true)
            )
            let badCtor = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(badCtorSig),
                -1,
                whenParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("BadDateAttr"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(2),
                badCtor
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
