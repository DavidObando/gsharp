// <copyright file="Issue5144TypeOperationsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.ExceptionServices
import Xunit

/// ADR-0209 PR 4a (#5144): Handle-backed Q14 (construction & signature substitution),
/// Q15 (structural assignability, identity & variance), and Q13 (structural generic constraint satisfaction).
open class Issue5144TypeOperationsTests {
    // -------------------------------------------------------------------------
    // Q14: Construction & Signature Substitution
    // -------------------------------------------------------------------------

    @Fact
    func Q14_NestedGenericConstruction_ConcatenatesOuterAndInnerArgs_AndHandlesArityMismatchWithoutThrowing() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Q14 {",
                    "    public class Plain { }",
                    "    public class Outer<T> {",
                    "        public class InnerPlain {",
                    "            public T Value = default!;",
                    "        }",
                    "        public class InnerGeneric<U> {",
                    "            public T First = default!;",
                    "            public U Second = default!;",
                    "            public U[] SecondArray = System.Array.Empty<U>();",
                    "            public T[,] Matrix = new T[0, 0];",
                    "            public T? NullableFirst;",
                    "            public System.Collections.Generic.Dictionary<T, U> Map(T key, U val) => throw null!;",
                    "            public R Combine<R>(T a, U b, R c) => c;",
                    "            public U this[T key] => default!;",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q14Nested5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q14Nested5144")!!

        let plain = TypeOf(module, "N5144Q14.Plain")
        let outer = TypeOf(module, "N5144Q14.Outer`1")
        let innerPlain = TypeOf(module, "N5144Q14.Outer`1+InnerPlain")
        let innerGeneric = TypeOf(module, "N5144Q14.Outer`1+InnerGeneric`1")

        Assert.Equal(0, MetadataTypeSubstitution.GetOwnGenericParameterCount(plain))
        Assert.Equal(1, MetadataTypeSubstitution.GetOwnGenericParameterCount(outer))
        Assert.Equal(0, MetadataTypeSubstitution.GetOwnGenericParameterCount(innerPlain))
        Assert.Equal(1, MetadataTypeSubstitution.GetOwnGenericParameterCount(innerGeneric))

        // Arity mismatch and non-generic construction return false cleanly (never throw).
        Assert.False(
            MetadataTypeSubstitution.TryConstruct(set, plain, ImmutableArray[TypeSymbol].Empty, out var badPlain)
        )
        Assert.Null(badPlain)
        Assert.False(
            MetadataTypeSubstitution.TryConstruct(
                set,
                innerGeneric,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var tooFew
            )
        )
        Assert.Null(tooFew)
        Assert.False(
            MetadataTypeSubstitution.TryConstruct(
                set,
                outer,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var tooMany
            )
        )
        Assert.Null(tooMany)

        // Nested generic construction concatenates outer [int32] + inner [string] in CLR metadata order.
        Assert.True(
            MetadataTypeSubstitution.TryConstructNested(
                set,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                innerGeneric,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var nestedConstructed
            )
        )
        Assert.NotNull(nestedConstructed)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                innerGeneric,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var directConstructed
            )
        )
        Assert.Same(directConstructed, nestedConstructed)

        // Non-generic nested class in generic outer still carries enclosing parameter T.
        Assert.True(
            MetadataTypeSubstitution.TryConstructNested(
                set,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                innerPlain,
                ImmutableArray[TypeSymbol].Empty,
                out var innerPlainClosed
            )
        )
        Assert.Equal("Q14Nested5144!N5144Q14.Outer`1+InnerPlain<System.String>", MetadataTypeKeys.Of(innerPlainClosed))

        // Field, property (indexer), and method (declaring + method type params) substitution.
        let typeArgs = ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        let firstField = innerGeneric.Fields.Single((f MetadataFieldSymbol) -> f.Name == "First")
        let secondField = innerGeneric.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Second")
        let arrField = innerGeneric.Fields.Single((f MetadataFieldSymbol) -> f.Name == "SecondArray")
        let matrixField = innerGeneric.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Matrix")

        Assert.Same(TypeSymbol.Int32, MetadataTypeSubstitution.SubstituteFieldType(set, firstField, typeArgs))
        Assert.Same(TypeSymbol.String, MetadataTypeSubstitution.SubstituteFieldType(set, secondField, typeArgs))
        Assert.Equal(
            "System.String[]",
            MetadataTypeKeys.Of(MetadataTypeSubstitution.SubstituteFieldType(set, arrField, typeArgs))
        )
        let subMatrix = MetadataTypeSubstitution.SubstituteFieldType(set, matrixField, typeArgs)
        Assert.IsType[RectangularArrayTypeSymbol](subMatrix)
        Assert.Equal(2, (cast[RectangularArrayTypeSymbol](subMatrix)).Rank)
        Assert.Equal("System.Int32[,]", MetadataTypeKeys.Of(subMatrix))

        let indexer = innerGeneric.Properties.Single((p MetadataPropertySymbol) -> p.Name == "Item")
        let subIndexer = MetadataTypeSubstitution.SubstitutePropertySignature(set, indexer, typeArgs)
        Assert.Same(TypeSymbol.String, subIndexer.ReturnType)
        Assert.Single(subIndexer.Parameters)
        Assert.Same(TypeSymbol.Int32, subIndexer.Parameters[0].Type)

        let combine = innerGeneric.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Combine")
        let subCombine = MetadataTypeSubstitution.SubstituteMethodSignature(
            set,
            combine,
            typeArgs,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Bool)
        )
        Assert.Same(TypeSymbol.Bool, subCombine.ReturnType)
        Assert.Equal(3, subCombine.Parameters.Length)
        Assert.Same(TypeSymbol.Int32, subCombine.Parameters[0].Type)
        Assert.Same(TypeSymbol.String, subCombine.Parameters[1].Type)
        Assert.Same(TypeSymbol.Bool, subCombine.Parameters[2].Type)

        // System.Nullable`1 canonicalizes to NullableTypeSymbol.
        let nullableDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Nullable))!!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                nullableDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var nullableInt
            )
        )
        Assert.Same(NullableTypeSymbol.Get(TypeSymbol.Int32), nullableInt)

        // Compare mode agrees on the entire fixture with zero disagreements.
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q14_ShadowedMethodAndTypeParameters_AndComposites_SubstituteByOwnerIdentityAndPreserveModifiers() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Shadow {",
                    "    public class Shadow<T> {",
                    "        public T Pick<T>(T methodVal, out T[] arrVal) { arrVal = System.Array.Empty<T>(); return methodVal; }",
                    "        public class SelfRef<U> where U : System.IComparable<U> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q14Shadow5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q14Shadow5144")!!

        let shadow = TypeOf(module, "N5144Shadow.Shadow`1")
        let pick = shadow.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Pick")

        // Shadow<int32>.Pick<string>(string, out string[]) -> string (method T shadows type T!).
        let subPick = MetadataTypeSubstitution.SubstituteMethodSignature(
            set,
            pick,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.Same(TypeSymbol.String, subPick.ReturnType)
        Assert.Same(TypeSymbol.String, subPick.Parameters[0].Type)
        Assert.Equal("System.String[]&", MetadataTypeKeys.Of(subPick.Parameters[1].Type))

        // Substituting ONLY type arguments leaves method parameter T untouched.
        let partialPick = MetadataTypeSubstitution.SubstituteMethodSignature(
            set,
            pick,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.Same(pick.GenericParameters.Parameters[0], partialPick.ReturnType)

        // Composite shapes: pointer, byref, nullable, platform, tuple (preserving names), fixed array, modreq/modopt.
        let typeParam = shadow.TypeParameters[0]
        let typeMap = MetadataTypeMap.ForType(shadow, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let ptrType = PointerTypeSymbol.Get(typeParam)
        let byRefType = ByRefTypeSymbol.Get(typeParam)
        let nullableType = NullableTypeSymbol.Get(typeParam)
        let platformType = PlatformTypeSymbol.Get(typeParam)
        let tupleType = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](typeParam, TypeSymbol.Int32),
            ImmutableArray.Create[string?]("first", "second")
        )
        let fixedArrType = ArrayTypeSymbol.Get(typeParam, 4)
        let modType = set.GetModified(
            typeParam,
            ImmutableArray.Create(
                MetadataCustomModifier(TypeSymbol.Int32, true),
                MetadataCustomModifier(typeParam, false)
            )
        )

        Assert.Same(
            PointerTypeSymbol.Get(TypeSymbol.String),
            MetadataTypeSubstitution.Substitute(set, ptrType, typeMap)
        )
        Assert.Same(
            ByRefTypeSymbol.Get(TypeSymbol.String),
            MetadataTypeSubstitution.Substitute(set, byRefType, typeMap)
        )
        Assert.Same(
            NullableTypeSymbol.Get(TypeSymbol.String),
            MetadataTypeSubstitution.Substitute(set, nullableType, typeMap)
        )
        Assert.Same(
            PlatformTypeSymbol.Get(TypeSymbol.String),
            MetadataTypeSubstitution.Substitute(set, platformType, typeMap)
        )

        let subTuple = MetadataTypeSubstitution.Substitute(set, tupleType, typeMap)
        Assert.Null(subTuple.ClrType)
        Assert.Equal(
            "System.Private.CoreLib!System.ValueTuple`2<System.String,System.Int32>",
            MetadataTypeKeys.Of(subTuple)
        )

        let subFixed = MetadataTypeSubstitution.Substitute(set, fixedArrType, typeMap)
        Assert.Null(subFixed.ClrType)
        Assert.Same(set.GetArray(TypeSymbol.String), subFixed)

        let subMod = cast[MetadataModifiedTypeSymbol](MetadataTypeSubstitution.Substitute(set, modType, typeMap))
        Assert.Same(TypeSymbol.String, subMod.Unmodified)
        Assert.Equal(2, subMod.Modifiers.Length)
        Assert.True(subMod.Modifiers[0].IsRequired)
        Assert.Same(TypeSymbol.Int32, subMod.Modifiers[0].Type)
        Assert.False(subMod.Modifiers[1].IsRequired)
        Assert.Same(TypeSymbol.String, subMod.Modifiers[1].Type)

        // F-bounded self-referential constraint substitutes cleanly in one pass without cycles.
        let selfRef = TypeOf(module, "N5144Shadow.Shadow`1+SelfRef`1")
        let fBound = selfRef.GetConstraintTypes(1)[0]
        let subFBound = MetadataTypeSubstitution.Substitute(
            set,
            fBound,
            MetadataTypeMap.ForType(selfRef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, TypeSymbol.Int32))
        )
        Assert.Equal("System.Private.CoreLib!System.IComparable`1<System.Int32>", MetadataTypeKeys.Of(subFBound))

        // Compilation-owned source StructSymbol routes through CompilationImportContext (never leaks to set).
        let tree = SyntaxTree.Parse(SourceText.From("package P4a\nstruct SrcItem { var V int32 }\n"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let ctx = compilation.GetImportContext()!!
        let srcStruct = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcItem")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                shadow,
                ImmutableArray.Create[TypeSymbol](srcStruct),
                out var shadowOfSrc,
                ctx
            )
        )
        Assert.NotNull(shadowOfSrc)
        Assert.False(set.IsConsumerIndependent(shadowOfSrc))
    }

    // -------------------------------------------------------------------------
    // Q15: Structural Assignability, Identity & Variance
    // -------------------------------------------------------------------------

    @Fact
    func Q15_DeepGenericInheritance_TransitiveInterfaces_Variance_Arrays_Nullable_AndTypeParameters() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Collections.Generic;",
                    "namespace N5144Q15 {",
                    "    public interface IRoot<out T> { }",
                    "    public interface IMid<out T> : IRoot<IEnumerable<T>> { }",
                    "    public interface ILeaf<T> : IMid<T>, IDisposable { }",
                    "    public class Base<T> : IRoot<T> { }",
                    "    public class Mid<T> : Base<List<T>> { }",
                    "    public class Derived<T> : Mid<T>, ILeaf<T> { public void Dispose() { } }",
                    "    public interface ICo<out T> { }",
                    "    public interface IContra<in T> { }",
                    "    public delegate TOut MyFunc<in TIn, out TOut>(TIn x);",
                    "    public class Animal { }",
                    "    public class Dog : Animal { }",
                    "    public struct MyVal { }",
                    "    public class TpHost<TBase, TDerived, TStruct, TClass, TUnconstrained>",
                    "        where TBase : Animal, IDisposable",
                    "        where TDerived : TBase",
                    "        where TStruct : struct",
                    "        where TClass : class {",
                    "        public void SelfBound<S>() where S : IComparable<S> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q15Assign5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q15Assign5144")!!

        let iRoot = TypeOf(module, "N5144Q15.IRoot`1")
        let iMid = TypeOf(module, "N5144Q15.IMid`1")
        let baseDef = TypeOf(module, "N5144Q15.Base`1")
        let derivedDef = TypeOf(module, "N5144Q15.Derived`1")
        let iCo = TypeOf(module, "N5144Q15.ICo`1")
        let iContra = TypeOf(module, "N5144Q15.IContra`1")
        let myFunc = TypeOf(module, "N5144Q15.MyFunc`2")
        let animal = TypeOf(module, "N5144Q15.Animal")
        let dog = TypeOf(module, "N5144Q15.Dog")
        let myVal = TypeOf(module, "N5144Q15.MyVal")
        let tpHost = TypeOf(module, "N5144Q15.TpHost`5")

        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iListDef = TypeOf(coreLib, "System.Collections.Generic.IList`1")
        let iReadOnlyListDef = TypeOf(coreLib, "System.Collections.Generic.IReadOnlyList`1")
        let iDisposable = TypeOf(coreLib, "System.IDisposable")
        let iComparable = TypeOf(coreLib, "System.IComparable")
        let iComparable1 = TypeOf(coreLib, "System.IComparable`1")
        let valueTypeDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))!!
        let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))!!

        // Deep generic inheritance chain + transitive interfaces with variance.
        let derivedDog = set.GetConstructed(derivedDef, ImmutableArray.Create[TypeSymbol](dog))
        let baseListDog = set.GetConstructed(
            baseDef,
            ImmutableArray.Create[TypeSymbol](set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](dog)))
        )
        let iRootEnumAnimal = set.GetConstructed(
            iRoot,
            ImmutableArray.Create[TypeSymbol](set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](animal)))
        )
        let iMidAnimal = set.GetConstructed(iMid, ImmutableArray.Create[TypeSymbol](animal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, derivedDog, baseListDog))
        Assert.True(MetadataAssignability.IsAssignableTo(set, derivedDog, iMidAnimal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, derivedDog, iRootEnumAnimal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, derivedDog, iDisposable))
        Assert.False(MetadataAssignability.IsAssignableTo(set, baseListDog, derivedDog))

        // Covariant and contravariant interfaces & delegates: reference types pass, value types rejected!
        let coDog = set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](dog))
        let coAnimal = set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](animal))
        let coInt = set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let coObj = set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        Assert.True(MetadataAssignability.IsAssignableTo(set, coDog, coAnimal))
        Assert.False(MetadataAssignability.IsAssignableTo(set, coAnimal, coDog))
        Assert.False(MetadataAssignability.IsAssignableTo(set, coInt, coObj))

        let contraAnimal = set.GetConstructed(iContra, ImmutableArray.Create[TypeSymbol](animal))
        let contraDog = set.GetConstructed(iContra, ImmutableArray.Create[TypeSymbol](dog))
        let contraObj = set.GetConstructed(iContra, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let contraInt = set.GetConstructed(iContra, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.True(MetadataAssignability.IsAssignableTo(set, contraAnimal, contraDog))
        Assert.False(MetadataAssignability.IsAssignableTo(set, contraDog, contraAnimal))
        Assert.False(MetadataAssignability.IsAssignableTo(set, contraObj, contraInt))

        let fnAnimalDog = set.GetConstructed(myFunc, ImmutableArray.Create[TypeSymbol](animal, dog))
        let fnDogAnimal = set.GetConstructed(myFunc, ImmutableArray.Create[TypeSymbol](dog, animal))
        let fnAnimalInt = set.GetConstructed(myFunc, ImmutableArray.Create[TypeSymbol](animal, TypeSymbol.Int32))
        let fnDogObj = set.GetConstructed(myFunc, ImmutableArray.Create[TypeSymbol](dog, TypeSymbol.Object))
        Assert.True(MetadataAssignability.IsAssignableTo(set, fnAnimalDog, fnDogAnimal))
        Assert.False(MetadataAssignability.IsAssignableTo(set, fnDogAnimal, fnAnimalDog))
        Assert.False(MetadataAssignability.IsAssignableTo(set, fnAnimalInt, fnDogObj))

        // SZ-array covariance & generic array interfaces vs multi-dimensional arrays.
        let dogArr = set.GetArray(dog)
        let animalArr = set.GetArray(animal)
        let intArr = set.GetArray(TypeSymbol.Int32)
        let objArr = set.GetArray(TypeSymbol.Object)
        let intJagged = set.GetArray(intArr)
        let dogRect = RectangularArrayTypeSymbol.Get(dog, 2)
        let animalRect = RectangularArrayTypeSymbol.Get(animal, 2)
        let intRect = RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)
        let objRect = RectangularArrayTypeSymbol.Get(TypeSymbol.Object, 2)

        let iEnumObj = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let iListInt = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iListAnimal = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](animal))
        let iReadOnlyAnimal = set.GetConstructed(iReadOnlyListDef, ImmutableArray.Create[TypeSymbol](animal))

        Assert.True(MetadataAssignability.IsAssignableTo(set, dogArr, animalArr))
        Assert.False(MetadataAssignability.IsAssignableTo(set, animalArr, dogArr))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intArr, objArr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, intJagged, objArr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dogArr, iEnumObj))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dogArr, iListAnimal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dogArr, iReadOnlyAnimal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, intArr, iListInt))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intArr, iEnumObj))

        // Multi-dimensional reference-type covariance matches CoreCLR; NO IList<T> on T[,]!
        Assert.Equal(
            typeof(object).MakeArrayType(2).IsAssignableFrom(typeof(string).MakeArrayType(2)),
            MetadataAssignability.IsAssignableTo(set, dogRect, animalRect)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, dogRect, animalRect))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intRect, objRect))
        Assert.False(MetadataAssignability.IsAssignableTo(set, dogRect, iListAnimal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dogRect, arrayDef))

        // Value types & Nullable<T> (including metadata struct MyVal with ClrType == nil!).
        let nullableMyVal = NullableTypeSymbol.Get(myVal)
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.True(MetadataAssignability.IsAssignableTo(set, myVal, nullableMyVal))
        Assert.False(MetadataAssignability.IsAssignableTo(set, nullableMyVal, myVal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, nullableMyVal, valueTypeDef))
        Assert.True(MetadataAssignability.IsAssignableTo(set, nullableMyVal, TypeSymbol.Object))
        Assert.True(MetadataAssignability.IsAssignableTo(set, TypeSymbol.Int32, nullableInt))
        Assert.Equal(
            typeof(IComparable).IsAssignableFrom(typeof(int32?)),
            MetadataAssignability.IsAssignableTo(set, nullableInt, iComparable)
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, nullableInt, iComparable))
        Assert.True(MetadataAssignability.IsAssignableTo(set, TypeSymbol.Int32, iComparable))

        // Pointers & byrefs vs live CoreCLR RuntimeType.IsAssignableFrom.
        let intPtr = PointerTypeSymbol.Get(TypeSymbol.Int32)
        Assert.True(MetadataAssignability.IsAssignableTo(set, intPtr, intPtr))
        Assert.Equal(
            typeof(object).IsAssignableFrom(typeof(int32).MakePointerType()),
            MetadataAssignability.IsAssignableTo(set, intPtr, TypeSymbol.Object)
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, intPtr, TypeSymbol.Object))

        // Type-parameter assignability: transitive bounds, multiple constraints, struct->ValueType, variance, cycles.
        let tpBase = tpHost.TypeParameters[0]
        let tpDerived = tpHost.TypeParameters[1]
        let tpStruct = tpHost.TypeParameters[2]
        let tpClass = tpHost.TypeParameters[3]
        let tpUnconstrained = tpHost.TypeParameters[4]
        let selfBoundMethod = tpHost.Methods.Single((m MetadataMethodSymbol) -> m.Name == "SelfBound")
        let tpSelf = selfBoundMethod.GenericParameters.Parameters[0]

        Assert.True(MetadataAssignability.IsAssignableTo(set, tpDerived, tpBase))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpDerived, animal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpDerived, iDisposable))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpDerived, TypeSymbol.Object))
        Assert.False(MetadataAssignability.IsAssignableTo(set, tpBase, tpDerived))
        Assert.False(MetadataAssignability.IsAssignableTo(set, dog, tpBase))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpStruct, valueTypeDef))
        Assert.False(MetadataAssignability.IsAssignableTo(set, tpClass, valueTypeDef))
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                tpSelf,
                set.GetConstructed(iComparable1, ImmutableArray.Create[TypeSymbol](tpSelf))
            )
        )

        // Variance with type parameters: TClass (known ref) participates; TUnconstrained does NOT!
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](tpDerived)),
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](animal))
            )
        )
        Assert.False(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](tpUnconstrained)),
                coObj
            )
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](tpClass)),
                coObj
            )
        )

        // MissingTypeSymbol and open definitions never throw.
        let missing = set.GetMissing(nil, "Absent.NoSuchType")
        Assert.True(MetadataAssignability.IsAssignableTo(set, missing, missing))
        Assert.False(MetadataAssignability.IsAssignableTo(set, missing, TypeSymbol.Object))
        Assert.False(MetadataAssignability.IsAssignableTo(set, TypeSymbol.Int32, missing))
        Assert.True(MetadataAssignability.IsAssignableTo(set, listDef, TypeSymbol.Object))
        Assert.False(MetadataAssignability.IsAssignableTo(set, listDef, iEnumDef))

        // Compare mode agrees on the entire fixture with zero disagreements.
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q13: Structural Generic Constraint Satisfaction
    // -------------------------------------------------------------------------

    @Fact
    func Q13_AllConstraintKinds_MatchClrSemantics_WithZeroExceptions() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144Q13 {",
                    "    public class BaseCls { }",
                    "    public class DerivedCls : BaseCls { }",
                    "    public abstract class AbstractCls { public AbstractCls() { } }",
                    "    public class NoDefaultCtor { public NoDefaultCtor(int x) { } }",
                    "    public class PrivateDefaultCtor { private PrivateDefaultCtor() { } }",
                    "    public class SelfComparable : IComparable<SelfComparable> {",
                    "        public int CompareTo(SelfComparable? other) => 0;",
                    "    }",
                    "    public class NotComparable { }",
                    "    public struct PlainStruct { }",
                    "    public ref struct MyRefStruct { }",
                    "    public class NeedsStruct<T> where T : struct { }",
                    "    public class NeedsClass<T> where T : class { }",
                    "    public class NeedsNew<T> where T : new() { }",
                    "    public class NeedsFBound<T> where T : IComparable<T> { }",
                    "    public class NeedsCross<T, U> where T : U { }",
                    "    public class NeedsPlain<T> { }",
                    "    public class AllowsRef<T> where T : allows ref struct { }",
                    "    public class AllowsRefStruct<T> where T : struct, allows ref struct { }",
                    "    public class MethodHost<T> {",
                    "        public void Accept<U>(U item) where U : T, new() { }",
                    "    }",
                    "    public class ParamProvider<TStruct, TClass, TNew, TPlain, TRefAllowed>",
                    "        where TStruct : struct",
                    "        where TClass : class",
                    "        where TNew : new()",
                    "        where TRefAllowed : allows ref struct { }",
                    "}"
                }
            ),
            assemblyName: "Q13Constraints5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q13Constraints5144")!!

        let baseCls = TypeOf(module, "N5144Q13.BaseCls")
        let derivedCls = TypeOf(module, "N5144Q13.DerivedCls")
        let abstractCls = TypeOf(module, "N5144Q13.AbstractCls")
        let noDefaultCtor = TypeOf(module, "N5144Q13.NoDefaultCtor")
        let privateDefaultCtor = TypeOf(module, "N5144Q13.PrivateDefaultCtor")
        let selfComparable = TypeOf(module, "N5144Q13.SelfComparable")
        let notComparable = TypeOf(module, "N5144Q13.NotComparable")
        let plainStruct = TypeOf(module, "N5144Q13.PlainStruct")
        let myRefStruct = TypeOf(module, "N5144Q13.MyRefStruct")

        let needsStruct = TypeOf(module, "N5144Q13.NeedsStruct`1")
        let needsClass = TypeOf(module, "N5144Q13.NeedsClass`1")
        let needsNew = TypeOf(module, "N5144Q13.NeedsNew`1")
        let needsFBound = TypeOf(module, "N5144Q13.NeedsFBound`1")
        let needsCross = TypeOf(module, "N5144Q13.NeedsCross`2")
        let needsPlain = TypeOf(module, "N5144Q13.NeedsPlain`1")
        let allowsRef = TypeOf(module, "N5144Q13.AllowsRef`1")
        let allowsRefStruct = TypeOf(module, "N5144Q13.AllowsRefStruct`1")
        let methodHost = TypeOf(module, "N5144Q13.MethodHost`1")
        let paramProvider = TypeOf(module, "N5144Q13.ParamProvider`5")

        let tpStruct = paramProvider.TypeParameters[0]
        let tpClass = paramProvider.TypeParameters[1]
        let tpNew = paramProvider.TypeParameters[2]
        let tpPlain = paramProvider.TypeParameters[3]
        let tpRefAllowed = paramProvider.TypeParameters[4]

        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let spanDef = TypeOf(coreLib, "System.Span`1")
        let spanOfInt = set.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iDisposable = TypeOf(coreLib, "System.IDisposable")
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)

        // Track first-chance exceptions: handle-backed Q13/Q14/Q15 must throw ZERO exceptions!
        var firstChanceCount = 0
        let handler EventHandler[FirstChanceExceptionEventArgs] = (_ object?, _ FirstChanceExceptionEventArgs) -> {
            firstChanceCount++
        }
        AppDomain.CurrentDomain.FirstChanceException += handler
        try {
            // `struct`: accepts int, PlainStruct, TStruct; rejects Nullable<int>, string, TPlain, TClass.
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsStruct,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsStruct,
                    ImmutableArray.Create[TypeSymbol](plainStruct)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsStruct,
                    ImmutableArray.Create[TypeSymbol](tpStruct)
                )
            )
            let nullableOnStruct = MetadataConstraintChecker.CheckTypeConstraints(
                set,
                needsStruct,
                ImmutableArray.Create[TypeSymbol](nullableInt)
            )
            Assert.False(nullableOnStruct.Succeeded)
            Assert.Equal(MetadataConstraintFailureKind.ValueTypeConstraint, nullableOnStruct.FailureKind)
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsStruct,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsStruct,
                    ImmutableArray.Create[TypeSymbol](tpPlain)
                )
            )

            // `class`: accepts classes, interfaces, arrays, TClass; rejects int, PlainStruct, Nullable<int>, TStruct, TPlain.
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](baseCls)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](iDisposable)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](set.GetArray(TypeSymbol.Int32))
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](tpClass)
                )
            )
            let intOnClass = MetadataConstraintChecker.CheckTypeConstraints(
                set,
                needsClass,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            Assert.False(intOnClass.Succeeded)
            Assert.Equal(MetadataConstraintFailureKind.ReferenceTypeConstraint, intOnClass.FailureKind)
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](nullableInt)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsClass,
                    ImmutableArray.Create[TypeSymbol](tpPlain)
                )
            )

            // `new()`: accepts value types, Nullable<int>, public-default-ctor classes, TNew, TStruct;
            // rejects abstract classes, interfaces, arrays, string, NoDefaultCtor, PrivateDefaultCtor, TPlain.
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](nullableInt)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](baseCls)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Object)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](tpNew)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsNew,
                    ImmutableArray.Create[TypeSymbol](tpStruct)
                )
            )
            for badNew in[]TypeSymbol{
                abstractCls,
                noDefaultCtor,
                privateDefaultCtor,
                TypeSymbol.String,
                iDisposable,
                set.GetArray(TypeSymbol.Int32),
                tpPlain
            } {
                let res = MetadataConstraintChecker.CheckTypeConstraints(set, needsNew, ImmutableArray.Create(badNew))
                Assert.False(res.Succeeded)
                Assert.Equal(MetadataConstraintFailureKind.DefaultConstructorConstraint, res.FailureKind)
            }

            // `allows ref struct` (AllowByRefLike = 0x0020).
            let spanOnPlain = MetadataConstraintChecker.CheckTypeConstraints(
                set,
                needsPlain,
                ImmutableArray.Create[TypeSymbol](spanOfInt)
            )
            Assert.False(spanOnPlain.Succeeded)
            Assert.Equal(MetadataConstraintFailureKind.ByRefLikeDisallowed, spanOnPlain.FailureKind)

            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsPlain,
                    ImmutableArray.Create[TypeSymbol](myRefStruct)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsPlain,
                    ImmutableArray.Create[TypeSymbol](tpRefAllowed)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    allowsRef,
                    ImmutableArray.Create[TypeSymbol](spanOfInt)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    allowsRef,
                    ImmutableArray.Create[TypeSymbol](myRefStruct)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    allowsRef,
                    ImmutableArray.Create[TypeSymbol](tpRefAllowed)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    allowsRefStruct,
                    ImmutableArray.Create[TypeSymbol](spanOfInt)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    allowsRefStruct,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
                )
            )

            // Disallowed generic arguments (void, pointer, byref).
            for disallowed in[]TypeSymbol{
                TypeSymbol.Void,
                PointerTypeSymbol.Get(TypeSymbol.Int32),
                ByRefTypeSymbol.Get(TypeSymbol.Int32)
            } {
                let res = MetadataConstraintChecker.CheckTypeConstraints(
                    set,
                    allowsRef,
                    ImmutableArray.Create(disallowed)
                )
                Assert.False(res.Succeeded)
                Assert.Equal(MetadataConstraintFailureKind.InvalidTypeArgument, res.FailureKind)
            }

            // F-bounded `where T : IComparable<T>`.
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsFBound,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
            )
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsFBound,
                    ImmutableArray.Create[TypeSymbol](selfComparable)
                )
            )
            let badFBound = MetadataConstraintChecker.CheckTypeConstraints(
                set,
                needsFBound,
                ImmutableArray.Create[TypeSymbol](notComparable)
            )
            Assert.False(badFBound.Succeeded)
            Assert.Equal(MetadataConstraintFailureKind.TypeBoundConstraint, badFBound.FailureKind)

            // Cross-parameter `where T : U` on types.
            Assert.True(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsCross,
                    ImmutableArray.Create[TypeSymbol](derivedCls, baseCls)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    needsCross,
                    ImmutableArray.Create[TypeSymbol](baseCls, derivedCls)
                )
            )

            // Generic method constraints referencing declaring-type parameters (`Host<T>.Accept<U> where U : T, new()`).
            let accept = methodHost.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Accept")
            Assert.True(
                MetadataConstraintChecker.SatisfiesMethodConstraints(
                    set,
                    accept,
                    ImmutableArray.Create[TypeSymbol](baseCls),
                    ImmutableArray.Create[TypeSymbol](derivedCls)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesMethodConstraints(
                    set,
                    accept,
                    ImmutableArray.Create[TypeSymbol](baseCls),
                    ImmutableArray.Create[TypeSymbol](abstractCls)
                )
            )
            Assert.False(
                MetadataConstraintChecker.SatisfiesMethodConstraints(
                    set,
                    accept,
                    ImmutableArray.Create[TypeSymbol](derivedCls),
                    ImmutableArray.Create[TypeSymbol](baseCls)
                )
            )
        } finally {
            AppDomain.CurrentDomain.FirstChanceException -= handler
        }
        Assert.Equal(0, firstChanceCount)

        // Compare mode agrees on the entire fixture with zero disagreements.
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q13_UnreadableMissingConstraint_ChecksSpecialFlagsFirst_AndSupportsFailClosedAndLegacySkip() {
        let path = WriteImage(BuildMissingConstraintImage(), "MissingConstraint5144.dll")
        using let resolver = HandleResolver([]string{path})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MissingConstraint5144")!!
        let holder = TypeOf(module, "N5144Missing.Holder`1")

        // Parameter 0 has `class` + an unreadable constraint from an absent assembly.
        // Special flag `class` is evaluated FIRST (#6023), so `int` fails with ReferenceTypeConstraint in both modes.
        let intResultFailClosed = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            holder,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            failClosedOnMissingConstraint: true
        )
        Assert.False(intResultFailClosed.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.ReferenceTypeConstraint, intResultFailClosed.FailureKind)

        let intResultLegacySkip = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            holder,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            failClosedOnMissingConstraint: false
        )
        Assert.False(intResultLegacySkip.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.ReferenceTypeConstraint, intResultLegacySkip.FailureKind)

        // For `string` (satisfies `class`):
        // - Default fail-closed (#5176 / PR #6455) reports UnreadableConstraint with the MissingTypeSymbol.
        // - Legacy skip mode skips the parameter's unreadable type-bound list and returns Succeeded.
        let stringFailClosed = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            holder,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            failClosedOnMissingConstraint: true
        )
        Assert.False(stringFailClosed.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.UnreadableConstraint, stringFailClosed.FailureKind)
        Assert.True(MetadataTypeKeys.ContainsMissing(stringFailClosed.FailedConstraint))

        let stringLegacySkip = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            holder,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            failClosedOnMissingConstraint: false
        )
        Assert.True(stringLegacySkip.Succeeded)
    }

    @Fact
    func Q13_LiveCoreClrMakeGenericType_MatchesHandleBackedConstraintChecker_OnBclGenerics() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let nullableDef = TypeOf(coreLib, "System.Nullable`1")
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let spanDef = TypeOf(coreLib, "System.Span`1")
        let spanIntSym = set.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let candidates = [](string, TypeSymbol, Type){
            ("int", TypeSymbol.Int32, typeof(int32)),
            ("string", TypeSymbol.String, typeof(string)),
            ("object", TypeSymbol.Object, typeof(object)),
            ("int?", NullableTypeSymbol.Get(TypeSymbol.Int32), typeof(int32?)),
            ("Span<int>", spanIntSym, typeof(Span[int32]))
        }
        let defs = [](string, MetadataTypeSymbol, Type){
            ("Nullable<T>", nullableDef, typeof(Nullable[_])),
            ("List<T>", listDef, typeof(List[_])),
            ("Span<T>", spanDef, typeof(Span[_]))
        }

        Assert.NotEmpty(defs)
        Assert.NotEmpty(candidates)
        for defPair in defs {
            for cand in candidates {
                let expected = RuntimeMakeGenericTypeSucceeds(defPair.Item3, cand.Item3)
                let actual = MetadataConstraintChecker.SatisfiesTypeConstraints(
                    set,
                    defPair.Item2,
                    ImmutableArray.Create(cand.Item2)
                )
                Assert.True(
                    expected == actual,
                    "Mismatch for ${defPair.Item1} with ${cand.Item1}: runtime=${expected}, handle=${actual}"
                )
            }
        }
    }

    // -------------------------------------------------------------------------
    // Review Regressions (PR #6473 threads 4889596819..4889597222)
    // -------------------------------------------------------------------------

    @Fact
    func Q13_Q15_DependentClassBound_DoesNotProveReferenceType_WhileConcreteReferenceClassBoundDoes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DepClass {",
                    "    public class Animal { }",
                    "    public interface ICo<out T> { }",
                    "    public class NeedsClass<T> where T : class { }",
                    "    public class Chain<U, T> where U : class where T : U { }",
                    "    public class Longer<A, B, C> where A : class where B : A where C : B { }",
                    "    public class Concrete<A, B, C> where A : Animal where B : A where C : B { }",
                    "}"
                }
            ),
            assemblyName: "DepClass5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DepClass5144")!!

        let animal = TypeOf(module, "N5144DepClass.Animal")
        let iCo = TypeOf(module, "N5144DepClass.ICo`1")
        let needsClass = TypeOf(module, "N5144DepClass.NeedsClass`1")
        let chain = TypeOf(module, "N5144DepClass.Chain`2")
        let longer = TypeOf(module, "N5144DepClass.Longer`3")
        let concrete = TypeOf(module, "N5144DepClass.Concrete`3")

        let chainU = chain.TypeParameters[0]
        let chainT = chain.TypeParameters[1]
        let longerC = longer.TypeParameters[2]
        let concreteC = concrete.TypeParameters[2]

        // U itself has `where U : class` -> known reference type.
        Assert.True(MetadataAssignability.IsReferenceTypeForVariance(set, chainU))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsClass,
                ImmutableArray.Create[TypeSymbol](chainU)
            )
        )

        // T only has `where T : U` (and U can be `object`, letting T be `int`) -> NOT a known reference type!
        Assert.False(MetadataAssignability.IsReferenceTypeForVariance(set, chainT))
        Assert.False(MetadataAssignability.IsReferenceTypeForVariance(set, longerC))
        let resT = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            needsClass,
            ImmutableArray.Create[TypeSymbol](chainT)
        )
        Assert.False(resT.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.ReferenceTypeConstraint, resT.FailureKind)
        Assert.False(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](chainT)),
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
            )
        )

        // Concrete reference class bound (`A : Animal`, `B : A`, `C : B`) DOES prove reference type transitively.
        Assert.True(MetadataAssignability.IsReferenceTypeForVariance(set, concreteC))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsClass,
                ImmutableArray.Create[TypeSymbol](concreteC)
            )
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](concreteC)),
                set.GetConstructed(iCo, ImmutableArray.Create[TypeSymbol](animal))
            )
        )
    }

    @Fact
    func Q13_DependentNewBound_DoesNotProveDefaultConstructor_WhileOwnNewOrStructBoundDoes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DepNew {",
                    "    public class NeedsNew<T> where T : new() { }",
                    "    public class DepNew<U, T> where U : new() where T : U { }",
                    "    public class OwnNew<U, T> where U : new() where T : U, new() { }",
                    "    public class OwnStruct<T> where T : struct { }",
                    "}"
                }
            ),
            assemblyName: "DepNew5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DepNew5144")!!

        let needsNew = TypeOf(module, "N5144DepNew.NeedsNew`1")
        let depNew = TypeOf(module, "N5144DepNew.DepNew`2")
        let ownNew = TypeOf(module, "N5144DepNew.OwnNew`2")
        let ownStruct = TypeOf(module, "N5144DepNew.OwnStruct`1")

        // U itself has `new()`, so U satisfies `new()`.
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](depNew.TypeParameters[0])
            )
        )

        // T has `where T : U` where `U : new()` (T may be a subclass without a parameterless ctor) -> MUST FAIL!
        let depRes = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            needsNew,
            ImmutableArray.Create[TypeSymbol](depNew.TypeParameters[1])
        )
        Assert.False(depRes.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.DefaultConstructorConstraint, depRes.FailureKind)

        // T declaring its own `new()`, or its own `struct` constraint, satisfies `new()`.
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](ownNew.TypeParameters[1])
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](ownStruct.TypeParameters[0])
            )
        )
    }

    @Fact
    func Q5_GetAllInterfaces_OnTypeParameterSymbol_CollectsDirectDependentAndBaseClassInterfaces_MatchingMlc() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144TpIfaces {",
                    "    public interface IGrand { }",
                    "    public interface IParent : IGrand { }",
                    "    public class BaseImpl : IParent { }",
                    "    public class Host<TBase, TDerived, TSelf>",
                    "        where TBase : BaseImpl, IDisposable",
                    "        where TDerived : TBase",
                    "        where TSelf : IComparable<TSelf> { }",
                    "}"
                }
            ),
            assemblyName: "TpIfaces5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("TpIfaces5144")!!

        let hostSym = TypeOf(module, "N5144TpIfaces.Host`3")
        let hostClr = resolver.FindTypeForComparison("TpIfaces5144", "N5144TpIfaces.Host`3")!!
        let clrParams = hostClr.GetGenericArguments()
        Assert.Equal(3, hostSym.TypeParameters.Length)

        for var i = 0; i < hostSym.TypeParameters.Length; i++ {
            let actualIfaces = MetadataAssignability.GetAllInterfaces(set, hostSym.TypeParameters[i])
            let expectedIfaces = ClrTypeUtilities.SafeGetInterfaces(clrParams[i])
            Assert.NotEmpty(actualIfaces)
            let actualKeys = actualIfaces
                .Select((t TypeSymbol) -> MetadataTypeKeys.Of(t))
                .Distinct(StringComparer.Ordinal)
                .OrderBy((k string) -> k, StringComparer.Ordinal)
                .ToArray()
            let expectedKeys = expectedIfaces
                .Select((t Type) -> MetadataTypeKeys.Of(t))
                .Distinct(StringComparer.Ordinal)
                .OrderBy((k string) -> k, StringComparer.Ordinal)
                .ToArray()
            Assert.Equal(expectedKeys, actualKeys)
        }

        // Verify exact transitive membership on TDerived: IParent, IGrand (via BaseImpl), and IDisposable.
        let derivedKeys = MetadataAssignability
            .GetAllInterfaces(set, hostSym.TypeParameters[1])
            .Select((t TypeSymbol) -> MetadataTypeKeys.Of(t))
            .ToArray()
        Assert.Contains("TpIfaces5144!N5144TpIfaces.IParent", derivedKeys)
        Assert.Contains("TpIfaces5144!N5144TpIfaces.IGrand", derivedKeys)
        Assert.Contains("System.Private.CoreLib!System.IDisposable", derivedKeys)
    }

    @Fact
    func Q15_VectorArrayToRankOneNonVectorArray_AllowsForwardAndRejectsReverse_MatchingClr() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!

        let intVec = set.GetArray(TypeSymbol.Int32)
        let intNonVec = set.GetNonVectorArray(TypeSymbol.Int32)
        let strVec = set.GetArray(TypeSymbol.String)
        let objNonVec = set.GetNonVectorArray(TypeSymbol.Object)

        // CoreCLR: T[] -> T[*] is true (both value and reference elements); T[*] -> T[] is false!
        Assert.Equal(
            typeof(int32).MakeArrayType(1).IsAssignableFrom(typeof(int32).MakeArrayType()),
            MetadataAssignability.IsAssignableTo(set, intVec, intNonVec)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, intVec, intNonVec))

        Assert.Equal(
            typeof(int32).MakeArrayType().IsAssignableFrom(typeof(int32).MakeArrayType(1)),
            MetadataAssignability.IsAssignableTo(set, intNonVec, intVec)
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, intNonVec, intVec))

        Assert.Equal(
            typeof(object).MakeArrayType(1).IsAssignableFrom(typeof(string).MakeArrayType()),
            MetadataAssignability.IsAssignableTo(set, strVec, objNonVec)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, strVec, objNonVec))
        Assert.False(MetadataAssignability.IsAssignableTo(set, objNonVec, strVec))
    }

    @Fact
    func Q15_ArrayReducedElementEquivalence_MatchesClr_WithoutRelaxingGenericVariance() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Reduced {",
                    "    public enum IntEnum : int { A = 1 }",
                    "    public enum ByteEnum : byte { B = 2 }",
                    "}"
                }
            ),
            assemblyName: "Reduced5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Reduced5144")!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let intEnum = TypeOf(module, "N5144Reduced.IntEnum")
        let byteEnum = TypeOf(module, "N5144Reduced.ByteEnum")
        let iListDef = TypeOf(coreLib, "System.Collections.Generic.IList`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")

        // Signed/unsigned integer arrays and enum arrays reduce to their canonical signed integer type.
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Int32), set.GetArray(TypeSymbol.UInt32))
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.UInt32), set.GetArray(TypeSymbol.Int32))
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Int8), set.GetArray(TypeSymbol.UInt8))
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Int16), set.GetArray(TypeSymbol.UInt16))
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Int64), set.GetArray(TypeSymbol.UInt64))
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.NInt), set.GetArray(TypeSymbol.NUInt))
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, set.GetArray(intEnum), set.GetArray(TypeSymbol.Int32)))
        Assert.True(MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Int32), set.GetArray(intEnum)))
        Assert.True(MetadataAssignability.IsAssignableTo(set, set.GetArray(intEnum), set.GetArray(TypeSymbol.UInt32)))
        Assert.True(MetadataAssignability.IsAssignableTo(set, set.GetArray(byteEnum), set.GetArray(TypeSymbol.UInt8)))
        Assert.True(MetadataAssignability.IsAssignableTo(set, set.GetArray(byteEnum), set.GetArray(TypeSymbol.Int8)))
        Assert.False(MetadataAssignability.IsAssignableTo(set, set.GetArray(byteEnum), set.GetArray(TypeSymbol.Int32)))

        // bool[] <-> byte[] and char[] <-> ushort[] are NOT CLR-assignable!
        Assert.False(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Bool), set.GetArray(TypeSymbol.UInt8))
        )
        Assert.False(
            MetadataAssignability.IsAssignableTo(set, set.GetArray(TypeSymbol.Char), set.GetArray(TypeSymbol.UInt16))
        )

        // Applies to multi-dim arrays, T[] -> U[*], and SZ-array generic interfaces.
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2),
                RectangularArrayTypeSymbol.Get(TypeSymbol.UInt32, 2)
            )
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetArray(TypeSymbol.Int32),
                set.GetNonVectorArray(TypeSymbol.UInt32)
            )
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetArray(TypeSymbol.Int32),
                set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt32))
            )
        )
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetArray(intEnum),
                set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt32))
            )
        )

        // Generic value-type variance MUST NOT be relaxed!
        Assert.False(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt32))
            )
        )
        Assert.False(
            MetadataAssignability.IsAssignableTo(
                set,
                set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
            )
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, TypeSymbol.Int32, TypeSymbol.UInt32))
    }

    @Fact
    func Q13_SourceClassWithPrimaryCtorAndPublicParameterlessInit_SatisfiesNewConstraint() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144SrcNew {", "    public class NeedsNew<T> where T : new() { }", "}"}
            ),
            assemblyName: "SrcNew5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let needsNew = TypeOf(set.FindModule("SrcNew5144")!!, "N5144SrcNew.NeedsNew`1")

        let source = `package P5144SrcNew
