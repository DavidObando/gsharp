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
    // 7. Round-1 Copilot review regression tests (Findings 1–11)
    // -------------------------------------------------------------------------

    @Fact
    func Round1_Finding1_And_2_UnscopedRef_Parameter_Property_Static_And_SpoofedAttribute_Contracts() {
        let spoofedIfaceBytes = BuildSpoofedUnscopedRefInterfaceImage("SpoofedUnscopedIface5144")
        let refSafetyLibBytes = BuildRefSafety11InterfaceImage("RefSafetyContracts5144")
        let set = BuildImageSetWithCustomImages(spoofedIfaceBytes, refSafetyLibBytes)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let unscopedAttrDef = RequireType(coreLib, "System.Diagnostics.CodeAnalysis.UnscopedRefAttribute")

        // Finding 2: non-platform lookalike UnscopedRefAttribute must NOT relax ref-safety contract.
        let spoofedMod = set.FindModule("SpoofedUnscopedIface5144")!!
        let spoofedIface = RequireType(spoofedMod, "N5144.ISpoofedUnscoped")
        let spoofedMethod = spoofedIface.GetMethods("Run")[0]
        Assert.False(DeclarationBinderHandleQueries.HasMetadataUnscopedRef(spoofedMod, spoofedMethod.Handle))

        let spoofedImplClass = MakeSourceClass("SpoofedImpl", ImmutableArray.Create[TypeSymbol](spoofedIface))
        let spoofedImplMethod = MakeMethod(
            "Run",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Int32,
            Accessibility.Public
        )
        spoofedImplMethod.SetAttributes(ImmutableArray.Create(MakeBoundAttr(unscopedAttrDef)))
        spoofedImplClass.SetMethods(ImmutableArray.Create(spoofedImplMethod))
        Assert.Contains(RunInterfaceVerification(spoofedImplClass), (d Diagnostic) -> d.Id == "GS0590")

        // Finding 1a: parameter @UnscopedRef on instance method against RefSafetyRules(11) handle-backed interface.
        let contractsMod = set.FindModule("RefSafetyContracts5144")!!
        Assert.True(DeclarationBinderHandleQueries.MetadataUsesUpdatedEscapeRules(contractsMod))
        Assert.False(DeclarationBinderHandleQueries.MetadataUsesUpdatedEscapeRules(spoofedMod))
        let iParam = RequireType(contractsMod, "N5144.IParamContract")
        let paramClass = MakeSourceClass("ParamImpl", ImmutableArray.Create[TypeSymbol](iParam))
        let implParam = ParameterSymbol("x", TypeSymbol.Int32, refKind: RefKind.Ref)
        implParam.SetAttributes(ImmutableArray.Create(MakeBoundAttr(unscopedAttrDef)))
        let implTouch = MakeMethod("Touch", ImmutableArray.Create(implParam), TypeSymbol.Int32, Accessibility.Public)
        paramClass.SetMethods(ImmutableArray.Create(implTouch))
        Assert.Contains(RunInterfaceVerification(paramClass), (d Diagnostic) -> d.Id == "GS0590")

        // Finding 1b: property @UnscopedRef on instance property against handle-backed interface.
        let iProp = RequireType(contractsMod, "N5144.IPropContract")
        let propClass = MakeSourceClass("PropImpl", ImmutableArray.Create[TypeSymbol](iProp))
        let implProp = PropertySymbol(
            "Value",
            TypeSymbol.Int32,
            Accessibility.Public,
            hasGetter: true,
            hasSetter: false,
            isAutoProperty: true,
            isVirtual: false,
            isOverride: false
        )
        implProp.SetAttributes(ImmutableArray.Create(MakeBoundAttr(unscopedAttrDef)))
        propClass.SetProperties(ImmutableArray.Create(implProp))
        Assert.Contains(RunInterfaceVerification(propClass), (d Diagnostic) -> d.Id == "GS0590")

        // Finding 1c: static virtual method @UnscopedRef (method & parameter) against handle-backed interface.
        let iStatic = RequireType(contractsMod, "N5144.IStaticUnscopedContract")
        let staticClass = MakeSourceClass("StaticImpl", ImmutableArray.Create[TypeSymbol](iStatic))
        let staticParam = ParameterSymbol("x", TypeSymbol.Int32, refKind: RefKind.Ref)
        staticParam.SetAttributes(ImmutableArray.Create(MakeBoundAttr(unscopedAttrDef)))
        let staticMake = MakeMethod("Make", ImmutableArray.Create(staticParam), TypeSymbol.Int32, Accessibility.Public)
        staticMake.SetAttributes(ImmutableArray.Create(MakeBoundAttr(unscopedAttrDef)))
        staticClass.SetStaticMethods(ImmutableArray.Create(staticMake))
        let staticDiags = RunInterfaceVerification(staticClass)
        Assert.True(
            staticDiags.Count((d Diagnostic) -> d.Id == "GS0590") >= 2,
            "Expected GS0590 on both static method and parameter"
        )
    }

    @Fact
    func Round1_Finding3_FieldBacked_Property_Satisfies_HandleBacked_Interface_Contract() {
        let libBytes = EmitGSharpLibraryImage("FieldPropLib5144", `
            package FieldPropLib5144
            interface IFieldProp {
                prop Count int32 { get; }
                prop Name string { get; set; }
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("FieldPropLib5144")!!
        let iFieldProp = RequireType(mod, "FieldPropLib5144.IFieldProp")

        // Public fields (including inherited) satisfy read-only and read-write contracts.
        let baseClass = MakeSourceClass(
            "FieldBase",
            ImmutableArray[TypeSymbol].Empty,
            fields: ImmutableArray.Create(
                FieldSymbol("Count", TypeSymbol.Int32, Accessibility.Public, isReadOnly: true)
            )
        )
        let derivedGood = MakeSourceClass(
            "FieldDerivedGood",
            ImmutableArray.Create[TypeSymbol](iFieldProp),
            fields: ImmutableArray.Create(
                FieldSymbol("Name", TypeSymbol.String, Accessibility.Public, isReadOnly: false)
            )
        )
        derivedGood.SetBaseClass(baseClass)
        Assert.Empty(RunInterfaceVerification(derivedGood))
        Assert.Contains(derivedGood.Properties, (p PropertySymbol) -> p.Name == "Count" && p.BackingField != nil)
        Assert.Contains(derivedGood.Properties, (p PropertySymbol) -> p.Name == "Name" && p.BackingField != nil)

        // Read-only field cannot satisfy read-write property contract -> GS0187.
        let derivedReadOnly = MakeSourceClass(
            "FieldDerivedReadOnly",
            ImmutableArray.Create[TypeSymbol](iFieldProp),
            fields: ImmutableArray.Create(
                FieldSymbol("Name", TypeSymbol.String, Accessibility.Public, isReadOnly: true)
            )
        )
        derivedReadOnly.SetBaseClass(baseClass)
        Assert.Contains(RunInterfaceVerification(derivedReadOnly), (d Diagnostic) -> d.Id == "GS0187")
    }

    @Fact
    func Round1_Finding4_StaticVirtual_DefaultImpl_In_Derived_Interface_Closure_Satisfies_Base_Slot() {
        let dimBytes = BuildStaticVirtualDefaultImplImage("StaticDimLib5144")
        let set = BuildImageSetWithCustomImages(dimBytes)
        let mod = set.FindModule("StaticDimLib5144")!!
        let iBase = RequireType(mod, "N5144.IStaticBase")
        let iDerived = RequireType(mod, "N5144.IStaticDerived")

        // Implementing IBase directly without Create() must fail.
        let missingOnBase = MakeSourceClass("MissingOnBase", ImmutableArray.Create[TypeSymbol](iBase))
        Assert.NotEmpty(RunInterfaceVerification(missingOnBase))

        // Implementing IDerived (which supplies a non-abstract MethodImpl default for IBase.Create) must succeed.
        let satisfiedByDerivedDim = MakeSourceClass("SatisfiedByDim", ImmutableArray.Create[TypeSymbol](iDerived))
        Assert.Empty(RunInterfaceVerification(satisfiedByDerivedDim))
    }

    @Fact
    func Round1_Finding5_AsyncMethod_Implements_HandleBacked_Task_And_ValueTask_Interface_Slots() {
        let libBytes = EmitGSharpLibraryImage("AsyncSlotLib5144", `
            package AsyncSlotLib5144
            import System.Threading.Tasks

            interface IAsyncContracts {
                func FetchAsync() Task[string];
                func CountAsync() ValueTask[int32];
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("AsyncSlotLib5144")!!
        let iAsync = RequireType(mod, "AsyncSlotLib5144.IAsyncContracts")

        let goodAsync = MakeSourceClass("GoodAsyncImpl", ImmutableArray.Create[TypeSymbol](iAsync))
        let fetchMethod = MakeMethod(
            "FetchAsync",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.String,
            Accessibility.Public
        )
        fetchMethod.IsAsync = true
        fetchMethod.AsyncReturnsValueTask = false
        let countMethod = MakeMethod(
            "CountAsync",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Int32,
            Accessibility.Public
        )
        countMethod.IsAsync = true
        countMethod.AsyncReturnsValueTask = true
        goodAsync.SetMethods(ImmutableArray.Create(fetchMethod, countMethod))
        Assert.Empty(RunInterfaceVerification(goodAsync))

        // Envelope mismatch (ValueTask instead of Task) must fail with GS0187.
        let badEnvelope = MakeSourceClass("BadEnvelopeImpl", ImmutableArray.Create[TypeSymbol](iAsync))
        let wrongFetch = MakeMethod(
            "FetchAsync",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.String,
            Accessibility.Public
        )
        wrongFetch.IsAsync = true
        wrongFetch.AsyncReturnsValueTask = true
        badEnvelope.SetMethods(ImmutableArray.Create(wrongFetch, countMethod))
        Assert.Contains(RunInterfaceVerification(badEnvelope), (d Diagnostic) -> d.Id == "GS0187")
    }

    @Fact
    func Round1_Finding6_7_8_Inherited_Explicit_GenericBase_And_PrivateAccessor_Contracts() {
        let libBytes = EmitGSharpLibraryImage("InheritedContractsLib5144", `
            package InheritedContractsLib5144
            import System

            interface IWork {
                func Work(x int32) string;
            }

            interface IGenericWork[T] {
                func Inspect(item T) int32;
                event Changed Action[T]
            }

            interface IReadWriteProp {
                prop Label string { get; set; }
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("InheritedContractsLib5144")!!
        let iWork = RequireType(mod, "InheritedContractsLib5144.IWork")
        let iGenWorkDef = RequireType(mod, "InheritedContractsLib5144.IGenericWork`1")
        let iGenWorkInt = set.GetConstructed(iGenWorkDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iReadWrite = RequireType(mod, "InheritedContractsLib5144.IReadWriteProp")
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let action1Def = RequireType(coreLib, "System.Action`1")

        // Finding 6: inherited explicit implementation on source base satisfies re-listed interface on Derived.
        let explicitBase = MakeSourceClass("ExplicitBase", ImmutableArray.Create[TypeSymbol](iWork))
        let explicitDeclTree = SyntaxTree.Parse(
            SourceText.From(
                "package VerifyTest\nclass ExplicitBase { func (IWork) Work(x int32) string -> \"\" }",
                "eb.gs"
            )
        )
        let explicitDecl = explicitDeclTree.Root.Members.OfType[StructDeclarationSyntax]().First().Methods[0]
        let baseExplicitMethod = MakeMethod(
            "Work",
            ImmutableArray.Create(ParameterSymbol("x", TypeSymbol.Int32)),
            TypeSymbol.String,
            Accessibility.Private,
            declaration: explicitDecl
        )
        baseExplicitMethod.ExplicitInterfaceClauseTarget = iWork
        baseExplicitMethod.ExplicitInterfaceSlotContainingType = iWork
        explicitBase.SetMethods(ImmutableArray.Create(baseExplicitMethod))

        let derivedFromExplicit = MakeSourceClass("DerivedFromExplicit", ImmutableArray.Create[TypeSymbol](iWork))
        derivedFromExplicit.SetBaseClass(explicitBase)
        Assert.Empty(RunInterfaceVerification(derivedFromExplicit))

        // Finding 7: generic source Base[T] methods and events are projected onto Base[int32] for Derived.
        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let genericBaseDef = MakeSourceClass(
            "GenericBase",
            ImmutableArray[TypeSymbol].Empty,
            typeParameters: ImmutableArray.Create(tp)
        )
        genericBaseDef.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Inspect",
                    ImmutableArray.Create(ParameterSymbol("item", tp)),
                    TypeSymbol.Int32,
                    Accessibility.Public
                )
            )
        )
        let ctx = CompilationImportContext(set)
        let actionOfT = ctx.GetConstructed(action1Def, ImmutableArray.Create[TypeSymbol](tp))
        genericBaseDef.SetEvents(
            ImmutableArray.Create(
                EventSymbol(
                    "Changed",
                    actionOfT,
                    Accessibility.Public,
                    isFieldLike: true,
                    isVirtual: false,
                    isOverride: false
                )
            )
        )
        let constructedBase = StructSymbol.Construct(
            genericBaseDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let derivedFromGeneric = MakeSourceClass("DerivedFromGeneric", ImmutableArray.Create[TypeSymbol](iGenWorkInt))
        derivedFromGeneric.SetBaseClass(constructedBase)
        Assert.Empty(RunInterfaceVerification(derivedFromGeneric))

        // Finding 8: inherited property with private setter must NOT satisfy read-write interface contract -> GS0187.
        let propBase = MakeSourceClass("PropBase", ImmutableArray[TypeSymbol].Empty)
        propBase.SetProperties(
            ImmutableArray.Create(
                PropertySymbol(
                    "Label",
                    TypeSymbol.String,
                    Accessibility.Public,
                    hasGetter: true,
                    hasSetter: true,
                    isAutoProperty: true,
                    isVirtual: false,
                    isOverride: false,
                    getterAccessibility: Accessibility.Public,
                    setterAccessibility: Accessibility.Private
                )
            )
        )
        let derivedBadSetter = MakeSourceClass("DerivedBadSetter", ImmutableArray.Create[TypeSymbol](iReadWrite))
        derivedBadSetter.SetBaseClass(propBase)
        Assert.Contains(RunInterfaceVerification(derivedBadSetter), (d Diagnostic) -> d.Id == "GS0187")
    }

    @Fact
    func Round1_Finding9_Reimplemented_GenericMethod_StricterConstraint_Reports_GS0580() {
        let libBytes = EmitGSharpLibraryImage("ReimplGenericLib5144", `
            package ReimplGenericLib5144
            interface IGenericOp {
                func Run[T](value T) int32;
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("ReimplGenericLib5144")!!
        let iGenericOp = RequireType(mod, "ReimplGenericLib5144.IGenericOp")

        // Base implements IGenericOp with unconstrained Run[T].
        let baseClass = MakeSourceClass("GenBase", ImmutableArray.Create[TypeSymbol](iGenericOp))
        let baseTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }
        let baseRun = MakeMethod(
            "Run",
            ImmutableArray.Create(ParameterSymbol("value", baseTp)),
            TypeSymbol.Int32,
            Accessibility.Public
        )
        baseRun.TypeParameters = ImmutableArray.Create(baseTp)
        baseClass.SetMethods(ImmutableArray.Create(baseRun))

        // Mid hides Run[T] with stricter `class` constraint.
        let midClass = MakeSourceClass("GenMid", ImmutableArray[TypeSymbol].Empty)
        midClass.SetBaseClass(baseClass)
        let strictTp = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true,
            HasReferenceTypeConstraint = true
        }
        let midRun = MakeMethod(
            "Run",
            ImmutableArray.Create(ParameterSymbol("value", strictTp)),
            TypeSymbol.Int32,
            Accessibility.Public
        )
        midRun.TypeParameters = ImmutableArray.Create(strictTp)
        midClass.SetMethods(ImmutableArray.Create(midRun))

        // Derived re-lists IGenericOp -> must report GS0580.
        let derived = MakeSourceClass("GenDerived", ImmutableArray.Create[TypeSymbol](iGenericOp))
        derived.SetBaseClass(midClass)
        Assert.Contains(RunInterfaceVerification(derived), (d Diagnostic) -> d.Id == "GS0580")
    }

    @Fact
    func Round1_Finding10_NullableCancellationToken_Is_Rejected() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let tokenDef = RequireType(coreLib, "System.Threading.CancellationToken")
        let nullableToken = NullableTypeSymbol.Get(tokenDef)

        Assert.Null(tokenDef.ClrType)
        Assert.True(DeclarationBinderHandleQueries.IsCancellationToken(tokenDef))
        Assert.False(DeclarationBinderHandleQueries.IsCancellationToken(nullableToken))
    }

    @Fact
    func Round1_Finding11_AttributeConstructor_OverloadRanking_Selects_True_Overload_For_CompilerFeatureRequired() {
        let overloadedAttrBytes = BuildOverloadedCompilerFeatureAttrImage("OverloadedAttrLib5144")
        let set = BuildImageSetWithCustomImages(overloadedAttrBytes)
        let mod = set.FindModule("OverloadedAttrLib5144")!!
        let attrDef = RequireType(mod, "N5144.OverloadedFeatureAttr")
        Assert.Null(attrDef.ClrType)

        let dummyLoc = TextLocation(SourceText.From("class C {}"), TextSpan(0, 5))

        // @OverloadedFeatureAttr(1) must select .ctor(int32) (supported) -> 0 diagnostics!
        let intDiags = DiagnosticBag()
        let intBound = MakeBoundAttr(attrDef, ImmutableArray.Create(BoundAttributeArgument(nil, 1, TypeSymbol.Int32)))
        Assert.True(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                attrDef,
                intBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                intDiags
            )
        )
        Assert.Empty(intDiags)

        // @OverloadedFeatureAttr("hi") must select .ctor(string) (marked CompilerFeatureRequired) -> GS0613!
        let strDiags = DiagnosticBag()
        let strBound = MakeBoundAttr(
            attrDef,
            ImmutableArray.Create(BoundAttributeArgument(nil, "hi", TypeSymbol.String))
        )
        Assert.True(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                attrDef,
                strBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                strDiags
            )
        )
        Assert.Contains(
            strDiags,
            (d Diagnostic) -> d.Message.Contains("UnsupportedStringFeature", StringComparison.Ordinal)
        )
    }

    // -------------------------------------------------------------------------
    // 8. Round-2 Copilot review regression tests (Findings 1–7)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_Tuple_Sequence_AsyncSequence_And_Map_Aliases_Match_HandleBacked_Interfaces() {
        let libBytes = EmitGSharpLibraryImage("AliasShapesLib5144", `
            package AliasShapesLib5144
            import System
            import System.Collections.Generic

            interface IAliasContracts {
                func GetPair() ValueTuple[int32, string];
                func GetItems() IEnumerable[int32];
                func GetAsyncItems() IAsyncEnumerable[string];
                func GetLookup() Dictionary[string, int32];
                func MakeGenericPair[T](item T) ValueTuple[T, int32];
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("AliasShapesLib5144")!!
        let iAlias = RequireType(mod, "AliasShapesLib5144.IAliasContracts")
        Assert.Null(iAlias.ClrType)

        let good = MakeSourceClass("GoodAliases", ImmutableArray.Create[TypeSymbol](iAlias))
        let uTp = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }
        let pairMethod = MakeMethod(
            "MakeGenericPair",
            ImmutableArray.Create(ParameterSymbol("item", uTp)),
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](uTp, TypeSymbol.Int32)),
            Accessibility.Public
        )
        pairMethod.TypeParameters = ImmutableArray.Create(uTp)
        good.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "GetPair",
                    ImmutableArray[ParameterSymbol].Empty,
                    TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)),
                    Accessibility.Public
                ),
                MakeMethod(
                    "GetItems",
                    ImmutableArray[ParameterSymbol].Empty,
                    SequenceTypeSymbol.Get(TypeSymbol.Int32),
                    Accessibility.Public
                ),
                MakeMethod(
                    "GetAsyncItems",
                    ImmutableArray[ParameterSymbol].Empty,
                    AsyncSequenceTypeSymbol.Get(TypeSymbol.String),
                    Accessibility.Public
                ),
                MakeMethod(
                    "GetLookup",
                    ImmutableArray[ParameterSymbol].Empty,
                    MapTypeSymbol.Get(TypeSymbol.String, TypeSymbol.Int32),
                    Accessibility.Public
                ),
                pairMethod
            )
        )
        Assert.Empty(RunInterfaceVerification(good))

        // Mismatched tuple element type must still report GS0187.
        let badTuple = MakeSourceClass("BadTupleAlias", ImmutableArray.Create[TypeSymbol](iAlias))
        badTuple.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "GetPair",
                    ImmutableArray[ParameterSymbol].Empty,
                    TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32)),
                    Accessibility.Public
                )
            )
        )
        Assert.Contains(RunInterfaceVerification(badTuple), (d Diagnostic) -> d.Id == "GS0187")
    }

    @Fact
    func Round2_Finding2_FunctionPointer_Signatures_Match_HandleBacked_MetadataFunctionPointer() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let int32Def = RequireType(coreLib, "System.Int32")
        let stringDef = RequireType(coreLib, "System.String")
        let callConvCdeclDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallConvCdecl")
        let inAttrDef = RequireType(coreLib, "System.Runtime.InteropServices.InAttribute")

        // Managed delegate*<int32, string>
        let managedMetaFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Default)),
            requiredParameterCount: 1,
            returnType: stringDef,
            parameterTypes: ImmutableArray.Create[TypeSymbol](int32Def),
            ownerImageSet: set
        )
        let managedSourceFp = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.String
        )
        let cdeclSourceFp = FunctionPointerTypeSymbol.Get(
            System.Runtime.InteropServices.CallingConvention.Cdecl,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.String
        )
        Assert.Null(managedMetaFp.ClrType)
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(managedSourceFp, managedMetaFp))
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(managedMetaFp, managedSourceFp))
        Assert.False(DeclarationBinder.ConformanceSignaturesEquivalent(cdeclSourceFp, managedMetaFp))

        // Unmanaged extended delegate* unmanaged[Cdecl]<int32, int32>
        let cdeclModReturn = MetadataModifiedTypeSymbol(
            int32Def,
            ImmutableArray.Create(MetadataCustomModifier(callConvCdeclDef, isRequired: false))
        )
        let unmanagedExtMetaFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Unmanaged)),
            requiredParameterCount: 1,
            returnType: cdeclModReturn,
            parameterTypes: ImmutableArray.Create[TypeSymbol](int32Def),
            ownerImageSet: set
        )
        let unmanagedExtSourceFp = FunctionPointerTypeSymbol.GetUnmanagedExtended(
            ImmutableArray.Create("Cdecl"),
            ImmutableArray.Create(typeof(System.Runtime.CompilerServices.CallConvCdecl)),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.Int32
        )
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(unmanagedExtSourceFp, unmanagedExtMetaFp))

        // Ref-kind distinction (`in int32` via modreq(InAttribute) vs `ref int32`) must NOT match.
        let inByRefInt = MetadataModifiedTypeSymbol(
            ByRefTypeSymbol.Get(int32Def),
            ImmutableArray.Create(MetadataCustomModifier(inAttrDef, isRequired: true))
        )
        let inMetaFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Default)),
            requiredParameterCount: 1,
            returnType: int32Def,
            parameterTypes: ImmutableArray.Create[TypeSymbol](inByRefInt),
            ownerImageSet: set
        )
        let refSourceFp = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](ByRefTypeSymbol.Get(TypeSymbol.Int32)),
            TypeSymbol.Int32
        )
        Assert.False(DeclarationBinder.ConformanceSignaturesEquivalent(refSourceFp, inMetaFp))
    }

    @Fact
    func Round2_Finding3_Own_Private_Members_Satisfy_HandleBacked_Interface_While_Inherited_Private_Does_Not() {
        let libBytes = EmitGSharpLibraryImage("OwnPrivateLib5144", `
            package OwnPrivateLib5144
            import System

            interface IAllKinds {
                func Run() int32;
                prop Name string { get; }
                event Ping Action
                shared {
                    func Build() int32;
                }
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("OwnPrivateLib5144")!!
        let iAll = RequireType(mod, "OwnPrivateLib5144.IAllKinds")
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let actionDef = RequireType(coreLib, "System.Action")

        // Own private/internal members on implementing type satisfy all 4 slots.
        let ownImpl = MakeSourceClass("OwnPrivateImpl", ImmutableArray.Create[TypeSymbol](iAll))
        ownImpl.SetMethods(
            ImmutableArray.Create(
                MakeMethod("Run", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32, Accessibility.Private)
            )
        )
        ownImpl.SetProperties(
            ImmutableArray.Create(
                PropertySymbol(
                    "Name",
                    TypeSymbol.String,
                    Accessibility.Internal,
                    hasGetter: true,
                    hasSetter: false,
                    isAutoProperty: true,
                    isVirtual: false,
                    isOverride: false
                )
            )
        )
        ownImpl.SetEvents(
            ImmutableArray.Create(
                EventSymbol(
                    "Ping",
                    actionDef,
                    Accessibility.Private,
                    isFieldLike: true,
                    isVirtual: false,
                    isOverride: false
                )
            )
        )
        ownImpl.SetStaticMethods(
            ImmutableArray.Create(
                MakeMethod("Build", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32, Accessibility.Private)
            )
        )
        Assert.Empty(RunInterfaceVerification(ownImpl))

        // Inherited private method on Base must NOT satisfy IAllKinds on Derived.
        let privateBase = MakeSourceClass("PrivateBase", ImmutableArray[TypeSymbol].Empty)
        privateBase.SetMethods(
            ImmutableArray.Create(
                MakeMethod("Run", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32, Accessibility.Private)
            )
        )
        let derivedFromPrivate = MakeSourceClass("DerivedFromPrivate", ImmutableArray.Create[TypeSymbol](iAll))
        derivedFromPrivate.SetBaseClass(privateBase)
        Assert.Contains(RunInterfaceVerification(derivedFromPrivate), (d Diagnostic) -> d.Id == "GS0187")
    }

    @Fact
    func Round2_Finding4_ConstructedMetadataGeneric_Invariance_Rejects_NullableElementMismatch() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let ilistDef = RequireType(coreLib, "System.Collections.Generic.IList`1")
        let stringDef = RequireType(coreLib, "System.String")

        let ctx = CompilationImportContext(set)
        let listOfNullableStr = ctx.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef))
        )
        let listOfNonNullStr = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringDef))
        let ilistOfNonNullStr = ctx.GetConstructed(ilistDef, ImmutableArray.Create[TypeSymbol](stringDef))

        Assert.Null(listOfNullableStr.ClrType)
        Assert.Null(ilistOfNonNullStr.ClrType)
        Assert.True(DeclarationBinder.ConstraintBoundSatisfies(listOfNonNullStr, ilistOfNonNullStr))
        Assert.False(DeclarationBinder.ConstraintBoundSatisfies(listOfNullableStr, ilistOfNonNullStr))
    }

    @Fact
    func Round2_Finding5_And_6_NestedMetadata_FamilyAccess_And_PrivateHiding_Base() {
        let nestedBytes = BuildNestedVisibilityHierarchyImage("NestedVisLib5144")
        let set = BuildImageSetWithCustomImages(nestedBytes)
        let mod = set.FindModule("NestedVisLib5144")!!

        let attrBase = RequireType(mod, "N5144.AttrBase")
        let attrDerived = RequireType(mod, "N5144.AttrDerived")
        let protectedTag = RequireType(mod, "N5144.AttrBase+ProtectedTagAttribute")
        let publicBaseTag = RequireType(mod, "N5144.AttrBase+PublicTagAttribute")
        Assert.Null(attrBase.ClrType)
        Assert.Null(attrDerived.ClrType)

        // Finding 5: protected nested attribute denied outside derived class, allowed inside derived class.
        let unrelatedClass = MakeSourceClass("UnrelatedClass", ImmutableArray[TypeSymbol].Empty)
        let derivedClass = MakeSourceClass("SourceDerived", ImmutableArray[TypeSymbol].Empty, importedBase: attrBase)
        Assert.False(DeclarationBinderHandleQueries.HasMetadataFamilyAccess(attrBase, unrelatedClass))
        Assert.True(DeclarationBinderHandleQueries.HasMetadataFamilyAccess(attrBase, derivedClass))

        Assert.False(
            DeclarationBinderHandleQueries.TryResolveNestedMetadataType(
                attrBase,
                "ProtectedTagAttribute",
                preferredArity: -1,
                consumerAssemblyName: nil,
                out _,
                (decl MetadataTypeSymbol) -> DeclarationBinderHandleQueries.HasMetadataFamilyAccess(
                    decl,
                    unrelatedClass
                )
            )
        )
        Assert.True(
            DeclarationBinderHandleQueries.TryResolveNestedMetadataType(
                attrBase,
                "ProtectedTagAttribute",
                preferredArity: -1,
                consumerAssemblyName: nil,
                out var resolvedProtected,
                (decl MetadataTypeSymbol) -> DeclarationBinderHandleQueries.HasMetadataFamilyAccess(decl, derivedClass)
            )
        )
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(resolvedProtected, protectedTag))

        // Finding 6: private nested type on Derived hides public nested type on Base (stops hierarchy walk).
        Assert.True(
            DeclarationBinderHandleQueries.TryResolveNestedMetadataType(
                attrBase,
                "PublicTagAttribute",
                preferredArity: -1,
                consumerAssemblyName: nil,
                out var resolvedBasePublic
            )
        )
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(resolvedBasePublic, publicBaseTag))
        Assert.False(
            DeclarationBinderHandleQueries.TryResolveNestedMetadataType(
                attrDerived,
                "PublicTagAttribute",
                preferredArity: -1,
                consumerAssemblyName: nil,
                out _
            )
        )
    }

    @Fact
    func Round2_Finding7_AttributeConstructor_With_Omitted_Optional_InvalidParam_Reports_GS0585() {
        let optBadBytes = BuildOptionalBadParamAttrImage("OptBadAttrLib5144")
        let set = BuildImageSetWithCustomImages(optBadBytes)
        let mod = set.FindModule("OptBadAttrLib5144")!!
        let optBadAttr = RequireType(mod, "N5144.OptBadAttr")
        Assert.Null(optBadAttr.ClrType)

        let diagBag = DiagnosticBag()
        let dummyLoc = TextLocation(SourceText.From("class C {}"), TextSpan(0, 5))
        let omittedBound = MakeBoundAttr(
            optBadAttr,
            ImmutableArray.Create(BoundAttributeArgument(nil, "ok", TypeSymbol.String))
        )
        Assert.False(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                optBadAttr,
                omittedBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                diagBag
            )
        )
        Assert.Contains(
            diagBag,
            (d Diagnostic) -> d.Id == "GS0585" && d.Message.Contains("when", StringComparison.Ordinal)
        )
    }

    // -------------------------------------------------------------------------
    // 9. Round-3 Copilot review regression tests (Findings 1–6)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_ImportedBase_StricterGenericConstraint_Does_Not_Satisfy_HandleBacked_Interface() {
        let libBytes = EmitGSharpLibraryImage("BaseConstraintLib5144", `
            package BaseConstraintLib5144

            interface IOp {
                func Run[T](value T) int32;
            }

            open class StrictBase {
                init() {}
                func Run[T class](value T) int32 -> 1
            }

            open class OpenConstraintBase {
                init() {}
                func Run[T](value T) int32 -> 1
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("BaseConstraintLib5144")!!
        let iOp = RequireType(mod, "BaseConstraintLib5144.IOp")
        let strictBase = RequireType(mod, "BaseConstraintLib5144.StrictBase")
        let openBase = RequireType(mod, "BaseConstraintLib5144.OpenConstraintBase")

        Assert.Null(iOp.ClrType)
        Assert.Null(strictBase.ClrType)
        Assert.Null(openBase.ClrType)

        // Inherited StrictBase.Run[T class] does NOT satisfy unconstrained IOp.Run[T] -> GS0187.
        let derivedStrict = MakeSourceClass(
            "DerivedStrict",
            ImmutableArray.Create[TypeSymbol](iOp),
            importedBase: strictBase
        )
        Assert.Contains(RunInterfaceVerification(derivedStrict), (d Diagnostic) -> d.Id == "GS0187")

        // Inherited OpenConstraintBase.Run[T] DOES satisfy unconstrained IOp.Run[T].
        let derivedOpen = MakeSourceClass("DerivedOpen", ImmutableArray.Create[TypeSymbol](iOp), importedBase: openBase)
        Assert.Empty(RunInterfaceVerification(derivedOpen))
    }

    @Fact
    func Round3_Finding2_And_6_FunctionPointer_With_ByRef_And_UnmanagedRawPointerReturn_Matches() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let int32Def = RequireType(coreLib, "System.Int32")
        let callConvCdeclDef = RequireType(coreLib, "System.Runtime.CompilerServices.CallConvCdecl")

        // Finding 2: ByRef parameter and return types on function pointers match across models.
        let metaRefFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Default)),
            requiredParameterCount: 1,
            returnType: ByRefTypeSymbol.Get(int32Def),
            parameterTypes: ImmutableArray.Create[TypeSymbol](ByRefTypeSymbol.Get(int32Def)),
            ownerImageSet: set
        )
        let sourceRefFp = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](ByRefTypeSymbol.Get(TypeSymbol.Int32)),
            ByRefTypeSymbol.Get(TypeSymbol.Int32)
        )
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(sourceRefFp, metaRefFp))
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(metaRefFp, sourceRefFp))

        // Finding 2b: ByRef with mapped method type parameters (`ref T` -> `ref U`).
        let tpA = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }
        let tpB = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }
        let tpMap = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
        tpMap[tpA] = tpB
        let metaGenericRefFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Default)),
            requiredParameterCount: 1,
            returnType: ByRefTypeSymbol.Get(tpA),
            parameterTypes: ImmutableArray.Create[TypeSymbol](ByRefTypeSymbol.Get(tpA)),
            ownerImageSet: set
        )
        let sourceGenericRefFp = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](ByRefTypeSymbol.Get(tpB)),
            ByRefTypeSymbol.Get(tpB)
        )
        Assert.True(DeclarationBinder.TypeSignaturesEquivalent(metaGenericRefFp, sourceGenericRefFp, tpMap))

        // Finding 6: Unmanaged extended Cdecl function pointer returning raw pointer `int32*`.
        let cdeclPtrReturn = MetadataModifiedTypeSymbol(
            PointerTypeSymbol.Get(int32Def),
            ImmutableArray.Create(MetadataCustomModifier(callConvCdeclDef, isRequired: false))
        )
        let metaCdeclPtrFp = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(byte(SignatureKind.Method) | byte(SignatureCallingConvention.Unmanaged)),
            requiredParameterCount: 1,
            returnType: cdeclPtrReturn,
            parameterTypes: ImmutableArray.Create[TypeSymbol](int32Def),
            ownerImageSet: set
        )
        let sourceCdeclPtrFp = FunctionPointerTypeSymbol.GetUnmanagedExtended(
            ImmutableArray.Create("Cdecl"),
            ImmutableArray.Create(typeof(System.Runtime.CompilerServices.CallConvCdecl)),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            PointerTypeSymbol.Get(TypeSymbol.Int32)
        )
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(sourceCdeclPtrFp, metaCdeclPtrFp))
        Assert.True(DeclarationBinder.ConformanceSignaturesEquivalent(metaCdeclPtrFp, sourceCdeclPtrFp))
    }

    @Fact
    func Round3_Finding3_Inherited_GenericBase_MetadataComposite_Parameter_And_ImportedBase_Are_Substituted() {
        let libBytes = EmitGSharpLibraryImage("CompositeSubLib5144", `
            package CompositeSubLib5144
            import System.Collections.Generic

            interface IListInspector {
                func Inspect(items List[int32]) int32;
            }

            open class ImportedHolder[T] {
                init() {}
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.FindModule("CompositeSubLib5144")!!
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let iInspector = RequireType(mod, "CompositeSubLib5144.IListInspector")
        let importedHolderDef = RequireType(mod, "CompositeSubLib5144.ImportedHolder`1")

        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let ctx = CompilationImportContext(set)
        let listOfT = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](tp))
        let holderOfT = ctx.GetConstructed(importedHolderDef, ImmutableArray.Create[TypeSymbol](tp))
        let holderOfInt = set.GetConstructed(importedHolderDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let genericBaseDef = MakeSourceClass(
            "GenericListBase",
            ImmutableArray[TypeSymbol].Empty,
            importedBase: holderOfT,
            typeParameters: ImmutableArray.Create(tp)
        )
        genericBaseDef.SetMethods(
            ImmutableArray.Create(
                MakeMethod(
                    "Inspect",
                    ImmutableArray.Create(ParameterSymbol("items", listOfT)),
                    TypeSymbol.Int32,
                    Accessibility.Public
                )
            )
        )
        let constructedBase = StructSymbol.Construct(
            genericBaseDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let derived = MakeSourceClass("DerivedListInspector", ImmutableArray.Create[TypeSymbol](iInspector))
        derived.SetBaseClass(constructedBase)

        Assert.Empty(RunInterfaceVerification(derived))
        let nearestImported = DeclarationBinderHandleQueries.GetNearestImportedBase(derived)
        Assert.NotNull(nearestImported)
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(nearestImported, holderOfInt))
    }

    @Fact
    func Round3_Finding4_InPosition_Named_AttributeCtor_Arg_Before_Positional_Checks_CompilerFeatureRequired() {
        let attrBytes = BuildInPosNamedFeatureAttrImage("InPosNamedAttrLib5144")
        let set = BuildImageSetWithCustomImages(attrBytes)
        let mod = set.FindModule("InPosNamedAttrLib5144")!!
        let attrDef = RequireType(mod, "N5144.TwoIntFeatureAttr")
        let dummyLoc = TextLocation(SourceText.From("class C {}"), TextSpan(0, 5))

        // In-position named arg followed by positional arg: @TwoIntFeatureAttr(first: 1, 2) -> selects ctor & reports feature!
        let inPosDiags = DiagnosticBag()
        let inPosBound = MakeBoundAttr(
            attrDef,
            ImmutableArray.Create(
                BoundAttributeArgument("first", 1, TypeSymbol.Int32),
                BoundAttributeArgument(nil, 2, TypeSymbol.Int32)
            )
        )
        Assert.True(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                attrDef,
                inPosBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                inPosDiags
            )
        )
        Assert.Contains(
            inPosDiags,
            (d Diagnostic) -> d.Message.Contains("UnsupportedInPosFeature", StringComparison.Ordinal)
        )

        // Out-of-position named arg followed by positional arg: @TwoIntFeatureAttr(second: 2, 1) -> does not match ctor.
        let outPosDiags = DiagnosticBag()
        let outPosBound = MakeBoundAttr(
            attrDef,
            ImmutableArray.Create(
                BoundAttributeArgument("second", 2, TypeSymbol.Int32),
                BoundAttributeArgument(nil, 1, TypeSymbol.Int32)
            )
        )
        Assert.True(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                attrDef,
                outPosBound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                outPosDiags
            )
        )
        Assert.Empty(outPosDiags)
    }

    @Fact
    func Round3_Finding5_NullableValueType_AttributeCtor_Beats_Object_Overload_And_Reports_GS0585() {
        let attrBytes = BuildNullableVsObjectAttrImage("NullableVsObjAttrLib5144")
        let set = BuildImageSetWithCustomImages(attrBytes)
        let mod = set.FindModule("NullableVsObjAttrLib5144")!!
        let attrDef = RequireType(mod, "N5144.NullableVsObjectAttr")
        let dummyLoc = TextLocation(SourceText.From("class C {}"), TextSpan(0, 5))

        // @NullableVsObjectAttr(5) must select .ctor(int32?) over .ctor(object) and report GS0585!
        let diags = DiagnosticBag()
        let bound = MakeBoundAttr(attrDef, ImmutableArray.Create(BoundAttributeArgument(nil, 5, TypeSymbol.Int32)))
        Assert.False(
            DeclarationBinderHandleQueries.ValidateMetadataAttributeApplication(
                attrDef,
                bound,
                dummyLoc,
                DeclarationBinder.IsValidAttributeParameterType,
                diags
            )
        )
        Assert.Contains(
            diags,
            (d Diagnostic) -> d.Id == "GS0585" && d.Message.Contains("value", StringComparison.Ordinal)
        )
    }

    // -------------------------------------------------------------------------
    // 10. Round-4 Copilot review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_HandleBacked_GSharp_SealedHierarchy_Rejects_Foreign_Subclass_Without_Reflection() {
        let libBytes = EmitGSharpLibraryImage("SealedHierarchyLib5144", `
            package SealedHierarchyLib5144

            sealed class HierarchyRoot {
                init() {}
            }

            class HierarchyLeaf : HierarchyRoot {
                init() : base() {}
            }

            open class OpenRoot {
                init() {}
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("SealedHierarchyLib5144")!!
        let hierarchyRoot = RequireType(mod, "SealedHierarchyLib5144.HierarchyRoot")
        let openRoot = RequireType(mod, "SealedHierarchyLib5144.OpenRoot")

        Assert.Null(hierarchyRoot.ClrType)
        Assert.Null(openRoot.ClrType)
        Assert.False(hierarchyRoot.Kinds.IsSealed)
        Assert.False(ClosedTypeMetadata.IsClosedType(hierarchyRoot))
        Assert.False(DeclarationBinderHandleQueries.IsInheritableImportedClass(hierarchyRoot, references: nil))
        Assert.True(DeclarationBinderHandleQueries.IsInheritableImportedClass(openRoot, references: nil))
    }

    @Fact
    func Round4_Finding2_Inherited_Explicit_Instance_And_Static_Properties_With_Private_Accessors_Are_Accepted() {
        let libBytes = EmitGSharpLibraryImage("InheritedExplicitPropLib5144", `
            package InheritedExplicitPropLib5144

            interface IPropBoth {
                prop Label string { get; set; }
                shared {
                    prop DefaultTag string { get; set; }
                }
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let mod = set.FindModule("InheritedExplicitPropLib5144")!!
        let iPropBoth = RequireType(mod, "InheritedExplicitPropLib5144.IPropBoth")
        Assert.Null(iPropBoth.ClrType)

        let explicitPropTree = SyntaxTree.Parse(SourceText.From(`
                package VerifyTest
                class ExplicitPropBase {
                    prop (IPropBoth) Label string { get -> "" set {} }
                    shared {
                        prop (IPropBoth) DefaultTag string { get -> "" set {} }
                    }
                }
                `, "explicit_prop.gs"))
        let baseSyntax = explicitPropTree.Root.Members.OfType[StructDeclarationSyntax]().First()
        let instPropSyntax = baseSyntax.Properties[0]
        let staticPropSyntax = baseSyntax.SharedBlock!!.Properties[0]

        let explicitBase = MakeSourceClass("ExplicitPropBase", ImmutableArray.Create[TypeSymbol](iPropBoth))
        let instProp = PropertySymbol(
            "Label",
            TypeSymbol.String,
            Accessibility.Private,
            hasGetter: true,
            hasSetter: true,
            isAutoProperty: false,
            isVirtual: false,
            isOverride: false,
            declaration: instPropSyntax,
            getterAccessibility: Accessibility.Private,
            setterAccessibility: Accessibility.Private
        )
        instProp.ExplicitInterfaceClauseTarget = iPropBoth
        instProp.ExplicitInterfaceSlotContainingType = iPropBoth

        let staticProp = PropertySymbol(
            "DefaultTag",
            TypeSymbol.String,
            Accessibility.Private,
            hasGetter: true,
            hasSetter: true,
            isAutoProperty: false,
            isVirtual: false,
            isOverride: false,
            isStatic: true,
            declaration: staticPropSyntax,
            getterAccessibility: Accessibility.Private,
            setterAccessibility: Accessibility.Private
        )
        staticProp.ExplicitInterfaceClauseTarget = iPropBoth
        staticProp.ExplicitInterfaceSlotContainingType = iPropBoth

        explicitBase.SetProperties(ImmutableArray.Create(instProp))
        explicitBase.SetStaticProperties(ImmutableArray.Create(staticProp))

        let derived = MakeSourceClass("DerivedExplicitProp", ImmutableArray.Create[TypeSymbol](iPropBoth))
        derived.SetBaseClass(explicitBase)
        Assert.Empty(RunInterfaceVerification(derived))
    }

    @Fact
    func Round4_Finding3_Inherited_GenericBase_MetadataComposite_Property_Field_And_ExplicitOwner_Are_Substituted() {
        let libBytes = EmitGSharpLibraryImage("CompositePropFieldLib5144", `
            package CompositePropFieldLib5144
            import System.Collections.Generic

            interface IBoxProps {
                prop Items List[int32] { get; }
                prop Backup List[int32] { get; }
            }

            interface IGenTag[T] {
                func Ping() int32;
            }
            `)
        let set = BuildImageSetWithCustomImages(libBytes)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.FindModule("CompositePropFieldLib5144")!!
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let iBoxProps = RequireType(mod, "CompositePropFieldLib5144.IBoxProps")
        let iGenTagDef = RequireType(mod, "CompositePropFieldLib5144.IGenTag`1")
        let iGenTagInt = set.GetConstructed(iGenTagDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let ctx = CompilationImportContext(set)
        let listOfT = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](tp))
        let iGenTagOfT = ctx.GetConstructed(iGenTagDef, ImmutableArray.Create[TypeSymbol](tp))

        let explicitPingTree = SyntaxTree.Parse(
            SourceText.From("package VerifyTest\nclass GenPropBase[T] { func (IGenTag[T]) Ping() int32 -> 1 }", "gp.gs")
        )
        let explicitPingDecl = explicitPingTree.Root.Members.OfType[StructDeclarationSyntax]().First().Methods[0]
        let explicitPing = MakeMethod(
            "Ping",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Int32,
            Accessibility.Private,
            declaration: explicitPingDecl
        )
        explicitPing.ExplicitInterfaceClauseTarget = iGenTagOfT
        explicitPing.ExplicitInterfaceSlotContainingType = iGenTagOfT

        let genericBaseDef = MakeSourceClass(
            "GenPropBase",
            ImmutableArray.Create[TypeSymbol](iGenTagOfT),
            fields: ImmutableArray.Create(FieldSymbol("Backup", listOfT, Accessibility.Public, isReadOnly: true)),
            typeParameters: ImmutableArray.Create(tp)
        )
        genericBaseDef.SetProperties(
            ImmutableArray.Create(
                PropertySymbol(
                    "Items",
                    listOfT,
                    Accessibility.Public,
                    hasGetter: true,
                    hasSetter: false,
                    isAutoProperty: true,
                    isVirtual: false,
                    isOverride: false
                )
            )
        )
        genericBaseDef.SetMethods(ImmutableArray.Create(explicitPing))

        let constructedBase = StructSymbol.Construct(
            genericBaseDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let derived = MakeSourceClass("DerivedCompositeProps", ImmutableArray.Create[TypeSymbol](iBoxProps, iGenTagInt))
        derived.SetBaseClass(constructedBase)
        Assert.Empty(RunInterfaceVerification(derived))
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
                if positional.IsDefault { ImmutableArray[BoundAttributeArgument].Empty } else { positional },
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
            importedBase TypeSymbol? = nil,
            fields ImmutableArray[FieldSymbol] = default(ImmutableArray[FieldSymbol]),
            typeParameters ImmutableArray[TypeParameterSymbol] = default(ImmutableArray[TypeParameterSymbol])
        ) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package VerifyTest\nclass $name {}", "verify.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            let sym = StructSymbol(
                name,
                if fields.IsDefault { ImmutableArray[FieldSymbol].Empty } else { fields },
                Accessibility.Public,
                decl,
                "VerifyTest",
                isData: false,
                isInline: false,
                isClass: true
            )
            if !typeParameters.IsDefaultOrEmpty {
                sym.SetTypeParameters(typeParameters)
            }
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

        private func EmitGSharpLibraryImage(assemblyName string, source string) []uint8 {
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

        private func BuildNestedByteEnumAndBadAttrImage(assemblyName string) []uint8 {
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
            BlobEncoder(badCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (ret ReturnTypeEncoder) -> ret.Void(),
                    (parms ParametersEncoder) -> parms.AddParameter().Type().Type(dateTimeRef, isValueType: true)
                )
            let badCtor = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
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

        private func BuildRefSafety11InterfaceImage(assemblyName string) []uint8 {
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
            let coreLibPkt = []uint8{0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E}
            let coreLibRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Private.CoreLib"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                mb.GetOrAddBlob(coreLibPkt),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let refSafetyRef = mb.AddTypeReference(
                coreLibRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("RefSafetyRulesAttribute")
            )
            let intCtorSig = BlobBuilder()
            BlobEncoder(intCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )
            let refSafetyCtor = mb.AddMemberReference(
                refSafetyRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(intCtorSig)
            )
            let refSafetyBlob = BlobBuilder()
            refSafetyBlob.WriteUInt16(0x0001)
            refSafetyBlob.WriteInt32(11)
            refSafetyBlob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(EntityHandle.ModuleDefinition, refSafetyCtor, mb.GetOrAddBlob(refSafetyBlob))

            // IParamContract: int32 Touch(ref int32 x)
            let touchParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("x"), 1)
            let touchSig = BlobBuilder()
            BlobEncoder(touchSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Type().Int32(),
                    (p ParametersEncoder) -> p.AddParameter().Type(isByRef: true).Int32()
                )
            let touchMethod = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Touch"),
                mb.GetOrAddBlob(touchSig),
                -1,
                touchParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IParamContract"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                touchMethod
            )

            // IPropContract: prop Value int32 { get; }
            let getSig = BlobBuilder()
            BlobEncoder(getSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let getMethod = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Value"),
                mb.GetOrAddBlob(getSig),
                -1,
                MetadataTokens.ParameterHandle(2)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let propDef = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Value"), mb.GetOrAddBlob(propSig))
            mb.AddMethodSemantics(propDef, MethodSemanticsAttributes.Getter, getMethod)
            let iPropDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IPropContract"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                getMethod
            )
            mb.AddPropertyMap(iPropDef, propDef)

            // IStaticUnscopedContract: static abstract int32 Make(ref int32 x)
            let makeParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("x"), 1)
            let makeSig = BlobBuilder()
            BlobEncoder(makeSig)
                .MethodSignature(isInstanceMethod: false)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Type().Int32(),
                    (p ParametersEncoder) -> p.AddParameter().Type(isByRef: true).Int32()
                )
            let makeMethod = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Static |
                    MethodAttributes.HideBySig |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Make"),
                mb.GetOrAddBlob(makeSig),
                -1,
                makeParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IStaticUnscopedContract"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                makeMethod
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

        private func BuildSpoofedUnscopedRefInterfaceImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))

            // Define spoofed non-platform UnscopedRefAttribute with parameterless .ctor.
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (_ ParametersEncoder) -> { }
            )
            let spoofCtor = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(ctorSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("System.Diagnostics.CodeAnalysis"),
                mb.GetOrAddString("UnscopedRefAttribute"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                spoofCtor
            )

            // Define interface ISpoofedUnscoped with method Run() carrying the spoofed UnscopedRefAttribute.
            let runSig = BlobBuilder()
            BlobEncoder(runSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let runMethod = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Run"),
                mb.GetOrAddBlob(runSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ISpoofedUnscoped"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                runMethod
            )
            let emptyAttrBlob = BlobBuilder()
            emptyAttrBlob.WriteUInt16(0x0001)
            emptyAttrBlob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(runMethod, spoofCtor, mb.GetOrAddBlob(emptyAttrBlob))

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildStaticVirtualDefaultImplImage(assemblyName string) []uint8 {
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

            let createSig = BlobBuilder()
            BlobEncoder(createSig).MethodSignature(isInstanceMethod: false).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let createSigHandle = mb.GetOrAddBlob(createSig)

            let baseCreate = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Static |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.HideBySig |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Create"),
                createSigHandle,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let iBaseDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IStaticBase"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                baseCreate
            )

            let derivedCreate = mb.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Static |
                    MethodAttributes.Virtual |
                    MethodAttributes.HideBySig |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("N5144.IStaticBase.Create"),
                createSigHandle,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let iDerivedDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IStaticDerived"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                derivedCreate
            )
            let _ = mb.AddInterfaceImplementation(iDerivedDef, iBaseDef)
            let _ = mb.AddMethodImplementation(iDerivedDef, derivedCreate, baseCreate)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildOverloadedCompilerFeatureAttrImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let cfrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("CompilerFeatureRequiredAttribute")
            )
            let strCtorSig = BlobBuilder()
            BlobEncoder(strCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().String()
                )
            let strCtorSigHandle = mb.GetOrAddBlob(strCtorSig)
            let cfrCtorRef = mb.AddMemberReference(cfrRef, mb.GetOrAddString(".ctor"), strCtorSigHandle)

            let intCtorSig = BlobBuilder()
            BlobEncoder(intCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )

            // Overload 1 (declared FIRST): .ctor(string s) with [CompilerFeatureRequired("UnsupportedStringFeature")].
            let sParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("s"), 1)
            let ctorStr = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                strCtorSigHandle,
                -1,
                sParam
            )
            // Overload 2 (declared SECOND): .ctor(int32 n) — supported.
            let nParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("n"), 1)
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(intCtorSig),
                -1,
                nParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("OverloadedFeatureAttr"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                ctorStr
            )

            let cfrBlob = BlobBuilder()
            cfrBlob.WriteUInt16(0x0001)
            cfrBlob.WriteSerializedString("UnsupportedStringFeature")
            cfrBlob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(ctorStr, cfrCtorRef, mb.GetOrAddBlob(cfrBlob))

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildNestedVisibilityHierarchyImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))

            let baseDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AttrBase"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let protectedNested = mb.AddTypeDefinition(
                TypeAttributes.NestedFamily | TypeAttributes.Class,
                default(StringHandle),
                mb.GetOrAddString("ProtectedTagAttribute"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddNestedType(protectedNested, baseDef)

            let publicNested = mb.AddTypeDefinition(
                TypeAttributes.NestedPublic | TypeAttributes.Class,
                default(StringHandle),
                mb.GetOrAddString("PublicTagAttribute"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddNestedType(publicNested, baseDef)

            let derivedDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AttrDerived"),
                baseDef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let hidingPrivateNested = mb.AddTypeDefinition(
                TypeAttributes.NestedPrivate | TypeAttributes.Class,
                default(StringHandle),
                mb.GetOrAddString("PublicTagAttribute"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddNestedType(hidingPrivateNested, derivedDef)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildOptionalBadParamAttrImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let dateTimeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("DateTime")
            )

            let labelParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("label"), 1)
            let whenParam = mb.AddParameter(
                ParameterAttributes.Optional | ParameterAttributes.HasDefault,
                mb.GetOrAddString("when"),
                2
            )
            let _ = mb.AddConstant(whenParam, nil)

            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().String()
                    p.AddParameter().Type().Type(dateTimeRef, isValueType: true)
                }
            )
            let optCtor = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(ctorSig),
                -1,
                labelParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("OptBadAttr"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                optCtor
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

        private func BuildInPosNamedFeatureAttrImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let cfrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("CompilerFeatureRequiredAttribute")
            )
            let strCtorSig = BlobBuilder()
            BlobEncoder(strCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().String()
                )
            let cfrCtorRef = mb.AddMemberReference(cfrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(strCtorSig))

            let firstParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("first"), 1)
            let _ = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("second"), 2)
            let twoIntSig = BlobBuilder()
            BlobEncoder(twoIntSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().Int32()
                    p.AddParameter().Type().Int32()
                }
            )
            let ctor = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(twoIntSig),
                -1,
                firstParam
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("TwoIntFeatureAttr"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                ctor
            )
            let cfrBlob = BlobBuilder()
            cfrBlob.WriteUInt16(0x0001)
            cfrBlob.WriteSerializedString("UnsupportedInPosFeature")
            cfrBlob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(ctor, cfrCtorRef, mb.GetOrAddBlob(cfrBlob))

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func BuildNullableVsObjectAttrImage(assemblyName string) []uint8 {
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
            let attrRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let nullableRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Nullable`1")
            )

            // .ctor(Nullable<int32> value)
            let valParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let nullableSig = BlobBuilder()
            BlobEncoder(nullableSig).MethodSignature(isInstanceMethod: true).Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let gi = p.AddParameter().Type().GenericInstantiation(nullableRef, 1, isValueType: true)
                    gi.AddArgument().Int32()
                }
            )
            let nullableCtor = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableSig),
                -1,
                valParam
            )

            // .ctor(object obj)
            let objParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("obj"), 1)
            let objSig = BlobBuilder()
            BlobEncoder(objSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Object()
                )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(objSig),
                -1,
                objParam
            )

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("NullableVsObjectAttr"),
                attrRef,
                MetadataTokens.FieldDefinitionHandle(1),
                nullableCtor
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
