// <copyright file="Issue6290InterfaceRelistInheritedHidingEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import Xunit

/// Issue #6290: re-listing an inherited interface on a derived class rebinds
/// slots to inherited hiding members below the interface's origin.
/// @remarks ADR-0154: on pre-fix origin/main (91f0144fb), these tests fail with
/// base-class dispatch (`10` instead of `11`) instead of calling the hiding
/// intermediate member.
class Issue6290InterfaceRelistInheritedHidingEmitTests {
    @Fact
    func ExactRepro_RelistRebindsToInheritedHidingMethod_UnrelistedKeepsBase() {
        let source = `package Repro6290
import System

interface I {
    func Read() int32;
}

open class Base : I {
    func Read() int32 -> 10
}

open class Mid : Base {
    func Read() int32 -> 11
}

open class Unrelisted : Mid {
}

open class Derived : Mid, I {
}

let b I = Base()
let m I = Mid()
let u I = Unrelisted()
let d I = Derived()
Console.WriteLine("${b.Read()},${m.Read()},${u.Read()},${d.Read()}")`
        let output = CompileVerifyAndRun(source, "Repro6290")
        Assert.Equal("10,10,10,11", output.Trim())

        // Verify Mid.Read stays non-virtual and full/reference metadata match.
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "Repro6290Lib.ref.dll")
        let libAssembly = fixture.Compile(`package Repro6290Lib
public interface I {
    func Read() int32;
}
public open class Base : I {
    public func Read() int32 -> 10
}
public open class Mid : Base {
    public func Read() int32 -> 11
}
public open class Derived : Mid, I {
}`, "Repro6290Lib", executable: false, "/refout:" + reference)
        IlVerifier.Verify(libAssembly)
        Assert.Equal(ReadBridgeMetadata(libAssembly), ReadBridgeMetadata(reference))
        let loaded = EmittedFixture.Load(libAssembly)
        let mid = loaded.GetType("Repro6290Lib.Mid") ?? throw InvalidOperationException("Missing Mid.")
        let midRead = mid.GetMethod("Read", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
        Assert.NotNull(midRead)
        Assert.False(midRead!!.IsVirtual)
        let derived = loaded.GetType("Repro6290Lib.Derived") ?? throw InvalidOperationException("Missing Derived.")
        let iface = Assert.Single(derived.GetInterfaces())
        let target = Assert.Single(derived.GetInterfaceMap(iface).TargetMethods)
        Assert.Equal(derived, target.DeclaringType)
        Assert.Equal(
            MethodAttributes.Private |
                MethodAttributes.HideBySig |
                MethodAttributes.Virtual |
                MethodAttributes.Final |
                MethodAttributes.NewSlot,
            target.Attributes
        )
    }

    @Fact
    func OpenHidingMethodOnMid_DispatchesVirtuallyToGrandDerivedOverride() {
        let source = `package OpenHide6290
import System

interface I {
    func Read() int32;
}

open class Base : I {
    func Read() int32 -> 10
}

open class Mid : Base {
    open func Read() int32 -> 11
}

open class Derived : Mid, I {
}

open class GrandDerived : Derived {
    override func Read() int32 -> 12
}

open class DerivedWithOverride : Mid, I {
    open override func Read() int32 -> 13
}

class GrandDerivedOverOverride : DerivedWithOverride {
    override func Read() int32 -> 14
}

let b I = Base()
let m I = Mid()
let d I = Derived()
let g I = GrandDerived()
let dwo I = DerivedWithOverride()
let gwo I = GrandDerivedOverOverride()
Console.WriteLine("${b.Read()},${m.Read()},${d.Read()},${g.Read()},${dwo.Read()},${gwo.Read()}")`
        let output = CompileVerifyAndRun(source, "OpenHide6290")
        Assert.Equal("10,10,11,12,13,14", output.Trim())
    }

    @Fact
    func RelistedDerivedInterfaceAndDefaultMethod_RebindBaseInterfaceSlot() {
        let source = `package SubIface6290
import System

interface I {
    func Read() int32;
}

interface ISub : I {
    func Sub() int32;
}

open class Base : I {
    func Read() int32 -> 10
}

open class Mid : Base {
    func Read() int32 -> 11
}

class Derived : Mid, ISub {
    func Sub() int32 -> 20
}

interface IDim {
    func Value() int32 { return 1 }
}

open class DimBase : IDim {
}

open class DimMid : DimBase {
    func Value() int32 -> 11
}

class DimDerived : DimMid, IDim {
}

let d = Derived()
let di I = d
let ds ISub = d
let m I = Mid()
let db IDim = DimBase()
let dm IDim = DimMid()
let dd IDim = DimDerived()
Console.WriteLine("${di.Read()},${ds.Read()},${ds.Sub()},${m.Read()},${db.Value()},${dm.Value()},${dd.Value()}")`
        let output = CompileVerifyAndRun(source, "SubIface6290")
        Assert.Equal("11,11,20,10,1,1,11", output.Trim())
    }

    @Fact
    func PropertiesIndexersAndEvents_HiddenOnMid_ReboundOnDerived() {
        let source = `package Members6290
import System

interface IAll {
    prop Value int32 { get; set; }
    prop Label int32 { get; }
    prop this[idx int32] int32 { get; set; }
    event Ping Action?
}

open class Base : IAll {
    var baseVal int32 = 10
    var baseIdx int32 = 100
    prop Value int32 {
        get -> baseVal
        set -> baseVal = value
    }
    prop Label int32 -> 1
    prop this[idx int32] int32 {
        get -> baseIdx + idx
        set -> baseIdx = value
    }
    event Ping Action?
    func FireBase() {
        Ping?.Invoke()
    }
}

open class Mid : Base {
    var midVal int32 = 20
    var midIdx int32 = 200
    prop Value int32 {
        get -> midVal
        set -> midVal = value
    }
    open prop Label int32 -> 2
    prop this[idx int32] int32 {
        get -> midIdx + idx
        set -> midIdx = value
    }
    event Ping Action?
    func FireMid() {
        Ping?.Invoke()
    }
}

open class Unrelisted : Mid {
}

open class Derived : Mid, IAll {
}

class GrandDerived : Derived {
    override prop Label int32 -> 3
}

let uObj = Unrelisted()
let u IAll = uObj
let dObj = Derived()
let d IAll = dObj
let g IAll = GrandDerived()

var uHits = 0
var dHits = 0
u.Ping += () -> { uHits += 1 }
uObj.FireBase()
uObj.FireMid()

d.Ping += () -> { dHits += 10 }
dObj.FireBase()
dObj.FireMid()

let uBefore = u.Value
u.Value = 15
let uIdxBefore = u[3]
u[3] = 150
let dBefore = d.Value
d.Value = 25
let dIdxBefore = d[3]
d[3] = 250

Console.WriteLine("${uBefore},${u.Value},${u.Label},${uIdxBefore},${u[3]},${uHits}|${dBefore},${d.Value},${d.Label},${dIdxBefore},${d[3]},${dHits}|${g.Label}")`
        let output = CompileVerifyAndRun(source, "Members6290")
        Assert.Equal("10,15,1,103,153,1|20,25,2,203,253,10|3", output.Trim())
    }