class PrimaryWithPublicInit(Name string) {
    func init() {
        Name = ""
    }
}
class PrimaryOnly(Name string) {
}
class PrimaryWithPrivateInit(Name string) {
    private func init() {
        Name = ""
    }
}
class ImplicitDefault {
    var X int32
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let dualPublic = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "PrimaryWithPublicInit")
        let primaryOnly = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "PrimaryOnly")
        let dualPrivate = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "PrimaryWithPrivateInit")
        let implicitDefault = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "ImplicitDefault")

        Assert.True(dualPublic.HasPrimaryConstructor)
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](dualPublic),
                ctx
            )
        )
        Assert.False(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](primaryOnly),
                ctx
            )
        )
        Assert.False(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](dualPrivate),
                ctx
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsNew,
                ImmutableArray.Create[TypeSymbol](implicitDefault),
                ctx
            )
        )
    }

    @Fact
    func Q4_Q15_Q13_SourceClassBaseChain_SatisfiesDerivedToBaseAndDependentConstraints() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144SrcBase {", "    public class NeedsCross<T, U> where T : U { }", "}"}
            ),
            assemblyName: "SrcBase5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let needsCross = TypeOf(set.FindModule("SrcBase5144")!!, "N5144SrcBase.NeedsCross`2")

        let source = `package P5144SrcBase
