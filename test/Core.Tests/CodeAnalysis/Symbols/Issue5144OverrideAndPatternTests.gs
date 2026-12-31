// <copyright file="Issue5144OverrideAndPatternTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.Tests
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Runtime.ExceptionServices
import Xunit

/// ADR-0209 PR 3b (#5144): Handle-backed Q11 (override & interface slot identity, PE MethodImpl, effective
/// abstract slots, interface mapping), Q23 (enumerable, async-enumerable, awaitable, async-method-builder,
/// interpolated-string-handler, disposable/async-disposable, and deconstruct pattern shapes), and Q29
/// (override & interface completeness verification).
open class Issue5144OverrideAndPatternTests {
    // -------------------------------------------------------------------------
    // Q11: Virtual slot identity (ReuseSlot vs NewSlot, generics, covariant MethodImpl)
    // -------------------------------------------------------------------------

    @Fact
    func Q11_VirtualSlotIdentity_ReuseSlotVsNewSlot_GenericBase_CovariantReturn_AndZeroFirstChanceExceptions() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "namespace N5144Q11Slots {",
                    "    public abstract class CovariantRoot {",
                    "        public abstract object Build();",
                    "        public abstract int Pending();",
                    "    }",
                    "    public abstract class CovariantMid : CovariantRoot {",
                    "        public override string Build() => \"covariant\";",
                    "    }",
                    "    public class CovariantLeaf : CovariantMid {",
                    "        public override int Pending() => 7;",
                    "    }",
                    "    public abstract class GenericRoot<T> {",
                    "        public abstract T Echo(T value);",
                    "        public abstract int Pending();",
                    "    }",
                    "    public abstract class GenericMid<U> : GenericRoot<List<U>> {",
                    "        public override List<U> Echo(List<U> value) => value;",
                    "    }",
                    "    public class GenericLeaf<U> : GenericMid<U> {",
                    "        public override int Pending() => 9;",
                    "    }",
                    "    public class HideRoot {",
                    "        public virtual string Name() => \"root\";",
                    "    }",
                    "    public class HideMid : HideRoot {",
                    "        public new virtual string Name() => \"mid\";",
                    "    }",
                    "    public class HideLeaf : HideMid {",
                    "        public override string Name() => \"leaf\";",
                    "    }",
                    "    public class ReAbstractRoot {",
                    "        public virtual string Ping() => \"root\";",
                    "    }",
                    "    public abstract class ReAbstractMid : ReAbstractRoot {",
                    "        public abstract override string Ping();",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q11Slots5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let module = set.FindModule("Q11Slots5144")!!