    @Fact
    func GenericInterfacesGenericMethodsRefAndAsync_RebindAndVerify() {
        let source = `package Generics6290
import System
import System.Threading.Tasks

interface IBox[T] {
    func Get() T;
    prop Item T { get; }
}

open class BaseBox[T] : IBox[T] {
    let baseItem T
    init(baseItem T) { this.baseItem = baseItem }
    func Get() T -> baseItem
    prop Item T -> baseItem
}

open class MidBox[T] : BaseBox[T] {
    let midItem T
    init(baseItem T, midItem T) : base(baseItem) { this.midItem = midItem }
    func Get() T -> midItem
    prop Item T -> midItem
}

class ClosedDerived : MidBox[int32], IBox[int32] {
    init(a int32, b int32) : base(a, b) { }
}

open class OpenDerived[T] : MidBox[T], IBox[T] {
    init(a T, b T) : base(a, b) { }
}

interface IMapper {
    func Pick[U](a U, b U) U;
    func Mutate(ref x int32, in delta int32, out result int32);
    func ReadAsync() Task[int32];
}

open class BaseMap : IMapper {
    func Pick[U](a U, b U) U -> a
    func Mutate(ref x int32, in delta int32, out result int32) {
        x = x + delta
        result = x
    }
    async func ReadAsync() Task[int32] {
        await Task.Yield()
        return 10
    }
}

open class MidMap : BaseMap {
    func Pick[U](a U, b U) U -> b
    func Mutate(ref x int32, in delta int32, out result int32) {
        x = x + delta * 10
        result = x + 1
    }
    async func ReadAsync() Task[int32] {
        await Task.Yield()
        return 11
    }
}

class DerivedMap : MidMap, IMapper {
}

let closed IBox[int32] = ClosedDerived(1, 2)
let opened IBox[string] = OpenDerived[string]("base", "mid")
let mapper IMapper = DerivedMap()
let picked = mapper.Pick[string]("first", "second")
var x = 5
let delta = 2
var res = 0
mapper.Mutate(ref x, in delta, out res)
let asyncVal = mapper.ReadAsync().GetAwaiter().GetResult()
Console.WriteLine("${closed.Get()},${closed.Item},${opened.Get()},${opened.Item},${picked},${x},${res},${asyncVal}")`
        let output = CompileVerifyAndRun(source, "Generics6290")
        Assert.Equal("2,2,mid,mid,second,25,26,11", output.Trim())
    }

    @Fact
    func CrossAssemblyImportedBaseAndInterface_RebindsInheritedHidingMembers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System;
namespace Ext6290 {
    public interface IExt {
        int Read();
        T Pick<T>(T a, T b);
        int Value { get; set; }
        int this[int idx] { get; }
        event Action? Ping;
    }

    public interface IExtSub : IExt {
        int Sub();
    }

    public class ExtBase : IExt {
        private int _v = 10;
        public int Read() => 10;
        public T Pick<T>(T a, T b) => a;
        public int Value { get => _v; set => _v = value; }
        public int this[int idx] => 100 + idx;
        public event Action? Ping;
        public void FireBase() => Ping?.Invoke();
    }

    public class ExtMid : ExtBase {
        private int _mv = 20;
        public new int Read() => 11;
        public new T Pick<T>(T a, T b) => b;
        public new int Value { get => _mv; set => _mv = value; }
        public new int this[int idx] => 200 + idx;
        public new event Action? Ping;
        public void FireMid() => Ping?.Invoke();
    }

    public class ExtMidOpen : ExtBase {
        public new virtual int Read() => 41;
    }
}`, "Ext6290")
        let source = `package CrossAsm6290
import System
import Ext6290

class UnrelistedImported : ExtMid {
}

class DerivedFromImportedMid : ExtMid, IExt {
}

class DerivedSubFromImportedMid : ExtMid, IExtSub {
    func Sub() int32 -> 99
}

open class DerivedOpenFromImportedMid : ExtMidOpen, IExt {
}

class GrandDerivedFromImported : DerivedOpenFromImportedMid {
    override func Read() int32 -> 42
}

open class GSharpMidOverImportedBase : ExtBase {
    func Read() int32 -> 51
}

class DerivedOverGSharpMid : GSharpMidOverImportedBase, IExt {
}

let u IExt = UnrelistedImported()
let dObj = DerivedFromImportedMid()
let d IExt = dObj
let ds IExtSub = DerivedSubFromImportedMid()
let dOpen IExt = DerivedOpenFromImportedMid()
let gOpen IExt = GrandDerivedFromImported()
let gm IExt = DerivedOverGSharpMid()

var hits = 0
d.Ping += () -> { hits += 1 }
dObj.FireBase()
dObj.FireMid()

let vBefore = d.Value
d.Value = 27
Console.WriteLine("${u.Read()},${d.Read()},${d.Pick[string]("a", "b")},${vBefore},${d.Value},${d[4]},${hits},${ds.Read()},${ds.Sub()},${dOpen.Read()},${gOpen.Read()},${gm.Read()}")`
        let output = CompileVerifyAndRun(source, "CrossAsm6290", additionalReferences: []string{extDll})
        Assert.Equal("10,11,b,20,27,204,1,11,99,41,42,51", output.Trim())
    }

    @Fact
    func PrecedenceAndAccessibilityGuards_ExplicitWins_NonPublicSkipped_BaseExplicitPreserved() {
        let source = `package Guards6290
import System

interface I {
    func Read() int32;
}

open class Base : I {
    func Read() int32 -> 10
}

open class Mid : Base {
    func Read() int32 -> 11
}

class DerivedExplicit : Mid, I {
    private func (I) Read() int32 -> 12
}

open class MidPrivate : Base {
    private func Read() int32 -> 99
}

class DerivedOverPrivate : MidPrivate, I {
}

open class MidInternal : Base {
    internal func Read() int32 -> 88
}

class DerivedOverInternal : MidInternal, I {
}

open class BaseExplicit : I {
    private func (I) Read() int32 -> 10
}

open class MidOverExplicit : BaseExplicit {
    func Read() int32 -> 11
}

class DerivedOverExplicit : MidOverExplicit, I {
}

open class BaseExplicitAndPublic : I {
    private func (I) Read() int32 -> 10
    func Read() int32 -> 20
}

class DerivedOverBaseExplicitAndPublic : BaseExplicitAndPublic, I {
}

let e I = DerivedExplicit()
let p I = DerivedOverPrivate()
let n I = DerivedOverInternal()
let oe I = DerivedOverExplicit()
let bep I = DerivedOverBaseExplicitAndPublic()
Console.WriteLine("${e.Read()},${p.Read()},${n.Read()},${oe.Read()},${bep.Read()}")`
        let output = CompileVerifyAndRun(source, "Guards6290")
        Assert.Equal("12,10,10,11,10", output.Trim())
    }

    @Fact
    func SameShortNameSymbolicGenericClrInterfaces_BothRebindAndVerify() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtSymbolic6290 {
    public interface IValue<T> {
        int Tag(T item);
    }
}`, "ExtSymbolic6290")
        let source = `package SymbolicCollision6290
import System
import ExtSymbolic6290

class A {
    class Item { }
}

class B {
    class Item { }
}

open class Base : IValue[A.Item], IValue[B.Item] {
    func Tag(item A.Item) int32 -> 10
    func Tag(item B.Item) int32 -> 20
}

open class Mid : Base {
    func Tag(item A.Item) int32 -> 11
    func Tag(item B.Item) int32 -> 21
}

class Derived : Mid, IValue[A.Item], IValue[B.Item] {
}

let midA IValue[A.Item] = Mid()
let midB IValue[B.Item] = Mid()
let der = Derived()
let derA IValue[A.Item] = der
let derB IValue[B.Item] = der
Console.WriteLine("${midA.Tag(A.Item())},${midB.Tag(B.Item())},${derA.Tag(A.Item())},${derB.Tag(B.Item())}")`
        let output = CompileVerifyAndRun(source, "SymbolicCollision6290", additionalReferences: []string{extDll})
        Assert.Equal("10,20,11,21", output.Trim())
    }

    @Fact
    func SourceEventHidingImportedMidEvent_DoesNotConflictWithImportedBridge() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System;
namespace ExtEvent6290 {
    public interface IExtEvent {
        event Action? Ping;
    }

    public class ExtEventBase : IExtEvent {
        public event Action? Ping;
        public void FireBase() => Ping?.Invoke();
    }

    public class ExtEventMid : ExtEventBase {
        public new event Action? Ping;
        public void FireMid() => Ping?.Invoke();
    }
}`, "ExtEvent6290")
        let source = `package SourceEventOverride6290
import System
import ExtEvent6290

class DerivedFieldEvent : ExtEventMid, IExtEvent {
    event Ping Action?
    func FireDerived() {
        Ping?.Invoke()
    }
}