open class SrcRoot { }
open class SrcMid : SrcRoot { }
class SrcLeaf : SrcMid { }
class SrcUnrelated { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let root = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcRoot")
        let leaf = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcLeaf")
        let unrelated = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcUnrelated")

        Assert.True(MetadataAssignability.IsAssignableTo(set, leaf, root, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, root, leaf, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, unrelated, root, ctx))

        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](leaf, root),
                ctx
            )
        )
        Assert.False(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](root, leaf),
                ctx
            )
        )
    }

    @Fact
    func Q5_Q15_Q13_SourceClassAndInterfaceHierarchy_SatisfiesSourceAndImportedInterfaceConstraints() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144SrcIface {",
                    "    public class NeedsCross<T, U> where T : U { }",
                    "    public class NeedsDisposable<T> where T : IDisposable { }",
                    "}"
                }
            ),
            assemblyName: "SrcIface5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("SrcIface5144")!!
        let needsCross = TypeOf(module, "N5144SrcIface.NeedsCross`2")
        let needsDisposable = TypeOf(module, "N5144SrcIface.NeedsDisposable`1")

        let source = `package P5144SrcIface
import System

interface IBaseSrc {
    func Ping()
}
interface IDerivedSrc : IBaseSrc {
    func Pong()
}
class SrcImpl : IDerivedSrc, IDisposable {
    func Ping() { }
    func Pong() { }
    func Dispose() { }
}
class SrcOther { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let iBase = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBaseSrc")
        let iDerived = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IDerivedSrc")
        let impl = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcImpl")
        let other = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcOther")

        Assert.True(MetadataAssignability.IsAssignableTo(set, impl, iDerived, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, impl, iBase, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, iDerived, iBase, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, other, iBase, ctx))

        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](impl, iBase),
                ctx
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsDisposable,
                ImmutableArray.Create[TypeSymbol](impl),
                ctx
            )
        )
        Assert.False(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsDisposable,
                ImmutableArray.Create[TypeSymbol](other),
                ctx
            )
        )
    }

    // -------------------------------------------------------------------------
    // Review Round-2 Regressions (PR #6473 threads 4890193824..4890194330)
    // -------------------------------------------------------------------------

    @Fact
    func Q14_DeepJaggedArrayBeyond128Levels_SubstitutesCompletelyWithoutSilentTruncation() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let typeParam = listDef.TypeParameters[0]

        let depth = 160
        var openJagged TypeSymbol = typeParam
        var expectedClosed TypeSymbol = TypeSymbol.Int32
        for var i = 0; i < depth; i++ {
            openJagged = set.GetArray(openJagged)
            expectedClosed = set.GetArray(expectedClosed)
        }

        let substituted = MetadataTypeSubstitution.Substitute(
            set,
            openJagged,
            MetadataTypeMap.ForType(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        )
        Assert.Same(expectedClosed, substituted)
        Assert.Equal(MetadataTypeKeys.Of(expectedClosed), MetadataTypeKeys.Of(substituted))
    }

    @Fact
    func Q5_Q15_Q13_SourceTypeParameterWithImportedInterfaceAndClassBounds_NormalizedAndChecked() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.IO;",
                    "namespace N5144SrcTpBounds {",
                    "    public class NeedsDisposable<T> where T : IDisposable { }",
                    "    public class NeedsStream<T> where T : Stream { }",
                    "    public class NeedsClass<T> where T : class { }",
                    "}"
                }
            ),
            assemblyName: "SrcTpBounds5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("SrcTpBounds5144")!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let needsDisposable = TypeOf(module, "N5144SrcTpBounds.NeedsDisposable`1")
        let needsStream = TypeOf(module, "N5144SrcTpBounds.NeedsStream`1")
        let needsClass = TypeOf(module, "N5144SrcTpBounds.NeedsClass`1")
        let iDisposable = TypeOf(coreLib, "System.IDisposable")
        let streamDef = TypeOf(coreLib, "System.IO.Stream")

        let source = `package P5144SrcTpBounds
import System
import System.IO

func TakeDisposable[T IDisposable](x T) { }
func TakeStream[S Stream](s S) { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let tpDisp = compilation
            .GlobalScope
            .Functions
            .Single((f FunctionSymbol) -> f.Name == "TakeDisposable")
            .TypeParameters[0]
        let tpStream = compilation
            .GlobalScope
            .Functions
            .Single((f FunctionSymbol) -> f.Name == "TakeStream")
            .TypeParameters[0]

        // Q5: GetAllInterfaces on source [T IDisposable] and [S Stream] includes handle-backed IDisposable!
        let dispIfaces = MetadataAssignability.GetAllInterfaces(set, tpDisp, ctx)
        Assert.Contains(dispIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iDisposable))
        let streamIfaces = MetadataAssignability.GetAllInterfaces(set, tpStream, ctx)
        Assert.Contains(streamIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iDisposable))

        // Q15 & Q13: source type parameters satisfy imported interface, base-class, and class constraints!
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpDisp, iDisposable, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpStream, streamDef, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpStream, iDisposable, ctx))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsDisposable,
                ImmutableArray.Create[TypeSymbol](tpDisp),
                ctx
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsStream,
                ImmutableArray.Create[TypeSymbol](tpStream),
                ctx
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsClass,
                ImmutableArray.Create[TypeSymbol](tpStream),
                ctx
            )
        )
    }

    @Fact
    func Q15_PointerAndByRefReducedElementCompatibility_MatchesClr_WhileRejectingObject() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let dayOfWeek = TypeOf(coreLib, "System.DayOfWeek")

        let intPtr = PointerTypeSymbol.Get(TypeSymbol.Int32)
        let uintPtr = PointerTypeSymbol.Get(TypeSymbol.UInt32)
        let dowPtr = PointerTypeSymbol.Get(dayOfWeek)
        let boolPtr = PointerTypeSymbol.Get(TypeSymbol.Bool)
        let bytePtr = PointerTypeSymbol.Get(TypeSymbol.UInt8)
        let voidPtr = PointerTypeSymbol.Get(TypeSymbol.Void)

        let intRef = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let uintRef = ByRefTypeSymbol.Get(TypeSymbol.UInt32)
        let dowRef = ByRefTypeSymbol.Get(dayOfWeek)
        let strRef = ByRefTypeSymbol.Get(TypeSymbol.String)
        let objRef = ByRefTypeSymbol.Get(TypeSymbol.Object)

        // Reduced-element compatibility for matching pointers and byrefs matches CoreCLR.
        Assert.Equal(
            typeof(uint32).MakePointerType().IsAssignableFrom(typeof(int32).MakePointerType()),
            MetadataAssignability.IsAssignableTo(set, intPtr, uintPtr)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, intPtr, uintPtr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, uintPtr, intPtr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dowPtr, intPtr))
        Assert.False(MetadataAssignability.IsAssignableTo(set, boolPtr, bytePtr))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intPtr, voidPtr))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intPtr, TypeSymbol.Object))

        Assert.Equal(
            typeof(uint32).MakeByRefType().IsAssignableFrom(typeof(int32).MakeByRefType()),
            MetadataAssignability.IsAssignableTo(set, intRef, uintRef)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, intRef, uintRef))
        Assert.True(MetadataAssignability.IsAssignableTo(set, dowRef, intRef))
        Assert.Equal(
            typeof(object).MakeByRefType().IsAssignableFrom(typeof(string).MakeByRefType()),
            MetadataAssignability.IsAssignableTo(set, strRef, objRef)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, strRef, objRef))
        Assert.False(MetadataAssignability.IsAssignableTo(set, objRef, strRef))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intRef, TypeSymbol.Object))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intPtr, intRef))
    }

    @Fact
    func Q15_OpenStructConstrainedTypeParameter_IsNotAssignableToNullableOfSelf_MatchingClr() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let nullableDef = TypeOf(coreLib, "System.Nullable`1")

        let structTp = nullableDef.TypeParameters[0]
        let nullableOfStructTp = NullableTypeSymbol.Get(structTp)

        let runtimeTp = typeof(Nullable[_]).GetGenericArguments()[0]
        let runtimeNullableOfTp = typeof(Nullable[_]).MakeGenericType([]Type{runtimeTp})

        // CoreCLR & MLC Assignability.cs:43 exclude generic parameter sources from T -> Nullable<T> lifting.
        Assert.Equal(
            runtimeNullableOfTp.IsAssignableFrom(runtimeTp),
            MetadataAssignability.IsAssignableTo(set, structTp, nullableOfStructTp)
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, structTp, nullableOfStructTp))

        // Also check MLC oracle directly via resolver.
        let mlcNullableDef = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Nullable`1")!!
        let mlcTp = mlcNullableDef.GetGenericArguments()[0]
        let mlcNullableOfTp = mlcNullableDef.MakeGenericType([]Type{mlcTp})
        Assert.Equal(
            mlcNullableOfTp.IsAssignableFrom(mlcTp),
            MetadataAssignability.IsAssignableTo(set, structTp, nullableOfStructTp)
        )
    }

    @Fact
    func Q4_Q5_Q14_Q15_Q13_SourceSliceTypeSymbol_BehavesAsClrSzArray() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "namespace N5144Slice {",
                    "    public class NeedsEnumerable<T> where T : IEnumerable<int> { }",
                    "    public class NeedsObjectEnumerable<T> where T : IEnumerable<object> { }",
                    "}"
                }
            ),
            assemblyName: "Slice5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Slice5144")!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let needsEnumInt = TypeOf(module, "N5144Slice.NeedsEnumerable`1")
        let needsEnumObj = TypeOf(module, "N5144Slice.NeedsObjectEnumerable`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iListDef = TypeOf(coreLib, "System.Collections.Generic.IList`1")
        let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))!!

        let intSlice = SliceTypeSymbol.Get(TypeSymbol.Int32)
        let strSlice = SliceTypeSymbol.Get(TypeSymbol.String)
        let intVec = set.GetArray(TypeSymbol.Int32)
        let objVec = set.GetArray(TypeSymbol.Object)
        let iEnumInt = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iListInt = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iEnumObj = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))

        // Q4: base type is System.Array.
        Assert.Same(arrayDef, MetadataTypeSubstitution.GetSubstitutedBaseType(set, intSlice))

        // Q5: GetAllInterfaces includes IEnumerable<int> and IList<int>.
        let sliceIfaces = MetadataAssignability.GetAllInterfaces(set, intSlice)
        Assert.Contains(sliceIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iEnumInt))
        Assert.Contains(sliceIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iListInt))

        // Q14: Substitute rewrites SliceTypeSymbol element type to handle-backed SZ array (zero MakeGenericType).
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let openSlice = SliceTypeSymbol.Get(listDef.TypeParameters[0])
        let closedSlice = MetadataTypeSubstitution.Substitute(
            set,
            openSlice,
            MetadataTypeMap.ForType(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        )
        Assert.Null(closedSlice.ClrType)
        Assert.Same(intVec, closedSlice)
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, intSlice, closedSlice))

        // Q15: Structural identity with SZ array, covariance, and generic interfaces.
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, intSlice, intVec))
        Assert.True(MetadataAssignability.IsAssignableTo(set, intSlice, iEnumInt))
        Assert.True(MetadataAssignability.IsAssignableTo(set, intSlice, arrayDef))
        Assert.True(MetadataAssignability.IsAssignableTo(set, strSlice, objVec))
        Assert.True(MetadataAssignability.IsAssignableTo(set, strSlice, iEnumObj))
        Assert.False(MetadataAssignability.IsAssignableTo(set, intSlice, iEnumObj))

        // Q13: Slice satisfies imported collection constraints.
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsEnumInt,
                ImmutableArray.Create[TypeSymbol](intSlice)
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsEnumObj,
                ImmutableArray.Create[TypeSymbol](strSlice)
            )
        )
        Assert.False(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsEnumObj,
                ImmutableArray.Create[TypeSymbol](intSlice)
            )
        )
    }

    @Fact
    func Q5_Q15_PointerElementArray_ExposesNonGenericArrayInterfacesOnly_NoGenericListInterfaces() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let intPtrArr = set.GetArray(PointerTypeSymbol.Get(TypeSymbol.Int32))
        let runtimePtrArr = typeof(int32).MakePointerType().MakeArrayType()
        let iListNonGen = TypeOf(coreLib, "System.Collections.IList")
        let iListDef = TypeOf(coreLib, "System.Collections.Generic.IList`1")

        let actualIfaces = MetadataAssignability.GetAllInterfaces(set, intPtrArr)
        let actualKeys = actualIfaces
            .Select((t TypeSymbol) -> MetadataTypeKeys.Of(t))
            .Distinct(StringComparer.Ordinal)
            .OrderBy((k string) -> k, StringComparer.Ordinal)
            .ToArray()
        let expectedKeys = runtimePtrArr
            .GetInterfaces()
            .Select((t Type) -> MetadataTypeKeys.Of(t))
            .Distinct(StringComparer.Ordinal)
            .OrderBy((k string) -> k, StringComparer.Ordinal)
            .ToArray()

        Assert.NotEmpty(actualIfaces)
        Assert.Equal(expectedKeys, actualKeys)
        Assert.DoesNotContain(actualIfaces, (i TypeSymbol) -> i is ConstructedMetadataTypeSymbol)
        Assert.True(MetadataAssignability.IsAssignableTo(set, intPtrArr, iListNonGen))
        Assert.False(
            MetadataAssignability.IsAssignableTo(
                set,
                intPtrArr,
                set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](PointerTypeSymbol.Get(TypeSymbol.Int32)))
            )
        )
    }

    @Fact
    func Q13_GenericConstraintCheck_RejectsValueToNullableLift_MatchingLiveCoreClrMakeGenericType() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144NoLift {", "    public class NeedsCross<T, U> where T : U { }", "}"}
            ),
            assemblyName: "NoLift5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let needsCross = TypeOf(set.FindModule("NoLift5144")!!, "N5144NoLift.NeedsCross`2")
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)

        // Load compiled fixture into runtime to compare against live CoreCLR MakeGenericType (CanCastTo)!
        let liveAssembly = Assembly.Load(File.ReadAllBytes(fixture.AssemblyPath))
        let liveNeedsCross = liveAssembly.GetType("N5144NoLift.NeedsCross`2")!!

        // Runtime MakeGenericType rejects NeedsCross<int, int?> even though typeof(int?).IsAssignableFrom(typeof(int)) is true!
        Assert.True(typeof(int32?).IsAssignableFrom(typeof(int32)))
        Assert.True(MetadataAssignability.IsAssignableTo(set, TypeSymbol.Int32, nullableInt))

        let runtimeAllowsLift = RuntimeMakeGenericTypeSucceeds2(liveNeedsCross, typeof(int32), typeof(int32?))
        Assert.False(runtimeAllowsLift)
        let handleLiftRes = MetadataConstraintChecker.CheckTypeConstraints(
            set,
            needsCross,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, nullableInt)
        )
        Assert.Equal(runtimeAllowsLift, handleLiftRes.Succeeded)
        Assert.False(handleLiftRes.Succeeded)
        Assert.Equal(MetadataConstraintFailureKind.TypeBoundConstraint, handleLiftRes.FailureKind)

        // Valid boxing to System.ValueType / System.Object still succeeds in both live CoreCLR and handle checker.
        let valueTypeDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))!!
        Assert.True(RuntimeMakeGenericTypeSucceeds2(liveNeedsCross, typeof(int32), typeof(ValueType)))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, valueTypeDef)
            )
        )
    }

    @Fact
    func Q5_Q15_Q13_TupleTypeSymbol_ProjectsToMetadataValueTupleIncludingTRest_AndSatisfiesIComparable() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144Tuple {",
                    "    public class NeedsComparable<T> where T : IComparable { }",
                    "    public class NeedsSelfComparable<T> where T : IComparable<T> { }",
                    "    public class NeedsITuple<T> where T : ITuple { }",
                    "}"
                }
            ),
            assemblyName: "Tuple5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Tuple5144")!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let needsComparable = TypeOf(module, "N5144Tuple.NeedsComparable`1")
        let needsSelfComparable = TypeOf(module, "N5144Tuple.NeedsSelfComparable`1")
        let needsITuple = TypeOf(module, "N5144Tuple.NeedsITuple`1")
        let iComparable = TypeOf(coreLib, "System.IComparable")
        let iComparable1 = TypeOf(coreLib, "System.IComparable`1")
        let iTuple = TypeOf(coreLib, "System.Runtime.CompilerServices.ITuple")
        let vt2Def = TypeOf(coreLib, "System.ValueTuple`2")

        // 2-element tuple: (int32, int32) == ValueTuple<int, int>
        let pairTuple = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32))
        let pairVt = set.GetConstructed(vt2Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32))

        Assert.True(MetadataAssignability.AreStructurallyEqual(set, pairTuple, pairVt))
        let pairIfaces = MetadataAssignability.GetAllInterfaces(set, pairTuple)
        Assert.NotEmpty(pairIfaces)
        Assert.Contains(pairIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iComparable))
        Assert.Contains(pairIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iTuple))
        Assert.True(MetadataAssignability.IsAssignableTo(set, pairTuple, iComparable))
        Assert.True(
            MetadataAssignability.IsAssignableTo(
                set,
                pairTuple,
                set.GetConstructed(iComparable1, ImmutableArray.Create[TypeSymbol](pairTuple))
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsComparable,
                ImmutableArray.Create[TypeSymbol](pairTuple)
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsSelfComparable,
                ImmutableArray.Create[TypeSymbol](pairTuple)
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsITuple,
                ImmutableArray.Create[TypeSymbol](pairTuple)
            )
        )

        // 9-element TRest tuple: ValueTuple<int, ..., int, ValueTuple<int, string>>
        let longTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.String
            )
        )
        let vt8Def = TypeOf(coreLib, "System.ValueTuple`8")
        let restVt2 = set.GetConstructed(vt2Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        let expectedLongVt = set.GetConstructed(
            vt8Def,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                restVt2
            )
        )
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, longTuple, expectedLongVt))
        Assert.True(MetadataAssignability.IsAssignableTo(set, longTuple, iComparable))
        Assert.True(MetadataAssignability.IsAssignableTo(set, longTuple, iTuple))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsComparable,
                ImmutableArray.Create[TypeSymbol](longTuple)
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsSelfComparable,
                ImmutableArray.Create[TypeSymbol](longTuple)
            )
        )
    }

    // -------------------------------------------------------------------------
    // Review Round-3 Regressions (PR #6473 threads 4890857771..4890858242)
    // -------------------------------------------------------------------------

    @Fact
    func Q15_SourceTypeParameterWithConstructedImportedClassBoundOverSourceType_ThreadsCompilationContext() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")

        let source = `package P5144CtxThread
import System.Collections.Generic

class SrcItem { }
func TakeList[T List[SrcItem]](xs T) { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let tp = compilation.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "TakeList").TypeParameters[0]
        let tpArr = ctx.GetArray(tp)
        let objArr = set.GetArray(TypeSymbol.Object)
        let iEnumTp = ctx.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](tp))
        let iEnumObj = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))

        // Must NOT throw InvalidOperationException from ReferenceImageSet.EnsureSetOwned; must prove reference kind!
        Assert.True(MetadataAssignability.IsReferenceTypeForVariance(set, tp, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, tpArr, objArr, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, iEnumTp, iEnumObj, ctx))
    }

    @Fact
    func Q5_Q15_Q13_SourceInterfaceWithNullabilityAnnotatedImportedBase_NormalizesBeneathWrapper() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "namespace N5144AnnotatedBase {",
                    "    public class NeedsStringEnumerable<T> where T : IEnumerable<string> { }",
                    "}"
                }
            ),
            assemblyName: "AnnotatedBase5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("AnnotatedBase5144")!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let needsStrEnum = TypeOf(module, "N5144AnnotatedBase.NeedsStringEnumerable`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iEnumStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        let source = `package P5144AnnotatedBase
import System.Collections.Generic

interface IAnnotatedStrings : IEnumerable[string?] { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let srcIface = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IAnnotatedStrings")
        let ifaces = MetadataAssignability.GetAllInterfaces(set, srcIface, ctx)
        Assert.Contains(ifaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iEnumStr, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, srcIface, iEnumStr, ctx))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsStrEnum,
                ImmutableArray.Create[TypeSymbol](srcIface),
                ctx
            )
        )

        // Also explicitly verify NullabilityAnnotatedTypeSymbol wrapping an ImportedTypeSymbol base link!
        let mlcIEnumStr = resolver.FindTypeForComparison(
            "System.Private.CoreLib",
            "System.Collections.Generic.IEnumerable`1"
        )!!.MakeGenericType([]Type{resolver.FindTypeForComparison("System.Private.CoreLib", "System.String")!!})
        let annotatedImported = NullabilityAnnotatedTypeSymbol(
            ImportedTypeSymbol.GetWithoutNullability(mlcIEnumStr, NullabilityFreeReason.TypeStructure),
            ImmutableArray.Create(uint8(1), uint8(2))
        )
        let normalizedAnnotated = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, annotatedImported, ctx)
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, normalizedAnnotated, iEnumStr, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, annotatedImported, iEnumStr, ctx))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsStrEnum,
                ImmutableArray.Create[TypeSymbol](annotatedImported),
                ctx
            )
        )
    }

    @Fact
    func Q15_FunctionPointerIdentity_MatchesSourceToMetadataAndNullabilityDifferingSourcePairs() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let callConvCdecl = TypeOf(coreLib, "System.Runtime.CompilerServices.CallConvCdecl")

        // Source vs Metadata managed function pointer: *func(int32, string) bool
        let srcManaged = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
            TypeSymbol.Bool
        )
        let srcManagedNullable = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, NullableTypeSymbol.Get(TypeSymbol.String)),
            TypeSymbol.Bool
        )
        let metaManaged = set.GetFunctionPointer(
            SignatureHeader(cast[uint8](SignatureCallingConvention.Default)),
            2,
            TypeSymbol.Bool,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        let metaDifferentRet = set.GetFunctionPointer(
            SignatureHeader(cast[uint8](SignatureCallingConvention.Default)),
            2,
            TypeSymbol.Int32,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )

        // Source/source differing only in reference nullability compare equal!
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, srcManaged, srcManagedNullable))
        Assert.True(MetadataAssignability.IsAssignableTo(set, srcManaged, srcManagedNullable))

        // Source/metadata managed function pointers compare equal!
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, srcManaged, metaManaged))
        Assert.True(MetadataAssignability.IsAssignableTo(set, srcManaged, metaManaged))
        Assert.True(MetadataAssignability.IsAssignableTo(set, metaManaged, srcManaged))
        Assert.False(MetadataAssignability.IsAssignableTo(set, srcManaged, metaDifferentRet))

        // Unmanaged extended CallConvCdecl matches MetadataFunctionPointerTypeSymbol with modopt(CallConvCdecl).
        let srcUnmanagedExt = FunctionPointerTypeSymbol.GetUnmanagedExtended(
            ImmutableArray.Create("Cdecl"),
            ImmutableArray.Create(typeof(System.Runtime.CompilerServices.CallConvCdecl)),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.Void
        )
        let metaUnmanagedExt = set.GetFunctionPointer(
            SignatureHeader(cast[uint8](SignatureCallingConvention.Unmanaged)),
            1,
            MetadataModifiers.Add(set, callConvCdecl, isRequired: false, TypeSymbol.Void),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, srcUnmanagedExt, metaUnmanagedExt))
        Assert.True(MetadataAssignability.IsAssignableTo(set, srcUnmanagedExt, metaUnmanagedExt))
        Assert.False(MetadataAssignability.IsAssignableTo(set, srcManaged, metaUnmanagedExt))
    }

    @Fact
    func Q15_OpenGenericDefinitionSource_NormalizesToSelfConstruction_MatchingMlc() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144OpenSrc {",
                    "    public class G<T> { }",
                    "    public interface ICoRef<out T> where T : class { }",
                    "    public interface ICoAny<out T> { }",
                    "}"
                }
            ),
            assemblyName: "OpenSrc5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("OpenSrc5144")!!

        let gDef = TypeOf(module, "N5144OpenSrc.G`1")
        let iCoRefDef = TypeOf(module, "N5144OpenSrc.ICoRef`1")
        let iCoAnyDef = TypeOf(module, "N5144OpenSrc.ICoAny`1")

        let gSelf = set.GetConstructed(gDef, ImmutableArray.Create[TypeSymbol](gDef.TypeParameters[0]))
        let iCoRefObj = set.GetConstructed(iCoRefDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let iCoAnyObj = set.GetConstructed(iCoAnyDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))

        let gClr = resolver.FindTypeForComparison("OpenSrc5144", "N5144OpenSrc.G`1")!!
        let iCoRefClr = resolver.FindTypeForComparison("OpenSrc5144", "N5144OpenSrc.ICoRef`1")!!
        let iCoAnyClr = resolver.FindTypeForComparison("OpenSrc5144", "N5144OpenSrc.ICoAny`1")!!
        let objClr = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Object")!!

        let gSelfClr = gClr.MakeGenericType(gClr.GetGenericArguments())
        let iCoRefObjClr = iCoRefClr.MakeGenericType([]Type{objClr})
        let iCoAnyObjClr = iCoAnyClr.MakeGenericType([]Type{objClr})

        // G<> -> G<T> and ICoRef<> -> ICoRef<object> are true in MLC Assignability.cs:36-39!
        Assert.Equal(gSelfClr.IsAssignableFrom(gClr), MetadataAssignability.IsAssignableTo(set, gDef, gSelf))
        Assert.True(MetadataAssignability.IsAssignableTo(set, gDef, gSelf))

        Assert.Equal(
            iCoRefObjClr.IsAssignableFrom(iCoRefClr),
            MetadataAssignability.IsAssignableTo(set, iCoRefDef, iCoRefObj)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, iCoRefDef, iCoRefObj))

        // Unconstrained ICoAny<> -> ICoAny<object> remains false.
        Assert.Equal(
            iCoAnyObjClr.IsAssignableFrom(iCoAnyClr),
            MetadataAssignability.IsAssignableTo(set, iCoAnyDef, iCoAnyObj)
        )
        Assert.False(MetadataAssignability.IsAssignableTo(set, iCoAnyDef, iCoAnyObj))

        // Non-identical open generic-definition target remains rejected.
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        Assert.False(MetadataAssignability.IsAssignableTo(set, listDef, iEnumDef))
    }

    @Fact
    func Q15_Q13_SourceGenericInterfaceVariance_SupportsOutAndInVarianceDirectlyAndThroughClosure() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144SrcVar {", "    public class NeedsCross<T, U> where T : U { }", "}"}
            ),
            assemblyName: "SrcVar5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let needsCross = TypeOf(set.FindModule("SrcVar5144")!!, "N5144SrcVar.NeedsCross`2")

        let source = `package P5144SrcVar