        let objectType = TypeOf(coreLib, "System.Object")
        let intType = TypeOf(coreLib, "System.Int32")
        let objectToString = objectType.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == "ToString" && m.Signature.Parameters.IsEmpty
        )
        let intToString = intType.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == "ToString" && m.Signature.Parameters.IsEmpty
        )
        let objectHash = objectType.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == "GetHashCode" && m.Signature.Parameters.IsEmpty
        )

        let covRoot = TypeOf(module, "N5144Q11Slots.CovariantRoot")
        let covMid = TypeOf(module, "N5144Q11Slots.CovariantMid")
        let covLeaf = TypeOf(module, "N5144Q11Slots.CovariantLeaf")
        let covRootBuild = MethodNamed(covRoot, "Build")
        let covMidBuild = MethodNamed(covMid, "Build")

        let genRoot = TypeOf(module, "N5144Q11Slots.GenericRoot`1")
        let genMid = TypeOf(module, "N5144Q11Slots.GenericMid`1")
        let genLeaf = TypeOf(module, "N5144Q11Slots.GenericLeaf`1")
        let genRootEcho = MethodNamed(genRoot, "Echo")
        let genMidEcho = MethodNamed(genMid, "Echo")

        let hideRoot = TypeOf(module, "N5144Q11Slots.HideRoot")
        let hideMid = TypeOf(module, "N5144Q11Slots.HideMid")
        let hideLeaf = TypeOf(module, "N5144Q11Slots.HideLeaf")
        let hideRootName = MethodNamed(hideRoot, "Name")
        let hideMidName = MethodNamed(hideMid, "Name")
        let hideLeafName = MethodNamed(hideLeaf, "Name")

        let reAbsRoot = TypeOf(module, "N5144Q11Slots.ReAbstractRoot")
        let reAbsMid = TypeOf(module, "N5144Q11Slots.ReAbstractMid")

        var firstChanceCount = 0
        let handler EventHandler[FirstChanceExceptionEventArgs] = (s object?, e FirstChanceExceptionEventArgs) -> {
            firstChanceCount++
        }
        AppDomain.CurrentDomain.FirstChanceException += handler
        try {
            // Standard reuse-slot override chain.
            Assert.Same(objectToString, MetadataOverrideSlots.GetVirtualBaseSlot(set, intToString))
            Assert.True(MetadataOverrideSlots.SameVirtualSlot(set, objectToString, intToString))
            Assert.False(MetadataOverrideSlots.SameVirtualSlot(set, objectToString, objectHash))

            // Legacy token-identity parity switch treats distinct method defs as distinct slots.
            Assert.False(
                MetadataOverrideSlots.SameVirtualSlot(set, objectToString, intToString, useLegacyTokenIdentity: true)
            )
            Assert.True(
                MetadataOverrideSlots.SameVirtualSlot(set, objectToString, objectToString, useLegacyTokenIdentity: true)
            )

            // Covariant return emits `virtual newslot` + MethodImpl: independent primary slot (#5174).
            Assert.Same(covMidBuild, MetadataOverrideSlots.GetVirtualBaseSlot(set, covMidBuild))
            Assert.False(MetadataOverrideSlots.SameVirtualSlot(set, covRootBuild, covMidBuild))
            let covImpls = MetadataOverrideSlots.GetMethodImplRows(set, covMid)
            Assert.Single(covImpls)
            Assert.Same(covMidBuild, covImpls[0].Body)
            Assert.Same(covRootBuild, covImpls[0].Declaration)

            // Generic base substitution: GenericMid<U>.Echo(List<U>) overrides GenericRoot<T>.Echo(T).
            Assert.Same(genRootEcho, MetadataOverrideSlots.GetVirtualBaseSlot(set, genMidEcho))
            Assert.True(MetadataOverrideSlots.SameVirtualSlot(set, genRootEcho, genMidEcho))

            // `new virtual` introduces a new primary slot; derived override shares HideMid's slot, not HideRoot's.
            Assert.False(MetadataOverrideSlots.SameVirtualSlot(set, hideRootName, hideMidName))
            Assert.True(MetadataOverrideSlots.SameVirtualSlot(set, hideMidName, hideLeafName))
            Assert.False(MetadataOverrideSlots.SameVirtualSlot(set, hideRootName, hideLeafName))

            // Effective abstract slots across covariant MethodImpl, generic substitution, and re-abstraction.
            let covRootAbs = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, covRoot)
            Assert.Equal(2, covRootAbs.Length)

            let covMidAbs = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, covMid)
            Assert.Single(covMidAbs)
            Assert.Equal("Pending", covMidAbs[0].Method.Name)

            Assert.Empty(MetadataOverrideSlots.GetEffectiveAbstractSlots(set, covLeaf))

            let genMidInt = set.GetConstructed(genMid, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            let genMidAbs = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, genMidInt)
            Assert.Single(genMidAbs)
            Assert.Equal("Pending", genMidAbs[0].Method.Name)

            let genLeafInt = set.GetConstructed(genLeaf, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            Assert.Empty(MetadataOverrideSlots.GetEffectiveAbstractSlots(set, genLeafInt))

            // Re-abstracted concrete virtual method becomes abstract again.
            Assert.Empty(MetadataOverrideSlots.GetEffectiveAbstractSlots(set, reAbsRoot))
            let reAbsSlots = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, reAbsMid)
            Assert.Single(reAbsSlots)
            Assert.Equal("Ping", reAbsSlots[0].Method.Name)
        } finally {
            AppDomain.CurrentDomain.FirstChanceException -= handler
        }
        Assert.Equal(0, firstChanceCount)
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q11: Synthetic PE MethodImpl, private virtual reuse-slot, upward delegation,
    //      and highest-MetadataToken last-match rules
    // -------------------------------------------------------------------------

    @Fact
    func Q11_SyntheticPE_RenamedMethodImpl_PrivateVirtualReuseSlot_UpwardDelegation_AndLastMatchTokenOrder() {
        let pePath = WriteImage(BuildSyntheticMethodImplImage(), "SyntheticQ11Slots5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("SyntheticQ11Slots5144")!!

        // 1. Renamed explicit interface MethodImpl ("CustomBody" -> IRenamed.Ping) with no ".Ping" suffix.
        let iRenamed = TypeOf(module, "N5144Syn.IRenamed")
        let renamedImpl = TypeOf(module, "N5144Syn.RenamedImpl")
        let iPing = MethodNamed(iRenamed, "Ping")
        let publicPing = MethodNamed(renamedImpl, "Ping")
        let customBody = MethodNamed(renamedImpl, "CustomBody")

        let implRows = MetadataOverrideSlots.GetMethodImplRows(set, renamedImpl, out var hasUnresolved)
        Assert.False(hasUnresolved)
        Assert.Single(implRows)
        Assert.Same(customBody, implRows[0].Body)
        Assert.Same(iPing, implRows[0].Declaration)
        Assert.True(
            MetadataOverrideSlots.HasExplicitInterfaceImplementation(set, renamedImpl, publicPing, iRenamed, iPing)
        )
        Assert.False(
            MetadataOverrideSlots.HasExplicitInterfaceImplementation(set, renamedImpl, customBody, iRenamed, iPing)
        )
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, renamedImpl, iRenamed, out var renamedMap))
        Assert.NotNull(renamedMap)
        Assert.Single(renamedMap.InterfaceMethods)
        Assert.Same(iPing, renamedMap.InterfaceMethods[0])
        Assert.Same(customBody, renamedMap.TargetMethods[0])
        Assert.True(renamedMap.IsExplicit[0])

        // 2. Private virtual reuse-slot matching (CoreCLR matches private virtual base methods on !NewSlot).
        let privBase = TypeOf(module, "N5144Syn.PrivBase")
        let privDerived = TypeOf(module, "N5144Syn.PrivDerived")
        let baseSecret = MethodNamed(privBase, "Secret")
        let derivedSecret = MethodNamed(privDerived, "Secret")
        Assert.Same(baseSecret, MetadataOverrideSlots.GetVirtualBaseSlot(set, derivedSecret))
        Assert.True(MetadataOverrideSlots.SameVirtualSlot(set, baseSecret, derivedSecret))

        // 3. Upward MethodImpl delegation: Root.A (abstract) <- Mid.B (abstract newslot, MethodImpl B->A) <- Leaf.B (concrete override).
        let delRoot = TypeOf(module, "N5144Syn.DelRoot")
        let delMid = TypeOf(module, "N5144Syn.DelMid")
        let delLeaf = TypeOf(module, "N5144Syn.DelLeaf")
        Assert.Single(MetadataOverrideSlots.GetEffectiveAbstractSlots(set, delRoot))
        let midAbs = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, delMid)
        Assert.Single(midAbs)
        Assert.Equal("B", midAbs[0].Method.Name)
        Assert.Empty(MetadataOverrideSlots.GetEffectiveAbstractSlots(set, delLeaf))

        // 4. Highest-MetadataToken last-match rule on colliding closed generic base methods:
        //    CollideBase<T> declares M(T) at lower row and M(int) at higher row; CollideDerived : CollideBase<int>
        //    declares reuse-slot M(int), which CoreCLR binds to the higher-row M(int), NOT M(T).
        let collideBase = TypeOf(module, "N5144Syn.CollideBase`1")
        let collideDerived = TypeOf(module, "N5144Syn.CollideDerived")
        let collideMethods = collideBase.Methods.Where((m MetadataMethodSymbol) -> m.Name == "M").ToArray()
        Assert.Equal(2, collideMethods.Length)
        let firstM = collideMethods[0]
        let secondM = collideMethods[1]
        let derivedM = MethodNamed(collideDerived, "M")
        Assert.Same(secondM, MetadataOverrideSlots.GetVirtualBaseSlot(set, derivedM))
        Assert.False(MetadataOverrideSlots.SameVirtualSlot(set, firstM, derivedM))
        Assert.True(MetadataOverrideSlots.SameVirtualSlot(set, secondM, derivedM))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q11: TryResolveInterfaceMapping vs live runtime Type.GetInterfaceMap,
    //      generic interfaces, re-implementation, and default interface methods
    // -------------------------------------------------------------------------

    @Fact
    func Q11_TryResolveInterfaceMapping_MatchesLiveRuntimeGetInterfaceMap_OnBclTypes() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let iListDef = TypeOf(coreLib, "System.Collections.Generic.IList`1")
        let iEnumGenDef = TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iEnumDef = TypeOf(coreLib, "System.Collections.IEnumerable")
        let dictDef = TypeOf(coreLib, "System.Collections.Generic.Dictionary`2")
        let iDictDef = TypeOf(coreLib, "System.Collections.Generic.IDictionary`2")
        let iCompDef = TypeOf(coreLib, "System.IComparable`1")
        let iEqDef = TypeOf(coreLib, "System.IEquatable`1")

        let listIntSym = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iListIntSym = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iEnumIntSym = set.GetConstructed(iEnumGenDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let dictStrIntSym = set.GetConstructed(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let iDictStrIntSym = set.GetConstructed(
            iDictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let iCompStrSym = set.GetConstructed(iCompDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iEqIntSym = set.GetConstructed(iEqDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        let pairs = [](string, TypeSymbol, TypeSymbol, Type, Type){
            ("List<int>->IList<int>", listIntSym, iListIntSym, typeof(List[int32]), typeof(IList[int32])),
            ("List<int>->IEnumerable<int>", listIntSym, iEnumIntSym, typeof(List[int32]), typeof(IEnumerable[int32])),
            ("List<int>->IEnumerable", listIntSym, iEnumDef, typeof(List[int32]), typeof(IEnumerable)),
            (
                "Dictionary<string,int>->IDictionary<string,int>",
                dictStrIntSym,
                iDictStrIntSym,
                typeof(Dictionary[string, int32]),
                typeof(IDictionary[string, int32])
            ),
            (
                "Dictionary<string,int>->IEnumerable",
                dictStrIntSym,
                iEnumDef,
                typeof(Dictionary[string, int32]),
                typeof(IEnumerable)
            ),
            (
                "string->IComparable<string>",
                TypeSymbol.String,
                iCompStrSym,
                typeof(string),
                typeof(IComparable[string])
            ),
            ("int->IEquatable<int>", TypeSymbol.Int32, iEqIntSym, typeof(int32), typeof(IEquatable[int32]))
        }

        Assert.NotEmpty(pairs)
        for pair in pairs {
            let runtimeMap = pair.Item4.GetInterfaceMap(pair.Item5)
            Assert.True(
                MetadataOverrideSlots.TryResolveInterfaceMapping(set, pair.Item2, pair.Item3, out var handleMap),
                "Failed to resolve interface map for ${pair.Item1}"
            )
            Assert.NotNull(handleMap)
            Assert.NotEmpty(handleMap.InterfaceMethods)
            Assert.Equal(runtimeMap.InterfaceMethods.Length, handleMap.InterfaceMethods.Length)

            // Match each interface method by name + parameter count against runtime GetInterfaceMap.
            for var i = 0; i < runtimeMap.InterfaceMethods.Length; i++ {
                let rtIface = runtimeMap.InterfaceMethods[i]
                let rtTarget = runtimeMap.TargetMethods[i]
                let idx = FindMatchingHandleSlotIndex(handleMap.InterfaceMethods, rtIface)
                Assert.True(idx >= 0, "${pair.Item1}: missing interface slot ${rtIface.Name}")
                let actualTarget = handleMap.TargetMethods[idx]
                Assert.NotNull(actualTarget)
                Assert.Equal(rtTarget.Name, actualTarget!!.Name)
                Assert.Equal(rtTarget.DeclaringType?.Name, actualTarget!!.Owner.Name)
            }
        }

        // Interface types themselves and non-implemented interfaces return false cleanly without throwing.
        Assert.False(MetadataOverrideSlots.TryResolveInterfaceMapping(set, iListIntSym, iEnumIntSym, out _))
        Assert.False(MetadataOverrideSlots.TryResolveInterfaceMapping(set, TypeSymbol.Int32, iCompStrSym, out _))
    }

    @Fact
    func Q11_TryResolveInterfaceMapping_HandlesDualGenericExplicit_Reimplementation_InheritedOverride_AndDIMs() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144IfaceMap {",
                    "    public interface I1 { string M(); }",
                    "    public interface I2 { string M(); }",
                    "    public class MixedImpl : I1, I2 {",
                    "        public string M() => \"i1\";",
                    "        string I2.M() => \"i2\";",
                    "    }",
                    "    public interface IBox<T> { string Tag(); }",
                    "    public class DualBox : IBox<int>, IBox<string> {",
                    "        public string Tag() => \"int\";",
                    "        string IBox<string>.Tag() => \"str\";",
                    "    }",
                    "    public interface IReimpl { string Call(); }",
                    "    public class ReimplBase : IReimpl {",
                    "        string IReimpl.Call() => \"base-explicit\";",
                    "        public virtual string Call() => \"base-public\";",
                    "    }",
                    "    public class ReimplDerivedSupersede : ReimplBase, IReimpl {",
                    "        public new virtual string Call() => \"derived-implicit\";",
                    "    }",
                    "    public class ExplicitOnlyBase : IReimpl {",
                    "        string IReimpl.Call() => \"explicit-only\";",
                    "    }",
                    "    public class ExplicitOnlyDerivedReimpl : ExplicitOnlyBase, IReimpl { }",
                    "    public class VirtualBase : IReimpl {",
                    "        public virtual string Call() => \"vbase\";",
                    "    }",
                    "    public class VirtualDerived : VirtualBase {",
                    "        public override string Call() => \"vderived\";",
                    "    }",
                    "    public interface IWithDefault {",
                    "        string Describe() => \"default\";",
                    "        string Required();",
                    "    }",
                    "    public interface ISubOverrideDefault : IWithDefault {",
                    "        string IWithDefault.Describe() => \"sub-default\";",
                    "    }",
                    "    public class UsesDefault : IWithDefault {",
                    "        public string Required() => \"ok\";",
                    "    }",
                    "    public class UsesSubDefault : ISubOverrideDefault {",
                    "        public string Required() => \"ok\";",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q11IfaceMap5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q11IfaceMap5144")!!

        // 1. MixedImpl: implicit I1.M vs explicit I2.M.
        let i1 = TypeOf(module, "N5144IfaceMap.I1")
        let i2 = TypeOf(module, "N5144IfaceMap.I2")
        let mixed = TypeOf(module, "N5144IfaceMap.MixedImpl")
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, mixed, i1, out var mapI1))
        Assert.False(mapI1.IsExplicit[0])
        Assert.Equal("M", mapI1.TargetMethods[0]!!.Name)
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, mixed, i2, out var mapI2))
        Assert.True(mapI2.IsExplicit[0])
        Assert.NotEqual("M", mapI2.TargetMethods[0]!!.Name)

        // 2. DualBox: same open generic interface IBox<T>, implicit on int vs explicit on string.
        let iBoxDef = TypeOf(module, "N5144IfaceMap.IBox`1")
        let iBoxInt = set.GetConstructed(iBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iBoxStr = set.GetConstructed(iBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let dualBox = TypeOf(module, "N5144IfaceMap.DualBox")
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, dualBox, iBoxInt, out var mapBoxInt))
        Assert.False(mapBoxInt.IsExplicit[0])
        Assert.Equal("Tag", mapBoxInt.TargetMethods[0]!!.Name)
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, dualBox, iBoxStr, out var mapBoxStr))
        Assert.True(mapBoxStr.IsExplicit[0])
        Assert.NotEqual("Tag", mapBoxStr.TargetMethods[0]!!.Name)

        // 3. Re-implementation supersedes ancestor explicit MethodImpl with derived implicit method.
        let iReimpl = TypeOf(module, "N5144IfaceMap.IReimpl")
        let reimplBase = TypeOf(module, "N5144IfaceMap.ReimplBase")
        let reimplDerived = TypeOf(module, "N5144IfaceMap.ReimplDerivedSupersede")
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, reimplBase, iReimpl, out var mapReimplBase))
        Assert.True(mapReimplBase.IsExplicit[0])
        Assert.True(
            MetadataOverrideSlots.TryResolveInterfaceMapping(set, reimplDerived, iReimpl, out var mapReimplDerived)
        )
        Assert.False(mapReimplDerived.IsExplicit[0])
        Assert.Same(reimplDerived, mapReimplDerived.TargetMethods[0]!!.Owner)

        // 4. Re-implementation without a new implicit/explicit method retains ancestor explicit MethodImpl.
        let expOnlyBase = TypeOf(module, "N5144IfaceMap.ExplicitOnlyBase")
        let expOnlyDerived = TypeOf(module, "N5144IfaceMap.ExplicitOnlyDerivedReimpl")
        Assert.True(
            MetadataOverrideSlots.TryResolveInterfaceMapping(set, expOnlyDerived, iReimpl, out var mapExpRetained)
        )
        Assert.NotNull(mapExpRetained.TargetMethods[0])
        Assert.Same(expOnlyBase, mapExpRetained.TargetMethods[0]!!.Owner)
        Assert.True(mapExpRetained.IsExplicit[0])

        // 5. Inherited virtual override updates interface map even without re-declaring the interface.
        let vDerived = TypeOf(module, "N5144IfaceMap.VirtualDerived")
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, vDerived, iReimpl, out var mapVDerived))
        Assert.Same(vDerived, mapVDerived.TargetMethods[0]!!.Owner)
        Assert.Equal("Call", mapVDerived.TargetMethods[0]!!.Name)

        // 6. Default Interface Methods (DIMs) and sub-interface overrides.
        let iWithDef = TypeOf(module, "N5144IfaceMap.IWithDefault")
        let iSubDef = TypeOf(module, "N5144IfaceMap.ISubOverrideDefault")
        let usesDef = TypeOf(module, "N5144IfaceMap.UsesDefault")
        let usesSubDef = TypeOf(module, "N5144IfaceMap.UsesSubDefault")
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, usesDef, iWithDef, out var mapUsesDef))
        let descIdx = IndexOfMethod(mapUsesDef.InterfaceMethods, "Describe")
        let reqIdx = IndexOfMethod(mapUsesDef.InterfaceMethods, "Required")
        Assert.True(mapUsesDef.IsDefaultInterfaceImplementation[descIdx])
        Assert.Same(iWithDef, mapUsesDef.TargetMethods[descIdx]!!.Owner)
        Assert.False(mapUsesDef.IsDefaultInterfaceImplementation[reqIdx])
        Assert.Same(usesDef, mapUsesDef.TargetMethods[reqIdx]!!.Owner)

        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, usesSubDef, iWithDef, out var mapUsesSubDef))
        Assert.True(mapUsesSubDef.IsDefaultInterfaceImplementation[descIdx])
        Assert.Same(iSubDef, mapUsesSubDef.TargetMethods[descIdx]!!.Owner)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q29: Override & interface verification
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_EnforcesVirtualSealedAccessibilityAritySignatureRefKindCovariantReturnAndConstraints() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Q29 {",
                    "    public class RetBase { }",
                    "    public class RetDerived : RetBase { }",
                    "    public class Base<T> {",
                    "        public void NonVirtual() { }",
                    "        public virtual void OpenPub(T x) { }",
                    "        protected virtual void OpenProt(int x) { }",
                    "        internal virtual void OpenInt(int x) { }",
                    "        public virtual RetBase Make() => new RetBase();",
                    "        public virtual object MakeObj() => new object();",
                    "        public virtual void RefTake(ref int x) { }",
                    "        public virtual ref int RefReturn(ref int x) => ref x;",
                    "        public virtual U GenMethod<U>(U value) => value;",
                    "    }",
                    "    public class SealedMid : Base<string> {",
                    "        public sealed override void OpenPub(string x) { }",
                    "    }",
                    "    public class Candidates : Base<string> {",
                    "        public void ValidPub(string x) { }",
                    "        protected void WrongAccess(string x) { }",
                    "        protected void ValidProt(int x) { }",
                    "        internal void ValidInt(int x) { }",
                    "        public void WrongParamType(int x) { }",
                    "        public RetDerived ValidCovariant() => new RetDerived();",
                    "        public int InvalidValueCovariant() => 0;",
                    "        public void WrongRefKind(out int x) { x = 0; }",
                    "        public ref readonly int WrongReturnRefKind(ref int x) => ref x;",
                    "        public void WrongArity<A, B>(A a) { }",
                    "        public U ValidGen<U>(U value) => value;",
                    "        public U StricterGen<U>(U value) where U : class => value;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q29Verify5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q29Verify5144")!!

        let baseDef = TypeOf(module, "N5144Q29.Base`1")
        let baseStr = set.GetConstructed(baseDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let sealedMid = TypeOf(module, "N5144Q29.SealedMid")
        let candidates = TypeOf(module, "N5144Q29.Candidates")

        // Valid overrides.
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenPub"),
                    candidates,
                    MethodNamed(candidates, "ValidPub")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenProt"),
                    candidates,
                    MethodNamed(candidates, "ValidProt")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenInt"),
                    candidates,
                    MethodNamed(candidates, "ValidInt"),
                    canAccessBaseInternals: true
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "GenMethod"),
                    candidates,
                    MethodNamed(candidates, "ValidGen")
                )
                .Succeeded
        )

        // Non-virtual rejected.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.TargetNotVirtual,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "NonVirtual"),
                    candidates,
                    MethodNamed(candidates, "ValidPub")
                )
                .FailureKind
        )

        // Sealed (Final) rejected.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.TargetSealed,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    sealedMid,
                    MethodNamed(sealedMid, "OpenPub"),
                    candidates,
                    MethodNamed(candidates, "ValidPub")
                )
                .FailureKind
        )

        // Accessibility mismatch (protected vs public, internal without IVT).
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.AccessibilityMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenPub"),
                    candidates,
                    MethodNamed(candidates, "WrongAccess")
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.AccessibilityMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenInt"),
                    candidates,
                    MethodNamed(candidates, "ValidInt"),
                    canAccessBaseInternals: false
                )
                .FailureKind
        )

        // Substituted parameter type mismatch (int vs Base<string>'s string).
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "OpenPub"),
                    candidates,
                    MethodNamed(candidates, "WrongParamType")
                )
                .FailureKind
        )

        // Covariant reference return allowed when enabled, rejected when disabled; value type return always rejected.
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "Make"),
                    candidates,
                    MethodNamed(candidates, "ValidCovariant"),
                    allowCovariantReturn: true
                )
                .Succeeded
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ReturnTypeMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "Make"),
                    candidates,
                    MethodNamed(candidates, "ValidCovariant"),
                    allowCovariantReturn: false
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ReturnTypeMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "MakeObj"),
                    candidates,
                    MethodNamed(candidates, "InvalidValueCovariant"),
                    allowCovariantReturn: true
                )
                .FailureKind
        )

        // RefKind mismatch on parameter (out vs ref) and on return (ref readonly vs ref).
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ParameterRefKindMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "RefTake"),
                    candidates,
                    MethodNamed(candidates, "WrongRefKind")
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ReturnRefKindMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "RefReturn"),
                    candidates,
                    MethodNamed(candidates, "WrongReturnRefKind")
                )
                .FailureKind
        )

        // Generic arity mismatch and stricter generic constraint mismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.GenericArityMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "GenMethod"),
                    candidates,
                    MethodNamed(candidates, "WrongArity")
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseStr,
                    MethodNamed(baseDef, "GenMethod"),
                    candidates,
                    MethodNamed(candidates, "StricterGen")
                )
                .FailureKind
        )
    }

    @Fact
    func Q29_VerifyInterfaceAndConcreteCompleteness_ReportsMissingSlotsAndDefaultImplementations() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Q29Complete {",
                    "    public interface IWork {",
                    "        void StepA();",
                    "        string StepB() => \"dim\";",
                    "    }",
                    "    public abstract class PartialImpl : IWork {",
                    "        public abstract void StepA();",
                    "        public abstract int Extra();",
                    "    }",
                    "    public class FullImpl : PartialImpl {",
                    "        public override void StepA() { }",
                    "        public override int Extra() => 1;",
                    "    }",
                    "    public class NonPublicCandidate {",
                    "        internal virtual void StepA() { }",
                    "        public virtual void StepA(int wrong) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q29Complete5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Q29Complete5144")!!

        let iWork = TypeOf(module, "N5144Q29Complete.IWork")
        let partialImpl = TypeOf(module, "N5144Q29Complete.PartialImpl")
        let fullImpl = TypeOf(module, "N5144Q29Complete.FullImpl")
        let badCand = TypeOf(module, "N5144Q29Complete.NonPublicCandidate")

        let partialCheck = MetadataOverrideSlots.VerifyConcreteTypeCompleteness(set, partialImpl)
        Assert.False(partialCheck.IsComplete)
        Assert.Equal(2, partialCheck.UnimplementedAbstractSlots.Length)
        Assert.False(partialCheck.InterfaceCompleteness.IsComplete)
        Assert.Single(partialCheck.InterfaceCompleteness.UnimplementedMembers)
        Assert.Equal("StepA", partialCheck.InterfaceCompleteness.UnimplementedMembers[0].Method.Name)
        Assert.Single(partialCheck.InterfaceCompleteness.DefaultImplementedMembers)
        Assert.Equal("StepB", partialCheck.InterfaceCompleteness.DefaultImplementedMembers[0].Method.Name)

        let fullCheck = MetadataOverrideSlots.VerifyConcreteTypeCompleteness(set, fullImpl)
        Assert.True(fullCheck.IsComplete)
        Assert.Empty(fullCheck.UnimplementedAbstractSlots)
        Assert.Empty(fullCheck.InterfaceCompleteness.UnimplementedMembers)
        Assert.Single(fullCheck.InterfaceCompleteness.DefaultImplementedMembers)

        // Slot-level interface verification catches non-public implicit candidate and signature mismatch.
        let iStepA = MethodNamed(iWork, "StepA")
        let internalStepA = badCand.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == "StepA" && m.Signature.Parameters.IsEmpty
        )
        let wrongSigStepA = badCand.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == "StepA" && m.Signature.Parameters.Length == 1
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.AccessibilityMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(set, iWork, iStepA, badCand, internalStepA, isExplicit: false)
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(set, iWork, iStepA, badCand, internalStepA, isExplicit: true)
                .Succeeded
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(set, iWork, iStepA, badCand, wrongSigStepA, isExplicit: false)
                .FailureKind
        )
    }

    // -------------------------------------------------------------------------
    // Q23: Enumerable & AsyncEnumerable (BCL constructed generics + duck-typed patterns)
    // -------------------------------------------------------------------------

    @Fact
    func Q23_EnumerableAndAsyncEnumerable_ResolvesBclConstructedGenericsAndDuckTypedPatternTypes() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Collections;",
                    "using System.Collections.Generic;",
                    "using System.Threading;",
                    "using System.Threading.Tasks;",
                    "namespace N5144Q23Enum {",
                    "    public struct DuckEnumerator<T> {",
                    "        public T Current;",
                    "        public bool MoveNext() => false;",
                    "    }",
                    "    public class DuckEnumerable<T> {",
                    "        public DuckEnumerator<T> GetEnumerator() => default;",
                    "    }",
                    "    public class ExplicitOnlyEnumerable : IEnumerable<string> {",
                    "        IEnumerator<string> IEnumerable<string>.GetEnumerator() => throw null!;",
                    "        IEnumerator IEnumerable.GetEnumerator() => throw null!;",
                    "    }",
                    "    public class NotEnumerable { }",
                    "    public struct DuckAsyncEnumerator<T> {",
                    "        public T Current => default!;",
                    "        public ValueTask<bool> MoveNextAsync() => default;",
                    "        public ValueTask DisposeAsync() => default;",
                    "    }",
                    "    public class DuckAsyncEnumerableZeroArg<T> {",
                    "        public DuckAsyncEnumerator<T> GetAsyncEnumerator() => default;",
                    "    }",
                    "    public class DuckAsyncEnumerableToken<T> {",
                    "        public DuckAsyncEnumerator<T> GetAsyncEnumerator(CancellationToken ct = default) => default;",
                    "    }",
                    "    public struct BadAsyncEnumerator {",
                    "        public int Current => 0;",
                    "        public int MoveNextAsync() => 0;",
                    "    }",
                    "    public class BadAsyncEnumerable {",
                    "        public BadAsyncEnumerator GetAsyncEnumerator() => default;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q23Enum5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let module = set.FindModule("Q23Enum5144")!!

        // BCL List<int>, Dictionary<string, int>, Span<int>.
        let listInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.List`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveEnumerableShape(set, listInt, out var listShape))
        Assert.False(listShape.IsInterfaceFallback)
        Assert.Same(TypeSymbol.Int32, listShape.ElementType)
        Assert.NotNull(listShape.CurrentProperty)
        Assert.NotNull(listShape.DisposeMethod)

        let dictStrInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.Dictionary`2"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveEnumerableShape(set, dictStrInt, out var dictShape))
        Assert.Equal(
            "System.Private.CoreLib!System.Collections.Generic.KeyValuePair`2<System.String,System.Int32>",
            MetadataTypeKeys.Of(dictShape.ElementType)
        )

        let spanInt = set.GetConstructed(
            TypeOf(coreLib, "System.Span`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveEnumerableShape(set, spanInt, out var spanShape))
        // Span<int>.Enumerator.Current returns `ref int`; ElementType auto-dereferences ByRef to int32!
        Assert.Same(TypeSymbol.Int32, spanShape.ElementType)
        Assert.Null(spanShape.DisposeMethod)

        // Custom pattern-only enumerable with field `Current` (no IEnumerable interface!).
        let duckEnumStr = set.GetConstructed(
            TypeOf(module, "N5144Q23Enum.DuckEnumerable`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.True(MetadataPatternShapes.TryResolveEnumerableShape(set, duckEnumStr, out var duckShape))
        Assert.False(duckShape.IsInterfaceFallback)
        Assert.Null(duckShape.CurrentProperty)
        Assert.NotNull(duckShape.CurrentField)
        Assert.Same(TypeSymbol.String, duckShape.ElementType)

        // Interface-only enumerable falls back to IEnumerable<string>.
        let explicitOnly = TypeOf(module, "N5144Q23Enum.ExplicitOnlyEnumerable")
        Assert.True(MetadataPatternShapes.TryResolveEnumerableShape(set, explicitOnly, out var explicitShape))
        Assert.True(explicitShape.IsInterfaceFallback)
        Assert.Same(TypeSymbol.String, explicitShape.ElementType)

        // Non-enumerable rejected.
        Assert.False(
            MetadataPatternShapes.TryResolveEnumerableShape(set, TypeOf(module, "N5144Q23Enum.NotEnumerable"), out _)
        )

        // BCL IAsyncEnumerable<int>.
        let iAsyncEnumInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.IAsyncEnumerable`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncEnumerableShape(set, iAsyncEnumInt, out var bclAsyncShape))
        Assert.NotNull(bclAsyncShape.AsyncEnumerableInterface)
        Assert.Same(TypeSymbol.Int32, bclAsyncShape.ElementType)
        Assert.NotNull(bclAsyncShape.DisposeAsyncMethod)

        // Duck-typed 0-arg and 1-arg (CancellationToken) pattern async enumerables.
        let duckAsync0 = set.GetConstructed(
            TypeOf(module, "N5144Q23Enum.DuckAsyncEnumerableZeroArg`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncEnumerableShape(set, duckAsync0, out var async0Shape))
        Assert.Null(async0Shape.AsyncEnumerableInterface)
        Assert.Same(TypeSymbol.String, async0Shape.ElementType)
        Assert.NotNull(async0Shape.DisposeAsyncMethod)

        let duckAsync1 = set.GetConstructed(
            TypeOf(module, "N5144Q23Enum.DuckAsyncEnumerableToken`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncEnumerableShape(set, duckAsync1, out var async1Shape))
        Assert.Same(TypeSymbol.Int64, async1Shape.ElementType)

        // Non-awaitable MoveNextAsync() rejected.
        Assert.False(
            MetadataPatternShapes.TryResolveAsyncEnumerableShape(
                set,
                TypeOf(module, "N5144Q23Enum.BadAsyncEnumerable"),
                out _
            )
        )
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q23: Awaitable / Awaiter & AsyncMethodBuilder (BCL + custom task-likes + fail-closed blob)
    // -------------------------------------------------------------------------

    @Fact
    func Q23_AwaitableAndAsyncMethodBuilder_ResolvesBclCustomTaskLikesAndFailsClosedOnMalformedBlob() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144Q23Async {",
                    "    public struct NotifyOnlyAwaiter : INotifyCompletion {",
                    "        public bool IsCompleted => true;",
                    "        public void OnCompleted(Action continuation) { }",
                    "        public string GetResult() => \"done\";",
                    "    }",
                    "    public class NotifyOnlyAwaitable {",
                    "        public NotifyOnlyAwaiter GetAwaiter() => default;",
                    "    }",
                    "    public struct MissingNotifyAwaiter {",
                    "        public bool IsCompleted => true;",
                    "        public int GetResult() => 0;",
                    "    }",
                    "    public class NotAwaitable {",
                    "        public MissingNotifyAwaiter GetAwaiter() => default;",
                    "    }",
                    "    public struct CustomBuilder<T> {",
                    "        public static CustomBuilder<T> Create() => default;",
                    "        public CustomTask<T> Task => default;",
                    "        public void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine { }",
                    "        public void SetStateMachine(IAsyncStateMachine sm) { }",
                    "        public void SetResult(T value) { }",
                    "        public void SetException(Exception ex) { }",
                    "        public void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine { }",
                    "        public void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine { }",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(CustomBuilder<>))]",
                    "    public struct CustomTask<T> {",
                    "        public NotifyOnlyAwaiter GetAwaiter() => default;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q23Async5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let module = set.FindModule("Q23Async5144")!!

        // Awaitable: Task, Task<string>, ValueTask<int>, custom INotifyCompletion-only, and invalid awaiter.
        let taskSym = TypeOf(coreLib, "System.Threading.Tasks.Task")
        let taskStr = set.GetConstructed(
            TypeOf(coreLib, "System.Threading.Tasks.Task`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let valueTaskInt = set.GetConstructed(
            TypeOf(coreLib, "System.Threading.Tasks.ValueTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let iAsyncEnumInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.IAsyncEnumerable`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )

        Assert.True(MetadataPatternShapes.TryResolveAwaitableShape(set, taskSym, out var taskAwait))
        Assert.Same(TypeSymbol.Void, taskAwait.ResultType)
        Assert.True(taskAwait.ImplementsCriticalNotifyCompletion)

        Assert.True(MetadataPatternShapes.TryResolveAwaitableShape(set, taskStr, out var taskStrAwait))
        Assert.Same(TypeSymbol.String, taskStrAwait.ResultType)
        Assert.True(taskStrAwait.ImplementsCriticalNotifyCompletion)

        Assert.True(MetadataPatternShapes.TryResolveAwaitableShape(set, valueTaskInt, out var vtAwait))
        Assert.Same(TypeSymbol.Int32, vtAwait.ResultType)
        Assert.True(vtAwait.ImplementsCriticalNotifyCompletion)

        let notifyOnly = TypeOf(module, "N5144Q23Async.NotifyOnlyAwaitable")
        Assert.True(MetadataPatternShapes.TryResolveAwaitableShape(set, notifyOnly, out var notifyOnlyAwait))
        Assert.Same(TypeSymbol.String, notifyOnlyAwait.ResultType)
        Assert.False(notifyOnlyAwait.ImplementsCriticalNotifyCompletion)

        Assert.False(
            MetadataPatternShapes.TryResolveAwaitableShape(set, TypeOf(module, "N5144Q23Async.NotAwaitable"), out _)
        )

        // AsyncMethodBuilder: void, Task, Task<string>, ValueTask<int> (via [AsyncMethodBuilder]), IAsyncEnumerable<int>, CustomTask<int>.
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, TypeSymbol.Void, out var voidBuilder))
        Assert.Equal(AsyncMethodBuilderKind.Void, voidBuilder.Kind)
        Assert.True(voidBuilder.IsValid)

        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, taskSym, out var taskBuilder))
        Assert.Equal(AsyncMethodBuilderKind.Task, taskBuilder.Kind)
        Assert.True(taskBuilder.IsValid)

        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, taskStr, out var taskStrBuilder))
        Assert.Equal(AsyncMethodBuilderKind.GenericTask, taskStrBuilder.Kind)
        Assert.Same(TypeSymbol.String, taskStrBuilder.ResultType)
        Assert.True(taskStrBuilder.IsValid)

        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, valueTaskInt, out var vtBuilder))
        Assert.Equal(AsyncMethodBuilderKind.Custom, vtBuilder.Kind)
        Assert.Same(TypeSymbol.Int32, vtBuilder.ResultType)
        Assert.Contains("AsyncValueTaskMethodBuilder`1", MetadataTypeKeys.Of(vtBuilder.BuilderType))
        Assert.True(vtBuilder.IsValid)

        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, iAsyncEnumInt, out var iterBuilder))
        Assert.Equal(AsyncMethodBuilderKind.AsyncIterator, iterBuilder.Kind)
        Assert.Same(TypeSymbol.Int32, iterBuilder.ResultType)
        Assert.True(iterBuilder.IsValid)

        let customTaskInt = set.GetConstructed(
            TypeOf(module, "N5144Q23Async.CustomTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, customTaskInt, out var customBuilder))
        Assert.Equal(AsyncMethodBuilderKind.Custom, customBuilder.Kind)
        Assert.Same(TypeSymbol.Int32, customBuilder.ResultType)
        Assert.Equal(
            "Q23Async5144!N5144Q23Async.CustomBuilder`1<System.Int32>",
            MetadataTypeKeys.Of(customBuilder.BuilderType)
        )
        Assert.True(customBuilder.IsValid)
        Assert.NotNull(customBuilder.CreateMethod)
        Assert.NotNull(customBuilder.TaskProperty)
        Assert.NotNull(customBuilder.StartMethod)
        Assert.NotNull(customBuilder.SetStateMachineMethod)
        Assert.NotNull(customBuilder.SetResultMethod)
        Assert.NotNull(customBuilder.SetExceptionMethod)
        Assert.NotNull(customBuilder.AwaitOnCompletedMethod)
        Assert.NotNull(customBuilder.AwaitUnsafeOnCompletedMethod)

        // Malformed [AsyncMethodBuilder] attribute blob in synthetic PE fails closed with BadImageFormatException.
        let malformedPath = WriteImage(BuildMalformedAsyncBuilderAttributeImage(), "MalformedAsyncBuilder5144.dll")
        using let badResolver = HandleResolver([]string{malformedPath})
        let badSet = badResolver.ImageSet!!
        let badMod = badSet.FindModule("MalformedAsyncBuilder5144")!!
        let badTask = TypeOf(badMod, "N5144Bad.BrokenTask")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.TryReadAsyncMethodBuilderAttribute(badSet, badMod, badTask.Handle, out _)
            }
        )

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Q23: InterpolatedStringHandler, Disposable, AsyncDisposable, Deconstruct
    // -------------------------------------------------------------------------

    @Fact
    func Q23_InterpolatedStringHandler_Disposable_AsyncDisposable_AndDeconstruct() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "using System.Threading.Tasks;",
                    "namespace N5144Q23Other {",
                    "    [InterpolatedStringHandler]",
                    "    public ref struct LogHandler {",
                    "        public LogHandler(int literalLength, int formattedCount) { }",
                    "        public LogHandler(int literalLength, int formattedCount, bool enabled, out bool shouldAppend) { shouldAppend = enabled; }",
                    "        public void AppendLiteral(string s) { }",
                    "        public void AppendFormatted<T>(T value) { }",
                    "        public void AppendFormatted<T>(T value, int alignment, string? format) { }",
                    "    }",
                    "    public class Logger {",
                    "        public void SingleArg(bool flag, [InterpolatedStringHandlerArgument(\"flag\")] ref LogHandler h) { }",
                    "        public void MultiArg(int a, string b, [InterpolatedStringHandlerArgument(\"\", \"a\", \"b\")] LogHandler h) { }",
                    "    }",
                    "    public ref struct RefDisposable {",
                    "        public void Dispose() { }",
                    "        public ValueTask DisposeAsync() => default;",
                    "    }",
                    "    public ref struct BadAsyncDisposable {",
                    "        public void DisposeAsync() { }",
                    "    }",
                    "    public class IfaceAsyncDisposable : IAsyncDisposable {",
                    "        public ValueTask DisposeAsync() => default;",
                    "    }",
                    "    public class Pair<T1, T2> {",
                    "        public void Deconstruct(out T1 first, out T2 second) { first = default!; second = default!; }",
                    "        public void Deconstruct(out T1 first, out T2 second, out int tag) { first = default!; second = default!; tag = 0; }",
                    "        public void Deconstruct(T1 notOut, out T2 second) { second = default!; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Q23Other5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let module = set.FindModule("Q23Other5144")!!

        // BCL DefaultInterpolatedStringHandler.
        let defaultHandler = TypeOf(coreLib, "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler")
        Assert.True(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, defaultHandler))
        Assert.True(
            MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, defaultHandler, out var defaultShape)
        )
        Assert.True(defaultShape.IsValid)
        Assert.NotEmpty(defaultShape.Constructors)
        Assert.NotEmpty(defaultShape.AppendLiteralMethods)
        Assert.NotEmpty(defaultShape.AppendFormattedMethods)

        // Custom handler + by-ref peeling + [InterpolatedStringHandlerArgument] both overloads.
        let logHandler = TypeOf(module, "N5144Q23Other.LogHandler")
        Assert.True(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, ByRefTypeSymbol.Get(logHandler)))
        Assert.False(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, TypeSymbol.String))
        Assert.True(
            MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(
                set,
                ByRefTypeSymbol.Get(logHandler),
                out var logShape
            )
        )
        Assert.True(logShape.IsValid)
        Assert.Equal(2, logShape.Constructors.Length)
        Assert.Single(logShape.AppendLiteralMethods)
        Assert.Equal(2, logShape.AppendFormattedMethods.Length)

        let logger = TypeOf(module, "N5144Q23Other.Logger")
        let singleParam = MethodNamed(logger, "SingleArg").Signature.Parameters[1]
        let multiParam = MethodNamed(logger, "MultiArg").Signature.Parameters[2]
        let singleArgs = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, singleParam.Handle)
        Assert.Equal([]string?{"flag"}, singleArgs.ToArray())
        let multiArgs = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, multiParam.Handle)
        Assert.Equal([]string?{"", "a", "b"}, multiArgs.ToArray())

        // Disposable & AsyncDisposable (interface vs ref-struct pattern).
        let stringReader = TypeOf(coreLib, "System.IO.StringReader")
        Assert.True(MetadataPatternShapes.TryResolveDisposableShape(set, stringReader, out var srDisp))
        Assert.False(srDisp.IsPatternBased)
        Assert.False(srDisp.IsAsync)

        let refDisp = TypeOf(module, "N5144Q23Other.RefDisposable")
        Assert.True(MetadataPatternShapes.TryResolveDisposableShape(set, refDisp, out var patDisp))
        Assert.True(patDisp.IsPatternBased)
        Assert.True(MetadataPatternShapes.TryResolveAsyncDisposableShape(set, refDisp, out var patAsyncDisp))
        Assert.True(patAsyncDisp.IsPatternBased)
        Assert.True(patAsyncDisp.IsAsync)

        let ifaceAsyncDisp = TypeOf(module, "N5144Q23Other.IfaceAsyncDisposable")
        Assert.True(MetadataPatternShapes.TryResolveAsyncDisposableShape(set, ifaceAsyncDisp, out var ifaceAsyncShape))
        Assert.False(ifaceAsyncShape.IsPatternBased)

        // Wrong return type on DisposeAsync() is rejected.
        Assert.False(
            MetadataPatternShapes.TryResolveAsyncDisposableShape(
                set,
                TypeOf(module, "N5144Q23Other.BadAsyncDisposable"),
                out _
            )
        )
        Assert.False(MetadataPatternShapes.TryResolveDisposableShape(set, TypeSymbol.Int32, out _))

        // Deconstruct (BCL KeyValuePair<string, int> + custom multi-arity Pair<string, int>).
        let kvpStrInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.KeyValuePair`2"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let kvpDeconstruct = MetadataPatternShapes.ResolveDeconstructMethods(set, kvpStrInt, expectedArity: 2)
        Assert.Single(kvpDeconstruct)
        let kvpSig = kvpDeconstruct[0].GetSubstitutedSignature(set)
        Assert.Equal(2, kvpSig.Parameters.Length)
        Assert.Equal("System.String&", MetadataTypeKeys.Of(kvpSig.Parameters[0].Type))
        Assert.Equal("System.Int32&", MetadataTypeKeys.Of(kvpSig.Parameters[1].Type))

        let pairStrInt = set.GetConstructed(
            TypeOf(module, "N5144Q23Other.Pair`2"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        // Filters out the non-`out` overload, keeping both arity-2 and arity-3 valid Deconstruct methods.
        Assert.Equal(2, MetadataPatternShapes.ResolveDeconstructMethods(set, pairStrInt).Length)
        Assert.Single(MetadataPatternShapes.ResolveDeconstructMethods(set, pairStrInt, expectedArity: 3))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    // -------------------------------------------------------------------------
    // Review Regressions (PR #6474 threads 4893894054..4893894653)
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_ChecksNestedCustomModifiers_ReturnModifiersBeforeCovariance_AndPositiveReferenceProofs() {
        // 1. Nested custom modifier (modreq on pointer pointee) & covariant-return outer modifier mismatch.
        let modPePath = WriteImage(BuildNestedModifierOverrideImage(), "NestedModQ29_5144.dll")
        using let modResolver = HandleResolver([]string{modPePath})
        let modSet = modResolver.ImageSet!!
        let modModule = modSet.FindModule("NestedModQ29_5144")!!

        let modBase = TypeOf(modModule, "N5144Mod.ModBase")
        let modDerived = TypeOf(modModule, "N5144Mod.ModDerived")

        // Parameter `modreq(ModA) int32*` vs `int32*` must fail with CustomModifierMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    modSet,
                    modBase,
                    MethodNamed(modBase, "TakePtr"),
                    modDerived,
                    MethodNamed(modDerived, "TakePtr")
                )
                .FailureKind
        )

        // Return `modreq(ModA) int32*` vs `int32*` must fail with CustomModifierMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    modSet,
                    modBase,
                    MethodNamed(modBase, "RetPtr"),
                    modDerived,
                    MethodNamed(modDerived, "RetPtr")
                )
                .FailureKind
        )

        // Covariant return `object modreq(ModA)` vs `string modreq(ModB)` must fail with CustomModifierMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    modSet,
                    modBase,
                    MethodNamed(modBase, "CovMod"),
                    modDerived,
                    MethodNamed(modDerived, "CovMod"),
                    allowCovariantReturn: true
                )
                .FailureKind
        )

        // 2. Positive reference-type proof for covariant returns: reject `void -> object` and unconstrained `T -> object`,
        //    while accepting `T where T : class -> object`.
        using let covFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144CovProof {",
                    "    public class Base {",
                    "        public virtual object Make() => new object();",
                    "        public virtual object MakeUnconstrained<T>() => new object();",
                    "        public virtual object MakeClass<T>() where T : class => new object();",
                    "    }",
                    "    public class Candidates {",
                    "        public void ReturnVoid() { }",
                    "        public T ReturnUnconstrained<T>() => default!;",
                    "        public T ReturnClass<T>() where T : class => default!;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "CovProofQ29_5144"
        )
        using let covResolver = HandleResolver([]string{covFixture.AssemblyPath})
        let covSet = covResolver.ImageSet!!
        let covMod = covSet.FindModule("CovProofQ29_5144")!!
        let covBase = TypeOf(covMod, "N5144CovProof.Base")
        let covCand = TypeOf(covMod, "N5144CovProof.Candidates")

        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ReturnTypeMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    covSet,
                    covBase,
                    MethodNamed(covBase, "Make"),
                    covCand,
                    MethodNamed(covCand, "ReturnVoid"),
                    allowCovariantReturn: true
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ReturnTypeMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    covSet,
                    covBase,
                    MethodNamed(covBase, "MakeUnconstrained"),
                    covCand,
                    MethodNamed(covCand, "ReturnUnconstrained"),
                    allowCovariantReturn: true
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    covSet,
                    covBase,
                    MethodNamed(covBase, "MakeClass"),
                    covCand,
                    MethodNamed(covCand, "ReturnClass"),
                    allowCovariantReturn: true
                )
                .Succeeded
        )
    }

    @Fact
    func Q11_DefaultInterfaceMethods_SelectsMostSpecificByAncestry_PreservesReAbstraction_AndRejectsDiamondAmbiguity() {
        let pePath = WriteImage(BuildDefaultInterfaceHierarchyImage(), "DimOrderQ11_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DimOrderQ11_5144")!!

        let iRoot = TypeOf(module, "N5144DimOrder.IRoot")
        let iLeaf = TypeOf(module, "N5144DimOrder.ILeaf")
        let leafImpl = TypeOf(module, "N5144DimOrder.LeafImpl")
        let reAbsImpl = TypeOf(module, "N5144DimOrder.ReAbsImpl")
        let diamondImpl = TypeOf(module, "N5144DimOrder.DiamondImpl")

        // 3-level hierarchy: ILeaf is more specific than IMid and must win despite BFS interface closure order.
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, leafImpl, iRoot, out var leafMap))
        Assert.Single(leafMap.InterfaceMethods)
        Assert.True(leafMap.IsDefaultInterfaceImplementation[0])
        Assert.Same(iLeaf, leafMap.TargetMethods[0]!!.Owner)

        // 3-level re-abstraction: IReAbsLeaf re-abstracts IRoot.M over IMid's concrete override -> must remain unresolved.
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, reAbsImpl, iRoot, out var reAbsMap))
        Assert.Single(reAbsMap.InterfaceMethods)
        Assert.Null(reAbsMap.TargetMethods[0])
        Assert.False(reAbsMap.IsDefaultInterfaceImplementation[0])
        Assert.False(MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(set, reAbsImpl, iRoot).IsComplete)

        // Diamond ambiguity: ILeft and IRight are incomparable overrides of IRoot.M -> must remain unresolved.
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, diamondImpl, iRoot, out var diamondMap))
        Assert.Single(diamondMap.InterfaceMethods)
        Assert.Null(diamondMap.TargetMethods[0])
        Assert.False(diamondMap.IsDefaultInterfaceImplementation[0])
        Assert.False(
            MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(set, diamondImpl, iRoot).IsComplete
        )
    }

    @Fact
    func Q11_CompareMethodImplRows_ReportsDisagreementWhenOracleResolvesAndHandleModelHasUnresolved() {
        let disagreements = List[ModelDisagreement]()
        let sampleMethod = typeof(object).GetMethod("ToString", Type.EmptyTypes)!!
        let expectedRows = ImmutableArray.Create(
            ClrSignatureMetadata.ResolvedMethodImplRow(sampleMethod.MetadataToken, sampleMethod.Module, sampleMethod)
        )
        MetadataOverrideAndPatternComparison.CompareResolvedMethodImplRows(
            "TestAsm!N.C",
            expectedRows,
            ImmutableArray[MetadataMethodImplRow].Empty,
            actualUnresolved: true,
            disagreements
        )
        Assert.Single(disagreements)
        Assert.Equal("Q11.method-impl", disagreements[0].Question)
        Assert.Equal("<unresolved>", disagreements[0].Actual)
    }

    @Fact
    func Q29_VerifyOverride_RejectsRevokedAllowByRefLikeConstraint() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144AllowRef {",
                    "    public class Base {",
                    "        public virtual void Accept<T>(T value) where T : allows ref struct { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void Revoked<T>(T value) { }",
                    "        public void Preserved<T>(T value) where T : allows ref struct { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "AllowRefQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("AllowRefQ29_5144")!!

        let baseType = TypeOf(module, "N5144AllowRef.Base")
        let candidates = TypeOf(module, "N5144AllowRef.Candidates")
        let baseAccept = MethodNamed(baseType, "Accept")

        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(set, baseType, baseAccept, candidates, MethodNamed(candidates, "Revoked"))
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(set, baseType, baseAccept, candidates, MethodNamed(candidates, "Preserved"))
                .Succeeded
        )
    }

    @Fact
    func Q23_CustomAttributeBlobs_RejectOversizedArrayCount_TruncatedTrailer_AndTrailingGarbage() {
        let pePath = WriteImage(BuildMalformedAttributeBlobsImage(), "MalformedBlobsQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MalformedBlobsQ23_5144")!!

        // 1. [AsyncMethodBuilder] missing 2-byte named-argument trailer -> BadImageFormatException.
        let truncBuilder = TypeOf(module, "N5144Blobs.TruncatedBuilderTask")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.TryReadAsyncMethodBuilderAttribute(
                    set,
                    module,
                    truncBuilder.Handle,
                    out _
                )
            }
        )

        // 2. [AsyncMethodBuilder] with trailing garbage bytes -> BadImageFormatException.
        let trailingBuilder = TypeOf(module, "N5144Blobs.TrailingGarbageBuilderTask")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.TryReadAsyncMethodBuilderAttribute(
                    set,
                    module,
                    trailingBuilder.Handle,
                    out _
                )
            }
        )

        // 3. [InterpolatedStringHandlerArgument(string)] missing trailer / trailing garbage -> BadImageFormatException.
        let holder = TypeOf(module, "N5144Blobs.HandlerArgHolder")
        let singleTruncParam = MethodNamed(holder, "SingleTruncated").Signature.Parameters[0]
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, singleTruncParam.Handle)
            }
        )
        let singleGarbageParam = MethodNamed(holder, "SingleTrailing").Signature.Parameters[0]
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, singleGarbageParam.Handle)
            }
        )

        // 4. [InterpolatedStringHandlerArgument(string[])] huge count (0x7FFFFFFF) -> BadImageFormatException without OOM.
        let hugeArrayParam = MethodNamed(holder, "HugeArrayCount").Signature.Parameters[0]
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, hugeArrayParam.Handle)
            }
        )

        // 5. [InterpolatedStringHandlerArgument(string[])] missing trailer -> BadImageFormatException.
        let arrayTruncParam = MethodNamed(holder, "ArrayTruncated").Signature.Parameters[0]
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, arrayTruncParam.Handle)
            }
        )
    }

    @Fact
    func Q23_AsyncMethodBuilder_AssemblyQualifiedMissingAssembly_FailsClosedWithoutUnrelatedFallback() {
        using let decoyFixture = CSharpFixture(
            string.Join("\n", []string{"namespace N5144Scope {", "    public struct FakeBuilder { }", "}"}),
            assemblyName: "DecoyBuilderAsm5144"
        )
        let pePath = WriteImage(
            BuildAssemblyQualifiedBuilderImage("N5144Scope.FakeBuilder, MissingBuilderAsm5144"),
            "ScopedBuilderQ23_5144.dll"
        )
        using let resolver = HandleResolver([]string{decoyFixture.AssemblyPath, pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ScopedBuilderQ23_5144")!!
        let taskType = TypeOf(module, "N5144Scope.ScopedTask")

        // Must NOT fall back to DecoyBuilderAsm5144!N5144Scope.FakeBuilder when MissingBuilderAsm5144 is absent.
        Assert.False(
            MetadataPatternShapes.TryReadAsyncMethodBuilderAttribute(set, module, taskType.Handle, out var resolved)
        )
        Assert.Null(resolved)
    }

    @Fact
    func Q23_InterpolatedStringHandler_ClassHierarchy_InheritsAppendMethodsWhileKeepingConstructorsDeclaredOnly() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144ClassHandler {",
                    "    public class BaseHandler<T> {",
                    "        public BaseHandler(int literalLength, int formattedCount) { }",
                    "        public void AppendLiteral(string s) { }",
                    "        public void AppendFormatted(T value) { }",
                    "    }",
                    "    [InterpolatedStringHandler]",
                    "    public class DerivedHandler : BaseHandler<int> {",
                    "        public DerivedHandler(int literalLength, int formattedCount) : base(literalLength, formattedCount) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ClassHandlerQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ClassHandlerQ23_5144")!!

        let baseHandler = TypeOf(module, "N5144ClassHandler.BaseHandler`1")
        let derivedHandler = TypeOf(module, "N5144ClassHandler.DerivedHandler")

        Assert.True(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, derivedHandler, out var shape))
        Assert.True(shape.IsValid)
        // Constructors remain declared-only on DerivedHandler (must not include BaseHandler's constructor).
        Assert.Single(shape.Constructors)
        Assert.Same(derivedHandler, shape.Constructors[0].Method.Owner)
        // Inherited AppendLiteral and substituted AppendFormatted(int) are collected from BaseHandler<int>.
        Assert.Single(shape.AppendLiteralMethods)
        Assert.Same(baseHandler, shape.AppendLiteralMethods[0].Method.Owner)
        Assert.Single(shape.AppendFormattedMethods)
        Assert.Same(baseHandler, shape.AppendFormattedMethods[0].Method.Owner)
        let formattedSig = shape.AppendFormattedMethods[0].GetSubstitutedSignature(set)
        Assert.Single(formattedSig.Parameters)
        Assert.Same(TypeSymbol.Int32, formattedSig.Parameters[0].Type)
    }

    // -------------------------------------------------------------------------
    // Review Round-2 Regressions (PR #6474 threads 4894302759..4894303165)
    // -------------------------------------------------------------------------

    @Fact
    func Q11_Q23_ImportedArraySymbol_AdvancesThroughSystemArray_ForInterfaceMapAndGetEnumerator() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let arrayDef = TypeOf(coreLib, "System.Array")
        let iEnumDef = TypeOf(coreLib, "System.Collections.IEnumerable")
        let intArraySym = set.GetArray(TypeSymbol.Int32)

        // Q11: TryResolveInterfaceMapping(int[], System.Collections.IEnumerable) advances through System.Array.
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, intArraySym, iEnumDef, out var arrayMap))
        Assert.Single(arrayMap.InterfaceMethods)
        Assert.NotNull(arrayMap.TargetMethods[0])
        Assert.Same(arrayDef, arrayMap.TargetMethods[0]!!.Owner)
        Assert.Equal("GetEnumerator", arrayMap.TargetMethods[0]!!.Name)

        // Q23: ResolveGetEnumerator(int[]) selects inherited System.Array.GetEnumerator rather than IEnumerable<int>.GetEnumerator.
        let getEnum = MetadataPatternShapes.ResolveGetEnumerator(
            set,
            intArraySym,
            out var isAmbiguous,
            out var isInterfaceFallback
        )
        Assert.False(isAmbiguous)
        Assert.False(isInterfaceFallback)
        Assert.NotNull(getEnum)
        Assert.Same(arrayDef, getEnum!!.Method.Owner)
        Assert.Equal("GetEnumerator", getEnum!!.Method.Name)
    }

    @Fact
    func Q29_StaticAbstractAndStaticVirtualInterfaceSlots_VerifyStaticnessAndCompleteness() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144StaticVirt {",
                    "    public interface IFactory<TSelf> where TSelf : IFactory<TSelf> {",
                    "        static abstract TSelf Create();",
                    "        static virtual string Tag() => \"default-tag\";",
                    "        string InstanceName();",
                    "    }",
                    "    public class CompleteFactory : IFactory<CompleteFactory> {",
                    "        public static CompleteFactory Create() => new CompleteFactory();",
                    "        public string InstanceName() => \"complete\";",
                    "    }",
                    "    public class ExplicitStaticFactory : IFactory<ExplicitStaticFactory> {",
                    "        static ExplicitStaticFactory IFactory<ExplicitStaticFactory>.Create() => new ExplicitStaticFactory();",
                    "        public string InstanceName() => \"explicit\";",
                    "    }",
                    "    public class WrongCandidates {",
                    "        public WrongCandidates Create() => new WrongCandidates();",
                    "        public static string InstanceName() => \"wrong\";",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "StaticVirtQ29_5144"
        )
        let missingStaticPePath = WriteImage(BuildMissingStaticAbstractImage(), "MissingStaticQ29_5144.dll")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath, missingStaticPePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("StaticVirtQ29_5144")!!
        let missingModule = set.FindModule("MissingStaticQ29_5144")!!

        let iFactoryDef = TypeOf(module, "N5144StaticVirt.IFactory`1")
        let completeFactory = TypeOf(module, "N5144StaticVirt.CompleteFactory")
        let explicitFactory = TypeOf(module, "N5144StaticVirt.ExplicitStaticFactory")
        let wrongCand = TypeOf(module, "N5144StaticVirt.WrongCandidates")

        let iFactoryComplete = set.GetConstructed(iFactoryDef, ImmutableArray.Create[TypeSymbol](completeFactory))
        let iFactoryWrong = set.GetConstructed(iFactoryDef, ImmutableArray.Create[TypeSymbol](wrongCand))
        let ifaceCreate = MethodNamed(iFactoryDef, "Create")
        let ifaceInstanceName = MethodNamed(iFactoryDef, "InstanceName")

        // Valid implicit public static implementation of static abstract method succeeds (not Virtual!).
        Assert.True(
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(
                    set,
                    iFactoryComplete,
                    ifaceCreate,
                    completeFactory,
                    MethodNamed(completeFactory, "Create"),
                    isExplicit: false
                )
                .Succeeded
        )

        // Instance candidate for static interface slot rejected on BOTH implicit and explicit paths.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(
                    set,
                    iFactoryWrong,
                    ifaceCreate,
                    wrongCand,
                    MethodNamed(wrongCand, "Create"),
                    isExplicit: false
                )
                .FailureKind
        )
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(
                    set,
                    iFactoryWrong,
                    ifaceCreate,
                    wrongCand,
                    MethodNamed(wrongCand, "Create"),
                    isExplicit: true
                )
                .FailureKind
        )

        // Static candidate for instance interface slot rejected even on explicit path.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(
                    set,
                    iFactoryWrong,
                    ifaceInstanceName,
                    wrongCand,
                    MethodNamed(wrongCand, "InstanceName"),
                    isExplicit: true
                )
                .FailureKind
        )

        // Complete implicit and explicit static-abstract implementers are complete with Tag() as static DIM.
        let completeResult = MetadataOverrideSlots.VerifyConcreteTypeCompleteness(set, completeFactory)
        Assert.True(completeResult.IsComplete)
        Assert.Single(completeResult.InterfaceCompleteness.DefaultImplementedMembers)
        Assert.Equal("Tag", completeResult.InterfaceCompleteness.DefaultImplementedMembers[0].Method.Name)

        let explicitResult = MetadataOverrideSlots.VerifyConcreteTypeCompleteness(set, explicitFactory)
        Assert.True(explicitResult.IsComplete)

        // Synthetic PE class implementing IStaticOnly without implementing static abstract Make() -> incomplete!
        let iStaticOnly = TypeOf(missingModule, "N5144MissStatic.IStaticOnly")
        let incompleteStatic = TypeOf(missingModule, "N5144MissStatic.IncompleteStatic")
        let incompleteResult = MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(
            set,
            incompleteStatic,
            iStaticOnly
        )
        Assert.False(incompleteResult.IsComplete)
        Assert.Single(incompleteResult.UnimplementedMembers)
        Assert.Equal("Make", incompleteResult.UnimplementedMembers[0].Method.Name)
    }

    @Fact
    func Q11_HasExplicitInterfaceImplementation_RetainsInheritedExplicitBindingAcrossEmptyRedeclaration() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144RetainExp {",
                    "    public interface IReimpl { string Call(); }",
                    "    public class ExplicitOnlyBase : IReimpl {",
                    "        string IReimpl.Call() => \"explicit-only\";",
                    "        public void Unrelated() { }",
                    "    }",
                    "    public class ExplicitOnlyDerivedReimpl : ExplicitOnlyBase, IReimpl { }",
                    "}"
                }
            ),
            assemblyName: "RetainExpQ11_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("RetainExpQ11_5144")!!

        let iReimpl = TypeOf(module, "N5144RetainExp.IReimpl")
        let expBase = TypeOf(module, "N5144RetainExp.ExplicitOnlyBase")
        let expDerived = TypeOf(module, "N5144RetainExp.ExplicitOnlyDerivedReimpl")
        let ifaceCall = MethodNamed(iReimpl, "Call")
        let unrelated = MethodNamed(expBase, "Unrelated")
        let explicitBody = expBase.Methods.Single((m MetadataMethodSymbol) -> m.Name.EndsWith(".Call"))

        // ExplicitOnlyDerivedReimpl re-declares IReimpl without rebinding Call(), so it retains ExplicitOnlyBase's explicit MethodImpl.
        Assert.True(
            MetadataOverrideSlots.HasExplicitInterfaceImplementation(set, expDerived, unrelated, iReimpl, ifaceCall)
        )
        Assert.False(
            MetadataOverrideSlots.HasExplicitInterfaceImplementation(set, expDerived, explicitBody, iReimpl, ifaceCall)
        )
    }

    @Fact
    func Q29_VerifyOverride_ClassConstraintNotStricterThanReferenceClassBound() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.IO;",
                    "namespace N5144RefClassBound {",
                    "    public class Base {",
                    "        public virtual void UseStream<T>(T s) where T : Stream { }",
                    "        public virtual void UseDisp<T>(T d) where T : IDisposable { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void ClassStream<T>(T s) where T : class { }",
                    "        public void ClassDisp<T>(T d) where T : class { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "RefClassBoundQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("RefClassBoundQ29_5144")!!

        let baseType = TypeOf(module, "N5144RefClassBound.Base")
        let candidates = TypeOf(module, "N5144RefClassBound.Candidates")

        // Base `where T : Stream` already proves T is a reference type, so derived `where T : class` is NOT stricter.
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "UseStream"),
                    candidates,
                    MethodNamed(candidates, "ClassStream")
                )
                .Succeeded
        )

        // Base `where T : IDisposable` allows value types, so derived `where T : class` IS stricter -> ConstraintMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "UseDisp"),
                    candidates,
                    MethodNamed(candidates, "ClassDisp")
                )
                .FailureKind
        )
    }

    @Fact
    func Q23_ResolveDeconstructMethods_TraversesInheritedInterfaceClosureWithHidingAndDeduplication() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144IfaceDecon {",
                    "    public interface IParent<T> {",
                    "        void Deconstruct(out T a, out int b);",
                    "        void Deconstruct(out T a, out int b, out string c);",
                    "    }",
                    "    public interface ILeft : IParent<string> { }",
                    "    public interface IRight : IParent<string> { }",
                    "    public interface IChild : ILeft, IRight {",
                    "        new void Deconstruct(out string a, out int b);",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "IfaceDeconQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IfaceDeconQ23_5144")!!

        let iParent = TypeOf(module, "N5144IfaceDecon.IParent`1")
        let iChild = TypeOf(module, "N5144IfaceDecon.IChild")

        // Arity 3 inherited from IParent<string> via both ILeft and IRight -> found once (deduplicated) with T = string.
        let arity3 = MetadataPatternShapes.ResolveDeconstructMethods(set, iChild, expectedArity: 3)
        Assert.Single(arity3)
        Assert.Same(iParent, arity3[0].Method.Owner)
        let sig3 = arity3[0].GetSubstitutedSignature(set)
        Assert.Equal("System.String&", MetadataTypeKeys.Of(sig3.Parameters[0].Type))

        // Arity 2 hidden by IChild's own declaration -> returns only IChild's method, suppressing IParent's.
        let arity2 = MetadataPatternShapes.ResolveDeconstructMethods(set, iChild, expectedArity: 2)
        Assert.Single(arity2)
        Assert.Same(iChild, arity2[0].Method.Owner)

        // All arities -> exactly 2 (arity 2 from IChild + arity 3 from IParent<string>).
        Assert.Equal(2, MetadataPatternShapes.ResolveDeconstructMethods(set, iChild).Length)
    }

    @Fact
    func Q23_AsyncMethodBuilder_ResolvesClosedGenericBuilderType() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144ClosedBuilder {",
                    "    public struct ClosedBuilder<T> {",
                    "        public static ClosedBuilder<T> Create() => default;",
                    "        public FixedIntTask Task => default;",
                    "        public void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine { }",
                    "        public void SetStateMachine(IAsyncStateMachine sm) { }",
                    "        public void SetResult() { }",
                    "        public void SetException(Exception ex) { }",
                    "        public void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine { }",
                    "        public void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine { }",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(ClosedBuilder<int>))]",
                    "    public struct FixedIntTask { }",
                    "}"
                }
            ),
            assemblyName: "ClosedBuilderQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ClosedBuilderQ23_5144")!!
        let fixedIntTask = TypeOf(module, "N5144ClosedBuilder.FixedIntTask")

        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, fixedIntTask, out var shape))
        Assert.Equal(AsyncMethodBuilderKind.Custom, shape.Kind)
        Assert.Equal(
            "ClosedBuilderQ23_5144!N5144ClosedBuilder.ClosedBuilder`1<System.Int32>",
            MetadataTypeKeys.Of(shape.BuilderType)
        )
        Assert.True(shape.IsValid)
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q23_CompareHarness_HandlesPerTypeAsyncEnumerableAndMalformedAttributeBlobsFailClosed() {
        // 1. Per-type CompareAsyncEnumerablePair covers both valid IAsyncEnumerable<T> implementers, duck-typed
        //    async enumerables, and invalid non-awaitable MoveNextAsync() shapes with zero disagreements.
        using let asyncFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "using System.Threading;",
                    "using System.Threading.Tasks;",
                    "namespace N5144CmpAsync {",
                    "    public class ConcreteStream : IAsyncEnumerable<string> {",
                    "        public IAsyncEnumerator<string> GetAsyncEnumerator(CancellationToken ct = default) => throw null!;",
                    "    }",
                    "    public struct GoodDuckEnum {",
                    "        public int Current => 0;",
                    "        public ValueTask<bool> MoveNextAsync() => default;",
                    "    }",
                    "    public class GoodDuckStream {",
                    "        public GoodDuckEnum GetAsyncEnumerator() => default;",
                    "    }",
                    "    public struct BadDuckEnum {",
                    "        public int Current => 0;",
                    "        public int MoveNextAsync() => 0;",
                    "    }",
                    "    public class BadDuckStream {",
                    "        public BadDuckEnum GetAsyncEnumerator() => default;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "CmpAsyncQ23_5144"
        )
        using let asyncResolver = HandleResolver([]string{asyncFixture.AssemblyPath})
        Assert.Empty(MetadataModelComparison.CompareFixture(asyncResolver, asyncResolver.ImageSet!!))

        // 2. Malformed [AsyncMethodBuilder] and [InterpolatedStringHandlerArgument] blobs (truncated / trailing bytes)
        //    must not crash compare mode!
        let malformedPath = WriteImage(
            BuildMalformedAttributeBlobsImage(includeHugeArrayCount: false),
            "MalformedCmpQ23_5144.dll"
        )
        using let resolver = HandleResolver([]string{malformedPath})
        let set = resolver.ImageSet!!
        let _ = MetadataModelComparison.CompareFixture(resolver, set)
    }

    // -------------------------------------------------------------------------
    // Review Round-3 Regressions (PR #6474 threads 4894721038..4894721318)
    // -------------------------------------------------------------------------

    @Fact
    func Q11_Q29_InterfaceReAbstractionMethodImplBody_NotTreatedAsIndependentSlot() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144ReAbsSlot {",
                    "    public interface IRoot {",
                    "        void M() { }",
                    "        static virtual int S() => 1;",
                    "    }",
                    "    public interface IChild : IRoot {",
                    "        abstract void IRoot.M();",
                    "        static abstract int IRoot.S();",
                    "    }",
                    "    public class Complete : IChild {",
                    "        public void M() { }",
                    "        public static int S() => 2;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ReAbsSlotQ11_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ReAbsSlotQ11_5144")!!

        let iRoot = TypeOf(module, "N5144ReAbsSlot.IRoot")
        let iChild = TypeOf(module, "N5144ReAbsSlot.IChild")
        let complete = TypeOf(module, "N5144ReAbsSlot.Complete")

        // IChild's private abstract MethodImpl bodies (`IRoot.M` / `IRoot.S`) must NOT appear as independent slots on IChild.
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, complete, iChild, out var childMap))
        Assert.Empty(childMap.InterfaceMethods)

        // Complete satisfies IRoot.M and IRoot.S, so VerifyAllInterfaceImplementations reports complete with 0 unimplemented members.
        let completeness = MetadataOverrideSlots.VerifyAllInterfaceImplementations(set, complete)
        Assert.True(completeness.IsComplete)
        Assert.Empty(completeness.UnimplementedMembers)

        // IRoot.M maps to Complete.M (not default).
        Assert.True(MetadataOverrideSlots.TryResolveInterfaceMapping(set, complete, iRoot, out var rootMap))
        Assert.Single(rootMap.InterfaceMethods)
        Assert.Same(complete, rootMap.TargetMethods[0]!!.Owner)
        Assert.False(rootMap.IsDefaultInterfaceImplementation[0])
    }

    @Fact
    func Q29_VerifyOverride_RejectsAddedUnmanagedConstraintOverStructBase() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Unmanaged {",
                    "    public class Base {",
                    "        public virtual void Work<T>(T x) where T : struct { }",
                    "        public virtual void UnmanagedBase<T>(T x) where T : unmanaged { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedUnmanaged<T>(T x) where T : unmanaged { }",
                    "        public void MatchingStruct<T>(T x) where T : struct { }",
                    "        public void MatchingUnmanaged<T>(T x) where T : unmanaged { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "UnmanagedQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("UnmanagedQ29_5144")!!

        let baseType = TypeOf(module, "N5144Unmanaged.Base")
        let candidates = TypeOf(module, "N5144Unmanaged.Candidates")

        // Adding `unmanaged` over base `struct` is stricter and MUST fail with ConstraintMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "TightenedUnmanaged")
                )
                .FailureKind
        )

        // Matching `struct` and matching `unmanaged` succeed.
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "MatchingStruct")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "UnmanagedBase"),
                    candidates,
                    MethodNamed(candidates, "MatchingUnmanaged")
                )
                .Succeeded
        )
    }

    @Fact
    func Q23_InterpolatedStringHandler_MissingAttributeAssembly_FailsClosedMatchingReflection() {
        let pePath = WriteImage(BuildMissingHandlerAttributeAssemblyImage(), "MissingHandlerAttrQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MissingHandlerAttrQ23_5144")!!

        let fakeHandler = TypeOf(module, "N5144MissAttr.FakeHandler")
        // Attribute TypeRef points to an omitted assembly: handle model must fail closed (false), matching reflection!
        Assert.False(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, fakeHandler))
        Assert.False(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, fakeHandler, out _))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q23_InterpolatedStringHandler_BaseHierarchy_HidesOverriddenAndShadowedAppendMethodsWhileRetainingDistinctOverloads() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144HandlerHide {",
                    "    public class BaseHandler {",
                    "        public virtual void AppendLiteral(string s) { }",
                    "        public virtual void AppendFormatted(int value) { }",
                    "        public void AppendFormatted(double value) { }",
                    "        public void AppendFormatted(string value) { }",
                    "    }",
                    "    [InterpolatedStringHandler]",
                    "    public class DerivedHandler : BaseHandler {",
                    "        public DerivedHandler(int literalLength, int formattedCount) { }",
                    "        public override void AppendLiteral(string s) { }",
                    "        public override void AppendFormatted(int value) { }",
                    "        public new void AppendFormatted(double value) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "HandlerHideQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("HandlerHideQ23_5144")!!

        let baseHandler = TypeOf(module, "N5144HandlerHide.BaseHandler")
        let derivedHandler = TypeOf(module, "N5144HandlerHide.DerivedHandler")

        Assert.True(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, derivedHandler, out var shape))
        Assert.True(shape.IsValid)

        // Overridden AppendLiteral: only DerivedHandler's override survives (not BaseHandler's).
        Assert.Single(shape.AppendLiteralMethods)
        Assert.Same(derivedHandler, shape.AppendLiteralMethods[0].Method.Owner)

        // AppendFormatted: DerivedHandler.AppendFormatted(int) [override], DerivedHandler.AppendFormatted(double) [new],
        // and inherited BaseHandler.AppendFormatted(string) [distinct overload] -> exactly 3 candidates!
        Assert.Equal(3, shape.AppendFormattedMethods.Length)
        Assert.Equal(
            2,
            shape.AppendFormattedMethods.Count(
                (m MetadataMethodInType) -> object.ReferenceEquals(m.Method.Owner, derivedHandler)
            )
        )
        Assert.Single(
            shape.AppendFormattedMethods,
            (m MetadataMethodInType) -> object.ReferenceEquals(m.Method.Owner, baseHandler)
        )
    }

    @Fact
    func Q23_ResolveDeconstructMethods_RetainsDistinctConstructedGenericInterfaceInstantiations() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DualIfaceDecon {",
                    "    public interface IParent<T> {",
                    "        void Deconstruct(out T first, out int second);",
                    "    }",
                    "    public interface IChild : IParent<int>, IParent<string> { }",
                    "}"
                }
            ),
            assemblyName: "DualIfaceDeconQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DualIfaceDeconQ23_5144")!!

        let iChild = TypeOf(module, "N5144DualIfaceDecon.IChild")
        let deconstructs = MetadataPatternShapes.ResolveDeconstructMethods(set, iChild, expectedArity: 2)
        // Both IParent<int>.Deconstruct(out int, out int) and IParent<string>.Deconstruct(out string, out int) must survive!
        Assert.Equal(2, deconstructs.Length)
        let firstParamKeys = deconstructs
            .Select((d MetadataMethodInType) -> MetadataTypeKeys.Of(d.GetSubstitutedSignature(set).Parameters[0].Type))
            .OrderBy((k string) -> k, StringComparer.Ordinal)
            .ToArray()
        Assert.Equal([]string{"System.Int32&", "System.String&"}, firstParamKeys)
    }

    @Fact
    func Q29_CompareConcreteCompleteness_SkipsConcreteTypeWithMissingVirtualSignatureDependency() {
        let pePath = WriteImage(BuildMissingVirtualSignatureConcreteImage(), "MissingVirtSigQ29_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!

        // ConcreteDerived overrides AbstractBase.Work(MissingType), where MissingType's assembly is omitted:
        // compare mode must skip Q29.concrete-abstract-slots instead of reporting a false disagreement!
        let disagreements = MetadataModelComparison.CompareFixture(resolver, set)
        Assert.DoesNotContain(disagreements, (d ModelDisagreement) -> d.Question == "Q29.concrete-abstract-slots")
    }

    @Fact
    func Q11_CompareMethodImplRows_DistinguishesConstructedGenericOwners() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144OwnerKey {",
                    "    public interface IBox<T> { string Tag(); }",
                    "    public class DualBox : IBox<int>, IBox<string> {",
                    "        string IBox<int>.Tag() => \"int\";",
                    "        string IBox<string>.Tag() => \"str\";",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "OwnerKeyQ11_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("OwnerKeyQ11_5144")!!

        let dualBoxSym = TypeOf(module, "N5144OwnerKey.DualBox")
        let dualBoxClr = resolver.FindTypeForComparison("OwnerKeyQ11_5144", "N5144OwnerKey.DualBox")!!
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(dualBoxClr, out var expectedRows, out var expectedUnres))
        Assert.False(expectedUnres)
        let actualRows = MetadataOverrideSlots.GetMethodImplRows(set, dualBoxSym)
        Assert.Equal(2, actualRows.Length)

        // Swapping the DeclarationOwner of actualRows[0] from IBox<int> to IBox<string> MUST trigger a disagreement!
        let wrongOwnerRow = MetadataMethodImplRow(
            actualRows[0].DeclaringType,
            actualRows[0].Body,
            actualRows[1].DeclarationOwner,
            actualRows[0].Declaration
        )
        let corruptedActual = ImmutableArray.Create(wrongOwnerRow, actualRows[1])
        let disagreements = List[ModelDisagreement]()
        MetadataOverrideAndPatternComparison.CompareResolvedMethodImplRows(
            "OwnerKeyQ11_5144!N5144OwnerKey.DualBox",
            expectedRows,
            corruptedActual,
            actualUnresolved: false,
            disagreements
        )
        Assert.Single(disagreements)
        Assert.Equal("Q11.method-impl", disagreements[0].Question)
    }

    // -------------------------------------------------------------------------
    // Review Round-4 Regressions (PR #6474 threads 4895046655..4895046922)
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_RejectsStaticDerivedCandidate() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144StaticCand {",
                    "    public class Base {",
                    "        public virtual void M(string x) { }",
                    "    }",
                    "    public class Derived : Base {",
                    "        public static void M(string x) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "StaticCandQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("StaticCandQ29_5144")!!

        let baseType = TypeOf(module, "N5144StaticCand.Base")
        let derivedType = TypeOf(module, "N5144StaticCand.Derived")
        let result = MetadataOverrideSlots.VerifyOverride(
            set,
            baseType,
            MethodNamed(baseType, "M"),
            derivedType,
            MethodNamed(derivedType, "M")
        )
        Assert.False(result.Succeeded)
        Assert.Equal(MetadataOverrideVerificationFailureKind.SignatureMismatch, result.FailureKind)
    }

    @Fact
    func Q29_VerifyOverrideSignature_DirectCallCanonicalizesCandidateMethodTypeParameters() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DirectSig {",
                    "    public class Base {",
                    "        public virtual T Echo<T>(T value) => value;",
                    "        public virtual object MakeClass<T>() where T : class => new object();",
                    "    }",
                    "    public class Candidates {",
                    "        public U Echo<U>(U value) => value;",
                    "        public U MakeClass<U>() where U : class => default!;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "DirectSigQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DirectSigQ29_5144")!!

        let baseType = TypeOf(module, "N5144DirectSig.Base")
        let candType = TypeOf(module, "N5144DirectSig.Candidates")
        let baseEcho = MethodNamed(baseType, "Echo")
        let candEcho = MethodNamed(candType, "Echo")
        let baseMake = MethodNamed(baseType, "MakeClass")
        let candMake = MethodNamed(candType, "MakeClass")

        // Direct VerifyOverrideSignature call with default optional canonicalMethodTypeParameters must match T M<T>(T).
        let echoResult = MetadataOverrideSlots.VerifyOverrideSignature(
            set,
            baseType,
            baseEcho,
            candEcho.Signature.ReturnType,
            RefKind.None,
            candEcho.Signature.Parameters,
            ImmutableArray.Create(RefKind.None),
            derivedGenericArity: 1,
            Accessibility.Public
        )
        Assert.True(echoResult.Succeeded)

        // Direct VerifyOverrideSignature call must also preserve base generic constraint evidence for covariant return `U : class -> object`.
        let covResult = MetadataOverrideSlots.VerifyOverrideSignature(
            set,
            baseType,
            baseMake,
            candMake.Signature.ReturnType,
            RefKind.None,
            candMake.Signature.Parameters,
            ImmutableArray[RefKind].Empty,
            derivedGenericArity: 1,
            Accessibility.Public,
            allowCovariantReturn: true
        )
        Assert.True(covResult.Succeeded)
    }

    @Fact
    func Q29_VerifyOverride_ChecksNestedElementModifiersOnCovariantArrayReturn() {
        let pePath = WriteImage(BuildCovariantArrayElementModifierImage(), "CovArrModQ29_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("CovArrModQ29_5144")!!

        let baseType = TypeOf(module, "N5144CovArr.ArrBase")
        let derivedType = TypeOf(module, "N5144CovArr.ArrDerived")
        let result = MetadataOverrideSlots.VerifyOverride(
            set,
            baseType,
            MethodNamed(baseType, "GetItems"),
            derivedType,
            MethodNamed(derivedType, "GetItems"),
            allowCovariantReturn: true
        )
        Assert.False(result.Succeeded)
        Assert.Equal(MetadataOverrideVerificationFailureKind.CustomModifierMismatch, result.FailureKind)
    }

    @Fact
    func Q29_VerifyConcreteTypeCompleteness_RecognizesRuntimeProvidedSzArrayGenericInterfaces() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let intArraySym = set.GetArray(TypeSymbol.Int32)
        let iListInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.IList`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let iEnumInt = set.GetConstructed(
            TypeOf(coreLib, "System.Collections.Generic.IEnumerable`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )

        Assert.True(
            MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(set, intArraySym, iListInt).IsComplete
        )
        Assert.True(
            MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(set, intArraySym, iEnumInt).IsComplete
        )
        let full = MetadataOverrideSlots.VerifyConcreteTypeCompleteness(set, intArraySym)
        Assert.True(full.IsComplete)
        Assert.Empty(full.UnimplementedAbstractSlots)
        Assert.Empty(full.InterfaceCompleteness.UnimplementedMembers)
    }

    @Fact
    func Q23_InterpolatedStringHandler_CompoundGenericAppendFormatted_SucceedsWithNilContext() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144CompGenHandler {",
                    "    public class BaseHandler {",
                    "        public void AppendLiteral(string s) { }",
                    "        public void AppendFormatted<T>(IEnumerable<T> items) { }",
                    "    }",
                    "    [InterpolatedStringHandler]",
                    "    public class DerivedHandler : BaseHandler {",
                    "        public DerivedHandler(int literalLength, int formattedCount) { }",
                    "        public new void AppendFormatted<U>(IEnumerable<U> items) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "CompGenHandlerQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("CompGenHandlerQ23_5144")!!

        let derived = TypeOf(module, "N5144CompGenHandler.DerivedHandler")
        // Must NOT throw InvalidOperationException from ReferenceImageSet.GetConstructed with default context: nil!
        Assert.True(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, derived, out var shape))
        Assert.True(shape.IsValid)
        // DerivedHandler.AppendFormatted<U>(IEnumerable<U>) still hides BaseHandler.AppendFormatted<T>(IEnumerable<T>).
        Assert.Single(shape.AppendFormattedMethods)
        Assert.Same(derived, shape.AppendFormattedMethods[0].Method.Owner)
    }

    @Fact
    func Q23_ResolveDeconstructMethods_NonOutDerivedOverloadHidesBaseOutOverload() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144HideDecon {",
                    "    public class Base {",
                    "        public void Deconstruct(out int a, out int b) { a = 1; b = 2; }",
                    "        public void Deconstruct(out int a, out int b, out string c) { a = 1; b = 2; c = \"\"; }",
                    "    }",
                    "    public class Derived : Base {",
                    "        public void Deconstruct(ref int a, out int b) { b = a; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "HideDeconQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("HideDeconQ23_5144")!!

        let derived = TypeOf(module, "N5144HideDecon.Derived")
        // Derived.Deconstruct(ref int, out int) has CLR signature (int&, int&) and hides Base.Deconstruct(out int, out int)!
        Assert.Empty(MetadataPatternShapes.ResolveDeconstructMethods(set, derived, expectedArity: 2))
        // Unshadowed arity-3 base Deconstruct remains visible.
        Assert.Single(MetadataPatternShapes.ResolveDeconstructMethods(set, derived, expectedArity: 3))
    }

    @Fact
    func Q23_InterpolatedStringHandler_UnrelatedMissingAttributeBeforeMarker_FailsClosedMatchingReflection() {
        let pePath = WriteImage(BuildMissingUnrelatedAttrBeforeHandlerImage(), "MissingPreAttrQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MissingPreAttrQ23_5144")!!

        let handler = TypeOf(module, "N5144PreAttr.GuardedHandler")
        // An unrelated attribute from an omitted assembly placed BEFORE valid [InterpolatedStringHandler] causes
        // reflection GetCustomAttributesData() to fail closed -> handle model must also return false!
        Assert.False(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, handler))
        Assert.False(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, handler, out _))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q23_AsyncMethodBuilder_UnqualifiedNameDoesNotResolveToUnrelatedAssembly() {
        using let decoyFixture = CSharpFixture(
            string.Join("\n", []string{"namespace N5144Unqual {", "    public struct UnrelatedBuilder { }", "}"}),
            assemblyName: "UnrelatedUnqualAsm5144"
        )
        let pePath = WriteImage(
            BuildAssemblyQualifiedBuilderImage("N5144Unqual.UnrelatedBuilder"),
            "UnqualBuilderQ23_5144.dll"
        )
        using let resolver = HandleResolver([]string{decoyFixture.AssemblyPath, pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ScopedBuilderQ23_5144")!!
        let taskType = TypeOf(module, "N5144Scope.ScopedTask")

        // Unqualified "N5144Unqual.UnrelatedBuilder" is neither in the attribute-bearing assembly nor in CoreLib -> must fail closed!
        Assert.False(
            MetadataPatternShapes.TryReadAsyncMethodBuilderAttribute(set, module, taskType.Handle, out var resolved)
        )
        Assert.Null(resolved)
    }

    // -------------------------------------------------------------------------
    // Review Round-5 Regressions (PR #6474 threads 4895344339..4895344512)
    // -------------------------------------------------------------------------

    @Fact
    func Q23_CustomAttributeDiscovery_TruncatedTypeSpecParent_FailsClosedWithoutThrowing() {
        let pePath = WriteImage(BuildTruncatedTypeSpecAttributeParentImage(), "TruncTypeSpecAttrQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("TruncTypeSpecAttrQ23_5144")!!

        let broken = TypeOf(module, "N5144TruncSpec.BrokenAttrType")
        // Must NOT throw BadImageFormatException during attribute discovery; must fail closed (false).
        Assert.False(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, broken))
        Assert.False(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, broken, out _))
        // Compare mode must also complete cleanly without throwing.
        let _ = MetadataModelComparison.CompareFixture(resolver, set)
    }

    @Fact
    func Q23_CustomAttributeDiscovery_GenericAttributeWithMissingTypeSpecArg_FailsClosedMatchingReflection() {
        let pePath = WriteImage(BuildGenericAttrMissingArgBeforeHandlerImage(), "GenAttrMissArgQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("GenAttrMissArgQ23_5144")!!

        let handler = TypeOf(module, "N5144GenAttr.GuardedHandler")
        // `[GenericAttr<OmittedDep.Arg>]` placed before valid `[InterpolatedStringHandler]`:
        // the TypeSpec generic definition resolves locally, but its type argument is missing -> must fail closed (false)!
        Assert.False(MetadataPatternShapes.IsInterpolatedStringHandlerType(set, handler))
        Assert.False(MetadataPatternShapes.TryResolveInterpolatedStringHandlerShape(set, handler, out _))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q29_VerifyOverride_EnforcesGenericParameterNullabilityConstraints_NotNullAndClassNullable() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144GenNull {",
                    "    public class Base {",
                    "        public virtual void Unconstrained<T>(T x) { }",
                    "        public virtual void NullableClass<T>(T x) where T : class? { }",
                    "        public virtual void NonNullClass<T>(T x) where T : class { }",
                    "        public virtual void AlreadyNotNull<T>(T x) where T : notnull { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedNotNull<T>(T x) where T : notnull { }",
                    "        public void TightenedNonNullClass<T>(T x) where T : class { }",
                    "        public void MatchingNullableClass<T>(T x) where T : class? { }",
                    "        public void MatchingNotNull<T>(T x) where T : notnull { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "GenNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("GenNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144GenNull.Base")
        let candidates = TypeOf(module, "N5144GenNull.Candidates")

        // Unconstrained `M<T>()` tightened to `where T : notnull` -> ConstraintMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Unconstrained"),
                    candidates,
                    MethodNamed(candidates, "TightenedNotNull")
                )
                .FailureKind
        )

        // `where T : class?` tightened to `where T : class` -> ConstraintMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "NullableClass"),
                    candidates,
                    MethodNamed(candidates, "TightenedNonNullClass")
                )
                .FailureKind
        )

        // Valid matches: `class?` -> `class?`, `class` -> `class`, `class` -> `class?`, `notnull` -> `notnull`.
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "NullableClass"),
                    candidates,
                    MethodNamed(candidates, "MatchingNullableClass")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "NonNullClass"),
                    candidates,
                    MethodNamed(candidates, "TightenedNonNullClass")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "NonNullClass"),
                    candidates,
                    MethodNamed(candidates, "MatchingNullableClass")
                )
                .Succeeded
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "AlreadyNotNull"),
                    candidates,
                    MethodNamed(candidates, "MatchingNotNull")
                )
                .Succeeded
        )
    }

    @Fact
    func Q23_AsyncMethodBuilder_MultiArityAttributedTaskLike_SelectsFirstTypeArgument() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144MultiTask {",
                    "    public struct MultiBuilder<T> {",
                    "        public static MultiBuilder<T> Create() => default;",
                    "        public TaskLike<T, string> Task => default;",
                    "        public void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine { }",
                    "        public void SetStateMachine(IAsyncStateMachine sm) { }",
                    "        public void SetResult(T value) { }",
                    "        public void SetException(Exception ex) { }",
                    "        public void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine { }",
                    "        public void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine { }",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(MultiBuilder<>))]",
                    "    public struct TaskLike<TResult, TTag> { }",
                    "}"
                }
            ),
            assemblyName: "MultiTaskQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MultiTaskQ23_5144")!!

        let taskLikeIntStr = set.GetConstructed(
            TypeOf(module, "N5144MultiTask.TaskLike`2"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, taskLikeIntStr, out var shape))
        Assert.Equal(AsyncMethodBuilderKind.Custom, shape.Kind)
        Assert.Same(TypeSymbol.Int32, shape.ResultType)
        Assert.Equal(
            "MultiTaskQ23_5144!N5144MultiTask.MultiBuilder`1<System.Int32>",
            MetadataTypeKeys.Of(shape.BuilderType)
        )
        Assert.True(shape.IsValid)
    }

    @Fact
    func Q23_ResolveDeconstructMethods_InterfaceDeclarationOrderDoesNotResurrectHiddenBaseMethod() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144IfaceOrder {",
                    "    public interface IBase {",
                    "        void Deconstruct(out int a, out int b);",
                    "        void Deconstruct(out int a, out int b, out string c);",
                    "    }",
                    "    public interface IMore : IBase {",
                    "        new void Deconstruct(ref int a, out int b);",
                    "    }",
                    "    // Lists IBase BEFORE IMore: IMore : IBase must still hide IBase.Deconstruct(out int, out int)!",
                    "    public interface ICombined : IBase, IMore { }",
                    "}"
                }
            ),
            assemblyName: "IfaceOrderQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IfaceOrderQ23_5144")!!

        let iCombined = TypeOf(module, "N5144IfaceOrder.ICombined")
        // IMore.Deconstruct(ref int, out int) hides IBase.Deconstruct(out int, out int) regardless of base-list order!
        Assert.Empty(MetadataPatternShapes.ResolveDeconstructMethods(set, iCombined, expectedArity: 2))
        // Unhidden arity-3 base Deconstruct remains visible.
        Assert.Single(MetadataPatternShapes.ResolveDeconstructMethods(set, iCombined, expectedArity: 3))
    }

    // -------------------------------------------------------------------------
    // Review Round-6 Regressions (PR #6474 threads 4895609956..4895610092)
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_AndStaticAbstractSlot_RejectVarArgsCallingConventionMismatch() {
        let pePath = WriteImage(BuildVarArgsMismatchImage(), "VarArgsQ29_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("VarArgsQ29_5144")!!

        // 1. Instance virtual `void M(int)` vs derived `void M(int, __arglist)` -> rejected!
        let instBase = TypeOf(module, "N5144VarArgs.InstBase")
        let instDerived = TypeOf(module, "N5144VarArgs.InstDerived")
        let instResult = MetadataOverrideSlots.VerifyOverride(
            set,
            instBase,
            MethodNamed(instBase, "M"),
            instDerived,
            MethodNamed(instDerived, "M")
        )
        Assert.False(instResult.Succeeded)
        Assert.Equal(MetadataOverrideVerificationFailureKind.SignatureMismatch, instResult.FailureKind)

        // 2. Static abstract `static void S(int)` vs public static `static void S(int, __arglist)` -> rejected!
        let iStatic = TypeOf(module, "N5144VarArgs.IStatic")
        let staticImpl = TypeOf(module, "N5144VarArgs.StaticVarArgsImpl")
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.SignatureMismatch,
            MetadataOverrideSlots
                .VerifyInterfaceSlotImplementation(
                    set,
                    iStatic,
                    MethodNamed(iStatic, "S"),
                    staticImpl,
                    MethodNamed(staticImpl, "S"),
                    isExplicit: false
                )
                .FailureKind
        )
        let completeness = MetadataOverrideSlots.VerifyInterfaceImplementationCompleteness(set, staticImpl, iStatic)
        Assert.False(completeness.IsComplete)
        Assert.Single(completeness.UnimplementedMembers)
    }

    @Fact
    func Q29_VerifyOverride_RejectsInvariantNullableBoundTightening() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144BoundNull {",
                    "    public interface IBox<X> { }",
                    "    public class Base {",
                    "        public virtual void UseBox<T>(T value) where T : IBox<string?> { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedNonNullArg<T>(T value) where T : IBox<string> { }",
                    "        public void MatchingNullableArg<T>(T value) where T : IBox<string?> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "BoundNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("BoundNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144BoundNull.Base")
        let candidates = TypeOf(module, "N5144BoundNull.Candidates")

        // Invariant IBox<string?> -> IBox<string> tightens inner nullability and MUST fail with ConstraintMismatch.
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "UseBox"),
                    candidates,
                    MethodNamed(candidates, "TightenedNonNullArg")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "UseBox"),
                    candidates,
                    MethodNamed(candidates, "MatchingNullableArg")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverride_DependentTypeParameterBound_DoesNotFalselyProveNotNull() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144DepNotNull {",
                    "    public class Base {",
                    "        public virtual void FromNullableClass<T, U>(T a, U b) where T : class? where U : T { }",
                    "        public virtual void FromNonNullClass<T, U>(T a, U b) where T : class where U : T { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedU<T, U>(T a, U b) where T : class? where U : notnull { }",
                    "        public void ValidU<T, U>(T a, U b) where T : class where U : notnull { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "DepNotNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DepNotNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144DepNotNull.Base")
        let candidates = TypeOf(module, "N5144DepNotNull.Candidates")

        // Base `where T : class? where U : T` does NOT prove U is non-null -> tightening U to `notnull` MUST fail!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "FromNullableClass"),
                    candidates,
                    MethodNamed(candidates, "TightenedU")
                )
                .FailureKind
        )
        // Base `where T : class where U : T` DOES prove U is non-null -> U : notnull succeeds!
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "FromNonNullClass"),
                    candidates,
                    MethodNamed(candidates, "ValidU")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverrideSignature_ChecksNestedCustomModifiersAgainstSourceSliceTypeSymbol() {
        let pePath = WriteImage(BuildCovariantArrayElementModifierImage(), "SliceModQ29_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("CovArrModQ29_5144")!!

        let baseType = TypeOf(module, "N5144CovArr.ArrBase")
        let baseMethod = MethodNamed(baseType, "GetItems")

        // Exact: `(modreq(ModA) object)[]` vs `SliceTypeSymbol.Get(TypeSymbol.Object)` -> CustomModifierMismatch!
        let exactSliceResult = MetadataOverrideSlots.VerifyOverrideSignature(
            set,
            baseType,
            baseMethod,
            SliceTypeSymbol.Get(TypeSymbol.Object),
            RefKind.None,
            ImmutableArray[MetadataParameter].Empty,
            ImmutableArray[RefKind].Empty,
            derivedGenericArity: 0,
            Accessibility.Public,
            allowCovariantReturn: true,
            checkCustomModifiers: true
        )
        Assert.Equal(MetadataOverrideVerificationFailureKind.CustomModifierMismatch, exactSliceResult.FailureKind)

        // Covariant: `(modreq(ModA) object)[]` vs `SliceTypeSymbol.Get(TypeSymbol.String)` -> CustomModifierMismatch!
        let covSliceResult = MetadataOverrideSlots.VerifyOverrideSignature(
            set,
            baseType,
            baseMethod,
            SliceTypeSymbol.Get(TypeSymbol.String),
            RefKind.None,
            ImmutableArray[MetadataParameter].Empty,
            ImmutableArray[RefKind].Empty,
            derivedGenericArity: 0,
            Accessibility.Public,
            allowCovariantReturn: true,
            checkCustomModifiers: true
        )
        Assert.Equal(MetadataOverrideVerificationFailureKind.CustomModifierMismatch, covSliceResult.FailureKind)
    }

    @Fact
    func Q23_ReadInterpolatedStringHandlerArguments_NullSingleStringReturnsEmptyWhileArrayRetainsNull() {
        let pePath = WriteImage(BuildNullHandlerArgPayloadsImage(), "NullHandlerArgQ23_5144.dll")
        using let resolver = HandleResolver([]string{pePath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("NullHandlerArgQ23_5144")!!

        let holder = TypeOf(module, "N5144NullArg.Holder")
        let singleNullParam = MethodNamed(holder, "SingleNull").Signature.Parameters[0]
        let arrayWithNullParam = MethodNamed(holder, "ArrayWithNull").Signature.Parameters[0]

        // Single-string null payload (`01 00 FF 00 00`) returns empty, matching InterpolatedStringHandlerInfo.ReadForwardedNames.
        Assert.Empty(MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, singleNullParam.Handle))

        // Array overload preserves null elements (`[nil, "a"]`).
        let arrNames = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(module, arrayWithNullParam.Handle)
        Assert.Equal([]string?{nil, "a"}, arrNames.ToArray())

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q23_AsyncMethodBuilder_SetResultAcceptsAssignableParameterAndPrefersExactOrMostSpecific() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144AssignBuilder {",
                    "    public struct ObjectSetResultBuilder {",
                    "        public static ObjectSetResultBuilder Create() => default;",
                    "        public AssignTask<string> Task => default;",
                    "        public void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine { }",
                    "        public void SetStateMachine(IAsyncStateMachine sm) { }",
                    "        public void SetResult(object value) { }",
                    "        public void SetException(Exception ex) { }",
                    "        public void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine { }",
                    "        public void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine { }",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(ObjectSetResultBuilder))]",
                    "    public struct AssignTask<T> { }",
                    "}"
                }
            ),
            assemblyName: "AssignBuilderQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("AssignBuilderQ23_5144")!!

        let assignTaskStr = set.GetConstructed(
            TypeOf(module, "N5144AssignBuilder.AssignTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, assignTaskStr, out var shape))
        Assert.True(shape.IsValid)
        Assert.NotNull(shape.SetResultMethod)
        Assert.Equal("SetResult", shape.SetResultMethod!!.Method.Name)
        Assert.Same(TypeSymbol.Object, shape.SetResultMethod!!.GetSubstitutedSignature(set).Parameters[0].Type)

        // Compare against live AsyncMethodBuilderInfo.Resolve oracle on the closed Task<string>.
        let openClr = resolver.FindTypeForComparison("AssignBuilderQ23_5144", "N5144AssignBuilder.AssignTask`1")!!
        let strClr = resolver.FindTypeForComparison("System.Private.CoreLib", "System.String")!!
        let closedClr = openClr.MakeGenericType([]Type{strClr})
        let oracle = AsyncMethodBuilderInfo.Resolve(closedClr, resolver)
        Assert.NotNull(oracle)
        Assert.True(oracle!!.IsValid)
    }

    // -------------------------------------------------------------------------
    // Review Round-7 Regressions (PR #6474 threads 4895819866..4895819960)
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_NullableDependentBound_WhereUIsTNullable_DoesNotProveNotNull() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144DepTNull {",
                    "    public class Base {",
                    "        public virtual void Work<T, U>(T a, U b) where T : class where U : T? { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedNotNull<T, U>(T a, U b) where T : class where U : notnull { }",
                    "        public void MatchingNullable<T, U>(T a, U b) where T : class where U : T? { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "DepTNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DepTNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144DepTNull.Base")
        let candidates = TypeOf(module, "N5144DepTNull.Candidates")

        // Base `where T : class where U : T?` has explicit nullable flag (2) on U's bound -> does NOT prove U non-null!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "TightenedNotNull")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "MatchingNullable")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverride_ProjectsDerivedInterfaceBoundNullabilityOntoAncestorInterface() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144ProjNull {",
                    "    public interface IBase<X> { }",
                    "    public interface IDerived<X> : IBase<X> { }",
                    "    public class Base {",
                    "        public virtual void Use<T>(T value) where T : IDerived<string?> { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedBase<T>(T value) where T : IBase<string> { }",
                    "        public void MatchingBase<T>(T value) where T : IBase<string?> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ProjNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ProjNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144ProjNull.Base")
        let candidates = TypeOf(module, "N5144ProjNull.Candidates")

        // Base `where T : IDerived<string?>` projects to `IBase<string?>`, which does NOT satisfy invariant `IBase<string>`!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "TightenedBase")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "MatchingBase")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverride_ClosedGenericStructConstraintConsumesPlaceholderFlagSlot() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144StructSlot {",
                    "    public struct S<T> { }",
                    "    public interface IBox<X> { }",
                    "    public class Base {",
                    "        public virtual void Use<T>(T value) where T : IBox<S<string?>> { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void Tightened<T>(T value) where T : IBox<S<string>> { }",
                    "        public void Matching<T>(T value) where T : IBox<S<string?>> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "StructSlotQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("StructSlotQ29_5144")!!

        let baseType = TypeOf(module, "N5144StructSlot.Base")
        let candidates = TypeOf(module, "N5144StructSlot.Candidates")

        // Closed generic struct `S<string?>` consumes a leading `0` placeholder before `string?`'s `2` flag!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "Tightened")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "Matching")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverrideSignature_RepeatedGenericVerificationDoesNotGrowReferenceImageSetConstructions() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Collections.Generic;",
                    "namespace N5144NoLeak {",
                    "    public class Base {",
                    "        public virtual void Accept<U>(List<U> items) { }",
                    "    }",
                    "    public class Derived : Base {",
                    "        public override void Accept<U>(List<U> items) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "NoLeakQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("NoLeakQ29_5144")!!

        let baseType = TypeOf(module, "N5144NoLeak.Base")
        let derivedType = TypeOf(module, "N5144NoLeak.Derived")
        let baseAccept = MethodNamed(baseType, "Accept")
        let derivedAccept = MethodNamed(derivedType, "Accept")

        // Warm up signature decoding first so lazy signature decodes are already populated.
        let _ = baseAccept.Signature
        let _ = derivedAccept.Signature

        let constructionsField = typeof(ReferenceImageSet).GetField(
            "constructions",
            BindingFlags.Instance | BindingFlags.NonPublic
        )!!
        let dict = cast[ICollection](constructionsField.GetValue(set)!!)
        let countBefore = dict.Count

        for var iter = 0; iter < 10; iter++ {
            Assert.True(
                MetadataOverrideSlots.VerifyOverride(set, baseType, baseAccept, derivedType, derivedAccept).Succeeded
            )
        }

        // Ephemeral canonical method parameters must NOT intern `List<canonical-U>` entries into ReferenceImageSet!
        Assert.Equal(countBefore, dict.Count)
    }

    @Fact
    func Q23_AsyncMethodBuilder_SetResultAcceptsDefaultBinderPrimitiveWideningOnSelfAndInterface() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144PrimWiden {",
                    "    public struct LongSetResultBuilder {",
                    "        public static LongSetResultBuilder Create() => default;",
                    "        public WidenTask<int> Task => default;",
                    "        public void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine { }",
                    "        public void SetStateMachine(IAsyncStateMachine sm) { }",
                    "        public void SetResult(long value) { }",
                    "        public void SetException(Exception ex) { }",
                    "        public void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine { }",
                    "        public void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine { }",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(LongSetResultBuilder))]",
                    "    public struct WidenTask<T> { }",
                    "    public interface IBuilderSurface {",
                    "        void SetResult(long value);",
                    "    }",
                    "    public interface IBuilderSurfaceDerived : IBuilderSurface {",
                    "        WidenIfaceTask<int> Task { get; }",
                    "        void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine;",
                    "        void SetStateMachine(IAsyncStateMachine sm);",
                    "        void SetException(Exception ex);",
                    "        void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine;",
                    "        void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine;",
                    "        static IBuilderSurfaceDerived Create() => throw null!;",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(IBuilderSurfaceDerived))]",
                    "    public struct WidenIfaceTask<T> { }",
                    "}"
                }
            ),
            assemblyName: "PrimWidenQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("PrimWidenQ23_5144")!!

        // 1. Struct builder with `SetResult(long)` for `WidenTask<int>` -> primitive widening int -> long succeeds!
        let widenTaskInt = set.GetConstructed(
            TypeOf(module, "N5144PrimWiden.WidenTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, widenTaskInt, out var shape))
        Assert.True(shape.IsValid)
        Assert.NotNull(shape.SetResultMethod)
        Assert.Same(TypeSymbol.Int64, shape.SetResultMethod!!.GetSubstitutedSignature(set).Parameters[0].Type)

        // Differential agreement with reflection AsyncMethodBuilderInfo.Resolve!
        let openClr = resolver.FindTypeForComparison("PrimWidenQ23_5144", "N5144PrimWiden.WidenTask`1")!!
        let intClr = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Int32")!!
        let oracle = AsyncMethodBuilderInfo.Resolve(openClr.MakeGenericType([]Type{intClr}), resolver)
        Assert.NotNull(oracle)
        Assert.True(oracle!!.IsValid)

        // 2. Interface-inherited `SetResult(long)` fallback for `WidenIfaceTask<int>` also accepts primitive widening!
        let widenIfaceTaskInt = set.GetConstructed(
            TypeOf(module, "N5144PrimWiden.WidenIfaceTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, widenIfaceTaskInt, out var ifaceShape))
        Assert.True(ifaceShape.IsValid)
        Assert.NotNull(ifaceShape.SetResultMethod)
        Assert.Same(TypeSymbol.Int64, ifaceShape.SetResultMethod!!.GetSubstitutedSignature(set).Parameters[0].Type)
    }

    // -------------------------------------------------------------------------
    // Review Round-8 Regressions (PR #6474 threads 4896008898..4896008985)
    // -------------------------------------------------------------------------

    @Fact
    func Q29_VerifyOverride_ContravariantGenericConstraintProjectsInContravariantDirection() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144ContraProj {",
                    "    public interface IParent<X> { }",
                    "    public interface IChild<X> : IParent<X> { }",
                    "    public interface IConsumer<in X> { }",
                    "    public class Base {",
                    "        public virtual void Consume<T>(T x) where T : IConsumer<IParent<string>> { }",
                    "        public virtual void ConsumeNullable<T>(T x) where T : IConsumer<IParent<string?>> { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void ValidChild<T>(T x) where T : IConsumer<IChild<string>> { }",
                    "        public void MismatchedChild<T>(T x) where T : IConsumer<IChild<string>> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "ContraProjQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ContraProjQ29_5144")!!

        let baseType = TypeOf(module, "N5144ContraProj.Base")
        let candidates = TypeOf(module, "N5144ContraProj.Candidates")

        // IConsumer<in X>: IConsumer<IParent<string>> implies IConsumer<IChild<string>> (since IChild<string> : IParent<string>).
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Consume"),
                    candidates,
                    MethodNamed(candidates, "ValidChild")
                )
                .Succeeded
        )

        // IConsumer<IParent<string?>> does NOT imply IConsumer<IChild<string>> (invariant X: string != string?).
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "ConsumeNullable"),
                    candidates,
                    MethodNamed(candidates, "MismatchedChild")
                )
                .FailureKind
        )
    }

    @Fact
    func Q29_VerifyOverride_DependentTypeParameterBound_PreservesNullableFlagsOfReferencedParameter() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144DepBoundNull {",
                    "    public interface IBox<X> { }",
                    "    public class Base {",
                    "        public virtual void Work<T, U>(T a, U b) where T : IBox<string?> where U : T { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void TightenedU<T, U>(T a, U b) where T : IBox<string?> where U : IBox<string> { }",
                    "        public void MatchingU<T, U>(T a, U b) where T : IBox<string?> where U : IBox<string?> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "DepBoundNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DepBoundNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144DepBoundNull.Base")
        let candidates = TypeOf(module, "N5144DepBoundNull.Candidates")

        // Base `where T : IBox<string?> where U : T` must reject tightening U to `IBox<string>`!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "TightenedU")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Work"),
                    candidates,
                    MethodNamed(candidates, "MatchingU")
                )
                .Succeeded
        )
    }

    @Fact
    func Q29_VerifyOverride_BaseClassRelationshipReadsTypeDefNullableFlags() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "namespace N5144BaseRelNull {",
                    "    public interface IBox<X> { }",
                    "    public class Parent<X> : IBox<X> { }",
                    "    public class Child : Parent<string?> { }",
                    "    public class Base {",
                    "        public virtual void Use<T>(T x) where T : Child { }",
                    "    }",
                    "    public class Candidates {",
                    "        public void Tightened<T>(T x) where T : IBox<string> { }",
                    "        public void Matching<T>(T x) where T : IBox<string?> { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "BaseRelNullQ29_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("BaseRelNullQ29_5144")!!

        let baseType = TypeOf(module, "N5144BaseRelNull.Base")
        let candidates = TypeOf(module, "N5144BaseRelNull.Candidates")

        // Child : Parent<string?> carries `[Nullable]` on Child's TypeDef; projecting Child -> Parent<string?> -> IBox<string?>
        // must reject tightening to `IBox<string>`!
        Assert.Equal(
            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "Tightened")
                )
                .FailureKind
        )
        Assert.True(
            MetadataOverrideSlots
                .VerifyOverride(
                    set,
                    baseType,
                    MethodNamed(baseType, "Use"),
                    candidates,
                    MethodNamed(candidates, "Matching")
                )
                .Succeeded
        )
    }

    @Fact
    func Q23_AsyncMethodBuilder_InheritedInterfaceBuilderResolvesAllRequiredMembers() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144InhIfaceBuilder {",
                    "    public interface IBuilderBase {",
                    "        void Start<TSM>(ref TSM sm) where TSM : IAsyncStateMachine;",
                    "        void SetStateMachine(IAsyncStateMachine sm);",
                    "        void SetException(Exception ex);",
                    "        void SetResult(int value);",
                    "        void AwaitOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : INotifyCompletion where TSM : IAsyncStateMachine;",
                    "        void AwaitUnsafeOnCompleted<TA, TSM>(ref TA a, ref TSM sm) where TA : ICriticalNotifyCompletion where TSM : IAsyncStateMachine;",
                    "        InhIfaceTask<int> Task { get; }",
                    "    }",
                    "    public interface IBuilderLeaf : IBuilderBase {",
                    "        static IBuilderLeaf Create() => throw null!;",
                    "    }",
                    "    [AsyncMethodBuilder(typeof(IBuilderLeaf))]",
                    "    public struct InhIfaceTask<T> { }",
                    "}"
                }
            ),
            assemblyName: "InhIfaceBuilderQ23_5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("InhIfaceBuilderQ23_5144")!!

        let taskInt = set.GetConstructed(
            TypeOf(module, "N5144InhIfaceBuilder.InhIfaceTask`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.True(MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, taskInt, out var shape))
        Assert.True(shape.IsValid)
        Assert.NotNull(shape.CreateMethod)
        Assert.NotNull(shape.TaskProperty)
        Assert.NotNull(shape.StartMethod)
        Assert.NotNull(shape.SetStateMachineMethod)
        Assert.NotNull(shape.SetExceptionMethod)
        Assert.NotNull(shape.SetResultMethod)
        Assert.NotNull(shape.AwaitOnCompletedMethod)
        Assert.NotNull(shape.AwaitUnsafeOnCompletedMethod)

        // Differential agreement with reflection AsyncMethodBuilderInfo.Resolve!
        let openClr = resolver.FindTypeForComparison("InhIfaceBuilderQ23_5144", "N5144InhIfaceBuilder.InhIfaceTask`1")!!
        let intClr = resolver.FindTypeForComparison("System.Private.CoreLib", "System.Int32")!!
        let oracle = AsyncMethodBuilderInfo.Resolve(openClr.MakeGenericType([]Type{intClr}), resolver)
        Assert.NotNull(oracle)
        Assert.True(oracle!!.IsValid)
    }

    // -------------------------------------------------------------------------
    // Helpers & Synthetic PE builders
    // -------------------------------------------------------------------------

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type ${fullName}")
            return module.GetTypeSymbol(handle)
        }

        private func MethodNamed(type MetadataTypeSymbol, name string) MetadataMethodSymbol -> type.Methods.Single(
            (m MetadataMethodSymbol) -> m.Name == name
        )

        private func IndexOfMethod(methods ImmutableArray[MetadataMethodSymbol], name string) int32 {
            for var i = 0; i < methods.Length; i++ {
                if methods[i].Name == name {
                    return i
                }
            }
            return -1
        }

        private func FindMatchingHandleSlotIndex(
            methods ImmutableArray[MetadataMethodSymbol],
            runtimeMethod MethodInfo
        ) int32 {
            let rtParams = runtimeMethod.GetParameters()
            for var i = 0; i < methods.Length; i++ {
                if methods[i].Name == runtimeMethod.Name && methods[i].Signature.Parameters.Length == rtParams.Length {
                    return i
                }
            }
            return -1
        }

        private func WriteImage(image []uint8, fileName string) string {
            let directory = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            let path = Path.Combine(directory, fileName)
            File.WriteAllBytes(path, image)
            return path
        }

        /// Builds a synthetic PE containing:
        /// 1. `IRenamed.Ping()` + `RenamedImpl` with `MethodImpl(CustomBody -> IRenamed.Ping)`
        /// 2. `PrivBase` (`private virtual Secret()`) + `PrivDerived` (reuse-slot `Secret()`)
        /// 3. `DelRoot.A()` (abstract) <- `DelMid.B()` (abstract newslot + `MethodImpl(B -> A)`) <- `DelLeaf.B()` (override)
        /// 4. `CollideBase<T>` (`virtual M(T)` at lower row, `virtual M(int)` at higher row) + `CollideDerived : CollideBase<int>` (reuse-slot `M(int)`)
        private func BuildSyntheticMethodImplImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("SyntheticQ11Slots5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("SyntheticQ11Slots5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )

            // Signature blobs.
            let voidNoArgSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let intParamSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Int32()
            )
            let var0ParamSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().GenericTypeParameter(0)
            )

            var nextMethodRow = 1

            // <Module>
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )

            // 1. IRenamed { virtual abstract void Ping(); }
            let iRenamed = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("IRenamed"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let iPing = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Ping"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            // RenamedImpl : IRenamed { public virtual void Ping() {} private virtual final void CustomBody() {} MethodImpl(CustomBody -> IRenamed.Ping) }
            let renamedImpl = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("RenamedImpl"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(renamedImpl, iRenamed)
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Ping"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let customBody = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.Final |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("CustomBody"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(renamedImpl, customBody, iPing)

            // 2. PrivBase { private virtual newslot void Secret() } + PrivDerived : PrivBase { private virtual void Secret() }
            let privBase = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("PrivBase"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Secret"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("PrivDerived"),
                privBase,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Secret"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            // 3. DelRoot (abstract A) <- DelMid (abstract newslot B + MethodImpl B->A) <- DelLeaf (override B)
            let delRoot = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("DelRoot"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let delRootA = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("A"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let delMid = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("DelMid"),
                delRoot,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let delMidB = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("B"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(delMid, delMidB, delRootA)

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("DelLeaf"),
                delMid,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("B"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            // 4. CollideBase<T> { virtual M(T); virtual M(int); } + CollideDerived : CollideBase<int> { override M(int); }
            let collideBase = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("CollideBase`1"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddGenericParameter(
                collideBase,
                GenericParameterAttributes.None,
                metadata.GetOrAddString("T"),
                0
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                var0ParamSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                intParamSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let baseIntBlob = BlobBuilder()
            let specEncoder = BlobEncoder(baseIntBlob).TypeSpecificationSignature()
            let instEncoder = specEncoder.GenericInstantiation(collideBase, 1, isValueType: false)
            instEncoder.AddArgument().Int32()
            let collideBaseIntSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(baseIntBlob))

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Syn"),
                metadata.GetOrAddString("CollideDerived"),
                collideBaseIntSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                intParamSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMalformedAsyncBuilderAttributeImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MalformedAsyncBuilder5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MalformedAsyncBuilder5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let typeRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Type")
            )
            let attrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("AsyncMethodBuilderAttribute")
            )
            let attrCtorSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(typeRef, isValueType: false)
            )
            let attrCtor = metadata.AddMemberReference(attrRef, metadata.GetOrAddString(".ctor"), attrCtorSig)

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let brokenTask = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Bad"),
                metadata.GetOrAddString("BrokenTask"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Bad prolog (0x0002 instead of 0x0001).
            metadata.AddCustomAttribute(brokenTask, attrCtor, metadata.GetOrAddBlob([]uint8{0x02, 0x00, 0x01, 0x41}))

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func EncodeInstanceMethodSig(
            metadata MetadataBuilder,
            parameterCount int32,
            encodeReturn(ReturnTypeEncoder) -> void,
            encodeParams(ParametersEncoder) -> void
        ) BlobHandle {
            let blob = BlobBuilder()
            let encoder = BlobEncoder(blob).MethodSignature(isInstanceMethod: true)
            encoder.Parameters(parameterCount, encodeReturn, encodeParams)
            return metadata.GetOrAddBlob(blob)
        }

        private func BuildNestedModifierOverrideImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("NestedModQ29_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("NestedModQ29_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )

            var nextMethodRow = 1
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let modA = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Mod"),
                metadata.GetOrAddString("ModA"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let modB = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Mod"),
                metadata.GetOrAddString("ModB"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )

            // Signatures:
            // 1) void TakePtr(modreq(ModA) int32*) vs void TakePtr(int32*)
            let takePtrBaseSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let pt = p.AddParameter().Type().Pointer()
                    pt.CustomModifiers().AddModifier(modA, isOptional: false)
                    pt.Int32()
                }
            )
            let takePtrDerivedSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Pointer().Int32()
            )
            // 2) modreq(ModA) int32* RetPtr() vs int32* RetPtr()
            let retPtrBaseSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> {
                    let pt = r.Type().Pointer()
                    pt.CustomModifiers().AddModifier(modA, isOptional: false)
                    pt.Int32()
                },
                (p ParametersEncoder) -> { }
            )
            let retPtrDerivedSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Type().Pointer().Int32(),
                (p ParametersEncoder) -> { }
            )
            // 3) object modreq(ModA) CovMod() vs string modreq(ModB) CovMod()
            let covModBaseSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> {
                    r.CustomModifiers().AddModifier(modA, isOptional: false)
                    r.Type().Object()
                },
                (p ParametersEncoder) -> { }
            )
            let covModDerivedSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> {
                    r.CustomModifiers().AddModifier(modB, isOptional: false)
                    r.Type().String()
                },
                (p ParametersEncoder) -> { }
            )

            let modBase = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Mod"),
                metadata.GetOrAddString("ModBase"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("TakePtr"),
                takePtrBaseSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("RetPtr"),
                retPtrBaseSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("CovMod"),
                covModBaseSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Mod"),
                metadata.GetOrAddString("ModDerived"),
                modBase,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("TakePtr"),
                takePtrDerivedSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("RetPtr"),
                retPtrDerivedSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("CovMod"),
                covModDerivedSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMalformedAttributeBlobsImage(includeHugeArrayCount bool = true) []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MalformedBlobsQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MalformedBlobsQ23_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let typeRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Type")
            )
            let asyncBuilderAttrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("AsyncMethodBuilderAttribute")
            )
            let handlerArgAttrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("InterpolatedStringHandlerArgumentAttribute")
            )
            let asyncBuilderCtor = metadata.AddMemberReference(
                asyncBuilderAttrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Type(typeRef, isValueType: false)
                )
            )
            let handlerSingleCtor = metadata.AddMemberReference(
                handlerArgAttrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().String()
                )
            )
            let handlerArrayCtor = metadata.AddMemberReference(
                handlerArgAttrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().String()
                )
            )
            let oneObjParamSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Object()
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let truncTask = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Blobs"),
                metadata.GetOrAddString("TruncatedBuilderTask"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Prolog 0x0001 + SerString "A" (0x01, 0x41), missing mandatory 2-byte named-arg count trailer.
            metadata.AddCustomAttribute(
                truncTask,
                asyncBuilderCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x01, 0x41})
            )

            let trailingTask = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Blobs"),
                metadata.GetOrAddString("TrailingGarbageBuilderTask"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Prolog 0x0001 + SerString "A" + namedCount 0x0000 + trailing garbage byte 0xFF.
            metadata.AddCustomAttribute(
                trailingTask,
                asyncBuilderCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x01, 0x41, 0x00, 0x00, 0xFF})
            )

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Blobs"),
                metadata.GetOrAddString("HandlerArgHolder"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            var nextParamRow = 1
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("SingleTruncated"),
                oneObjParamSig,
                -1,
                MetadataTokens.ParameterHandle(nextParamRow)
            )
            let p1 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
            nextParamRow++
            metadata.AddCustomAttribute(p1, handlerSingleCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x01, 0x61}))

            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("SingleTrailing"),
                oneObjParamSig,
                -1,
                MetadataTokens.ParameterHandle(nextParamRow)
            )
            let p2 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
            nextParamRow++
            metadata.AddCustomAttribute(
                p2,
                handlerSingleCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x01, 0x61, 0x00, 0x00, 0xAA})
            )

            if includeHugeArrayCount {
                let _ = metadata.AddMethodDefinition(
                    MethodAttributes.Public | MethodAttributes.HideBySig,
                    MethodImplAttributes.IL,
                    metadata.GetOrAddString("HugeArrayCount"),
                    oneObjParamSig,
                    -1,
                    MetadataTokens.ParameterHandle(nextParamRow)
                )
                let p3 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
                nextParamRow++
                // Prolog 0x0001 + Int32 count = 0x7FFFFFFF (2,147,483,647) with no elements -> must fail before CreateBuilder!
                metadata.AddCustomAttribute(
                    p3,
                    handlerArrayCtor,
                    metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0xFF, 0xFF, 0xFF, 0x7F, 0x00, 0x00})
                )
            }

            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("ArrayTruncated"),
                oneObjParamSig,
                -1,
                MetadataTokens.ParameterHandle(nextParamRow)
            )
            let p4 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
            // Prolog 0x0001 + count=1 + SerString "a", missing mandatory 2-byte named-arg count trailer.
            metadata.AddCustomAttribute(
                p4,
                handlerArrayCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x61})
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildAssemblyQualifiedBuilderImage(serializedBuilderName string) []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("ScopedBuilderQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("ScopedBuilderQ23_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let typeRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Type")
            )
            let attrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("AsyncMethodBuilderAttribute")
            )
            let attrCtor = metadata.AddMemberReference(
                attrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Type(typeRef, isValueType: false)
                )
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let scopedTask = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144Scope"),
                metadata.GetOrAddString("ScopedTask"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let attrBlob = BlobBuilder()
            attrBlob.WriteUInt16(1)
            attrBlob.WriteSerializedString(serializedBuilderName)
            attrBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(scopedTask, attrCtor, metadata.GetOrAddBlob(attrBlob))

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildDefaultInterfaceHierarchyImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("DimOrderQ11_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("DimOrderQ11_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let voidNoArgSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )

            var nextMethodRow = 1
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )

            // IRoot { virtual void M() {} } (concrete DIM)
            let iRoot = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("IRoot"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let iRootM = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            // IMid : IRoot { MethodImpl(MidM -> IRoot.M), concrete }
            let iMid = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("IMid"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iMid, iRoot)
            let iMidM = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("MidM"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(iMid, iMidM, iRootM)

            // ILeaf : IMid { MethodImpl(LeafM -> IRoot.M), concrete }
            let iLeaf = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("ILeaf"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iLeaf, iMid)
            let iLeafM = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("LeafM"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(iLeaf, iLeafM, iRootM)

            // IReAbsLeaf : IMid { MethodImpl(ReAbsM [abstract] -> IRoot.M) }
            let iReAbsLeaf = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("IReAbsLeaf"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iReAbsLeaf, iMid)
            let iReAbsM = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("ReAbsM"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(iReAbsLeaf, iReAbsM, iRootM)

            // ILeft : IRoot + IRight : IRoot + IDiamond : ILeft, IRight
            let iLeft = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("ILeft"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iLeft, iRoot)
            let iLeftM = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("LeftM"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(iLeft, iLeftM, iRootM)

            let iRight = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("IRight"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iRight, iRoot)
            let iRightM = metadata.AddMethodDefinition(
                MethodAttributes.Private |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("RightM"),
                voidNoArgSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++
            metadata.AddMethodImplementation(iRight, iRightM, iRootM)

            let iDiamond = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("IDiamond"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(iDiamond, iLeft)
            metadata.AddInterfaceImplementation(iDiamond, iRight)

            // Concrete/abstract implementing classes with no declared M methods:
            let leafImpl = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("LeafImpl"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(leafImpl, iLeaf)

            let reAbsImpl = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("ReAbsImpl"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(reAbsImpl, iReAbsLeaf)

            let diamondImpl = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144DimOrder"),
                metadata.GetOrAddString("DiamondImpl"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(diamondImpl, iDiamond)

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMissingStaticAbstractImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MissingStaticQ29_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MissingStaticQ29_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let staticVoidSigBlob = BlobBuilder()
            BlobEncoder(staticVoidSigBlob).MethodSignature(isInstanceMethod: false).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let staticVoidSig = metadata.GetOrAddBlob(staticVoidSigBlob)

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let iStaticOnly = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144MissStatic"),
                metadata.GetOrAddString("IStaticOnly"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Static |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Make"),
                staticVoidSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let incompleteStatic = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144MissStatic"),
                metadata.GetOrAddString("IncompleteStatic"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            metadata.AddInterfaceImplementation(incompleteStatic, iStaticOnly)

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMissingHandlerAttributeAssemblyImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MissingHandlerAttrQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MissingHandlerAttrQ23_5144"),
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
            let absentAsm = metadata.AddAssemblyReference(
                metadata.GetOrAddString("AbsentHandlerAttrAsm5144"),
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
            let absentAttrRef = metadata.AddTypeReference(
                absentAsm,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("InterpolatedStringHandlerAttribute")
            )
            let attrCtorSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let attrCtor = metadata.AddMemberReference(absentAttrRef, metadata.GetOrAddString(".ctor"), attrCtorSig)

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let fakeHandler = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144MissAttr"),
                metadata.GetOrAddString("FakeHandler"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddCustomAttribute(fakeHandler, attrCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00}))

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMissingVirtualSignatureConcreteImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MissingVirtSigQ29_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MissingVirtSigQ29_5144"),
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
            let absentAsm = metadata.AddAssemblyReference(
                metadata.GetOrAddString("AbsentVirtSigAsm5144"),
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
            let absentParamRef = metadata.AddTypeReference(
                absentAsm,
                metadata.GetOrAddString("Absent"),
                metadata.GetOrAddString("Payload")
            )
            let workSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(absentParamRef, isValueType: false)
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let absBase = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144MissVirt"),
                metadata.GetOrAddString("AbstractBase"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Work"),
                workSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144MissVirt"),
                metadata.GetOrAddString("ConcreteDerived"),
                absBase,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Work"),
                workSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildCovariantArrayElementModifierImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("CovArrModQ29_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("CovArrModQ29_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let modA = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144CovArr"),
                metadata.GetOrAddString("ModA"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Base return: `(modreq(ModA) object)[]`
            let baseSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> {
                    let elem = r.Type().SZArray()
                    elem.CustomModifiers().AddModifier(modA, isOptional: false)
                    elem.Object()
                },
                (p ParametersEncoder) -> { }
            )
            // Derived return: `string[]` (unmodified element!)
            let derivedSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Type().SZArray().String(),
                (p ParametersEncoder) -> { }
            )

            let arrBase = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144CovArr"),
                metadata.GetOrAddString("ArrBase"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("GetItems"),
                baseSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144CovArr"),
                metadata.GetOrAddString("ArrDerived"),
                arrBase,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("GetItems"),
                derivedSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildMissingUnrelatedAttrBeforeHandlerImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MissingPreAttrQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MissingPreAttrQ23_5144"),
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
            let absentAsm = metadata.AddAssemblyReference(
                metadata.GetOrAddString("AbsentUnrelatedAttrAsm5144"),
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
            let unrelatedAttrRef = metadata.AddTypeReference(
                absentAsm,
                metadata.GetOrAddString("Absent"),
                metadata.GetOrAddString("UnrelatedAttribute")
            )
            let validHandlerAttrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("InterpolatedStringHandlerAttribute")
            )
            let emptyCtorSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let unrelatedCtor = metadata.AddMemberReference(
                unrelatedAttrRef,
                metadata.GetOrAddString(".ctor"),
                emptyCtorSig
            )
            let validHandlerCtor = metadata.AddMemberReference(
                validHandlerAttrRef,
                metadata.GetOrAddString(".ctor"),
                emptyCtorSig
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let guarded = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144PreAttr"),
                metadata.GetOrAddString("GuardedHandler"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Place the missing-assembly unrelated attribute FIRST, then the valid [InterpolatedStringHandler] attribute.
            metadata.AddCustomAttribute(guarded, unrelatedCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00}))
            metadata.AddCustomAttribute(
                guarded,
                validHandlerCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildTruncatedTypeSpecAttributeParentImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("TruncTypeSpecAttrQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("TruncTypeSpecAttrQ23_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let emptyCtorSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            // Truncated GenericInst TypeSpec blob: 0x15 (GENERICINST) with missing kind/handle/args!
            let truncatedSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x15}))
            let badCtor = metadata.AddMemberReference(truncatedSpec, metadata.GetOrAddString(".ctor"), emptyCtorSig)

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let broken = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144TruncSpec"),
                metadata.GetOrAddString("BrokenAttrType"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddCustomAttribute(broken, badCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00}))

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildGenericAttrMissingArgBeforeHandlerImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("GenAttrMissArgQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("GenAttrMissArgQ23_5144"),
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
            let omittedDep = metadata.AddAssemblyReference(
                metadata.GetOrAddString("OmittedGenAttrDep5144"),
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
            let attributeRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Attribute")
            )
            let missingArgRef = metadata.AddTypeReference(
                omittedDep,
                metadata.GetOrAddString("OmittedDep"),
                metadata.GetOrAddString("Arg")
            )
            let validHandlerAttrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("InterpolatedStringHandlerAttribute")
            )
            let emptyCtorSig = EncodeInstanceMethodSig(
                metadata,
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // Define `GenericAttr<T> : System.Attribute` locally so its generic definition resolves cleanly.
            let genAttrDef = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144GenAttr"),
                metadata.GetOrAddString("GenericAttr`1"),
                attributeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddGenericParameter(
                genAttrDef,
                GenericParameterAttributes.None,
                metadata.GetOrAddString("T"),
                0
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                emptyCtorSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeSpec: `GenericAttr<OmittedDep.Arg>`
            let specBlob = BlobBuilder()
            let inst = BlobEncoder(specBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(genAttrDef, 1, isValueType: false)
            inst.AddArgument().Type(missingArgRef, isValueType: false)
            let genAttrMissingArgSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(specBlob))
            let genAttrCtor = metadata.AddMemberReference(
                genAttrMissingArgSpec,
                metadata.GetOrAddString(".ctor"),
                emptyCtorSig
            )
            let validHandlerCtor = metadata.AddMemberReference(
                validHandlerAttrRef,
                metadata.GetOrAddString(".ctor"),
                emptyCtorSig
            )

            let guarded = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144GenAttr"),
                metadata.GetOrAddString("GuardedHandler"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            // Place `[GenericAttr<OmittedDep.Arg>]` BEFORE valid `[InterpolatedStringHandler]`.
            metadata.AddCustomAttribute(guarded, genAttrCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00}))
            metadata.AddCustomAttribute(
                guarded,
                validHandlerCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildVarArgsMismatchImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("VarArgsQ29_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("VarArgsQ29_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )

            // Instance default `void (int32)` vs instance VarArgs `void (int32, __arglist)`
            let instDefaultSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Int32()
            )
            let instVarArgsBlob = BlobBuilder()
            BlobEncoder(instVarArgsBlob)
                .MethodSignature(convention: SignatureCallingConvention.VarArgs, isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )
            let instVarArgsSig = metadata.GetOrAddBlob(instVarArgsBlob)

            // Static default `void (int32)` vs static VarArgs `void (int32, __arglist)`
            let staticDefaultBlob = BlobBuilder()
            BlobEncoder(staticDefaultBlob)
                .MethodSignature(convention: SignatureCallingConvention.Default, isInstanceMethod: false)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )
            let staticDefaultSig = metadata.GetOrAddBlob(staticDefaultBlob)

            let staticVarArgsBlob = BlobBuilder()
            BlobEncoder(staticVarArgsBlob)
                .MethodSignature(convention: SignatureCallingConvention.VarArgs, isInstanceMethod: false)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )
            let staticVarArgsSig = metadata.GetOrAddBlob(staticVarArgsBlob)

            var nextMethodRow = 1
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let instBase = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144VarArgs"),
                metadata.GetOrAddString("InstBase"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                instDefaultSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144VarArgs"),
                metadata.GetOrAddString("InstDerived"),
                instBase,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                instVarArgsSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let iStatic = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("N5144VarArgs"),
                metadata.GetOrAddString("IStatic"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Static |
                    MethodAttributes.Virtual |
                    MethodAttributes.Abstract |
                    MethodAttributes.NewSlot |
                    MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("S"),
                staticDefaultSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            nextMethodRow++

            let staticImpl = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144VarArgs"),
                metadata.GetOrAddString("StaticVarArgsImpl"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            )
            metadata.AddInterfaceImplementation(staticImpl, iStatic)
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("S"),
                staticVarArgsSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let image = BlobBuilder()
            ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            ).Serialize(image)
            return image.ToArray()
        }

        private func BuildNullHandlerArgPayloadsImage() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("NullHandlerArgQ23_5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("NullHandlerArgQ23_5144"),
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
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let handlerArgAttrRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("InterpolatedStringHandlerArgumentAttribute")
            )
            let singleCtor = metadata.AddMemberReference(
                handlerArgAttrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().String()
                )
            )
            let arrayCtor = metadata.AddMemberReference(
                handlerArgAttrRef,
                metadata.GetOrAddString(".ctor"),
                EncodeInstanceMethodSig(
                    metadata,
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().String()
                )
            )
            let oneObjParamSig = EncodeInstanceMethodSig(
                metadata,
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Object()
            )

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddTypeDefinition(
                TypeAttributes.Public,
                metadata.GetOrAddString("N5144NullArg"),
                metadata.GetOrAddString("Holder"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("SingleNull"),
                oneObjParamSig,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let p1 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
            // Prolog 0x0001 + null SerString (0xFF) + namedCount 0x0000.
            metadata.AddCustomAttribute(p1, singleCtor, metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0xFF, 0x00, 0x00}))

            let _ = metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("ArrayWithNull"),
                oneObjParamSig,
                -1,
                MetadataTokens.ParameterHandle(2)
            )
            let p2 = metadata.AddParameter(ParameterAttributes.None, metadata.GetOrAddString("h"), 1)
            // Prolog 0x0001 + count=2 + null (0xFF) + "a" (0x01, 0x61) + namedCount 0x0000.
            metadata.AddCustomAttribute(
                p2,
                arrayCtor,
                metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0xFF, 0x01, 0x61, 0x00, 0x00})
            )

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