class DerivedExplicitEvent : ExtEventMid, IExtEvent {
    var slot Action? = nil
    private event (IExtEvent) Ping Action? {
        add { slot = cast[Action?](Delegate.Combine(slot, value)) }
        remove { slot = cast[Action?](Delegate.Remove(slot, value)) }
    }
    func FireExplicit() {
        slot?.Invoke()
    }
}

open class GSharpMidEvent : ExtEventMid {
    event Ping Action?
    func FireGsMid() {
        Ping?.Invoke()
    }
}

class DerivedOverGsMidEvent : GSharpMidEvent, IExtEvent {
}

let dfObj = DerivedFieldEvent()
let df IExtEvent = dfObj
var dfHits = 0
df.Ping += () -> { dfHits += 1 }
dfObj.FireBase()
dfObj.FireMid()
dfObj.FireDerived()

let deObj = DerivedExplicitEvent()
let de IExtEvent = deObj
var deHits = 0
de.Ping += () -> { deHits += 10 }
deObj.FireBase()
deObj.FireMid()
deObj.FireExplicit()

let gmObj = DerivedOverGsMidEvent()
let gm IExtEvent = gmObj
var gmHits = 0
gm.Ping += () -> { gmHits += 100 }
gmObj.FireBase()
gmObj.FireMid()
gmObj.FireGsMid()

Console.WriteLine("${dfHits},${deHits},${gmHits}")`
        let output = CompileVerifyAndRun(source, "SourceEventOverride6290", additionalReferences: []string{extDll})
        Assert.Equal("1,10,100", output.Trim())
    }

    @Fact
    func CrossAssemblyConstrainedGenericMethod_EmitsConstraintsInFullAndReferenceAssemblies() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System;
namespace ExtConstrained6290 {
    public interface IConstrained {
        T Pick<T>(T a, T b) where T : IDisposable, IComparable<T>;
    }

    public class ExtBase : IConstrained {
        public T Pick<T>(T a, T b) where T : IDisposable, IComparable<T> => a;
    }

    public class ExtMid : ExtBase {
        public new T Pick<T>(T a, T b) where T : IDisposable, IComparable<T> => b;
    }
}`, "ExtConstrained6290")
        let exeSource = `package ConstrainedExe6290
import System
import ExtConstrained6290

class Token : IDisposable, IComparable[Token] {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
    func Dispose() { }
    func CompareTo(other Token?) int32 -> if other == nil { 1 } else { id.CompareTo(other.Id) }
}

class DerivedConstrained : ExtMid, IConstrained {
}

let m IConstrained = ExtMid()
let d IConstrained = DerivedConstrained()
let first = Token(1)
let second = Token(2)
Console.WriteLine("${m.Pick[Token](first, second).Id},${d.Pick[Token](first, second).Id}")`
        let output = CompileVerifyAndRun(exeSource, "ConstrainedExe6290", additionalReferences: []string{extDll})
        Assert.Equal("1,2", output.Trim())

        // Verify both full and reference assemblies emit the bridge generic constraints.
        let reference = Path.Combine(fixture.Directory, "ConstrainedLib6290.ref.dll")
        let libAssembly = fixture.Compile(`package ConstrainedLib6290
import ExtConstrained6290

public class DerivedConstrained : ExtMid, IConstrained {
}`, "ConstrainedLib6290", executable: false, "/r:" + extDll, "/refout:" + reference)
        IlVerifier.Verify(libAssembly, additionalReferences: []string{extDll})
        let fullConstraints = ReadBridgeGenericConstraints(libAssembly)
        let refConstraints = ReadBridgeGenericConstraints(reference)
        Assert.NotEmpty(fullConstraints)
        Assert.Equal(fullConstraints, refConstraints)
        Assert.Equal(2, Assert.Single(fullConstraints).ConstraintCount)
    }

    @Fact
    func CrossAssemblyNearestImportedOrigin_PreservesIntermediateExplicitMapping() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtNearest6290 {
    public interface I {
        int Read();
    }

    public interface ISub : I {
        int Sub();
    }

    public class A : I {
        public int Read() => 10;
    }

    public class B : A, I {
        int I.Read() => 20;
        public new int Read() => 21;
    }

    public class BSub : A, ISub {
        int I.Read() => 30;
        public new int Read() => 31;
        public int Sub() => 32;
    }

    public class MidAfterB : B {
        public new int Read() => 22;
    }
}`, "ExtNearest6290")
        let source = `package NearestOrigin6290
import System
import ExtNearest6290

class C : B, I {
}

class CSub : BSub, I {
}

class CAfterB : MidAfterB, I {
}

let c I = C()
let cs I = CSub()
let ca I = CAfterB()
Console.WriteLine("${c.Read()},${cs.Read()},${ca.Read()}")`
        let output = CompileVerifyAndRun(source, "NearestOrigin6290", additionalReferences: []string{extDll})
        Assert.Equal("20,30,22", output.Trim())
    }

    @Fact
    func CrossAssemblyIncompatibleGenericConstraintOnHidingMember_ReportsDiagnostic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtConstraintMismatch6290 {
    public interface IUnconstrained {
        T Pick<T>(T a, T b);
    }

    public class ExtBase : IUnconstrained {
        public T Pick<T>(T a, T b) => a;
    }

    public class ExtMid : ExtBase {
        public new T Pick<T>(T a, T b) where T : class => b;
    }
}`, "ExtConstraintMismatch6290")
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_constraint_err_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ConstraintErr.gs")
            let dllPath = Path.Combine(tempDir, "ConstraintErr.dll")
            File.WriteAllText(srcPath, `package ConstraintErr6290
import ExtConstraintMismatch6290

class Derived : ExtMid, IUnconstrained {
}`)
            let (exitCode, output) = RunCompilerRaw(
                []string{
                    "/out:" + dllPath,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/reference:" + extDll,
                    srcPath
                }
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", output, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func CrossAssemblyInParameterMethodAndIndexer_MatchesSlotModifierAndVerifies() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtInParam6290 {
    public interface IIn {
        int Read(in int x);
        int this[in int k] { get; }
    }

    public class ExtBase : IIn {
        public int Read(in int x) => 10 + x;
        public int this[in int k] => 100 + k;
    }

    public class ExtMid : ExtBase {
        public new int Read(in int x) => 20 + x;
        public new int this[in int k] => 200 + k;
    }
}`, "ExtInParam6290")
        let source = `package InParam6290
import System
import ExtInParam6290

class DerivedImported : ExtMid, IIn {
}

open class GSharpMid : ExtBase {
    func Read(in x int32) int32 -> 30 + x
    prop this[in k int32] int32 -> 300 + k
}

class DerivedSource : GSharpMid, IIn {
}