interface IOutSrc[out T] {
    func Get() T
}
interface IInSrc[in T] {
    func Put(x T)
}
class StrProducer : IOutSrc[string] {
    func Get() string -> ""
}
class ObjConsumer : IInSrc[object] {
    func Put(x object) { }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let iOutDef = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IOutSrc")
        let iInDef = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IInSrc")
        let strProducer = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "StrProducer")
        let objConsumer = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "ObjConsumer")

        let iOutStr = InterfaceSymbol.Construct(iOutDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iOutObj = InterfaceSymbol.Construct(iOutDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let iOutInt = InterfaceSymbol.Construct(iOutDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iInObj = InterfaceSymbol.Construct(iInDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let iInStr = InterfaceSymbol.Construct(iInDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iInInt = InterfaceSymbol.Construct(iInDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        // Direct interface variance (ref passes, value rejected).
        Assert.True(MetadataAssignability.IsAssignableTo(set, iOutStr, iOutObj, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, iOutObj, iOutStr, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, iOutInt, iOutObj, ctx))

        Assert.True(MetadataAssignability.IsAssignableTo(set, iInObj, iInStr, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, iInStr, iInObj, ctx))
        Assert.False(MetadataAssignability.IsAssignableTo(set, iInObj, iInInt, ctx))

        // Transitive via implementing source class.
        Assert.True(MetadataAssignability.IsAssignableTo(set, strProducer, iOutObj, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, objConsumer, iInStr, ctx))

        // Q13 dependent constraint satisfaction.
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](iOutStr, iOutObj),
                ctx
            )
        )
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](strProducer, iOutObj),
                ctx
            )
        )
    }

    @Fact
    func Q15_OpenTypeParameterArrayCovariance_RequiresReferenceProofOnlyOnSourceElement_MatchingMlc() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144OpenArr {", "    public class Host<U, T> where T : class, U { }", "}"}
            ),
            assemblyName: "OpenArr5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let hostSym = TypeOf(set.FindModule("OpenArr5144")!!, "N5144OpenArr.Host`2")
        let hostClr = resolver.FindTypeForComparison("OpenArr5144", "N5144OpenArr.Host`2")!!
        let iListSym = TypeOf(coreLib, "System.Collections.Generic.IList`1")
        let iListClr = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Collections.Generic.IList`1")!!

        let symU = hostSym.TypeParameters[0]
        let symT = hostSym.TypeParameters[1]
        let clrU = hostClr.GetGenericArguments()[0]
        let clrT = hostClr.GetGenericArguments()[1]

        let symTArr = set.GetArray(symT)
        let symUArr = set.GetArray(symU)
        let symIListU = set.GetConstructed(iListSym, ImmutableArray.Create[TypeSymbol](symU))

        let clrTArr = clrT.MakeArrayType()
        let clrUArr = clrU.MakeArrayType()
        let clrIListU = iListClr.MakeGenericType([]Type{clrU})

        Assert.Equal(clrUArr.IsAssignableFrom(clrTArr), MetadataAssignability.IsAssignableTo(set, symTArr, symUArr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, symTArr, symUArr))
        Assert.Equal(clrIListU.IsAssignableFrom(clrTArr), MetadataAssignability.IsAssignableTo(set, symTArr, symIListU))
        Assert.True(MetadataAssignability.IsAssignableTo(set, symTArr, symIListU))
        Assert.False(MetadataAssignability.IsAssignableTo(set, symUArr, symTArr))
    }

    @Fact
    func Q15_OpenTypeParameterGenericVariance_RequiresReferenceProofOnlyOnConversionSource_MatchingMlc() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144OpenVar {",
                    "    public interface ICo<out X> { }",
                    "    public interface IContra<in X> { }",
                    "    public class Host<U, T> where T : class, U { }",
                    "}"
                }
            ),
            assemblyName: "OpenVar5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("OpenVar5144")!!
        let iCoSym = TypeOf(module, "N5144OpenVar.ICo`1")
        let iContraSym = TypeOf(module, "N5144OpenVar.IContra`1")
        let hostSym = TypeOf(module, "N5144OpenVar.Host`2")

        let iCoClr = resolver.FindTypeForComparison("OpenVar5144", "N5144OpenVar.ICo`1")!!
        let iContraClr = resolver.FindTypeForComparison("OpenVar5144", "N5144OpenVar.IContra`1")!!
        let hostClr = resolver.FindTypeForComparison("OpenVar5144", "N5144OpenVar.Host`2")!!

        let symU = hostSym.TypeParameters[0]
        let symT = hostSym.TypeParameters[1]
        let clrU = hostClr.GetGenericArguments()[0]
        let clrT = hostClr.GetGenericArguments()[1]

        // Covariant: ICo<T> -> ICo<U> (source arg T proves reference type, T : U).
        let coTSym = set.GetConstructed(iCoSym, ImmutableArray.Create[TypeSymbol](symT))
        let coUSym = set.GetConstructed(iCoSym, ImmutableArray.Create[TypeSymbol](symU))
        let coTClr = iCoClr.MakeGenericType([]Type{clrT})
        let coUClr = iCoClr.MakeGenericType([]Type{clrU})
        Assert.Equal(coUClr.IsAssignableFrom(coTClr), MetadataAssignability.IsAssignableTo(set, coTSym, coUSym))
        Assert.True(MetadataAssignability.IsAssignableTo(set, coTSym, coUSym))

        // Contravariant: IContra<U> -> IContra<T> (conversion source is target arg T, which proves reference type!).
        let contraUSym = set.GetConstructed(iContraSym, ImmutableArray.Create[TypeSymbol](symU))
        let contraTSym = set.GetConstructed(iContraSym, ImmutableArray.Create[TypeSymbol](symT))
        let contraUClr = iContraClr.MakeGenericType([]Type{clrU})
        let contraTClr = iContraClr.MakeGenericType([]Type{clrT})
        Assert.Equal(
            contraTClr.IsAssignableFrom(contraUClr),
            MetadataAssignability.IsAssignableTo(set, contraUSym, contraTSym)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, contraUSym, contraTSym))
        Assert.False(MetadataAssignability.IsAssignableTo(set, contraTSym, contraUSym))
    }

    @Fact
    func Q4_Q15_Q13_NamedSourceDelegate_HasMulticastDelegateBase_AndSatisfiesDelegateConstraint() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144SrcDel {",
                    "    public class NeedsDelegate<T> where T : Delegate { }",
                    "}"
                }
            ),
            assemblyName: "SrcDel5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let needsDelegate = TypeOf(set.FindModule("SrcDel5144")!!, "N5144SrcDel.NeedsDelegate`1")
        let delegateDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Delegate))!!
        let multicastDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.MulticastDelegate))!!

        let source = `package P5144SrcDel
