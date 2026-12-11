// <copyright file="Issue5144TypeOperationsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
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

        let subTuple = cast[TupleTypeSymbol](MetadataTypeSubstitution.Substitute(set, tupleType, typeMap))
        Assert.Same(TypeSymbol.String, subTuple.ElementTypes[0])
        Assert.Same(TypeSymbol.Int32, subTuple.ElementTypes[1])
        Assert.Equal("first", subTuple.ElementNames[0])
        Assert.Equal("second", subTuple.ElementNames[1])

        let subFixed = cast[ArrayTypeSymbol](MetadataTypeSubstitution.Substitute(set, fixedArrType, typeMap))
        Assert.Same(TypeSymbol.String, subFixed.ElementType)
        Assert.Equal(4, subFixed.Length)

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

    @Fact
    func HandleBackedTypeOperationFiles_NeverCallReflectionMakeGenericOrIsAssignableFrom() {
        let files = []string{
            "src/Core/CodeAnalysis/Symbols/MetadataTypeSubstitution.gs",
            "src/Core/CodeAnalysis/Symbols/MetadataAssignability.gs",
            "src/Core/CodeAnalysis/Symbols/MetadataConstraintChecker.gs"
        }
        let forbidden = []string{".MakeGenericType(", ".MakeGenericMethod(", ".IsAssignableFrom("}
        Assert.NotEmpty(files)
        for rel in files {
            let full = Path.Combine(TestSource.Root, rel)
            Assert.True(File.Exists(full), "Expected file to exist: ${full}")
            let text = File.ReadAllText(full)
            for token in forbidden {
                Assert.DoesNotContain(token, text)
            }
        }
    }

    shared {
        private func HandleResolver(paths[]string) ReferenceResolver {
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

        private func WriteImage(image[]uint8, fileName string) string {
            let directory = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            let path = Path.Combine(directory, fileName)
            File.WriteAllBytes(path, image)
            return path
        }

        // Builds a minimal valid PE assembly defining `public class N5144Missing.Holder<T> where T : class, Absent.IGone`
        // where `Absent` is not in the reference set.
        private func BuildMissingConstraintImage()[]uint8 {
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
