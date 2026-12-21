// <copyright file="Issue5144HandlesConformanceHardeningTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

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
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import Xunit

/// ADR-0209 PR 6h (#5144): end-to-end `GSHARP_METADATA_MODEL=handles` and
/// `compare` conformance hardening regression tests for nullable CLR method
/// group delegate targets, handle-backed cached delegate field emission, and
/// user-declared attributes over handle-backed `System.Type`, imported enums,
/// arrays, and inherited imported base attribute members.
open class Issue5144HandlesConformanceHardeningTests {
    @Fact
    func ClrMethodGroup_NullableDelegateTargets_And_NullableEventHandlers_ByteIdentical_Mlc_Handles_Compare() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace MethodGroup5144 {\n" +
                "    public sealed class Mapper {\n" +
                "        public Type? MapType(Type? input) => input;\n" +
                "        public string? MapText(string? input) => input;\n" +
                "        public static bool IsPositive(int value) => value > 0;\n" +
                "    }\n" +
                "    public sealed class ItemArgs : EventArgs {\n" +
                "        public int Code { get; }\n" +
                "        public ItemArgs(int code) { Code = code; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MethodGroup5144Lib"
        )
        let source = `package P5144
import System
import MethodGroup5144

class Publisher {
    event Ping EventHandler?
    event Item EventHandler[ItemArgs]?

    func Wire() {
        this.Ping += (sender object?, args EventArgs) -> {}
        this.Item += (sender object?, args ItemArgs) -> {}
    }
}

class Harness {
    func BindGroups(m Mapper) bool {
        let mapType Func[Type?, Type?]? = m.MapType
        let mapText Func[string?, string?]? = m.MapText
        let pred Predicate[int32]? = Mapper.IsPositive
        let t = mapType!!(typeof(int32))
        let s = mapText!!("ok")
        return t != nil && s == "ok" && pred!!(1)
    }
}
`
        let witnessSource = source.Replace("pred!!(1)", "pred!!(2)")
        AssertMlcHandlesCompareParity(fixture.AssemblyPath, source, witnessSource, "Issue5144MethodGroupParity")
    }

    @Fact
    func NonCapturingLambda_HandleBackedDelegates_EmitCachedDelegateFields_ByteIdentical_Mlc_Handles() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace CachedDel5144 {\n" +
                "    public delegate int IntTransform(int value);\n" +
                "    public sealed class CustomArgs : EventArgs {\n" +
                "        public int Value { get; }\n" +
                "        public CustomArgs(int value) { Value = value; }\n" +
                "    }\n" +
                "    public static class Runner {\n" +
                "        public static int Apply(IntTransform fn, int x) => fn(x);\n" +
                "        public static bool Test(Predicate<int> pred, int x) => pred(x);\n" +
                "        public static int Sort(Comparison<int> cmp, int a, int b) => cmp(a, b);\n" +
                "    }\n" +
                "}\n",
            assemblyName: "CachedDel5144Lib"
        )
        let source = `package P5144
import System
import CachedDel5144

class Emitter {
    event Changed EventHandler?
    event Updated EventHandler[CustomArgs]?

    func Subscribe() {
        this.Changed += (s object?, e EventArgs) -> {}
        this.Updated += (s object?, e CustomArgs) -> {}
    }

    func Run(x int32) int32 {
        let a = Runner.Apply((v int32) -> v + 1, x)
        let b = Runner.Test((v int32) -> v > 0, a)
        let c = Runner.Sort((l int32, r int32) -> l - r, a, 10)
        return if b {
            c
        } else {
            0
        }
    }
}
`
        let witnessSource = source.Replace("v + 1", "v + 2")
        let (mlcBytes, handlesBytes) = AssertMlcHandlesCompareParity(
            fixture.AssemblyPath,
            source,
            witnessSource,
            "Issue5144CachedDelegateParity"
        )
        let cachedFields = CollectCachedDelegateFieldNames(handlesBytes)
        Assert.NotEmpty(cachedFields)
        Assert.True(
            cachedFields.Count >= 5,
            "Expected cached delegate fields for all 5 non-capturing lambdas in handles mode; found ${cachedFields.Count}: ${string.Join(", ", cachedFields)}"
        )
        Assert.Equal(CollectCachedDelegateFieldNames(mlcBytes), cachedFields)
    }

    @Fact
    func UserDeclaredAttribute_HandleBacked_SystemType_Enums_Arrays_And_ImportedBaseMembers_ByteIdentical() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace Attr5144 {\n" +
                "    public enum ExtKind : byte { Alpha = 1, Beta = 2 }\n" +
                "    public abstract class ExtBaseAttribute : Attribute {\n" +
                "        public string? BaseTag { get; set; }\n" +
                "        public Type[]? BaseTypes { get; set; }\n" +
                "        public ExtKind BaseKind { get; set; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Attr5144Lib"
        )
        let source = `package P5144
import System
import Attr5144

class SampleTarget {}

@AttributeUsage(AttributeTargets.Class, AllowMultiple: true)
class MyMetaAttribute : ExtBaseAttribute {
    prop TargetProp Type? { get; set; }
    prop KindProp ExtKind { get; set; }
    prop KindsProp []?ExtKind { get; set; }
    prop TypesProp []?Type { get; set; }
    prop ObjectsProp []?object { get; set; }

    init(target Type, kind ExtKind, kinds []ExtKind, types []Type, boxed object?) {}
}

@MyMeta(
    typeof(SampleTarget),
    ExtKind.Beta,
    []ExtKind{ExtKind.Alpha, ExtKind.Beta},
    []Type{typeof(SampleTarget), typeof(string)},
    ExtKind.Alpha,
    BaseTag: "v1",
    BaseTypes: []Type{typeof(SampleTarget)},
    BaseKind: ExtKind.Beta,
    TargetProp: typeof(int32),
    KindProp: ExtKind.Alpha,
    KindsProp: []ExtKind{ExtKind.Beta},
    TypesProp: []Type{typeof(SampleTarget)},
    ObjectsProp: []Type{typeof(SampleTarget)}
)
@MyMeta(
    typeof(int32),
    ExtKind.Alpha,
    []ExtKind{},
    []Type{},
    []ExtKind{ExtKind.Alpha, ExtKind.Beta}
)
@MyMeta(
    typeof(string),
    ExtKind.Beta,
    []ExtKind{},
    []Type{},
    cast[Type?](nil)
)
class Annotated {}
`
        let witnessSource = source.Replace("BaseTag: \"v1\"", "BaseTag: \"v2\"")
        let (_, handlesBytes) = AssertMlcHandlesCompareParity(
            fixture.AssemblyPath,
            source,
            witnessSource,
            "Issue5144UserAttrParity"
        )
        let customAttrCount = CountCustomAttributesByTypeName(handlesBytes, "Annotated", "MyMetaAttribute")
        Assert.Equal(3, customAttrCount)
    }

    @Fact
    func UserDeclaredAttribute_HandleBackedEnum_RejectsPlainInt_InBoth_Mlc_And_Handles() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace AttrReject5144 {\n" +
                "    public enum ExtKind : byte { Alpha = 1, Beta = 2 }\n" +
                "}\n",
            assemblyName: "AttrReject5144Lib"
        )
        let source = `package P5144
import System
import AttrReject5144

class NeedsEnumAttribute : Attribute {
    init(kind ExtKind) {}
}

@NeedsEnum(1)
class BadTarget {}
`
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let override_ = MetadataModel.Override(mode)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let tree = SyntaxTree.Parse(SourceText.From(source, "bad_attr.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "BadAttr5144",
                assemblyVersion: "1.0.0.0"
            )
            Assert.False(
                result.Success,
                "Expected emit failure in $mode mode when passing int32 to imported enum attribute ctor."
            )
            Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0583")
        }
    }

    @Fact
    func PureHandleBacked_CachedDelegateFields_Emitted_ForConversion_To_MetadataDelegate() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace PureCachedDel5144 {\n" +
                "    public delegate int IntTransform(int value);\n" +
                "}\n",
            assemblyName: "PureCachedDel5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "PureCachedDel5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let intTransformDef = RequireType(extMod, "PureCachedDel5144.IntTransform")
        let predicateDef = RequireType(coreLib, "System.Predicate`1")
        let predicateOfInt = set.GetConstructed(predicateDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(intTransformDef.ClrType)
        Assert.Null(predicateOfInt.ClrType)

        let pkg = PackageSymbol("PureCached5144", declaration: nil)
        let hostClass = StructSymbol(
            "PureHost",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "PureCached5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil
        )

        // Lambda 1: (x int32) -> x converted to pure handle-backed IntTransform
        let p1 = ParameterSymbol("x", TypeSymbol.Int32)
        let fn1Sym = FunctionSymbol("<lambda1>", ImmutableArray.Create(p1), TypeSymbol.Int32, $package: pkg){
            LexicalEnclosingType = hostClass
        }
        let fn1Type = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Int32)
        let body1 = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, BoundVariableExpression(nil, p1)))
        )
        let lit1 = BoundFunctionLiteralExpression(nil, fn1Sym, fn1Type, body1, ImmutableArray[VariableSymbol].Empty)
        let hostFn1 = FunctionSymbol(
            "GetTransform",
            ImmutableArray[ParameterSymbol].Empty,
            intTransformDef,
            declaration: nil,
            $package: pkg,
            accessibility: Accessibility.Public,
            receiverType: cast[TypeSymbol](hostClass)
        )

        // Lambda 2: (x int32) -> true converted to pure handle-backed Predicate[int32]
        let p2 = ParameterSymbol("x", TypeSymbol.Int32)
        let fn2Sym = FunctionSymbol("<lambda2>", ImmutableArray.Create(p2), TypeSymbol.Bool, $package: pkg){
            LexicalEnclosingType = hostClass
        }
        let fn2Type = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Bool)
        let body2 = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, BoundLiteralExpression(nil, true)))
        )
        let lit2 = BoundFunctionLiteralExpression(nil, fn2Sym, fn2Type, body2, ImmutableArray[VariableSymbol].Empty)
        let hostFn2 = FunctionSymbol(
            "GetPredicate",
            ImmutableArray[ParameterSymbol].Empty,
            predicateOfInt,
            declaration: nil,
            $package: pkg,
            accessibility: Accessibility.Public,
            receiverType: cast[TypeSymbol](hostClass)
        )
        hostClass.SetMethods(ImmutableArray.Create(hostFn1, hostFn2))

        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
        functions[hostFn1] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundConversionExpression(nil, intTransformDef, lit1))
            )
        )
        functions[hostFn2] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundConversionExpression(nil, predicateOfInt, lit2))
            )
        )

        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutableDictionary(),
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(hostClass),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: "PureCached5144")
        let peBytes = ms.ToArray()
        let cachedFields = CollectCachedDelegateFieldNames(peBytes)
        Assert.Equal(2, cachedFields.Count)
        let typeRefs = CollectTypeRefFullNames(peBytes)
        Assert.Contains("PureCachedDel5144.IntTransform", typeRefs)
        Assert.Contains("System.Predicate`1", typeRefs)
        Assert.DoesNotContain("System.Func`2", typeRefs)
    }

    @Fact
    func PureHandleBacked_UserDeclaredAttribute_WithMetadataSystemType_Enum_Array_And_ImportedBaseMember() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace PureAttr5144 {\n" +
                "    public enum ExtKind : byte { Alpha = 1, Beta = 2 }\n" +
                "    public abstract class ExtBaseAttribute : Attribute {\n" +
                "        public string? BaseTag { get; set; }\n" +
                "        public Type[]? BaseTypes { get; set; }\n" +
                "        public ExtKind BaseKind { get; set; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "PureAttr5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "PureAttr5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let extKindDef = RequireType(extMod, "PureAttr5144.ExtKind")
        let extBaseDef = RequireType(extMod, "PureAttr5144.ExtBaseAttribute")
        let systemTypeDef = RequireType(coreLib, "System.Type")
        let systemObjectDef = RequireType(coreLib, "System.Object")
        let extKindVec = set.GetArray(extKindDef)
        let systemTypeVec = set.GetArray(systemTypeDef)

        Assert.Null(extKindDef.ClrType)
        Assert.Null(extBaseDef.ClrType)
        Assert.Null(systemTypeDef.ClrType)
        Assert.Null(extKindVec.ClrType)
        Assert.Null(systemTypeVec.ClrType)

        let pkg = PackageSymbol("PureAttrConsumer5144", declaration: nil)
        let nullableObj = NullableTypeSymbol.Get(systemObjectDef)
        let ctorParams = ImmutableArray.Create(
            ParameterSymbol("target", systemTypeDef),
            ParameterSymbol("kind", extKindDef),
            ParameterSymbol("kinds", extKindVec),
            ParameterSymbol("types", systemTypeVec),
            ParameterSymbol("boxed", nullableObj)
        )
        let attrFields = ImmutableArray.Create(
            FieldSymbol("target", systemTypeDef, Accessibility.Private),
            FieldSymbol("kind", extKindDef, Accessibility.Private),
            FieldSymbol("kinds", extKindVec, Accessibility.Private),
            FieldSymbol("types", systemTypeVec, Accessibility.Private),
            FieldSymbol("boxed", nullableObj, Accessibility.Private)
        )
        let attrClass = StructSymbol(
            "PureMetaAttribute",
            attrFields,
            Accessibility.Public,
            nil,
            "PureAttrConsumer5144",
            false,
            false,
            true,
            ctorParams,
            false,
            nil
        )
        attrClass.SetImportedBaseType(extBaseDef)

        let targetClass = StructSymbol(
            "PureAnnotated",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "PureAttrConsumer5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil
        )
        let dummyTree = SyntaxTree.Parse(SourceText.From("package P\n@PureMeta\nclass PureAnnotated {}\n", "dummy.gs"))
        let dummyClassDecl = dummyTree.Root.Members.OfType[StructDeclarationSyntax]().First()
        let annotationSyntax = dummyClassDecl.Annotations[0]

        let boundAttr = BoundAttribute(
            annotationSyntax,
            attrClass,
            AttributeTargetKind.Type,
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(nil, targetClass, systemTypeDef, annotationSyntax),
                BoundAttributeArgument(nil, uint8(2), extKindDef, annotationSyntax),
                BoundAttributeArgument(nil, []uint8{uint8(1), uint8(2)}, extKindVec, annotationSyntax),
                BoundAttributeArgument(nil, []object? {targetClass, systemTypeDef}, systemTypeVec, annotationSyntax),
                BoundAttributeArgument(nil, uint8(1), extKindDef, annotationSyntax)
            ),
            ImmutableArray.Create[BoundAttributeArgument](
                BoundAttributeArgument(
                    "BaseTag",
                    "pure-v1",
                    TypeSymbol.String,
                    annotationSyntax,
                    isMemberAssignment: true
                ),
                BoundAttributeArgument(
                    "BaseTypes",
                    []object? {targetClass},
                    systemTypeVec,
                    annotationSyntax,
                    isMemberAssignment: true
                ),
                BoundAttributeArgument("BaseKind", uint8(2), extKindDef, annotationSyntax, isMemberAssignment: true)
            )
        )
        targetClass.SetAttributes(ImmutableArray.Create[BoundAttribute](boundAttr))

        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Empty,
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(attrClass, targetClass),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: "PureAttrConsumer5144")
        let peBytes = ms.ToArray()
        Assert.Equal(1, CountCustomAttributesByTypeName(peBytes, "PureAnnotated", "PureMetaAttribute"))
        let blobBytes = GetFirstCustomAttributeBlobByTypeName(peBytes, "PureAnnotated", "PureMetaAttribute")
        Assert.NotEmpty(blobBytes)
        // Verify the custom-attribute blob encodes the inherited BaseTag named argument.
        let blobText = System.Text.Encoding.UTF8.GetString(blobBytes)
        Assert.Contains("BaseTag", blobText)
        Assert.Contains("pure-v1", blobText)
        Assert.Contains("BaseTypes", blobText)
        Assert.Contains("BaseKind", blobText)
        Assert.Contains("PureAttr5144.ExtKind", blobText)
    }

    @Fact
    func PureHandleBacked_UserDeclaredAttribute_ConstructedNestedEnum_DistinguishesTypeArguments_AcrossAllThreePaths() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace NestedEnum5144 {\n" +
                "    public class Outer<T> {\n" +
                "        public enum Kind : byte { A = 1, B = 2 }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "NestedEnum5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "NestedEnum5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let attributeDef = RequireType(coreLib, "System.Attribute")
        let kindDef = RequireType(extMod, "NestedEnum5144.Outer`1+Kind")
        let kindOfInt = set.GetConstructed(kindDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let kindOfString = set.GetConstructed(kindDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let kindOfIntVec = set.GetArray(kindOfInt)
        let kindOfStringVec = set.GetArray(kindOfString)

        Assert.Null(kindOfInt.ClrType)
        Assert.Null(kindOfString.ClrType)
        Assert.Null(kindOfIntVec.ClrType)
        Assert.Null(kindOfStringVec.ClrType)

        let dummyTree = SyntaxTree.Parse(
            SourceText.From("package P\n@NestedEnumAttr\nclass Target {}\n", "nested_enum.gs")
        )
        let annotationSyntax = dummyTree.Root.Members.OfType[StructDeclarationSyntax]().First().Annotations[0]

        // Path 1: direct constructed nested enum argument.
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "DirectReject5144",
            kindOfInt,
            BoundAttributeArgument(nil, uint8(2), kindOfString, annotationSyntax)
        )
        AssertUserAttributeOverloadSelectsMatchingNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "DirectOverload5144",
            kindOfInt,
            kindOfString,
            BoundAttributeArgument(nil, uint8(2), kindOfString, annotationSyntax)
        )

        // Path 2: constructed nested enum array argument.
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "ArrayReject5144",
            kindOfIntVec,
            BoundAttributeArgument(nil, []uint8{uint8(1), uint8(2)}, kindOfStringVec, annotationSyntax)
        )
        AssertUserAttributeOverloadSelectsMatchingNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "ArrayOverload5144",
            kindOfIntVec,
            kindOfStringVec,
            BoundAttributeArgument(nil, []uint8{uint8(1), uint8(2)}, kindOfStringVec, annotationSyntax)
        )

        // Path 3: typed-null constructed nested enum array argument.
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "TypedNullArrayReject5144",
            kindOfIntVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(kindOfStringVec), annotationSyntax)
        )
        AssertUserAttributeOverloadSelectsMatchingNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "TypedNullArrayOverload5144",
            kindOfIntVec,
            kindOfStringVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(kindOfStringVec), annotationSyntax)
        )
    }

    @Fact
    func PureHandleBacked_CachedDelegateField_TargetOnlyMethodTypeParameter_EmitsGenericHostWithVarNotMvar() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace PhantomDel5144 {\n" +
                "    public delegate int Phantom<T>(int value);\n" +
                "}\n",
            assemblyName: "PhantomDel5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "PhantomDel5144Lib")

        let phantomDef = RequireType(extMod, "PhantomDel5144.Phantom`1")
        let methodT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }
        let ctx = CompilationImportContext(set)
        let phantomOfT = ctx.GetConstructed(phantomDef, ImmutableArray.Create[TypeSymbol](methodT))
        Assert.Null(phantomOfT.ClrType)

        // Second shape: Phantom[Box[T].Kind] where Kind is a source EnumSymbol nested inside generic Box[T].
        let boxT = TypeParameterSymbol("TBox", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let boxClass = StructSymbol(
            "Box",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "PhantomCached5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil
        )
        boxClass.SetTypeParameters(ImmutableArray.Create(boxT))
        let enumTree = SyntaxTree.Parse(SourceText.From("package PhantomCached5144\nenum Kind { A = 1 }\n", "kind.gs"))
        let enumDecl = enumTree.Root.Members.OfType[EnumDeclarationSyntax]().First()
        let kindEnumDef = EnumSymbol("Kind", Accessibility.Public, "PhantomCached5144", enumDecl)
        kindEnumDef.SetContainingType(boxClass)
        let kindOfMethodT = EnumSymbol.ConstructNested(kindEnumDef, ImmutableArray.Create[TypeSymbol](methodT))
        let phantomOfNestedEnum = ctx.GetConstructed(phantomDef, ImmutableArray.Create[TypeSymbol](kindOfMethodT))
        Assert.Null(phantomOfNestedEnum.ClrType)

        let pkg = PackageSymbol("PhantomCached5144", declaration: nil)
        let hostClass = StructSymbol(
            "NonGenericHost",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "PhantomCached5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil
        )
        let lambdaParam = ParameterSymbol("x", TypeSymbol.Int32)
        let lambdaSym = FunctionSymbol(
            "<lambda_phantom>",
            ImmutableArray.Create(lambdaParam),
            TypeSymbol.Int32,
            $package: pkg
        ){LexicalEnclosingType = hostClass}
        let lambdaFnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Int32)
        let lambdaBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, BoundVariableExpression(nil, lambdaParam)))
        )
        let lambdaLit = BoundFunctionLiteralExpression(
            nil,
            lambdaSym,
            lambdaFnType,
            lambdaBody,
            ImmutableArray[VariableSymbol].Empty
        )
        let genericMethod = FunctionSymbol(
            "MakePhantom",
            ImmutableArray[ParameterSymbol].Empty,
            phantomOfT,
            declaration: nil,
            $package: pkg,
            accessibility: Accessibility.Public,
            receiverType: cast[TypeSymbol](hostClass)
        ){TypeParameters = ImmutableArray.Create(methodT)}

        let lambdaParam2 = ParameterSymbol("x", TypeSymbol.Int32)
        let lambdaSym2 = FunctionSymbol(
            "<lambda_phantom_nested_enum>",
            ImmutableArray.Create(lambdaParam2),
            TypeSymbol.Int32,
            $package: pkg
        ){LexicalEnclosingType = hostClass}
        let lambdaBody2 = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, BoundVariableExpression(nil, lambdaParam2)))
        )
        let lambdaLit2 = BoundFunctionLiteralExpression(
            nil,
            lambdaSym2,
            lambdaFnType,
            lambdaBody2,
            ImmutableArray[VariableSymbol].Empty
        )
        let genericMethod2 = FunctionSymbol(
            "MakePhantomNestedEnum",
            ImmutableArray[ParameterSymbol].Empty,
            phantomOfNestedEnum,
            declaration: nil,
            $package: pkg,
            accessibility: Accessibility.Public,
            receiverType: cast[TypeSymbol](hostClass)
        ){TypeParameters = ImmutableArray.Create(methodT)}
        hostClass.SetMethods(ImmutableArray.Create(genericMethod, genericMethod2))

        let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
        functions[genericMethod] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundConversionExpression(nil, phantomOfT, lambdaLit))
            )
        )
        functions[genericMethod2] = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundConversionExpression(nil, phantomOfNestedEnum, lambdaLit2))
            )
        )
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutableDictionary(),
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(boxClass, hostClass),
            interfaces: ImmutableArray[InterfaceSymbol].Empty,
            enums: ImmutableArray.Create(kindEnumDef)
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: "PhantomCached5144")
        let peBytes = ms.ToArray()

        using let pe = PEReader(MemoryStream(peBytes))
        let reader = pe.GetMetadataReader()
        var cachedFieldCount = 0
        for th in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(th)
            for fh in td.GetFields() {
                let fd = reader.GetFieldDefinition(fh)
                if reader.GetString(fd.Name) == "<>9__cached" {
                    cachedFieldCount++
                    Assert.Equal(1, td.GetGenericParameters().Count)
                    let sigBytes = reader.GetBlobBytes(fd.Signature)
                    Assert.Contains(uint8(0x13), sigBytes) // ELEMENT_TYPE_VAR (!0)
                    Assert.DoesNotContain(uint8(0x1E), sigBytes) // never ELEMENT_TYPE_MVAR (!!0) in a FieldDef

                }
            }
        }
        Assert.Equal(2, cachedFieldCount)

        var cachedFieldMemberRefCount = 0
        for mrh in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrh)
            if reader.GetString(mr.Name) == "<>9__cached" {
                cachedFieldMemberRefCount++
                let sigBytes = reader.GetBlobBytes(mr.Signature)
                Assert.Contains(uint8(0x13), sigBytes) // ELEMENT_TYPE_VAR (!0)
                Assert.DoesNotContain(uint8(0x1E), sigBytes) // never ELEMENT_TYPE_MVAR (!!0)

            }
        }
        Assert.Equal(2, cachedFieldMemberRefCount)

        // Linear scaling + formal substitution for nested named delegates whose signature wraps
        // a handle-backed ConstructedMetadataTypeSymbol (Phantom[T]): `Wrap[Wrap[...Actual]]`
        // visits each delegate construction exactly once and substitutes formal T -> Actual.
        let formalT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let wrapDef = DelegateTypeSymbol(
            "Wrap",
            "PhantomCached5144",
            Accessibility.Public,
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            nil
        )
        wrapDef.SetTypeParameters(ImmutableArray.Create(formalT))
        let phantomOfFormal = ctx.GetConstructed(phantomDef, ImmutableArray.Create[TypeSymbol](formalT))
        wrapDef.SetSignature(ImmutableArray.Create(ParameterSymbol("p", phantomOfFormal, false)), phantomOfFormal)
        let actualT = TypeParameterSymbol("Actual", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        var nestedWrap TypeSymbol = actualT
        let depth = 12
        for var i = 0; i < depth; i++ {
            nestedWrap = DelegateTypeSymbol.Construct(wrapDef, ImmutableArray.Create(nestedWrap))
        }
        let collected = List[TypeParameterSymbol]()
        var delegateVisits = 0
        LambdaEnclosingTypeParameterCollector.CollectReferencedTypeParameters(
            nestedWrap,
            collected,
            (_ DelegateTypeSymbol) -> delegateVisits++
        )
        Assert.Equal(depth, delegateVisits)
        Assert.Equal([]TypeParameterSymbol{actualT}, collected)
    }

    @Fact
    func ClosureEmitter_NestedGenericMethod_And_LocalFunction_TieOrdinalOrder_ByteIdentical_Mlc_Handles() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace TieOrd5144 {\n" +
                "    public delegate int Phantom<T>(int value);\n" +
                "}\n",
            assemblyName: "TieOrd5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "TieOrd5144Lib")
        let phantomDef = RequireType(extMod, "TieOrd5144.Phantom`1")
        Assert.True(resolver.TryResolveType("TieOrd5144.Phantom`1", out var clrPhantomOpen))
        Assert.True(resolver.TryResolveType("System.Object", out var clrObject))

        let emitWithPhantom = func (useHandleBacked bool) []uint8 {
            let outerT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
                IsMethodTypeParameter = true
            }
            let innerU = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
                IsMethodTypeParameter = true
            }
            let phantomOfT TypeSymbol = if useHandleBacked {
                let ctx = CompilationImportContext(set)
                let sym = ctx.GetConstructed(phantomDef, ImmutableArray.Create[TypeSymbol](outerT))
                Assert.Null(sym.ClrType)
                sym
            } else {
                let sym = ImportedTypeSymbol.GetConstructed(
                    clrPhantomOpen.MakeGenericType(clrObject),
                    clrPhantomOpen,
                    ImmutableArray.Create[TypeSymbol](outerT)
                )
                Assert.NotNull(sym.ClrType)
                sym
            }

            let pkg = PackageSymbol("TieOrdConsumer5144", declaration: nil)
            let hostClass = StructSymbol(
                "Host",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                "TieOrdConsumer5144",
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            let pPhantom = ParameterSymbol("p", phantomOfT)
            let pU = ParameterSymbol("u", innerU)
            let lambdaSym = FunctionSymbol("<lambda_tie>", ImmutableArray.Create(pPhantom, pU), innerU, $package: pkg){
                LexicalEnclosingType = hostClass
            }
            let lambdaFnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](phantomOfT, innerU), innerU)
            let lambdaBody = BoundBlockStatement(
                nil,
                ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, BoundVariableExpression(nil, pU)))
            )
            let lambdaLit = BoundFunctionLiteralExpression(
                nil,
                lambdaSym,
                lambdaFnType,
                lambdaBody,
                ImmutableArray[VariableSymbol].Empty
            )
            let outerMethod = FunctionSymbol(
                "Run",
                ImmutableArray[ParameterSymbol].Empty,
                lambdaFnType,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public,
                receiverType: cast[TypeSymbol](hostClass)
            ){TypeParameters = ImmutableArray.Create(outerT, innerU)}
            hostClass.SetMethods(ImmutableArray.Create(outerMethod))

            let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
            functions[outerMethod] = BoundBlockStatement(
                nil,
                ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, lambdaLit))
            )
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                functions.ToImmutableDictionary(),
                entryPoint: nil,
                statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
                structs: ImmutableArray.Create(hostClass),
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: "TieOrdConsumer5144")
            return ms.ToArray()
        }

        let mlcBytes = emitWithPhantom(false)
        let handlesBytes = emitWithPhantom(true)

        let readLambdaHostGenericParamNames = func (peBytes []uint8) List[string] {
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            for th in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(th)
                if reader.GetString(td.Name).StartsWith("<lambda_host_", StringComparison.Ordinal) {
                    let names = List[string]()
                    for gph in td.GetGenericParameters() {
                        names.Add(reader.GetString(reader.GetGenericParameter(gph).Name))
                    }
                    return names
                }
            }
            return List[string]()
        }

        Assert.Equal([]string{"T", "U"}, readLambdaHostGenericParamNames(mlcBytes))
        Assert.Equal([]string{"T", "U"}, readLambdaHostGenericParamNames(handlesBytes))
        Assert.Equal(mlcBytes, handlesBytes)
    }

    @Fact
    func PureHandleBacked_UserDeclaredAttribute_HandleBackedEnumParam_AcceptsLegacyImportedEnumArg_AcrossAllThreePaths() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace MixedEnum5144 {\n" +
                "    public enum ExtKind : byte { Alpha = 1, Beta = 2 }\n" +
                "    public class Outer<T> {\n" +
                "        public enum Kind : byte { A = 1, B = 2 }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MixedEnum5144Lib"
        )
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "MixedEnum5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let attributeDef = RequireType(coreLib, "System.Attribute")
        let extKindDef = RequireType(extMod, "MixedEnum5144.ExtKind")
        let extKindVec = set.GetArray(extKindDef)
        let nestedKindDef = RequireType(extMod, "MixedEnum5144.Outer`1+Kind")
        let nestedKindOfInt = set.GetConstructed(nestedKindDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let nestedKindOfIntVec = set.GetArray(nestedKindOfInt)
        let nestedKindOfStr = set.GetConstructed(nestedKindDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let nestedKindOfStrVec = set.GetArray(nestedKindOfStr)

        Assert.True(resolver.TryResolveType("MixedEnum5144.ExtKind", out var clrExtKind))
        Assert.True(resolver.TryResolveType("MixedEnum5144.Outer`1+Kind", out var clrNestedKindOpen))
        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt32))
        Assert.True(resolver.TryResolveType("System.String", out var clrString))
        let legacyExtKind = TypeSymbol.FromClrTypeWithoutNullability(clrExtKind, NullabilityFreeReason.TypeStructure)
        let legacyExtKindVec = SliceTypeSymbol.Get(legacyExtKind)
        let legacyNestedInt = TypeSymbol.FromClrTypeWithoutNullability(
            clrNestedKindOpen.MakeGenericType(clrInt32),
            NullabilityFreeReason.TypeStructure
        )
        let legacyNestedIntVec = SliceTypeSymbol.Get(legacyNestedInt)
        let legacyNestedStr = TypeSymbol.FromClrTypeWithoutNullability(
            clrNestedKindOpen.MakeGenericType(clrString),
            NullabilityFreeReason.TypeStructure
        )
        let legacyNestedStrVec = SliceTypeSymbol.Get(legacyNestedStr)

        Assert.Null(extKindDef.ClrType)
        Assert.NotNull(legacyExtKind.ClrType)
        Assert.Null(nestedKindOfInt.ClrType)
        Assert.NotNull(legacyNestedInt.ClrType)

        let dummyTree = SyntaxTree.Parse(
            SourceText.From("package P\n@MixedEnumAttr\nclass Target {}\n", "mixed_enum.gs")
        )
        let annotationSyntax = dummyTree.Root.Members.OfType[StructDeclarationSyntax]().First().Annotations[0]

        // All 3 paths (direct, array, typed-null array) accept a legacy ImportedTypeSymbol for the same enum,
        // including named property validation on a handle-backed enum field/property.
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedExtDirect5144",
            extKindDef,
            BoundAttributeArgument(nil, uint8(2), legacyExtKind, annotationSyntax),
            BoundAttributeArgument("KindField", uint8(1), legacyExtKind, annotationSyntax, isMemberAssignment: true)
        )
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedExtArray5144",
            extKindVec,
            BoundAttributeArgument(nil, []uint8{uint8(1), uint8(2)}, legacyExtKindVec, annotationSyntax),
            BoundAttributeArgument(
                "KindField",
                []uint8{uint8(2)},
                legacyExtKindVec,
                annotationSyntax,
                isMemberAssignment: true
            )
        )
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedExtTypedNullArray5144",
            extKindVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(legacyExtKindVec), annotationSyntax),
            BoundAttributeArgument(
                "KindField",
                nil,
                NullableTypeSymbol.Get(legacyExtKindVec),
                annotationSyntax,
                isMemberAssignment: true
            )
        )

        // Constructed nested enum: handle-backed Outer[int32].Kind accepts legacy Outer<int>.Kind
        // and rejects legacy Outer<string>.Kind across all 3 paths.
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedDirect5144",
            nestedKindOfInt,
            BoundAttributeArgument(nil, uint8(1), legacyNestedInt, annotationSyntax),
            nil
        )
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedArray5144",
            nestedKindOfIntVec,
            BoundAttributeArgument(nil, []uint8{uint8(1)}, legacyNestedIntVec, annotationSyntax),
            nil
        )
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedTypedNull5144",
            nestedKindOfIntVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(legacyNestedIntVec), annotationSyntax),
            nil
        )
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedRejectDirect5144",
            nestedKindOfInt,
            BoundAttributeArgument(nil, uint8(1), legacyNestedStr, annotationSyntax)
        )
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedRejectArray5144",
            nestedKindOfIntVec,
            BoundAttributeArgument(nil, []uint8{uint8(1)}, legacyNestedStrVec, annotationSyntax)
        )
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "MixedNestedRejectTypedNull5144",
            nestedKindOfIntVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(legacyNestedStrVec), annotationSyntax)
        )

        // Reverse mixed representation: legacy ImportedTypeSymbol array parameter with
        // handle-backed typed-null argument (accepts matching enum, rejects mismatched nested enum).
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "ReverseMixedExtTypedNull5144",
            legacyExtKindVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(extKindVec), annotationSyntax),
            BoundAttributeArgument(
                "KindField",
                nil,
                NullableTypeSymbol.Get(extKindVec),
                annotationSyntax,
                isMemberAssignment: true
            )
        )
        AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver,
            attributeDef,
            annotationSyntax,
            "ReverseMixedNestedTypedNull5144",
            legacyNestedIntVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(nestedKindOfIntVec), annotationSyntax),
            nil
        )
        AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver,
            attributeDef,
            annotationSyntax,
            "ReverseMixedNestedRejectTypedNull5144",
            legacyNestedIntVec,
            BoundAttributeArgument(nil, nil, NullableTypeSymbol.Get(nestedKindOfStrVec), annotationSyntax)
        )
    }

    shared {
        private func AssertMlcHandlesCompareParity(
            referencePath string,
            source string,
            witnessSource string,
            assemblyName string
        )(MlcBytes[]uint8, HandlesBytes[]uint8) {
            var mlcBytes []uint8
            {
                using let mlcOverride = MetadataModel.Override(MetadataModelMode.Mlc)
                using let resolver = ReferenceResolver.WithReferences([]string{referencePath})
                mlcBytes = EmitDeterministicBytes(source, resolver, assemblyName)
            }
            var handlesBytes []uint8
            var witnessBytes []uint8
            {
                using let handlesOverride = MetadataModel.Override(MetadataModelMode.Handles)
                using let resolver = ReferenceResolver.WithReferences([]string{referencePath})
                Assert.NotNull(resolver.ImageSet)
                handlesBytes = EmitDeterministicBytes(source, resolver, assemblyName)
                witnessBytes = EmitDeterministicBytes(witnessSource, resolver, assemblyName)
            }
            var compareBytes []uint8
            {
                using let compareOverride = MetadataModel.Override(MetadataModelMode.Compare)
                using let measurements = CompilationMeasurements.Start("parity-6h")
                using let resolver = ReferenceResolver.WithReferences([]string{referencePath})
                Assert.NotNull(resolver.ImageSet)
                compareBytes = EmitDeterministicBytes(source, resolver, assemblyName)
                Assert.Equal(0, measurements.GetCounter(MetadataModelComparison.CounterName))
            }
            Assert.NotEmpty(mlcBytes)
            Assert.Equal(mlcBytes, handlesBytes)
            Assert.Equal(mlcBytes, compareBytes)
            Assert.NotEqual(
                Convert.ToHexString(SHA256.HashData(mlcBytes)),
                Convert.ToHexString(SHA256.HashData(witnessBytes))
            )
            return (mlcBytes, handlesBytes)
        }

        private func EmitDeterministicBytes(source string, resolver ReferenceResolver, assemblyName string) []uint8 {
            let tree = SyntaxTree.Parse(SourceText.From(source, "$assemblyName.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: assemblyName,
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            return stream.ToArray()
        }

        private func CollectCachedDelegateFieldNames(peBytes []uint8) List[string] {
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            let names = List[string]()
            for fh in reader.FieldDefinitions {
                let name = reader.GetString(reader.GetFieldDefinition(fh).Name)
                if name.StartsWith("<>9__", StringComparison.Ordinal) {
                    names.Add(name)
                }
            }
            names.Sort(StringComparer.Ordinal)
            return names
        }

        private func CollectTypeRefFullNames(peBytes []uint8) List[string] {
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            let names = List[string]()
            for trh in reader.TypeReferences {
                let tr = reader.GetTypeReference(trh)
                let ns = reader.GetString(tr.Namespace)
                let name = reader.GetString(tr.Name)
                names.Add(
                    if string.IsNullOrEmpty(ns) {
                        name
                    } else {
                        "$ns.$name"
                    }
                )
            }
            return names
        }

        private func CountCustomAttributesByTypeName(peBytes []uint8, typeName string, attrTypeName string) int32 {
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            var count = 0
            for th in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(th)
                if reader.GetString(td.Name) == typeName {
                    for cah in td.GetCustomAttributes() {
                        if GetCustomAttributeTypeName(reader, reader.GetCustomAttribute(cah)) == attrTypeName {
                            count++
                        }
                    }
                }
            }
            return count
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(
                module.TryGetDefinition(fullName, out var handle),
                "Type '$fullName' not found in ${module.Identity.Name}"
            )
            return module.GetTypeSymbol(handle)
        }

        private func GetFirstCustomAttributeBlobByTypeName(
            peBytes []uint8,
            typeName string,
            attrTypeName string
        ) []uint8 {
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            for th in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(th)
                if reader.GetString(td.Name) == typeName {
                    for cah in td.GetCustomAttributes() {
                        let ca = reader.GetCustomAttribute(cah)
                        if GetCustomAttributeTypeName(reader, ca) == attrTypeName {
                            return reader.GetBlobBytes(ca.Value)
                        }
                    }
                }
            }
            return Array.Empty[uint8]()
        }

        private func GetCustomAttributeTypeName(reader MetadataReader, ca CustomAttribute) string {
            if ca.Constructor.Kind == HandleKind.MethodDefinition {
                let md = reader.GetMethodDefinition(MethodDefinitionHandle(ca.Constructor))
                return reader.GetString(reader.GetTypeDefinition(md.GetDeclaringType()).Name)
            }
            if ca.Constructor.Kind == HandleKind.MemberReference {
                let mr = reader.GetMemberReference(MemberReferenceHandle(ca.Constructor))
                if mr.Parent.Kind == HandleKind.TypeReference {
                    return reader.GetString(reader.GetTypeReference(TypeReferenceHandle(mr.Parent)).Name)
                }
                if mr.Parent.Kind == HandleKind.TypeDefinition {
                    return reader.GetString(reader.GetTypeDefinition(TypeDefinitionHandle(mr.Parent)).Name)
                }
            }
            return ""
        }

        private func AssertUserAttributeRejectsIncompatibleNestedEnum(
            resolver ReferenceResolver,
            attributeDef MetadataTypeSymbol,
            annotationSyntax AnnotationSyntax,
            assemblyName string,
            declaredParamType TypeSymbol,
            suppliedArg BoundAttributeArgument
        ) {
            let pkg = PackageSymbol(assemblyName, declaration: nil)
            let attrClass = StructSymbol(
                "SingleNestedEnumAttribute",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            attrClass.SetImportedBaseType(attributeDef)
            let ctorFn = FunctionSymbol(
                ".ctor",
                ImmutableArray.Create(ParameterSymbol("k", declaredParamType)),
                TypeSymbol.Void,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public,
                receiverType: cast[TypeSymbol](attrClass)
            )
            attrClass.SetExplicitConstructors(ImmutableArray.Create(ConstructorSymbol(ctorFn, nil)))

            let targetClass = StructSymbol(
                "Target",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            targetClass.SetAttributes(
                ImmutableArray.Create(
                    BoundAttribute(
                        annotationSyntax,
                        attrClass,
                        AttributeTargetKind.Type,
                        ImmutableArray.Create(suppliedArg),
                        ImmutableArray[BoundAttributeArgument].Empty
                    )
                )
            )
            let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
            functions[ctorFn] = emptyBlock
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                functions.ToImmutableDictionary(),
                entryPoint: nil,
                statement: emptyBlock,
                structs: ImmutableArray.Create(attrClass, targetClass),
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let ms = MemoryStream()
            let ex = Assert.Throws[EmitDiagnosticException](
                () -> {
                    ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
                }
            )
            Assert.Equal("GS0583", ex.DiagnosticId)
        }

        private func AssertUserAttributeOverloadSelectsMatchingNestedEnum(
            resolver ReferenceResolver,
            attributeDef MetadataTypeSymbol,
            annotationSyntax AnnotationSyntax,
            assemblyName string,
            firstCtorParamType TypeSymbol,
            secondCtorParamType TypeSymbol,
            suppliedArg BoundAttributeArgument
        ) {
            let pkg = PackageSymbol(assemblyName, declaration: nil)
            let attrClass = StructSymbol(
                "OverloadedNestedEnumAttribute",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            attrClass.SetImportedBaseType(attributeDef)
            let firstCtorFn = FunctionSymbol(
                ".ctor",
                ImmutableArray.Create(ParameterSymbol("k", firstCtorParamType)),
                TypeSymbol.Void,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public,
                receiverType: cast[TypeSymbol](attrClass)
            )
            let secondCtorFn = FunctionSymbol(
                ".ctor",
                ImmutableArray.Create(ParameterSymbol("k", secondCtorParamType)),
                TypeSymbol.Void,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public,
                receiverType: cast[TypeSymbol](attrClass)
            )
            attrClass.SetExplicitConstructors(
                ImmutableArray.Create(ConstructorSymbol(firstCtorFn, nil), ConstructorSymbol(secondCtorFn, nil))
            )

            let targetClass = StructSymbol(
                "Target",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            targetClass.SetAttributes(
                ImmutableArray.Create(
                    BoundAttribute(
                        annotationSyntax,
                        attrClass,
                        AttributeTargetKind.Type,
                        ImmutableArray.Create(suppliedArg),
                        ImmutableArray[BoundAttributeArgument].Empty
                    )
                )
            )
            let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
            functions[firstCtorFn] = emptyBlock
            functions[secondCtorFn] = emptyBlock
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                functions.ToImmutableDictionary(),
                entryPoint: nil,
                statement: emptyBlock,
                structs: ImmutableArray.Create(attrClass, targetClass),
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
            let peBytes = ms.ToArray()
            Assert.Equal(1, CountCustomAttributesByTypeName(peBytes, "Target", "OverloadedNestedEnumAttribute"))
            // Verify the second constructor overload (Outer[string].Kind), not the first (Outer[int32].Kind), was bound.
            using let pe = PEReader(MemoryStream(peBytes))
            let reader = pe.GetMetadataReader()
            var attrCtors = List[MethodDefinitionHandle]()
            var selectedCtor = default(EntityHandle)
            for th in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(th)
                let name = reader.GetString(td.Name)
                if name == "OverloadedNestedEnumAttribute" {
                    for mh in td.GetMethods() {
                        if reader.GetString(reader.GetMethodDefinition(mh).Name) == ".ctor" {
                            attrCtors.Add(mh)
                        }
                    }
                } else if name == "Target" {
                    for cah in td.GetCustomAttributes() {
                        let ca = reader.GetCustomAttribute(cah)
                        if GetCustomAttributeTypeName(reader, ca) == "OverloadedNestedEnumAttribute" {
                            selectedCtor = ca.Constructor
                        }
                    }
                }
            }
            Assert.Equal(2, attrCtors.Count)
            Assert.Equal(EntityHandle(attrCtors[1]), selectedCtor)
        }

        private func AssertUserAttributeAcceptsMixedEnumAndNamedMember(
            resolver ReferenceResolver,
            attributeDef MetadataTypeSymbol,
            annotationSyntax AnnotationSyntax,
            assemblyName string,
            declaredParamType TypeSymbol,
            suppliedArg BoundAttributeArgument,
            namedArg BoundAttributeArgument?
        ) {
            let pkg = PackageSymbol(assemblyName, declaration: nil)
            let field = FieldSymbol("KindField", declaredParamType, Accessibility.Public)
            let attrClass = StructSymbol(
                "MixedEnumAttribute",
                ImmutableArray.Create(field),
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            attrClass.SetImportedBaseType(attributeDef)
            let ctorFn = FunctionSymbol(
                ".ctor",
                ImmutableArray.Create(ParameterSymbol("k", declaredParamType)),
                TypeSymbol.Void,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public,
                receiverType: cast[TypeSymbol](attrClass)
            )
            attrClass.SetExplicitConstructors(ImmutableArray.Create(ConstructorSymbol(ctorFn, nil)))

            let targetClass = StructSymbol(
                "Target",
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                nil,
                assemblyName,
                false,
                false,
                true,
                ImmutableArray[ParameterSymbol].Empty,
                false,
                nil
            )
            let namedArgs = if namedArg is {} na {
                ImmutableArray.Create(na)
            } else {
                ImmutableArray[BoundAttributeArgument].Empty
            }
            targetClass.SetAttributes(
                ImmutableArray.Create(
                    BoundAttribute(
                        annotationSyntax,
                        attrClass,
                        AttributeTargetKind.Type,
                        ImmutableArray.Create(suppliedArg),
                        namedArgs
                    )
                )
            )
            let emptyBlock = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let functions = Dictionary[FunctionSymbol, BoundBlockStatement]()
            functions[ctorFn] = emptyBlock
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                functions.ToImmutableDictionary(),
                entryPoint: nil,
                statement: emptyBlock,
                structs: ImmutableArray.Create(attrClass, targetClass),
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
            Assert.Equal(1, CountCustomAttributesByTypeName(ms.ToArray(), "Target", "MixedEnumAttribute"))
        }
    }
}