let x = 5
let k = 4
let b IIn = ExtBase()
let m IIn = ExtMid()
let di IIn = DerivedImported()
let ds IIn = DerivedSource()
Console.WriteLine("${b.Read(in x)},${b[in k]},${m.Read(in x)},${m[in k]},${di.Read(in x)},${di[in k]},${ds.Read(in x)},${ds[in k]}")`
        let output = CompileVerifyAndRun(source, "InParam6290", additionalReferences: []string{extDll})
        Assert.Equal("15,104,15,104,25,204,35,304", output.Trim())
    }

    @Fact
    func CrossAssemblyRefAndRefReadOnlyReturns_UnwrapByRefAndVerify() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtRefReturn6290 {
    public interface IRef {
        ref int GetRef();
        ref readonly int GetRefReadOnly();
        ref int Value { get; }
        ref readonly int ReadOnlyValue { get; }
        ref int this[int idx] { get; }
        ref readonly int this[string key] { get; }
    }

    public class ExtBase : IRef {
        private int _m = 10;
        private int _p = 11;
        private int _i = 12;
        public ref int GetRef() => ref _m;
        public ref readonly int GetRefReadOnly() => ref _m;
        public ref int Value => ref _p;
        public ref readonly int ReadOnlyValue => ref _p;
        public ref int this[int idx] => ref _i;
        public ref readonly int this[string key] => ref _i;
    }

    public class ExtMid : ExtBase {
        private int _mm = 20;
        private int _mp = 21;
        private int _mi = 22;
        public new ref int GetRef() => ref _mm;
        public new ref readonly int GetRefReadOnly() => ref _mm;
        public new ref int Value => ref _mp;
        public new ref readonly int ReadOnlyValue => ref _mp;
        public new ref int this[int idx] => ref _mi;
        public new ref readonly int this[string key] => ref _mi;
    }

    public static class RefProbe {
        public static void Bump(IRef r) {
            r.GetRef() += 5;
            r.Value += 5;
            r[0] += 5;
        }
    }
}`, "ExtRefReturn6290")
        let source = `package RefReturn6290
import System
import ExtRefReturn6290

class Unrelisted : ExtMid {
}

class Derived : ExtMid, IRef {
}

let u IRef = Unrelisted()
let d IRef = Derived()
RefProbe.Bump(d)
Console.WriteLine("${u.GetRef()},${u.GetRefReadOnly()},${u.Value},${u.ReadOnlyValue},${u[0]},${u["k"]}|${d.GetRef()},${d.GetRefReadOnly()},${d.Value},${d.ReadOnlyValue},${d[0]},${d["k"]}")`
        let output = CompileVerifyAndRun(source, "RefReturn6290", additionalReferences: []string{extDll})
        Assert.Equal("10,10,11,11,12,12|25,25,26,26,27,27", output.Trim())
    }

    @Fact
    func SourceSelfReferentialGenericConstraint_RenamedTypeParamRebindsWithoutGs0580() {
        let source = `package SelfRefBound6290
import System

interface IBound[Self] {
    func Tag() int32;
}

class Item : IBound[Item] {
    let tag int32
    init(tag int32) { this.tag = tag }
    func Tag() int32 -> tag
}

interface I {
    func Pick[T IBound[T]](a T, b T) T;
}

open class Base : I {
    func Pick[T IBound[T]](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U IBound[U]](a U, b U) U -> b
}

class Derived : Mid, I {
}

let first = Item(1)
let second = Item(2)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[Item](first, second).Tag()},${d.Pick[Item](first, second).Tag()}")`
        let output = CompileVerifyAndRun(source, "SelfRefBound6290")
        Assert.Equal("1,2", output.Trim())
    }

    @Fact
    func SourceGenericInterfaceProjectedMethodConstraint_RebindsWithoutGs0580() {
        let source = `package ProjectedIfaceBound6290
import System

open class Animal {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

interface I[T] {
    func Pick[U T](a U, b U) U;
}

open class Base : I[Animal] {
    func Pick[U Animal](a U, b U) U -> a
}

open class Mid : Base {
    func Pick[U Animal](a U, b U) U -> b
}

class Derived : Mid, I[Animal] {
}

let first = Animal(1)
let second = Animal(2)
let m I[Animal] = Mid()
let d I[Animal] = Derived()
Console.WriteLine("${m.Pick[Animal](first, second).Id},${d.Pick[Animal](first, second).Id}")`
        let output = CompileVerifyAndRun(source, "ProjectedIfaceBound6290")
        Assert.Equal("1,2", output.Trim())
    }

    @Fact
    func SourceClassAncestryAndImplementedInterfaceConstraints_ImplyWeakerTargetBounds() {
        let source = `package ClassAncestryBound6290
import System

interface IFoo {
    prop Code int32 { get; }
}

open class Animal {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

class Dog : Animal, IFoo {
    init(id int32) : base(id) { }
    prop Code int32 -> Id * 10
}

interface I {
    func PickClass[T Dog](a T, b T) T;
    func PickIface[T Dog](a T, b T) T;
}

open class Base : I {
    func PickClass[T Dog](a T, b T) T -> a
    func PickIface[T Dog](a T, b T) T -> a
}

open class Mid : Base {
    func PickClass[T Animal](a T, b T) T -> b
    func PickIface[T IFoo](a T, b T) T -> b
}

class Derived : Mid, I {
}

let first = Dog(1)
let second = Dog(2)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.PickClass[Dog](first, second).Id},${m.PickIface[Dog](first, second).Code}|${d.PickClass[Dog](first, second).Id},${d.PickIface[Dog](first, second).Code}")`
        let output = CompileVerifyAndRun(source, "ClassAncestryBound6290")
        Assert.Equal("1,10|2,20", output.Trim())
    }

    @Fact
    func FixedArrayLengthMismatchInGenericConstraint_ReportsGs0580() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_arrlen_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ArrayLenConstraint.gs")
            let dllPath = Path.Combine(tempDir, "ArrayLenConstraint.dll")
            File.WriteAllText(srcPath, `package ArrayLenConstraint6290

interface IBound[A] {
    func Read() int32;
}

interface I {
    func Pick[T IBound[[2]int32]](x T) int32;
}

open class Base : I {
    func Pick[T IBound[[2]int32]](x T) int32 -> 10
}

open class Mid : Base {
    func Pick[U IBound[[3]int32]](x U) int32 -> 11
}

class Derived : Mid, I {
}`)
            let (exitCode, output) = RunCompilerRaw(
                []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", output, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func CrossAssemblyAllowsRefStructGenericMethod_PreservesFlagAndDispatchesSpan() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System;
namespace ExtAllowRef6290 {
    public interface IAllowRef {
        int Measure<T>(T value) where T : allows ref struct;
    }

    public class ExtBase : IAllowRef {
        public int Measure<T>(T value) where T : allows ref struct => 10;
    }

    public class ExtMid : ExtBase {
        public new int Measure<T>(T value) where T : allows ref struct => 20;
    }

    public class ExtMidNoAllows : ExtBase {
        public new int Measure<T>(T value) => 30;
    }

    public static class SpanCaller {
        public static int InvokeSpan(IAllowRef target) {
            Span<int> span = stackalloc int[3];
            return target.Measure(span);
        }
    }
}`, "ExtAllowRef6290")
        let exeSource = `package AllowRefExe6290
import System
import ExtAllowRef6290

class Unrelisted : ExtMid {
}

class Derived : ExtMid, IAllowRef {
}

Console.WriteLine("${SpanCaller.InvokeSpan(Unrelisted())},${SpanCaller.InvokeSpan(Derived())}")`
        let output = CompileVerifyAndRun(exeSource, "AllowRefExe6290", additionalReferences: []string{extDll})
        Assert.Equal("10,20", output.Trim())

        let reference = Path.Combine(fixture.Directory, "AllowRefLib6290.ref.dll")
        let libAssembly = fixture.Compile(`package AllowRefLib6290
import ExtAllowRef6290

public class Derived : ExtMid, IAllowRef {
}`, "AllowRefLib6290", executable: false, "/r:" + extDll, "/refout:" + reference)
        IlVerifier.Verify(libAssembly, additionalReferences: []string{extDll})
        let fullAttrs = ReadBridgeGenericAttributes(libAssembly)
        let refAttrs = ReadBridgeGenericAttributes(reference)
        Assert.NotEmpty(fullAttrs)
        Assert.Equal(fullAttrs, refAttrs)
        Assert.True((Assert.Single(fullAttrs) & GenericParameterAttributes.AllowByRefLike) != 0)

        // Hiding target dropping `allows ref struct` must be rejected with GS0580.
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_noallows_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "BadAllowRef.gs")
            let dllPath = Path.Combine(tempDir, "BadAllowRef.dll")
            File.WriteAllText(srcPath, `package BadAllowRef6290
import ExtAllowRef6290

class BadDerived : ExtMidNoAllows, IAllowRef {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{
                    "/out:" + dllPath,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/reference:" + extDll,
                    srcPath
                }
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func VariantGenericConstraintImplication_CovarianceAndContravarianceRebindWithoutGs0580() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System.Collections.Generic;
namespace ExtVariant6290 {
    public interface IVariant {
        T PickCov<T>(T a, T b) where T : IEnumerable<string>;
        T PickContra<T>(T a, T b) where T : IComparer<object>;
    }

    public class ExtBase : IVariant {
        public T PickCov<T>(T a, T b) where T : IEnumerable<string> => a;
        public T PickContra<T>(T a, T b) where T : IComparer<object> => a;
    }

    public class ExtMid : ExtBase {
        public new T PickCov<T>(T a, T b) where T : IEnumerable<object> => b;
        public new T PickContra<T>(T a, T b) where T : IComparer<string> => b;
    }
}`, "ExtVariant6290")
        let source = `package VariantBound6290
import System
import System.Collections.Generic
import ExtVariant6290

class ObjComparer : IComparer[object] {
    let tag int32
    init(tag int32) { this.tag = tag }
    prop Tag int32 -> tag
    func Compare(x object?, y object?) int32 -> 0
}

class DerivedExt : ExtMid, IVariant {
}

interface ISrcVariant {
    func PickCov[T IEnumerable[string]](a T, b T) T;
    func PickContra[T IComparer[object]](a T, b T) T;
}

open class SrcBase : ISrcVariant {
    func PickCov[T IEnumerable[string]](a T, b T) T -> a
    func PickContra[T IComparer[object]](a T, b T) T -> a
}

open class SrcMid : SrcBase {
    func PickCov[U IEnumerable[object]](a U, b U) U -> b
    func PickContra[U IComparer[string]](a U, b U) U -> b
}

class SrcDerived : SrcMid, ISrcVariant {
}

let listA = List[string]{"a"}
let listB = List[string]{"b"}
let cmpA = ObjComparer(1)
let cmpB = ObjComparer(2)
let extMid IVariant = ExtMid()
let extDer IVariant = DerivedExt()
let srcMid ISrcVariant = SrcMid()
let srcDer ISrcVariant = SrcDerived()
Console.WriteLine("${extMid.PickCov[List[string]](listA, listB)[0]},${extDer.PickCov[List[string]](listA, listB)[0]},${extMid.PickContra[ObjComparer](cmpA, cmpB).Tag},${extDer.PickContra[ObjComparer](cmpA, cmpB).Tag}|${srcMid.PickCov[List[string]](listA, listB)[0]},${srcDer.PickCov[List[string]](listA, listB)[0]},${srcMid.PickContra[ObjComparer](cmpA, cmpB).Tag},${srcDer.PickContra[ObjComparer](cmpA, cmpB).Tag}")`
        let output = CompileVerifyAndRun(source, "VariantBound6290", additionalReferences: []string{extDll})
        Assert.Equal("a,b,1,2|a,b,1,2", output.Trim())
    }

    @Fact
    func DependentTypeParamReferenceConstraint_RejectsClassBoundAcceptsConcreteClass() {
        // [A class, B A] admits A = object, B = int32, so forwarding to [A class, B class] must fail GS0580.
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_depclass_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "DepClassReject.gs")
            let dllPath = Path.Combine(tempDir, "DepClassReject.dll")
            File.WriteAllText(srcPath, `package DepClassReject6290

interface I {
    func Pick[A class, B A](a A, b B) B;
}

open class Base : I {
    func Pick[A class, B A](a A, b B) B -> b
}

open class Mid : Base {
    func Pick[A class, B class](a A, b B) B -> b
}

class Derived : Mid, I {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        // [T Animal, U T] proves U is a non-universal reference class, so forwarding to [T Animal, U class] succeeds.
        let okSource = `package DepClassAccept6290
import System

open class Animal {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

class Dog : Animal {
    init(id int32) : base(id) { }
}

interface I {
    func Pick[T Animal, U T](a U, b U) U;
}

open class Base : I {
    func Pick[T Animal, U T](a U, b U) U -> a
}

open class Mid : Base {
    func Pick[T Animal, U class](a U, b U) U -> b
}

class Derived : Mid, I {
}

let d1 = Dog(1)
let d2 = Dog(2)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[Animal, Dog](d1, d2).Id},${d.Pick[Animal, Dog](d1, d2).Id}")`
        let output = CompileVerifyAndRun(okSource, "DepClassAccept6290")
        Assert.Equal("1,2", output.Trim())
    }

    @Fact
    func NullabilityConstraintImplication_RejectsTightenedNullabilityAcrossSourceAndImported() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
namespace ExtNullConstraint6290 {
    public class Animal { }

    public interface INullableClass {
        T Pick<T>(T a, T b) where T : class?;
    }

    public class ExtBaseClass : INullableClass {
        public T Pick<T>(T a, T b) where T : class? => a;
    }

    public class ExtMidClass : ExtBaseClass {
        public new T Pick<T>(T a, T b) where T : class => b;
    }

    public interface IUnconstrained {
        T Pick<T>(T a, T b);
    }

    public class ExtBaseNotNull : IUnconstrained {
        public T Pick<T>(T a, T b) => a;
    }

    public class ExtMidNotNull : ExtBaseNotNull {
        public new T Pick<T>(T a, T b) where T : notnull => b;
    }

    public interface INullableBound {
        T Pick<T>(T a, T b) where T : Animal?;
    }

    public class ExtBaseBound : INullableBound {
        public T Pick<T>(T a, T b) where T : Animal? => a;
    }

    public class ExtMidBound : ExtBaseBound {
        public new T Pick<T>(T a, T b) where T : Animal => b;
    }
}`, "ExtNullConstraint6290")

        let cases = [](string, string, bool){("SrcClassNullable", `package SrcNull1
interface I { func Pick[T class?](a T, b T) T; }
open class Base : I { func Pick[T class?](a T, b T) T -> a }
open class Mid : Base { func Pick[T class](a T, b T) T -> b }
class Derived : Mid, I { }`, false), ("SrcNotNull", `package SrcNull2
interface I { func Pick[T](a T, b T) T; }
open class Base : I { func Pick[T](a T, b T) T -> a }
open class Mid : Base { func Pick[T notnull](a T, b T) T -> b }
class Derived : Mid, I { }`, false), ("SrcBoundNullable", `package SrcNull3
open class Animal { }
interface I { func Pick[T Animal?](a T, b T) T; }
open class Base : I { func Pick[T Animal?](a T, b T) T -> a }
open class Mid : Base { func Pick[T Animal](a T, b T) T -> b }
class Derived : Mid, I { }`, false), ("ExtClassNullable", `package ExtNull1
import ExtNullConstraint6290
class Derived : ExtMidClass, INullableClass { }`, true), ("ExtNotNull", `package ExtNull2
import ExtNullConstraint6290
class Derived : ExtMidNotNull, IUnconstrained { }`, true), ("ExtBoundNullable", `package ExtNull3
import ExtNullConstraint6290
class Derived : ExtMidBound, INullableBound { }`, true)}
        for (name, src, needsExt) in cases {
            let tempDir = Directory.CreateTempSubdirectory("gs_6290_${name}_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "$name.gs")
                let dllPath = Path.Combine(tempDir, "$name.dll")
                File.WriteAllText(srcPath, src)
                let args = System
                    .Collections
                    .Generic
                    .List[string]{"/out:" + dllPath, "/target:library", "/targetframework:net10.0"}
                if needsExt {
                    args.Add("/reference:" + extDll)
                }
                args.Add(srcPath)
                let (exitCode, diagOutput) = RunCompilerRaw(args.ToArray())
                Assert.True(exitCode != 0, "$name should fail with GS0580")
                Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }

    @Fact
    func ImportedGetSetProperty_SkipsSourceInitOnlyIntermediateAndPreservesBase() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtInitMismatch6290 {
    public interface IMutable {
        int Value { get; set; }
    }
}`, "ExtInitMismatch6290")
        let source = `package InitMismatch6290
import System
import ExtInitMismatch6290

open class SourceBase : IMutable {
    var backing int32 = 10
    private prop (IMutable) Value int32 {
        get -> backing
        set -> backing = value
    }
}

open class SourceInitMid : SourceBase {
    prop Value int32 { get; init; }
    init() { Value = 20 }
}

class Derived : SourceInitMid, IMutable {
}

let d IMutable = Derived()
let before = d.Value
d.Value = 15
Console.WriteLine("${before},${d.Value}")`
        let output = CompileVerifyAndRun(source, "InitMismatch6290", additionalReferences: []string{extDll})
        Assert.Equal("10,15", output.Trim())
    }

    @Fact
    func SameShortNameSymbolicGenericClrEvents_BothRebindAndVerify() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`using System;
namespace ExtSymbolicEvent6290 {
    public interface IEvent<T> {
        event Action? Ping;
    }
}`, "ExtSymbolicEvent6290")
        let source = `package SymbolicEventCollision6290
import System
import ExtSymbolicEvent6290

class A {
    class Item { }
}

class B {
    class Item { }
}

open class Base : IEvent[A.Item], IEvent[B.Item] {
    event Ping Action?
    func FireBase() {
        Ping?.Invoke()
    }
}

open class Mid : Base {
    event Ping Action?
    func FireMid() {
        Ping?.Invoke()
    }
}

class Derived : Mid, IEvent[A.Item], IEvent[B.Item] {
}

let der = Derived()
let evA IEvent[A.Item] = der
let evB IEvent[B.Item] = der
var baseHits = 0
var midHits = 0
evA.Ping += () -> { midHits += 1 }
evB.Ping += () -> { midHits += 10 }
der.FireBase()
baseHits = midHits
midHits = 0
der.FireMid()
Console.WriteLine("${baseHits},${midHits}")`
        let output = CompileVerifyAndRun(source, "SymbolicEventCollision6290", additionalReferences: []string{extDll})
        Assert.Equal("0,11", output.Trim())
    }

    @Fact
    func FixedArrayCovariantGenericConstraint_RebindsWithoutGs0580() {
        let source = `package FixedArrayCov6290
import System

interface IOut[out T] {
    func Read() T;
}

class PairBox : IOut[[2]int32] {
    let value [2]int32
    init(a int32, b int32) { this.value = [2]int32{a, b} }
    func Read() [2]int32 -> value
}

interface I {
    func Pick[T IOut[[2]int32]](a T, b T) T;
}

open class Base : I {
    func Pick[T IOut[[2]int32]](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U IOut[object]](a U, b U) U -> b
}

class Derived : Mid, I {
}

let first = PairBox(1, 2)
let second = PairBox(3, 4)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[PairBox](first, second).Read()[0]},${d.Pick[PairBox](first, second).Read()[0]}")`
        let output = CompileVerifyAndRun(source, "FixedArrayCov6290")
        Assert.Equal("1,3", output.Trim())
    }

    @Fact
    func ClassBoundedTypeParamCovariantConstraint_RebindsWithoutGs0580() {
        let source = `package ClassParamCov6290
import System
import System.Collections.Generic

open class Animal {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

interface I {
    func Pick[T Animal, U IEnumerable[T]](a U, b U) U;
}

open class Base : I {
    func Pick[T Animal, U IEnumerable[T]](a U, b U) U -> a
}

open class Mid : Base {
    func Pick[T Animal, U IEnumerable[object]](a U, b U) U -> b
}

class Derived : Mid, I {
}

let aList = List[Animal]{Animal(1)}
let bList = List[Animal]{Animal(2)}
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[Animal, List[Animal]](aList, bList)[0].Id},${d.Pick[Animal, List[Animal]](aList, bList)[0].Id}")`
        let output = CompileVerifyAndRun(source, "ClassParamCov6290")
        Assert.Equal("1,2", output.Trim())
    }

    @Fact
    func NestedNullabilityInGenericConstraint_RejectsInvariantTighteningAcceptsCovariantWidening() {
        let rejectedCases = [](string, string){("NestedInvariantNull", `package NestedInvNull6290
interface IBound[A] { func Read() A; }
interface I { func Pick[T IBound[string?]](x T) T; }
open class Base : I { func Pick[T IBound[string?]](x T) T -> x }
open class Mid : Base { func Pick[U IBound[string]](x U) U -> x }
class Derived : Mid, I { }`), ("NestedCovTighten", `package NestedCovTighten6290
interface IOut[out A] { func Read() A; }
interface I { func Pick[T IOut[string?]](x T) T; }
open class Base : I { func Pick[T IOut[string?]](x T) T -> x }
open class Mid : Base { func Pick[U IOut[string]](x U) U -> x }
class Derived : Mid, I { }`)}
        for (name, src) in rejectedCases {
            let tempDir = Directory.CreateTempSubdirectory("gs_6290_${name}_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "$name.gs")
                let dllPath = Path.Combine(tempDir, "$name.dll")
                File.WriteAllText(srcPath, src)
                let (exitCode, diagOutput) = RunCompilerRaw(
                    []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
                )
                Assert.True(exitCode != 0, "$name should fail with GS0580")
                Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        let okSource = `package NestedCovWiden6290
import System

interface IOut[out A] {
    func Read() A;
}

class TextBox : IOut[string] {
    let text string
    init(text string) { this.text = text }
    func Read() string -> text
}

interface I {
    func Pick[T IOut[string]](a T, b T) T;
}

open class Base : I {
    func Pick[T IOut[string]](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U IOut[string?]](a U, b U) U -> b
}

class Derived : Mid, I {
}

let a = TextBox("a")
let b = TextBox("b")
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[TextBox](a, b).Read()},${d.Pick[TextBox](a, b).Read()}")`
        let output = CompileVerifyAndRun(okSource, "NestedCovWiden6290")
        Assert.Equal("a,b", output.Trim())
    }

    @Fact
    func ImportedRefParameterMethod_SkipsSourceOutHidingMethodAndPreservesBase() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`namespace ExtRefOut6290 {
    public interface IRefParam {
        int Change(ref int x);
    }

    public class ExtBase : IRefParam {
        public int Change(ref int x) {
            x += 10;
            return x;
        }
    }
}`, "ExtRefOut6290")
        let source = `package RefOutMismatch6290
import System
import ExtRefOut6290

open class SourceOutMid : ExtBase {
    func Change(out x int32) int32 {
        x = 99
        return 99
    }
}

class Derived : SourceOutMid, IRefParam {
}

let d IRefParam = Derived()
var value = 5
let ret = d.Change(ref value)
Console.WriteLine("${value},${ret}")`
        let output = CompileVerifyAndRun(source, "RefOutMismatch6290", additionalReferences: []string{extDll})
        Assert.Equal("15,15", output.Trim())
    }

    @Fact
    func SourceClassBoundToObjectConstraint_RebindsWithoutGs0580() {
        let source = `package ObjectAncestry6290
import System

class Dog {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

interface I {
    func Pick[T Dog](a T, b T) T;
}

open class Base : I {
    func Pick[T Dog](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U object](a U, b U) U -> b
}

class Derived : Mid, I {
}

let a = Dog(1)
let b = Dog(2)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.Pick[Dog](a, b).Id},${d.Pick[Dog](a, b).Id}")`
        let output = CompileVerifyAndRun(source, "ObjectAncestry6290")
        Assert.Equal("1,2", output.Trim())
    }

    @Fact
    func TransitiveProjectedDependentConstraint_RebindsWithoutGs0580() {
        let source = `package TransitiveProjected6290
import System

open class Animal {
    let id int32
    init(id int32) { this.id = id }
    prop Id int32 -> id
}

class Dog : Animal {
    init(id int32) : base(id) { }
}

interface I[X] {
    func Pick[T X, U T](a U, b U) U;
}

open class Base : I[Animal] {
    func Pick[T Animal, U](a U, b U) U -> a
}

open class Mid : Base {
    func Pick[T Animal, U Animal](a U, b U) U -> b
}

class Derived : Mid, I[Animal] {
}

interface IConstrained[X Animal] {
    func PickClass[T X, U T](a U, b U) U;
}

open class BaseConstrained : IConstrained[Dog] {
    func PickClass[T Dog, U T](a U, b U) U -> a
}

open class MidConstrained : BaseConstrained {
    func PickClass[T Dog, U class](a U, b U) U -> b
}

class DerivedConstrained : MidConstrained, IConstrained[Dog] {
}

let a = Dog(1)
let b = Dog(2)
let m I[Animal] = Mid()
let d I[Animal] = Derived()
let mc IConstrained[Dog] = MidConstrained()
let dc IConstrained[Dog] = DerivedConstrained()
Console.WriteLine("${m.Pick[Animal, Dog](a, b).Id},${d.Pick[Animal, Dog](a, b).Id}|${mc.PickClass[Dog, Dog](a, b).Id},${dc.PickClass[Dog, Dog](a, b).Id}")`
        let output = CompileVerifyAndRun(source, "TransitiveProjected6290")
        Assert.Equal("1,2|1,2", output.Trim())
    }

    @Fact
    func ConstructedInterfaceProjectedNestedNullability_RejectsInvariantBoxNullableMismatch() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_projboxnull_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ProjBoxNull.gs")
            let dllPath = Path.Combine(tempDir, "ProjBoxNull.dll")
            File.WriteAllText(srcPath, `package ProjBoxNull6290

open class Animal { }

interface IBox[A] {
    func Read() A;
}

interface I[X] {
    func Pick[T X, U IBox[T]](u U) U;
}

open class Base : I[Animal] {
    func Pick[T Animal, U IBox[T]](u U) U -> u
}

open class Mid : Base {
    func Pick[T Animal, U IBox[T?]](u U) U -> u
}

class Derived : Mid, I[Animal] {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func CrossAssemblyAnnotatedArrayElementNullability_RejectsNullableArrayToNonNullArray() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
namespace ExtArrNull6290 {
    public interface IBound<T> {
        T Read();
    }

    public interface IArrNull {
        T Pick<T>(T a, T b) where T : IBound<string?[]>;
    }

    public class ExtBase : IArrNull {
        public T Pick<T>(T a, T b) where T : IBound<string?[]> => a;
    }

    public class ExtMid : ExtBase {
        public new T Pick<T>(T a, T b) where T : IBound<string[]> => b;
    }
}`, "ExtArrNull6290")
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_arrnull_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ArrNull.gs")
            let dllPath = Path.Combine(tempDir, "ArrNull.dll")
            File.WriteAllText(srcPath, `package ArrNull6290
import ExtArrNull6290

class Derived : ExtMid, IArrNull {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{
                    "/out:" + dllPath,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/reference:" + extDll,
                    srcPath
                }
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func SourceClassImplementingNullableImportedInterface_RejectsNonNullTargetBound() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
namespace ExtBoxIface6290 {
    public interface IValue<T> {
        T Read();
    }
}`, "ExtBoxIface6290")
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_boxnull_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "BoxNull.gs")
            let dllPath = Path.Combine(tempDir, "BoxNull.dll")
            File.WriteAllText(srcPath, `package BoxNull6290
import ExtBoxIface6290

class Box : IValue[string?] {
    func Read() string? -> nil
}

interface I {
    func Pick[T Box](a T, b T) T;
}

open class Base : I {
    func Pick[T Box](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U IValue[string]](a U, b U) U -> b
}

class Derived : Mid, I {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{
                    "/out:" + dllPath,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/reference:" + extDll,
                    srcPath
                }
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func CrossAssemblyCovariantArrayConstraint_RebindsWithoutGs0580() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
using System.Collections.Generic;
namespace ExtArrCov6290 {
    public interface IArrCov {
        T Pick<T>(T a, T b) where T : IEnumerable<string[]>;
    }

    public class ExtBase : IArrCov {
        public T Pick<T>(T a, T b) where T : IEnumerable<string[]> => a;
    }

    public class ExtMid : ExtBase {
        public new T Pick<T>(T a, T b) where T : IEnumerable<object[]> => b;
    }
}`, "ExtArrCov6290")
        let source = `package ArrCov6290
import System
import System.Collections.Generic
import ExtArrCov6290

class Derived : ExtMid, IArrCov {
}

let listA = List[[]string]{[]string{"a"}}
let listB = List[[]string]{[]string{"b"}}
let m IArrCov = ExtMid()
let d IArrCov = Derived()
Console.WriteLine("${m.Pick[List[[]string]](listA, listB)[0][0]},${d.Pick[List[[]string]](listA, listB)[0][0]}")`
        let output = CompileVerifyAndRun(source, "ArrCov6290", additionalReferences: []string{extDll})
        Assert.Equal("a,b", output.Trim())
    }

    @Fact
    func FlagAndInterfaceSlotsToUniversalObjectConstraint_RespectsNotNullProof() {
        let okSource = `package UniversalObj6290
import System

interface IFoo {
    prop Tag int32 { get; }
}

class Foo : IFoo {
    let tag int32
    init(tag int32) { this.tag = tag }
    prop Tag int32 -> tag
}

interface I {
    func PickClass[T class](a T, b T) T;
    func PickNotNull[T notnull](a T, b T) T;
    func PickStruct[T struct](a T, b T) T;
    func PickIface[T IFoo](a T, b T) T;
    func PickNullableClass[T class?](a T, b T) T;
}

open class Base : I {
    func PickClass[T class](a T, b T) T -> a
    func PickNotNull[T notnull](a T, b T) T -> a
    func PickStruct[T struct](a T, b T) T -> a
    func PickIface[T IFoo](a T, b T) T -> a
    func PickNullableClass[T class?](a T, b T) T -> a
}

open class Mid : Base {
    func PickClass[U object](a U, b U) U -> b
    func PickNotNull[U object](a U, b U) U -> b
    func PickStruct[U object](a U, b U) U -> b
    func PickIface[U object](a U, b U) U -> b
    func PickNullableClass[U object?](a U, b U) U -> b
}

class Derived : Mid, I {
}

let f1 = Foo(1)
let f2 = Foo(2)
let m I = Mid()
let d I = Derived()
Console.WriteLine("${m.PickClass[Foo](f1, f2).Tag},${m.PickNotNull[Foo](f1, f2).Tag},${m.PickStruct[int32](1, 2)},${m.PickIface[Foo](f1, f2).Tag},${m.PickNullableClass[Foo](f1, f2).Tag}|${d.PickClass[Foo](f1, f2).Tag},${d.PickNotNull[Foo](f1, f2).Tag},${d.PickStruct[int32](1, 2)},${d.PickIface[Foo](f1, f2).Tag},${d.PickNullableClass[Foo](f1, f2).Tag}")`
        let output = CompileVerifyAndRun(okSource, "UniversalObj6290")
        Assert.Equal("1,1,1,1,1|2,2,2,2,2", output.Trim())

        // Negative control: [T class?] must NOT satisfy non-null [U object].
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_nullobj_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "NullClassToObj.gs")
            let dllPath = Path.Combine(tempDir, "NullClassToObj.dll")
            File.WriteAllText(srcPath, `package NullClassToObj6290

interface I {
    func Pick[T class?](a T, b T) T;
}

open class Base : I {
    func Pick[T class?](a T, b T) T -> a
}

open class Mid : Base {
    func Pick[U object](a U, b U) U -> b
}

class Derived : Mid, I {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func AsyncValueTaskHidingTaskInterface_SkipsMismatchedEnvelopeAndPreservesBase() {
        let source = `package AsyncEnvelope6290
import System
import System.Threading.Tasks

interface I {
    func ReadAsync() Task[int32];
}

open class Base : I {
    async func ReadAsync() Task[int32] {
        await Task.Yield()
        return 10
    }
}

open class Mid : Base {
    async func ReadAsync() ValueTask[int32] {
        await Task.Yield()
        return 11
    }
}

class Derived : Mid, I {
}

let d I = Derived()
Console.WriteLine(d.ReadAsync().GetAwaiter().GetResult())`
        let output = CompileVerifyAndRun(source, "AsyncEnvelope6290")
        Assert.Equal("10", output.Trim())
    }

    @Fact
    func InvariantNullableTypeParameterWrapper_RejectsBareToNullableOnClassNullableConstraint() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_classnullbox_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ClassNullBox.gs")
            let dllPath = Path.Combine(tempDir, "ClassNullBox.dll")
            File.WriteAllText(srcPath, `package ClassNullBox6290

interface IBox[A] {
    func Read() A;
}

interface I {
    func Pick[T class?, U IBox[T]](u U) U;
}

open class Base : I {
    func Pick[T class?, U IBox[T]](u U) U -> u
}

open class Mid : Base {
    func Pick[T class?, U IBox[T?]](u U) U -> u
}

class Derived : Mid, I {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func CrossAssemblyInheritedImportedInterfaceBound_RebindsWithoutGs0580() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
namespace ExtInheritedBound6290 {
    public interface IBound<T> {
        T Value { get; }
    }

    public class Animal : IBound<string> {
        public string Value { get; }
        public Animal(string value) => Value = value;
    }

    public class Dog : Animal {
        public Dog(string value) : base(value) { }
    }

    public interface IConsumer {
        T Pick<T>(T a, T b) where T : Dog;
    }

    public class ExtBase : IConsumer {
        public T Pick<T>(T a, T b) where T : Dog => a;
    }

    public class ExtMid : ExtBase {
        public new T Pick<T>(T a, T b) where T : IBound<string> => b;
    }
}`, "ExtInheritedBound6290")
        let source = `package InheritedBound6290
import System
import ExtInheritedBound6290

class Derived : ExtMid, IConsumer {
}

let a = Dog("a")
let b = Dog("b")
let m IConsumer = ExtMid()
let d IConsumer = Derived()
Console.WriteLine("${m.Pick[Dog](a, b).Value},${d.Pick[Dog](a, b).Value}")`
        let output = CompileVerifyAndRun(source, "InheritedBound6290", additionalReferences: []string{extDll})
        Assert.Equal("a,b", output.Trim())
    }

    @Fact
    func CrossAssemblyClosedNullableOwnerGenericConstraint_RejectsNonNullHidingAcceptsNullableHiding() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDll = fixture.CompileCSharp(`#nullable enable
namespace ExtClosedNullableOwner6290 {
    public interface IBound<T> {
        T Value { get; }
    }

    public class NullableBox : IBound<string?> {
        public string? Value { get; }
        public NullableBox(string? value) => Value = value;
    }

    public interface I<X> {
        U Pick<U>(U a, U b) where U : IBound<X>;
    }

    public class ExtBase : I<string?> {
        public U Pick<U>(U a, U b) where U : IBound<string?> => a;
    }

    public class ExtMidTightened : ExtBase {
        public new U Pick<U>(U a, U b) where U : IBound<string> => b;
    }

    public class ExtMidMatching : ExtBase {
        public new U Pick<U>(U a, U b) where U : IBound<string?> => b;
    }
}`, "ExtClosedNullableOwner6290")

        // Negative case: I[string?].Pick[U IBound[string?]] must reject hiding IBound[string] with GS0580.
        let tempDir = Directory.CreateTempSubdirectory("gs_6290_closednullowner_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "ClosedNullOwnerReject.gs")
            let dllPath = Path.Combine(tempDir, "ClosedNullOwnerReject.dll")
            File.WriteAllText(srcPath, `package ClosedNullOwnerReject6290
import ExtClosedNullableOwner6290

class Derived : ExtMidTightened, I[string?] {
}`)
            let (exitCode, diagOutput) = RunCompilerRaw(
                []string{
                    "/out:" + dllPath,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/reference:" + extDll,
                    srcPath
                }
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("GS0580", diagOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        // Positive guard: matching IBound[string?] compiles, verifies, and dispatches to ExtMidMatching.
        let okSource = `package ClosedNullOwnerAccept6290
import System
import ExtClosedNullableOwner6290

class Derived : ExtMidMatching, I[string?] {
}

let a = NullableBox("a")
let b = NullableBox(nil)
let m I[string?] = ExtMidMatching()
let d I[string?] = Derived()
Console.WriteLine("${m.Pick[NullableBox](a, b).Value ?? "nil"},${d.Pick[NullableBox](a, b).Value ?? "nil"}")`
        let output = CompileVerifyAndRun(okSource, "ClosedNullOwnerAccept6290", additionalReferences: []string{extDll})
        Assert.Equal("a,nil", output.Trim())
    }

    shared {
        private func CompileVerifyAndRun(source string, name string, additionalReferences []?string = nil) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6290_${name}_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "$name.gs")
                let dllPath = Path.Combine(tempDir, "$name.dll")
                File.WriteAllText(srcPath, source)
                let args = System
                    .Collections
                    .Generic
                    .List[string]{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0"}
                if additionalReferences != nil {
                    for reference in additionalReferences {
                        let copied = Path.Combine(tempDir, Path.GetFileName(reference))
                        File.Copy(reference, copied, overwrite: true)
                        args.Add("/reference:" + copied)
                    }
                }
                args.Add(srcPath)
                RunCompiler(args.ToArray())
                IlVerifier.Verify(dllPath, additionalReferences: additionalReferences)
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec.")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out.")
                Assert.True(proc.ExitCode == 0, "exited ${proc.ExitCode}\nstdout:\n$stdout\nstderr:\n$stderr")
                return stdout
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func RunCompiler(args []string) {
            let (compileExit, combined) = RunCompilerRaw(args)
            Assert.True(compileExit == 0, "gsc failed:\n$combined")
        }

        private func RunCompilerRaw(args []string)(ExitCode int32, Output string) {
            using let stdoutWriter = StringWriter()
            using let stderrWriter = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(stdoutWriter)
            Console.SetError(stderrWriter)
            var compileExit int32
            try {
                compileExit = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return (compileExit, "stdout:\n$stdoutWriter\nstderr:\n$stderrWriter")
        }

        private func ReadBridgeMetadata(assemblyPath string) []string {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let rows = System.Collections.Generic.List[string]()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                let typeName = reader.GetString(typeDef.Name)
                for implHandle in typeDef.GetMethodImplementations() {
                    let impl = reader.GetMethodImplementation(implHandle)
                    if impl.MethodBody.Kind == HandleKind.MethodDefinition {
                        let methodDef = reader.GetMethodDefinition(MethodDefinitionHandle(impl.MethodBody))
                        rows.Add("$typeName:${reader.GetString(methodDef.Name)}:${methodDef.Attributes}")
                    }
                }
            }
            return rows.ToArray()
        }

        private func ReadBridgeGenericConstraints(assemblyPath string) [](
            MethodName string,
            ParamName string,
            ConstraintCount int32
        ) {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let rows = System.Collections.Generic.List[(MethodName string, ParamName string, ConstraintCount int32)]()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                for implHandle in typeDef.GetMethodImplementations() {
                    let impl = reader.GetMethodImplementation(implHandle)
                    if impl.MethodBody.Kind != HandleKind.MethodDefinition {
                        continue
                    }
                    let methodDef = reader.GetMethodDefinition(MethodDefinitionHandle(impl.MethodBody))
                    let methodName = reader.GetString(methodDef.Name)
                    for gpHandle in methodDef.GetGenericParameters() {
                        let gp = reader.GetGenericParameter(gpHandle)
                        rows.Add((methodName, reader.GetString(gp.Name), gp.GetConstraints().Count))
                    }
                }
            }
            return rows.ToArray()
        }

        private func ReadBridgeGenericAttributes(assemblyPath string) []GenericParameterAttributes {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let rows = System.Collections.Generic.List[GenericParameterAttributes]()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                for implHandle in typeDef.GetMethodImplementations() {
                    let impl = reader.GetMethodImplementation(implHandle)
                    if impl.MethodBody.Kind != HandleKind.MethodDefinition {
                        continue
                    }
                    let methodDef = reader.GetMethodDefinition(MethodDefinitionHandle(impl.MethodBody))
                    for gpHandle in methodDef.GetGenericParameters() {
                        rows.Add(reader.GetGenericParameter(gpHandle).Attributes)
                    }
                }
            }
            return rows.ToArray()
        }
    }
}