delegate Handler(x int32) string
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let handlerDel = compilation.GlobalScope.Delegates.Single((d DelegateTypeSymbol) -> d.Name == "Handler")

        Assert.Same(multicastDef, MetadataTypeSubstitution.GetSubstitutedBaseType(set, handlerDel, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, handlerDel, multicastDef, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, handlerDel, delegateDef, ctx))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsDelegate,
                ImmutableArray.Create[TypeSymbol](handlerDel),
                ctx
            )
        )
    }

    @Fact
    func Q4_Q5_Q14_Q15_Q13_MapTypeSymbol_ProjectsToMetadataDictionary_AndSatisfiesIDictionaryAndNew() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "namespace N5144Map {",
                    "    public class NeedsDict<T> where T : IDictionary<string, int>, new() { }",
                    "}"
                }
            ),
            assemblyName: "Map5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let needsDict = TypeOf(set.FindModule("Map5144")!!, "N5144Map.NeedsDict`1")
        let dictDef = TypeOf(coreLib, "System.Collections.Generic.Dictionary`2")
        let iDictDef = TypeOf(coreLib, "System.Collections.Generic.IDictionary`2")

        let mapStrInt = MapTypeSymbol.Get(TypeSymbol.String, TypeSymbol.Int32)
        let dictStrInt = set.GetConstructed(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let iDictStrInt = set.GetConstructed(
            iDictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )

        // Q5 & Q15: identity with Dictionary<string, int> and implements IDictionary<string, int>.
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, mapStrInt, dictStrInt))
        let mapIfaces = MetadataAssignability.GetAllInterfaces(set, mapStrInt)
        Assert.Contains(mapIfaces, (i TypeSymbol) -> MetadataAssignability.AreStructurallyEqual(set, i, iDictStrInt))
        Assert.True(MetadataAssignability.IsAssignableTo(set, mapStrInt, iDictStrInt))
        Assert.True(MetadataAssignability.IsAssignableTo(set, mapStrInt, dictStrInt))

        // Q13: satisfies both IDictionary<string, int> and new()!
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsDict,
                ImmutableArray.Create[TypeSymbol](mapStrInt)
            )
        )

        // Q14: Substitute rewrites MapTypeSymbol key/value types to handle-backed Dictionary<K, V> (zero MakeGenericType).
        let openMap = MapTypeSymbol.Get(dictDef.TypeParameters[0], dictDef.TypeParameters[1])
        let closedMap = MetadataTypeSubstitution.Substitute(
            set,
            openMap,
            MetadataTypeMap.ForType(dictDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32))
        )
        Assert.Null(closedMap.ClrType)
        Assert.Same(dictStrInt, closedMap)
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, mapStrInt, closedMap))

        // Compilation-owned value type preserves CompilationImportContext without throwing on ReferenceImageSet.
        let tree = SyntaxTree.Parse(SourceText.From("package P5144MapCtx\nclass SrcVal { }\n"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!
        let srcVal = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcVal")
        let mapSrc = MapTypeSymbol.Get(TypeSymbol.String, srcVal)
        let iDictSrc = ctx.GetConstructed(iDictDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, srcVal))
        Assert.True(MetadataAssignability.IsAssignableTo(set, mapSrc, iDictSrc, ctx))
    }

    // -------------------------------------------------------------------------
    // Review Round-4 Regressions (PR #6473 threads 4891618330..4891618590)
    // -------------------------------------------------------------------------

    @Fact
    func Q15_MetadataFunctionPointerIdentity_DistinguishesUnmanagedCallConvModifiers() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let callConvCdecl = TypeOf(coreLib, "System.Runtime.CompilerServices.CallConvCdecl")
        let callConvStdcall = TypeOf(coreLib, "System.Runtime.CompilerServices.CallConvStdcall")
        let callConvSuppressGc = TypeOf(coreLib, "System.Runtime.CompilerServices.CallConvSuppressGCTransition")

        let header = SignatureHeader(cast[uint8](SignatureCallingConvention.Unmanaged))
        let cdeclGcRet = MetadataModifiers.Add(
            set,
            callConvCdecl,
            isRequired: false,
            MetadataModifiers.Add(set, callConvSuppressGc, isRequired: false, TypeSymbol.Void)
        )
        let stdcallGcRet = MetadataModifiers.Add(
            set,
            callConvStdcall,
            isRequired: false,
            MetadataModifiers.Add(set, callConvSuppressGc, isRequired: false, TypeSymbol.Void)
        )
        let cdeclOnlyRet = MetadataModifiers.Add(set, callConvCdecl, isRequired: false, TypeSymbol.Void)

        let fpCdeclGc = set.GetFunctionPointer(
            header,
            1,
            cdeclGcRet,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let fpStdcallGc = set.GetFunctionPointer(
            header,
            1,
            stdcallGcRet,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let fpCdeclOnly = set.GetFunctionPointer(
            header,
            1,
            cdeclOnlyRet,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let fpCdeclGcStr = set.GetFunctionPointer(
            header,
            1,
            cdeclGcRet,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let fpCdeclGcStrNullable = set.GetFunctionPointer(
            header,
            1,
            cdeclGcRet,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )

        // Different CallConv* modifiers must NOT compare equal or identity-assignable!
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, fpCdeclGc, fpStdcallGc))
        Assert.False(MetadataAssignability.IsAssignableTo(set, fpCdeclGc, fpStdcallGc))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, fpCdeclGc, fpCdeclOnly))

        // Identical CallConv* modifiers differing only in reference nullability compare equal!
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, fpCdeclGcStr, fpCdeclGcStrNullable))
        Assert.True(MetadataAssignability.IsAssignableTo(set, fpCdeclGcStr, fpCdeclGcStrNullable))
    }

    @Fact
    func Q15_Q13_ConstructedSourceTypes_CompareStructurallyIgnoringReferenceNullabilityWhilePreservingValueNullable() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{"namespace N5144SrcEq {", "    public class NeedsCross<T, U> where T : U { }", "}"}
            ),
            assemblyName: "SrcEq5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let needsCross = TypeOf(set.FindModule("SrcEq5144")!!, "N5144SrcEq.NeedsCross`2")

        let source = `package P5144SrcEq
interface IBox[T] {
    func Get() T
}
class SrcWrap[T] {
    var Value T
}
delegate SrcTransform[T](x T) T
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!

        let iBoxDef = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBox")
        let wrapDef = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcWrap")
        let delDef = compilation.GlobalScope.Delegates.Single((d DelegateTypeSymbol) -> d.Name == "SrcTransform")

        let strNullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let intNullable = NullableTypeSymbol.Get(TypeSymbol.Int32)

        let iBoxStr = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iBoxStrNull = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](strNullable))
        let iBoxInt = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iBoxIntNull = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](intNullable))

        let wrapStr = StructSymbol.Construct(wrapDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let wrapStrNull = StructSymbol.Construct(wrapDef, ImmutableArray.Create[TypeSymbol](strNullable))
        let wrapInt = StructSymbol.Construct(wrapDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let wrapIntNull = StructSymbol.Construct(wrapDef, ImmutableArray.Create[TypeSymbol](intNullable))

        let delStr = DelegateTypeSymbol.Construct(delDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let delStrNull = DelegateTypeSymbol.Construct(delDef, ImmutableArray.Create[TypeSymbol](strNullable))

        // Reference-nullability difference inside constructed source interface/class/delegate is CLR identity!
        Assert.NotSame(iBoxStr, iBoxStrNull)
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, iBoxStr, iBoxStrNull, ctx))
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, wrapStr, wrapStrNull, ctx))
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, delStr, delStrNull, ctx))

        // Invariant generic containers over IBox[string] and IBox[string?] compare equal & assignable in Q15 & Q13!
        let listIBoxStr = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](iBoxStr))
        let listIBoxStrNull = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](iBoxStrNull))
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, listIBoxStr, listIBoxStrNull, ctx))
        Assert.True(MetadataAssignability.IsAssignableTo(set, listIBoxStr, listIBoxStrNull, ctx))
        Assert.True(
            MetadataConstraintChecker.SatisfiesTypeConstraints(
                set,
                needsCross,
                ImmutableArray.Create[TypeSymbol](listIBoxStr, listIBoxStrNull),
                ctx
            )
        )

        // Value-type Nullable<int> distinction is strictly preserved!
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, iBoxInt, iBoxIntNull, ctx))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, wrapInt, wrapIntNull, ctx))
        let listIBoxInt = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](iBoxInt))
        let listIBoxIntNull = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](iBoxIntNull))
        Assert.False(MetadataAssignability.IsAssignableTo(set, listIBoxInt, listIBoxIntNull, ctx))
    }

    @Fact
    func Q14_ColdCacheSubstitutionOfAliasShapes_ReconstructsHandleBackedSymbolsWithZeroMakeGenericType() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let dictDef = TypeOf(coreLib, "System.Collections.Generic.Dictionary`2")
        let iEnumDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iAsyncEnumDef = TypeOf(coreLib, "System.Collections.Generic.IAsyncEnumerable`1")
        let func2Def = TypeOf(coreLib, "System.Func`2")
        let vt2Def = TypeOf(coreLib, "System.ValueTuple`2")

        let tpK = dictDef.TypeParameters[0]
        let tpV = dictDef.TypeParameters[1]
        let intNullable = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let typeMap = MetadataTypeMap.ForType(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, intNullable)
        )

        // Cold caches: substituting sequence[K], async sequence[K], map[K, V], (K, V), func(K) V, []V must NOT
        // materialize reflection-backed ClrType symbols via MakeGenericType!
        SequenceTypeSymbol.ClearCache()
        AsyncSequenceTypeSymbol.ClearCache()
        SliceTypeSymbol.ClearCache()

        let subSeq = MetadataTypeSubstitution.Substitute(set, SequenceTypeSymbol.Get(tpK), typeMap)
        let subAsyncSeq = MetadataTypeSubstitution.Substitute(set, AsyncSequenceTypeSymbol.Get(tpK), typeMap)
        let subMap = MetadataTypeSubstitution.Substitute(set, MapTypeSymbol.Get(tpK, tpV), typeMap)
        let subTuple = MetadataTypeSubstitution.Substitute(
            set,
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](tpK, tpV)),
            typeMap
        )
        let subFunc = MetadataTypeSubstitution.Substitute(
            set,
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](tpK), tpV),
            typeMap
        )
        let subSlice = MetadataTypeSubstitution.Substitute(set, SliceTypeSymbol.Get(tpV), typeMap)

        // Every reconstructed symbol is pure handle-backed (ClrType == nil, zero MakeGenericType!).
        Assert.Null(subSeq.ClrType)
        Assert.Null(subAsyncSeq.ClrType)
        Assert.Null(subMap.ClrType)
        Assert.Null(subTuple.ClrType)
        Assert.Null(subFunc.ClrType)
        Assert.Null(subSlice.ClrType)

        Assert.Same(set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String)), subSeq)
        Assert.Same(
            set.GetConstructed(iAsyncEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String)),
            subAsyncSeq
        )
        Assert.Same(
            set.GetConstructed(dictDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, intNullable)),
            subMap
        )
        Assert.Same(
            set.GetConstructed(vt2Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, intNullable)),
            subTuple
        )
        Assert.Same(
            set.GetConstructed(func2Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, intNullable)),
            subFunc
        )
        Assert.Same(set.GetArray(intNullable), subSlice)
    }

    @Fact
    func Q14_DeepJaggedArray4000Levels_RebuildsInLinearWorkWithIterativeOwnershipChecks() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let typeParam = listDef.TypeParameters[0]

        let tree = SyntaxTree.Parse(SourceText.From("package P5144Deep\nclass DeepSrc { }\n"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        let ctx = compilation.GetImportContext()!!
        let deepSrc = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "DeepSrc")

        let Rebuild = func(depth int32)(TypeSymbol, TypeSymbol) {
            var openJagged TypeSymbol = typeParam
            for var i = 0; i < depth; i++ {
                openJagged = set.GetArray(openJagged)
            }
            let shared = MetadataTypeSubstitution.Substitute(
                set,
                openJagged,
                MetadataTypeMap.ForType(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                ctx
            )
            let source = MetadataTypeSubstitution.Substitute(
                set,
                openJagged,
                MetadataTypeMap.ForType(listDef, ImmutableArray.Create[TypeSymbol](deepSrc)),
                ctx
            )
            return (shared, source)
        }

        // ADR-0238: iterative O(n) ownership checks keep the visit count linear in the depth;
        // quadratic recursive ownership checks grow fourfold when the depth doubles.
        let violations = CompilerEventRecorder.GrowthViolations(
            "q14-deep-jagged",
            (depth int32) -> {
                let rebuilt = Rebuild(depth)
                Assert.False(set.IsConsumerIndependent(rebuilt.Item2))
            },
            2000
        )
        Assert.True(violations.Count == 0, "Superlinear deep rebuild:\n" + string.Join("\n", violations))

        let depth = 4000
        let (closedShared, closedSource) = Rebuild(depth)
        Assert.True(set.IsConsumerIndependent(closedShared))
        Assert.False(set.IsConsumerIndependent(closedSource))

        // Verify the innermost leaf at depth 4000 was substituted completely in both cases.
        var leafShared = closedShared
        var leafSource = closedSource
        for var i = 0; i < depth; i++ {
            leafShared = (cast[MetadataArrayTypeSymbol](leafShared)).ElementType
            leafSource = (cast[MetadataArrayTypeSymbol](leafSource)).ElementType
        }
        Assert.Same(TypeSymbol.Int32, leafShared)
        Assert.Same(deepSrc, leafSource)
    }

    // -------------------------------------------------------------------------
    // Review Round-5 Regressions (PR #6473 threads 4892132802..4892132889)
    // -------------------------------------------------------------------------

    @Fact
    func Q15_ConstructedNestedEnumArrayPointerAndByRef_ReducesToUnderlyingType_MatchingMlc() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144NestedEnum {",
                    "    public class Outer<T> {",
                    "        public enum E : int { First = 1 }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "NestedEnum5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("NestedEnum5144")!!

        let enumDef = TypeOf(module, "N5144NestedEnum.Outer`1+E")
        let enumOfInt = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let enumArr = set.GetArray(enumOfInt)
        let intArr = set.GetArray(TypeSymbol.Int32)
        let uintArr = set.GetArray(TypeSymbol.UInt32)
        let enumPtr = PointerTypeSymbol.Get(enumOfInt)
        let intPtr = PointerTypeSymbol.Get(TypeSymbol.Int32)
        let enumRef = ByRefTypeSymbol.Get(enumOfInt)
        let intRef = ByRefTypeSymbol.Get(TypeSymbol.Int32)

        let mlcEnumDef = resolver.FindTypeForComparison("NestedEnum5144", "N5144NestedEnum.Outer`1+E")!!
        let mlcInt = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Int32")!!
        let mlcUInt = resolver.FindTypeForComparison("System.Private.CoreLib", "System.UInt32")!!
        let mlcEnumOfInt = mlcEnumDef.MakeGenericType([]Type{mlcInt})

        Assert.Equal(
            mlcInt.MakeArrayType().IsAssignableFrom(mlcEnumOfInt.MakeArrayType()),
            MetadataAssignability.IsAssignableTo(set, enumArr, intArr)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, enumArr, intArr))
        Assert.True(MetadataAssignability.IsAssignableTo(set, intArr, enumArr))
        Assert.Equal(
            mlcUInt.MakeArrayType().IsAssignableFrom(mlcEnumOfInt.MakeArrayType()),
            MetadataAssignability.IsAssignableTo(set, enumArr, uintArr)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, enumArr, uintArr))

        Assert.Equal(
            mlcInt.MakePointerType().IsAssignableFrom(mlcEnumOfInt.MakePointerType()),
            MetadataAssignability.IsAssignableTo(set, enumPtr, intPtr)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, enumPtr, intPtr))
        Assert.Equal(
            mlcInt.MakeByRefType().IsAssignableFrom(mlcEnumOfInt.MakeByRefType()),
            MetadataAssignability.IsAssignableTo(set, enumRef, intRef)
        )
        Assert.True(MetadataAssignability.IsAssignableTo(set, enumRef, intRef))
    }

    @Fact
    func Q14_NullabilityAnnotatedGenericComposite_SubstitutesInnerBaseAndPreservesNullableFlags() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let typeParam = listDef.TypeParameters[0]

        let flags = ImmutableArray.Create(uint8(1), uint8(2))
        let annotatedArray = NullabilityAnnotatedTypeSymbol(set.GetArray(typeParam), flags)
        let annotatedList = NullabilityAnnotatedTypeSymbol(
            set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](typeParam)),
            flags
        )
        let typeMap = MetadataTypeMap.ForType(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        let subArray = MetadataTypeSubstitution.Substitute(set, annotatedArray, typeMap)
        Assert.True(subArray.HasNullabilityAnnotation)
        Assert.True(subArray.TryGetNullabilityAnnotationBase(out var subArrayBase))
        Assert.Same(set.GetArray(TypeSymbol.String), subArrayBase)
        Assert.True(subArray.TryGetAnnotatedNullableFlags(out var subArrayFlags))
        Assert.Equal(flags, subArrayFlags)

        let subList = MetadataTypeSubstitution.Substitute(set, annotatedList, typeMap)
        Assert.True(subList.HasNullabilityAnnotation)
        Assert.True(subList.TryGetNullabilityAnnotationBase(out var subListBase))
        Assert.Same(set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String)), subListBase)
        Assert.True(subList.TryGetAnnotatedNullableFlags(out var subListFlags))
        Assert.Equal(flags, subListFlags)

        // Unchanged base preserves the exact original annotated instance.
        let untouched = MetadataTypeSubstitution.Substitute(
            set,
            NullabilityAnnotatedTypeSymbol(set.GetArray(TypeSymbol.Int32), flags),
            typeMap
        )
        Assert.True(untouched.HasNullabilityAnnotation)
        Assert.True(untouched.TryGetNullabilityAnnotationBase(out var untouchedBase))
        Assert.Same(set.GetArray(TypeSymbol.Int32), untouchedBase)
    }

    @Fact
    func HandleBackedTypeOperationFiles_NeverCallReflectionMakeGenericOrIsAssignableFrom() {
        let files = []string{
            "src/Core/CodeAnalysis/Symbols/MetadataTypeSubstitution.gs",
            "src/Core/CodeAnalysis/Symbols/MetadataAssignability.gs",
            "src/Core/CodeAnalysis/Symbols/MetadataConstraintChecker.gs"
        }
        let forbidden = []string{
            `\.MakeGenericType\(`,
            `\.MakeGenericMethod\(`,
            `\.IsAssignableFrom\(`,
            `\bSequenceTypeSymbol\.Get\(`,
            `\bAsyncSequenceTypeSymbol\.Get\(`,
            `\bMapTypeSymbol\.Get\(`,
            `\bChannelTypeSymbol\.Get\(`,
            `\bTupleTypeSymbol\.Get\(`,
            `\bSliceTypeSymbol\.Get\(`,
            `\bArrayTypeSymbol\.Get\(`
        }
        Assert.NotEmpty(files)
        for rel in files {
            let full = Path.Combine(TestSource.Root, rel)
            Assert.True(File.Exists(full), "Expected file to exist: ${full}")
            let text = File.ReadAllText(full)
            for pattern in forbidden {
                Assert.False(
                    System.Text.RegularExpressions.Regex.IsMatch(text, pattern),
                    "Forbidden reflection pattern '${pattern}' found in ${rel}"
                )
            }
        }
    }

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type ${fullName}")
            return module.GetTypeSymbol(handle)
        }

        private func RuntimeMakeGenericTypeSucceeds(openDef Type, arg Type) bool {
            try {
                let _ = openDef.MakeGenericType([]Type{arg})
                return true
            } catch (ArgumentException) {
                return false
            }
        }

        private func RuntimeMakeGenericTypeSucceeds2(openDef Type, arg1 Type, arg2 Type) bool {
            try {
                let _ = openDef.MakeGenericType([]Type{arg1, arg2})
                return true
            } catch (ArgumentException) {
                return false
            }
        }

        private func WriteImage(image []uint8, fileName string) string {
            let directory = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            let path = Path.Combine(directory, fileName)
            File.WriteAllBytes(path, image)
            return path
        }

        // Builds a minimal valid PE assembly defining `public class N5144Missing.Holder<T> where T : class, Absent.IGone`
        // where `Absent` is not in the reference set.
        private func BuildMissingConstraintImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MissingConstraint5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MissingConstraint5144"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let runtime = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                BlobHandle()
            )
            let absent = metadata.AddAssemblyReference(
                metadata.GetOrAddString("AbsentConstraint5144"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                BlobHandle()
            )
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let goneRef = metadata.AddTypeReference(
                absent,
                metadata.GetOrAddString("Absent"),
                metadata.GetOrAddString("IGone")
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let holder = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Missing"),
                metadata.GetOrAddString("Holder`1"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let gp = metadata.AddGenericParameter(
                holder,
                GenericParameterAttributes.ReferenceTypeConstraint,
                metadata.GetOrAddString("T"),
                0
            )
            metadata.AddGenericParameterConstraint(gp, goneRef)

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }
    }
}
