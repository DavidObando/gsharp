// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Verifies C# 15 closed-hierarchy import exhaustiveness and G# closed-hierarchy emit interop (#6361).
class Issue6361ClosedHierarchiesTests {
    @Fact
    func ImportedCSharp15ClosedHierarchy_ExhaustiveSwitchExprAndStmt_VerifyAndRun() {
        using let env = ClosedInteropEnv("cs15-exhaustive")
        let csLib = env.CompileCSharp15(ClosedFixtureSource, "ClosedFixture6361")
        let program = env.CompileGSharpNet11(`import System
import ClosedFixture6361

func DescribeExpr(state GateState) string {
    return switch state {
        case _ is Closed: "closed"
        case o is Open: "open:" + o.Percent.ToString()
    }
}

func DescribeStmt(state GateState) string {
    var result = ""
    switch state {
        case _ is Closed { result = "stmt-closed" }
        case o is Open { result = "stmt-open:" + o.Percent.ToString() }
    }
    return result
}

func DescribeGenericConstraint[X GateState](state X) string {
    return switch state {
        case _ is Closed: "c"
        case _ is Open: "o"
    }
}

Console.WriteLine(DescribeExpr(Closed()))
Console.WriteLine(DescribeExpr(Open(50)))
Console.WriteLine(DescribeStmt(Closed()))
Console.WriteLine(DescribeStmt(Open(75)))
Console.WriteLine(DescribeGenericConstraint[GateState](Closed()))
`, "consumer-exhaustive", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal("closed\nopen:50\nstmt-closed\nstmt-open:75\nc\n", env.RunExecutable(program))
    }

    @Fact
    func ImportedCSharp15ClosedHierarchy_MissingSubtype_ReportsNonExhaustive() {
        using let env = ClosedInteropEnv("cs15-missing")
        let csLib = env.CompileCSharp15(ClosedFixtureSource, "ClosedFixture6361")
        let (exprCode, exprOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func Describe(state GateState) string {
    return switch state {
        case _ is Closed: "closed"
    }
}
`, "missing-expr", executable: false, []string{csLib})
        Assert.NotEqual(0, exprCode)
        Assert.Contains("GS0177", exprOut, StringComparison.Ordinal)
        Assert.Contains("Open", exprOut, StringComparison.Ordinal)

        let (stmtCode, stmtOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func Describe(state GateState) {
    switch state {
        case _ is Closed { }
    }
}
`, "missing-stmt", executable: false, []string{csLib})
        Assert.NotEqual(0, stmtCode)
        Assert.Contains("GS0178", stmtOut, StringComparison.Ordinal)
        Assert.Contains("Open", stmtOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedCSharp15ClosedHierarchy_NonTransitivityAndNestedClosedIntermediate() {
        using let env = ClosedInteropEnv("cs15-nontransitive")
        let csLib = env.CompileCSharp15(ClosedFixtureSource, "ClosedFixture6361")

        // Covering LeafUnderOpen without OpenMid must NOT be exhaustive because OpenMid is open.
        let (badCode, badOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func Classify(x TransitiveBase) int32 {
    return switch x {
        case _ is LeafUnderMid: 1
        case _ is LeafUnderOpen: 2
    }
}
`, "nontransitive-bad", executable: false, []string{csLib})
        Assert.NotEqual(0, badCode)
        Assert.Contains("GS0177", badOut, StringComparison.Ordinal)
        Assert.Contains("OpenMid", badOut, StringComparison.Ordinal)

        // Covering LeafUnderMid (via closed MidClosed) and OpenMid directly IS exhaustive.
        let program = env.CompileGSharpNet11(`import System
import ClosedFixture6361
func Classify(x TransitiveBase) int32 {
    return switch x {
        case _ is LeafUnderMid: 1
        case _ is OpenMid: 2
    }
}
Console.WriteLine(Classify(LeafUnderMid()))
Console.WriteLine(Classify(LeafUnderOpen()))
`, "nontransitive-ok", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal("1\n2\n", env.RunExecutable(program))
    }

    @Fact
    func ImportedCSharp15ClosedHierarchy_InaccessibleSubtype_RequiresDefaultUnlessFriendAssembly() {
        using let env = ClosedInteropEnv("cs15-accessibility")
        let csLib = env.CompileCSharp15(ClosedFixtureSource, "ClosedFixture6361")

        // Non-friend consumer cannot see internal IntSub -> missing variant without default.
        let (nonFriendCode, nonFriendOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func Check(x HasInternal) int32 {
    return switch x {
        case _ is PubSub: 1
    }
}
`, "nonfriend-missing", executable: false, []string{csLib}, "/assemblyname:Stranger")
        Assert.NotEqual(0, nonFriendCode)
        Assert.Contains("GS0177", nonFriendOut, StringComparison.Ordinal)

        // Non-friend consumer with default arm compiles and runs.
        let withDefault = env.CompileGSharpNet11(`import System
import ClosedFixture6361
func Check(x HasInternal) int32 {
    return switch x {
        case _ is PubSub: 1
        default: 2
    }
}
Console.WriteLine(Check(PubSub()))
Console.WriteLine(Check(HasInternal.CreateInternal()))
`, "nonfriend-default", executable: true, []string{csLib}, "/assemblyname:Stranger")
        IlVerifier.Verify(withDefault, []string{csLib})
        Assert.Equal("1\n2\n", env.RunExecutable(withDefault))

        // Friend consumer (InternalsVisibleTo("ClosedFriendConsumer")) can cover PubSub + IntSub exhaustively.
        let friendProg = env.CompileGSharpNet11(`import System
import ClosedFixture6361
func Check(x HasInternal) int32 {
    return switch x {
        case _ is PubSub: 1
        case _ is IntSub: 2
    }
}
Console.WriteLine(Check(PubSub()))
Console.WriteLine(Check(HasInternal.CreateInternal()))
`, "friend-ok", executable: true, []string{csLib}, "/assemblyname:ClosedFriendConsumer")
        IlVerifier.Verify(friendProg, []string{csLib})
        Assert.Equal("1\n2\n", env.RunExecutable(friendProg))
    }

    @Fact
    func ImportedCSharp15ClosedHierarchy_GenericInstantiationsAndZeroSubtypeQuirk() {
        using let env = ClosedInteropEnv("cs15-generics")
        let csLib = env.CompileCSharp15(ClosedFixtureSource, "ClosedFixture6361")

        // GenericClosed<string>: only GenLeaf<string> is possible (IntLeaf and ArrLeaf are impossible).
        // GenericClosed<int>: both GenLeaf<int> and IntLeaf are required.
        // GenericClosed<int[]>: both GenLeaf<int[]> and ArrLeaf<int> are required.
        let okProg = env.CompileGSharpNet11(`import System
import ClosedFixture6361

func OnString(x GenericClosed[string]) int32 {
    return switch x {
        case _ is GenLeaf[string]: 10
    }
}

func OnInt(x GenericClosed[int32]) int32 {
    return switch x {
        case _ is GenLeaf[int32]: 20
        case _ is IntLeaf: 21
    }
}

func OnIntArray(x GenericClosed[[]int32]) int32 {
    return switch x {
        case _ is GenLeaf[[]int32]: 30
        case _ is ArrLeaf[int32]: 31
    }
}

Console.WriteLine(OnString(GenLeaf[string]()))
Console.WriteLine(OnInt(GenLeaf[int32]()))
Console.WriteLine(OnInt(IntLeaf()))
Console.WriteLine(OnIntArray(ArrLeaf[int32]()))
`, "generic-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("10\n20\n21\n31\n", env.RunExecutable(okProg))

        // GenericClosed<int> missing IntLeaf must fail with GS0177.
        let (missIntCode, missIntOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func OnInt(x GenericClosed[int32]) int32 {
    return switch x {
        case _ is GenLeaf[int32]: 20
    }
}
`, "generic-miss-int", executable: false, []string{csLib})
        Assert.NotEqual(0, missIntCode)
        Assert.Contains("GS0177", missIntOut, StringComparison.Ordinal)
        Assert.Contains("IntLeaf", missIntOut, StringComparison.Ordinal)

        // GenericClosed<X> for unconstrained type parameter X: ArrLeaf/IntLeaf may match some X -> not exhaustive.
        let (tpCode, tpOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func OnAny[X any](x GenericClosed[X]) int32 {
    return switch x {
        case _ is GenLeaf[X]: 1
    }
}
`, "generic-tp-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, tpCode)
        Assert.Contains("GS0177", tpOut, StringComparison.Ordinal)

        // Zero-subtype closed class: empty switch is not exhaustive per C# 15 spec.
        let (emptyCode, emptyOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func OnEmpty(x EmptyClosed) int32 {
    return switch x { }
}
`, "empty-closed", executable: false, []string{csLib})
        Assert.NotEqual(0, emptyCode)
        Assert.Contains("GS0177", emptyOut, StringComparison.Ordinal)

        // Property-pattern refinement must not falsely exhaust a closed subtype.
        let (propCode, propOut) = env.TryCompileGSharpNet11(`import ClosedFixture6361
func CheckProp(x GateState) int32 {
    return switch x {
        case _ is Closed: 1
        case _ is Open{ Percent: 50 }: 2
    }
}
`, "prop-pattern-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, propCode)
        Assert.Contains("GS0177", propOut, StringComparison.Ordinal)
        Assert.Contains("Open", propOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedClosedClass_DerivationRejectedEvenWithoutCompilerFeatureRequired() {
        using let env = ClosedInteropEnv("cs15-derive-reject")
        let noCfrClosed = env.EmitClosedClassWithoutCfr("ClosedNoCfr6361")

        let (deriveCode, deriveOut) = env.TryCompileGSharpNet11(`import ClosedNoCfr6361
class IllegalSub : NoCfrClosed { }
`, "derive-no-cfr", executable: false, []string{noCfrClosed})
        Assert.NotEqual(0, deriveCode)
        Assert.Contains("GS0181", deriveOut, StringComparison.Ordinal)

        // Exhaustive switch over the same library still works.
        let okProg = env.CompileGSharpNet11(`import System
import ClosedNoCfr6361
func Tag(x NoCfrClosed) int32 {
    return switch x {
        case _ is LeafA: 1
        case _ is LeafB: 2
    }
}
Console.WriteLine(Tag(LeafA()))
Console.WriteLine(Tag(LeafB()))
`, "switch-no-cfr", executable: true, []string{noCfrClosed})
        IlVerifier.Verify(okProg, []string{noCfrClosed})
        Assert.Equal("1\n2\n", env.RunExecutable(okProg))
    }

    @Fact
    func GSharpEmittedClosedHierarchies_EmitMetadataAndInteropWithCSharp15AndGSharp() {
        using let env = ClosedInteropEnv("gs-emit-closed")
        let gsLib = env.CompileGSharpNet11(`package GSharpClosedLib

public abstract sealed class Expr {
    public open func Eval() int32;
}

public class Lit(Value int32) : Expr {
    public override func Eval() int32 -> Value
}

public class Neg(Inner Expr) : Expr {
    public override func Eval() int32 -> -Inner.Eval()
}

public abstract sealed data class Tagged(Tag int32) { }
public data class TaggedInt(Tag int32, Value int32) : Tagged(Tag) { }

public enum Shape {
    Circle(Radius int32);
    Square(Side int32);
    Empty
}

public sealed class ConcreteSealed(Tag int32) { }
public class ConcreteLeaf(Tag int32) : ConcreteSealed(Tag) { }
`, "GSharpClosedLib", executable: false, Array.Empty[string]())
        IlVerifier.Verify(gsLib)

        // Verify emitted metadata on net11.0 via MetadataReader.
        VerifyEmittedClosedMetadata(
            gsLib,
            "GSharpClosedLib.Expr",
            expectClosed: true,
            expectCfrOnCtors: true,
            expectedDerived: []string{"GSharpClosedLib.Lit", "GSharpClosedLib.Neg"}
        )
        VerifyEmittedClosedMetadata(
            gsLib,
            "GSharpClosedLib.Tagged",
            expectClosed: true,
            expectCfrOnCtors: true,
            expectedDerived: []string{"GSharpClosedLib.TaggedInt"}
        )
        VerifyEmittedClosedMetadata(
            gsLib,
            "GSharpClosedLib.Shape",
            expectClosed: true,
            expectCfrOnCtors: true,
            expectedDerived: []string{"GSharpClosedLib.Circle", "GSharpClosedLib.Empty", "GSharpClosedLib.Square"}
        )
        VerifyEmittedClosedMetadata(
            gsLib,
            "GSharpClosedLib.ConcreteSealed",
            expectClosed: false,
            expectCfrOnCtors: false,
            expectedDerived: Array.Empty[string]()
        )

        // Cross-assembly G# consumer: exhaustive switches, constructing cases & concrete sealed class, zero GS0644!
        let gsConsumer = env.CompileGSharpNet11(`import System
import GSharpClosedLib

func DescribeExpr(e Expr) int32 {
    return switch e {
        case l is Lit: l.Eval()
        case n is Neg: n.Eval()
    }
}

func DescribeShape(s Shape) int32 {
    return switch s {
        case c is Circle: c.Radius
        case sq is Square: sq.Side
        case _ is Empty: 0
    }
}

func DescribeTagged(t Tagged) int32 {
    return switch t {
        case ti is TaggedInt: ti.Tag + ti.Value
    }
}

let cs = ConcreteSealed(99)
Console.WriteLine(DescribeExpr(Lit(7)))
Console.WriteLine(DescribeExpr(Neg(Lit(4))))
Console.WriteLine(DescribeShape(Circle(3)))
Console.WriteLine(DescribeShape(Square(5)))
Console.WriteLine(DescribeShape(Empty{}))
Console.WriteLine(DescribeTagged(TaggedInt(10, 5)))
Console.WriteLine(cs.Tag)
`, "GSharpConsumer", executable: true, []string{gsLib})
        IlVerifier.Verify(gsConsumer, []string{gsLib})
        Assert.Equal("7\n-4\n3\n5\n0\n15\n99\n", env.RunExecutable(gsConsumer))

        // Real C# 15 consumer (LangVersion=15, -warnaserror+) gets exhaustive switches over G# Expr & Shape!
        let csConsumer = env.CompileCSharp15(`using System;
using GSharpClosedLib;

public static class CSharp15Consumer {
    public static int RunExpr(Expr e) => e switch {
        Lit l => l.Eval(),
        Neg n => n.Eval(),
    };

    public static int RunShape(Shape s) => s switch {
        Circle c => c.Radius,
        Square sq => sq.Side,
        Empty => 0,
    };

    public static int Main() {
        Console.WriteLine(RunExpr(new Lit(10)));
        Console.WriteLine(RunExpr(new Neg(new Lit(3))));
        Console.WriteLine(RunShape(new Circle(4)));
        Console.WriteLine(RunShape(new Square(6)));
        Console.WriteLine(RunShape(new Empty()));
        return 0;
    }
}
`, "CSharp15Consumer", executable: true, warnAsError: true, []string{gsLib})
        Assert.Equal("10\n-3\n4\n6\n0\n", env.RunExecutable(csConsumer))

        // Real C# 15 consumer missing a case produces CS8509!
        let (csMissCode, csMissOut) = env.TryCompileCSharp15(`using GSharpClosedLib;
public static class MissingCase {
    public static int Bad(Shape s) => s switch {
        Circle => 1,
        Square => 2,
    };
}
`, "CSharp15Missing", executable: false, warnAsError: true, []string{gsLib})
        Assert.NotEqual(0, csMissCode)
        Assert.Contains("CS8509", csMissOut, StringComparison.Ordinal)

        // Real C# 15 consumer attempting to derive from G# closed base produces CS9382!
        let (csDeriveCode, csDeriveOut) = env.TryCompileCSharp15(`using GSharpClosedLib;
public class Illegal : Shape { }
`, "CSharp15Derive", executable: false, warnAsError: true, []string{gsLib})
        Assert.NotEqual(0, csDeriveCode)
        Assert.Contains("CS9382", csDeriveOut, StringComparison.Ordinal)
    }

    @Fact
    func GSharpClosedHierarchy_OnNet10Target_OmitsIsClosedTypeAttribute() {
        using let env = ClosedInteropEnv("gs-net10-no-closed-attr")
        let gsLibNet10 = env.CompileGSharpNet10(`package Net10Closed
public abstract sealed class Expr { }
public class Lit : Expr { }
public enum Union { A(x int32); B }
`, "Net10Closed")
        VerifyEmittedClosedMetadata(
            gsLibNet10,
            "Net10Closed.Expr",
            expectClosed: false,
            expectCfrOnCtors: false,
            expectedDerived: Array.Empty[string]()
        )
        VerifyEmittedClosedMetadata(
            gsLibNet10,
            "Net10Closed.Union",
            expectClosed: false,
            expectCfrOnCtors: false,
            expectedDerived: Array.Empty[string]()
        )
    }

    @Fact
    func ImportedClosedHierarchy_SymbolicNullableFixedArrayAndTupleDiscriminants_PreserveApplicableSubtypes() {
        using let env = ClosedInteropEnv("cs15 symbolic shapes")
        let csLib = env.CompileCSharp15(`using System;
namespace SymbolicClosed6361 {
    public closed class NullableRoot<T, U> { }
    public sealed class NullableAny<T, U> : NullableRoot<T, U> { }
    public sealed class NullableIntLeaf<T> : NullableRoot<T, int?> { }

    public closed class ArrayRoot<T> { }
    public sealed class ArrayAny<U> : ArrayRoot<U> { }
    public sealed class ArrayElemLeaf<V> : ArrayRoot<V[]> { }

    public closed class TupleRoot<T> { }
    public sealed class TupleAny<T> : TupleRoot<T> { }
    public sealed class TuplePairLeaf : TupleRoot<(int, int)> { }
}
`, "SymbolicClosed6361")

        // Finding #1: Root[X, int32?] must still require NullableIntLeaf[X] (not erase int32? to int32).
        let (nullMissCode, nullMissOut) = env.TryCompileGSharpNet11(`import SymbolicClosed6361
func Check[X any](r NullableRoot[X, int32?]) int32 {
    return switch r {
        case _ is NullableAny[X, int32?]: 1
    }
}
`, "sym-null-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, nullMissCode)
        Assert.Contains("GS0177", nullMissOut, StringComparison.Ordinal)
        Assert.Contains("NullableIntLeaf", nullMissOut, StringComparison.Ordinal)

        // Finding #2: ArrayRoot[[3]X] must still require ArrayElemLeaf[X] (fixed array emits as X[]).
        let (arrMissCode, arrMissOut) = env.TryCompileGSharpNet11(`import SymbolicClosed6361
func Check[X any](r ArrayRoot[[3]X]) int32 {
    return switch r {
        case _ is ArrayAny[[3]X]: 1
    }
}
`, "sym-fixed-arr-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, arrMissCode)
        Assert.Contains("GS0177", arrMissOut, StringComparison.Ordinal)
        Assert.Contains("ArrayElemLeaf", arrMissOut, StringComparison.Ordinal)

        // Finding #3: TupleRoot[(X, int32)] must NOT discard TuplePairLeaf as impossible (X could be int32).
        let (tupleMissCode, tupleMissOut) = env.TryCompileGSharpNet11(`import SymbolicClosed6361
func Check[X any](r TupleRoot[(X, int32)]) int32 {
    return switch r {
        case _ is TupleAny[(X, int32)]: 1
    }
}
`, "sym-tuple-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, tupleMissCode)
        Assert.Contains("GS0177", tupleMissOut, StringComparison.Ordinal)
        Assert.Contains("TuplePairLeaf", tupleMissOut, StringComparison.Ordinal)

        // Positive controls: covering all applicable variants or genuinely impossible instantiations compile & run!
        let okProg = env.CompileGSharpNet11(`import System
import SymbolicClosed6361

func CheckNullableOk[X any](r NullableRoot[X, int32?]) int32 {
    return switch r {
        case _ is NullableAny[X, int32?]: 1
        case _ is NullableIntLeaf[X]: 2
    }
}

func CheckNonNullable[X any](r NullableRoot[X, int32]) int32 {
    return switch r {
        case _ is NullableAny[X, int32]: 3
    }
}

func CheckFixedArrayOk[X any](r ArrayRoot[[3]X]) int32 {
    return switch r {
        case _ is ArrayAny[[3]X]: 4
        case _ is ArrayElemLeaf[X]: 5
    }
}

func CheckImpossibleTuple(r TupleRoot[(string, int32)]) int32 {
    return switch r {
        case _ is TupleAny[(string, int32)]: 6
    }
}

Console.WriteLine(CheckNullableOk[string](NullableIntLeaf[string]()))
Console.WriteLine(CheckNonNullable[string](NullableAny[string, int32]()))
Console.WriteLine(CheckFixedArrayOk[int32](ArrayElemLeaf[int32]()))
Console.WriteLine(CheckImpossibleTuple(TupleAny[(string, int32)]()))
`, "sym-shapes-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("2\n3\n5\n6\n", env.RunExecutable(okProg))
    }

    @Fact
    func ImportedCSharp15ClosedRecord_SupportsExhaustiveSwitch() {
        using let env = ClosedInteropEnv("cs15-closed-record")
        let csLib = env.CompileCSharp15(`namespace ClosedRecord6361 {
    public closed record class GateRecord;
    public sealed record class ClosedRec : GateRecord;
    public sealed record class OpenRec(int Percent) : GateRecord;
}
`, "ClosedRecord6361")

        let (missCode, missOut) = env.TryCompileGSharpNet11(`import ClosedRecord6361
func Check(r GateRecord) int32 {
    return switch r {
        case _ is ClosedRec: 1
    }
}
`, "rec-miss", executable: false, []string{csLib})
        Assert.NotEqual(0, missCode)
        Assert.Contains("GS0177", missOut, StringComparison.Ordinal)
        Assert.Contains("OpenRec", missOut, StringComparison.Ordinal)

        let okProg = env.CompileGSharpNet11(`import System
import ClosedRecord6361
func Describe(r GateRecord) int32 {
    return switch r {
        case _ is ClosedRec: 0
        case o is OpenRec: o.Percent
    }
}
Console.WriteLine(Describe(ClosedRec()))
Console.WriteLine(Describe(OpenRec(88)))
`, "rec-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("0\n88\n", env.RunExecutable(okProg))
    }

    @Fact
    func ImportedClosedHierarchy_VarianceAwareInterfaceCoverage() {
        using let env = ClosedInteropEnv("cs15-variance-iface")
        let csLib = env.CompileCSharp15(`namespace VarianceClosed6361 {
    public interface IOut<out T> { }
    public interface IIn<in T> { }

    public closed class CovBase { }
    public sealed class CovLeafA : CovBase, IOut<string> { }
    public sealed class CovLeafB : CovBase, IOut<string> { }

    public closed class ContraBase { }
    public sealed class ContraLeaf : ContraBase, IIn<object> { }

    public closed class ValueArgBase { }
    public sealed class ValueArgLeaf : ValueArgBase, IOut<int> { }
}
`, "VarianceClosed6361")

        // Finding #6: covariant IOut<string> covered by IOut[object]; contravariant IIn<object> covered by IIn[string].
        let okProg = env.CompileGSharpNet11(`import System
import VarianceClosed6361

func CheckCov(x CovBase) int32 {
    return switch x {
        case _ is IOut[object]: 11
    }
}

func CheckContra(x ContraBase) int32 {
    return switch x {
        case _ is IIn[string]: 22
    }
}

Console.WriteLine(CheckCov(CovLeafA()))
Console.WriteLine(CheckCov(CovLeafB()))
Console.WriteLine(CheckContra(ContraLeaf()))
`, "variance-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("11\n11\n22\n", env.RunExecutable(okProg))

        // Value-type argument IOut<int> must NOT be covered by IOut[object] (CLR forbids boxing variance).
        let (valCode, valOut) = env.TryCompileGSharpNet11(`import VarianceClosed6361
func CheckVal(x ValueArgBase) int32 {
    return switch x {
        case _ is IOut[object]: 1
    }
}
`, "variance-value-reject", executable: false, []string{csLib})
        Assert.NotEqual(0, valCode)
        Assert.Contains("GS0177", valOut, StringComparison.Ordinal)
        Assert.Contains("ValueArgLeaf", valOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedClosedHierarchy_ProtectedAndProtectedInternalNestedSubtypes_HonorFamilyAccess() {
        using let env = ClosedInteropEnv("cs15-family-access")
        let csLib = env.CompileCSharp15(`namespace FamilyClosed6361 {
    public closed class ProtBase { }
    public closed class ProtIntBase { }
    public class Host {
        public sealed class PublicLeaf : ProtBase { }
        protected sealed class ProtectedLeaf : ProtBase { }
        public sealed class PublicLeaf2 : ProtIntBase { }
        protected internal sealed class ProtIntLeaf : ProtIntBase { }
        public static ProtBase MakeProtected() => new ProtectedLeaf();
        public static ProtIntBase MakeProtInt() => new ProtIntLeaf();
    }
}
`, "FamilyClosed6361")

        // Outside a Host subclass (no family access, no friend access): ProtectedLeaf is inaccessible -> GS0177.
        let (outsideCode, outsideOut) = env.TryCompileGSharpNet11(`import FamilyClosed6361
func Check(x ProtBase) int32 {
    return switch x {
        case _ is Host.PublicLeaf: 1
    }
}
`, "family-outside", executable: false, []string{csLib})
        Assert.NotEqual(0, outsideCode)
        Assert.Contains("GS0177", outsideOut, StringComparison.Ordinal)

        // Finding #7: inside a G# class deriving from Host, ProtectedLeaf and ProtIntLeaf ARE accessible and exhaust the switch!
        let derivedProg = env.CompileGSharpNet11(`import System
import FamilyClosed6361

class DerivedHost : Host {
    public func CheckProtExpr(x ProtBase) int32 {
        return switch x {
            case _ is Host.PublicLeaf: 1
            case _ is Host.ProtectedLeaf: 2
        }
    }

    public func CheckProtStmt(x ProtBase) int32 {
        var r = 0
        switch x {
            case _ is Host.PublicLeaf { r = 3 }
            case _ is Host.ProtectedLeaf { r = 4 }
        }
        return r
    }

    public func CheckProtInt(x ProtIntBase) int32 {
        return switch x {
            case _ is Host.PublicLeaf2: 5
            case _ is Host.ProtIntLeaf: 6
        }
    }
}

let d = DerivedHost()
Console.WriteLine(d.CheckProtExpr(Host.PublicLeaf()))
Console.WriteLine(d.CheckProtExpr(Host.MakeProtected()))
Console.WriteLine(d.CheckProtStmt(Host.MakeProtected()))
Console.WriteLine(d.CheckProtInt(Host.MakeProtInt()))
`, "family-derived-ok", executable: true, []string{csLib})
        IlVerifier.Verify(derivedProg, []string{csLib})
        Assert.Equal("1\n2\n4\n6\n", env.RunExecutable(derivedProg))
    }

    @Fact
    func ImportedClosedHierarchy_Round2EdgeCases_OpaqueRepeatedBindingTypeParamPlatformSourceVarianceAndNestedSourceArgs() {
        using let env = ClosedInteropEnv("cs15-round2-edges")
        let csLib = env.CompileCSharp15(`#nullable enable
using System;
namespace Round2Closed6361 {
    public closed class PairRoot<A, B> { }
    public sealed class PairAny<A, B> : PairRoot<A, B> { }
    public sealed class PairSame<V> : PairRoot<V, V> { }

    public closed class SimpleRoot { }
    public sealed class SimpleA : SimpleRoot { }
    public sealed class SimpleB : SimpleRoot { }

#nullable disable
    public static class ObliviousApi {
        public static SimpleRoot GetNull() => null;
        public static SimpleRoot GetA() => new SimpleA();
    }
#nullable enable

    public interface IOut<out T> { }
    public closed class CovRoot<T> { }
    public sealed class CovLeaf<T> : CovRoot<T>, IOut<T> { }

    public closed class WrapRoot<T> { }
    public sealed class WrapLeaf<U> : WrapRoot<U> { }
}
`, "Round2Closed6361")

        // Round 2 #1: opaque Other arguments (map[string, X] vs map[string, int32]) must not falsely rule out PairSame.
        let (opaqueCode, opaqueOut) = env.TryCompileGSharpNet11(`import Round2Closed6361
func Check[X any](r PairRoot[map[string, X], map[string, int32]]) int32 {
    return switch r {
        case _ is PairAny[map[string, X], map[string, int32]]: 1
    }
}
`, "r2-opaque-same", executable: false, []string{csLib})
        Assert.NotEqual(0, opaqueCode)
        Assert.Contains("GS0177", opaqueOut, StringComparison.Ordinal)
        Assert.Contains("PairSame", opaqueOut, StringComparison.Ordinal)

        // Round 2 #3: oblivious platform discriminant SimpleRoot! requires nil coverage.
        let (platExprCode, platExprOut) = env.TryCompileGSharpNet11(`import Round2Closed6361
func Check() int32 {
    let x = ObliviousApi.GetNull()
    return switch x {
        case _ is SimpleA: 1
        case _ is SimpleB: 2
    }
}
`, "r2-platform-miss-expr", executable: false, []string{csLib})
        Assert.NotEqual(0, platExprCode)
        Assert.Contains("GS0177", platExprOut, StringComparison.Ordinal)
        Assert.Contains("nil", platExprOut, StringComparison.Ordinal)

        let (platStmtCode, platStmtOut) = env.TryCompileGSharpNet11(`import Round2Closed6361
func Check() {
    let x = ObliviousApi.GetNull()
    switch x {
        case _ is SimpleA { }
        case _ is SimpleB { }
    }
}
`, "r2-platform-miss-stmt", executable: false, []string{csLib})
        Assert.NotEqual(0, platStmtCode)
        Assert.Contains("GS0178", platStmtOut, StringComparison.Ordinal)
        Assert.Contains("nil", platStmtOut, StringComparison.Ordinal)

        // Round 2 #5: nested source type arguments (Host[X].Tag vs Host[int32].Tag) must NOT compare equal!
        let (nestedCode, nestedOut) = env.TryCompileGSharpNet11(`import Round2Closed6361
class Host[T any] {
    public class Tag { }
}
func Check[X any](r WrapRoot[Host[X].Tag]) int32 {
    return switch r {
        case _ is WrapLeaf[Host[int32].Tag]: 1
    }
}
`, "r2-nested-mismatch", executable: false, []string{csLib})
        Assert.NotEqual(0, nestedCode)
        Assert.Contains("GS0177", nestedOut, StringComparison.Ordinal)

        // Positive controls for Round 2 #2 (type-param same-type pattern), #3 (platform with nil arm),
        // #4 (covariant interface over source class hierarchy Dog : Animal), and #5 (matching nested Host[X].Tag).
        let okProg = env.CompileGSharpNet11(`import System
import Round2Closed6361

open class Animal { }
class Dog : Animal { }

class Host[T any] {
    public class Tag { }
}

func CoverTypeParam[X SimpleRoot](x X) int32 {
    return switch x {
        case _ is X: 10
    }
}

func CoverPlatform(useNull bool) int32 {
    let x = if useNull { ObliviousApi.GetNull() } else { ObliviousApi.GetA() }
    return switch x {
        case _ is SimpleA: 20
        case _ is SimpleB: 21
        case nil: 22
    }
}

func CoverSourceVariance(x CovRoot[Dog]) int32 {
    return switch x {
        case _ is IOut[Animal]: 30
    }
}

func CoverNestedMatching[X any](r WrapRoot[Host[X].Tag]) int32 {
    return switch r {
        case _ is WrapLeaf[Host[X].Tag]: 40
    }
}

Console.WriteLine(CoverTypeParam[SimpleRoot](SimpleA()))
Console.WriteLine(CoverPlatform(false))
Console.WriteLine(CoverPlatform(true))
Console.WriteLine(CoverSourceVariance(CovLeaf[Dog]()))
Console.WriteLine(CoverNestedMatching[string](WrapLeaf[Host[string].Tag]()))
`, "r2-all-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("10\n20\n22\n30\n40\n", env.RunExecutable(okProg))
    }

    @Fact
    func PreviouslyMissedFindings_All8EdgeCases_Verified() {
        using let env = ClosedInteropEnv("cs15-round3-prev-missed")
        let depLib = env.CompileCSharp15(`namespace MissingDep6361 {
    public sealed class HiddenDep { }
}
`, "MissingDep6361")
        let incompleteLib = env.CompileCSharp15(`using MissingDep6361;
namespace IncompleteClosed6361 {
    public closed class DepRoot<T> { }
    public sealed class DepAny<T> : DepRoot<T> { }
    public sealed class DepSpecial : DepRoot<HiddenDep> { }
}
`, "IncompleteClosed6361", executable: false, warnAsError: false, []string{depLib})

        // Build a 22-class deep chain C21 : C20 : ... : C0 plus IOut, FuncRoot, ArrIfaceRoot, IImported, GateBase.
        let deepChain = System.Text.StringBuilder()
        deepChain.AppendLine("using System;")
        deepChain.AppendLine("using System.Collections.Generic;")
        deepChain.AppendLine("namespace Round3Closed6361 {")
        deepChain.AppendLine("    public interface IOut<out T> { }")
        deepChain.AppendLine("    public interface IImported { }")
        deepChain.AppendLine("    public closed class FuncRoot<T> { }")
        deepChain.AppendLine("    public sealed class FuncAny<T> : FuncRoot<T> { }")
        deepChain.AppendLine("    public sealed class IntFuncLeaf : FuncRoot<Func<List<int>>> { }")
        deepChain.AppendLine("    public closed class GateBase { }")
        deepChain.AppendLine("    public sealed class GateA : GateBase { }")
        deepChain.AppendLine("    public sealed class GateB : GateBase { }")
        deepChain.AppendLine("    public closed class ArrIfaceRoot { }")
        deepChain.AppendLine("    public sealed class ArrIfaceLeaf : ArrIfaceRoot, IOut<string[]> { }")
        deepChain.AppendLine("    public closed class TransIfaceRoot<T> { }")
        deepChain.AppendLine("    public sealed class TransIfaceLeaf<T> : TransIfaceRoot<T>, IOut<T> { }")
        deepChain.AppendLine("    public class C0 { }")
        for var i = 1; i <= 21; i++ {
            deepChain.AppendLine("    public class C" + i.ToString() + " : C" + (i - 1).ToString() + " { }")
        }
        deepChain.AppendLine("    public closed class DeepRoot { }")
        deepChain.AppendLine("    public sealed class DeepLeaf : DeepRoot, IOut<C21> { }")
        deepChain.AppendLine("}")
        let r3Lib = env.CompileCSharp15(deepChain.ToString(), "Round3Closed6361")

        // #1: Platform-wrapped source sealed class and sealed interface require nil coverage.
        let (srcPlatClassCode, srcPlatClassOut) = env.TryCompileGSharpNet11(`abstract sealed class SrcRoot { }
class SrcA : SrcRoot { }
class SrcB : SrcRoot { }
func Check(@Oblivious x SrcRoot) int32 {
    return switch x {
        case _ is SrcA: 1
        case _ is SrcB: 2
    }
}
`, "r3-src-plat-class", executable: false, Array.Empty[string]())
        Assert.NotEqual(0, srcPlatClassCode)
        Assert.Contains("GS0177", srcPlatClassOut, StringComparison.Ordinal)
        Assert.Contains("nil", srcPlatClassOut, StringComparison.Ordinal)

        let (srcPlatIfaceCode, srcPlatIfaceOut) = env.TryCompileGSharpNet11(`sealed interface SrcIface { }
class SrcImpl : SrcIface { }
func Check(@Oblivious x SrcIface) int32 {
    return switch x {
        case _ is SrcImpl: 1
    }
}
`, "r3-src-plat-iface", executable: false, Array.Empty[string]())
        Assert.NotEqual(0, srcPlatIfaceCode)
        Assert.Contains("GS0177", srcPlatIfaceOut, StringComparison.Ordinal)
        Assert.Contains("nil", srcPlatIfaceOut, StringComparison.Ordinal)

        // #2: Concrete source sealed class under a type-parameter bound must require covering the root class.
        let (concreteTpCode, concreteTpOut) = env.TryCompileGSharpNet11(`sealed class ConcreteRoot { }
class ConcreteLeaf : ConcreteRoot { }
func Check[X ConcreteRoot](x X) int32 {
    return switch x {
        case _ is ConcreteLeaf: 1
    }
}
`, "r3-concrete-tp", executable: false, Array.Empty[string]())
        Assert.NotEqual(0, concreteTpCode)
        Assert.Contains("GS0177", concreteTpOut, StringComparison.Ordinal)
        Assert.Contains("ConcreteRoot", concreteTpOut, StringComparison.Ordinal)

        // #3: Inexact CLR projection for symbolic function type `() -> List[X]` must NOT discard IntFuncLeaf.
        let (funcProjCode, funcProjOut) = env.TryCompileGSharpNet11(`import System.Collections.Generic
import Round3Closed6361
func Check[X any](r FuncRoot[() -> List[X]]) int32 {
    return switch r {
        case _ is FuncAny[() -> List[X]]: 1
    }
}
`, "r3-func-proj", executable: false, []string{r3Lib})
        Assert.NotEqual(0, funcProjCode)
        Assert.Contains("GS0177", funcProjOut, StringComparison.Ordinal)
        Assert.Contains("IntFuncLeaf", funcProjOut, StringComparison.Ordinal)

        // #4: Incomplete metadata discovery (MissingDep6361 omitted) requires base/default, while still rejecting derivation.
        let (incompSwitchCode, incompSwitchOut) = env.TryCompileGSharpNet11(`import IncompleteClosed6361
func Check[X any](r DepRoot[X]) int32 {
    return switch r {
        case _ is DepAny[X]: 1
    }
}
`, "r3-incomp-switch", executable: false, []string{incompleteLib})
        Assert.NotEqual(0, incompSwitchCode)
        Assert.Contains("GS0177", incompSwitchOut, StringComparison.Ordinal)

        let (incompDeriveCode, incompDeriveOut) = env.TryCompileGSharpNet11(`import IncompleteClosed6361
class BadSub : DepRoot[int32] { }
`, "r3-incomp-derive", executable: false, []string{incompleteLib})
        Assert.NotEqual(0, incompDeriveCode)
        Assert.Contains("GS0181", incompDeriveOut, StringComparison.Ordinal)

        // #7: Failed comparison on a 22-class deep chain must stay linear, not exponential.
        // ADR-0238: the work is measured in compiler events, not elapsed time.
        var deepFailCode = 0
        var deepFailOut = string.Empty
        let deepCounters = CompilerEventRecorder.Measure(
            "issue6361-deep-fail",
            () -> {
                let deepFail = env.TryCompileGSharpNet11(`import Round3Closed6361
func Check(x DeepRoot) int32 {
    return switch x {
        case _ is IOut[string]: 1
    }
}
`, "r3-deep-fail", executable: false, []string{r3Lib})
                deepFailCode = deepFail.Code
                deepFailOut = deepFail.Output
            }
        )
        Assert.NotEqual(0, deepFailCode)
        Assert.Contains("GS0177", deepFailOut, StringComparison.Ordinal)
        let deepChecks = deepCounters.GetValueOrDefault("exhaustiveness.assignability-checks")
        Assert.True(deepChecks > 0 && deepChecks <= 64, "Deep ancestry check made $deepChecks assignability checks.")

        // Positive controls covering #1 (with nil arm), #2 (covering ConcreteRoot), #4 (covering DepRoot),
        // #5 (dependent bounds F[X GateBase, Y X]), #6 (IOut[System.Array] and IOut[IReadOnlyList[object]]),
        // #7 (IOut[C0] covering IOut<C21>), and #8 (transitive source interface IChild : ILocal : IImported).
        let okProg = env.CompileGSharpNet11(`import System
import System.Collections.Generic
import Round3Closed6361
import IncompleteClosed6361

abstract sealed class SrcRoot { }
class SrcA : SrcRoot { }
class SrcB : SrcRoot { }

sealed class ConcreteRoot { }
class ConcreteLeaf : ConcreteRoot { }

interface ILocal : IImported { }
interface IChild : ILocal { }
class SourceImpl : IChild { }

func CheckSrcPlatform(@Oblivious x SrcRoot) int32 {
    return switch x {
        case _ is SrcA: 1
        case _ is SrcB: 2
        case nil: 3
    }
}

func CheckConcreteTp[X ConcreteRoot](x X) int32 {
    return switch x {
        case _ is ConcreteLeaf: 4
        case _ is ConcreteRoot: 5
    }
}

func CheckIncompleteWithBase[X any](r DepRoot[X]) int32 {
    return switch r {
        case _ is DepAny[X]: 6
        case _ is DepRoot[X]: 7
    }
}

func CheckDependent[X GateBase, Y X](x Y) int32 {
    return switch x {
        case _ is GateA: 8
        case _ is GateB: 9
    }
}

func CheckDependentSame[X GateBase, Y X](x Y) int32 {
    return switch x {
        case _ is X: 10
    }
}

func CheckArrayBase(x ArrIfaceRoot) int32 {
    return switch x {
        case _ is IOut[Array]: 11
    }
}

func CheckArrayIface(x ArrIfaceRoot) int32 {
    return switch x {
        case _ is IOut[IReadOnlyList[object]]: 12
    }
}

func CheckDeepOk(x DeepRoot) int32 {
    return switch x {
        case _ is IOut[C0]: 13
    }
}

func CheckTransIface(x TransIfaceRoot[IChild]) int32 {
    return switch x {
        case _ is IOut[IImported]: 14
    }
}

func CheckTransClass(x TransIfaceRoot[SourceImpl]) int32 {
    return switch x {
        case _ is IOut[IImported]: 15
    }
}

Console.WriteLine(CheckSrcPlatform(nil))
Console.WriteLine(CheckConcreteTp[ConcreteRoot](ConcreteRoot()))
Console.WriteLine(CheckIncompleteWithBase[string](DepAny[string]()))
Console.WriteLine(CheckDependent[GateBase, GateA](GateA()))
Console.WriteLine(CheckDependentSame[GateBase, GateB](GateB()))
Console.WriteLine(CheckArrayBase(ArrIfaceLeaf()))
Console.WriteLine(CheckArrayIface(ArrIfaceLeaf()))
Console.WriteLine(CheckDeepOk(DeepLeaf()))
Console.WriteLine(CheckTransIface(TransIfaceLeaf[IChild]()))
Console.WriteLine(CheckTransClass(TransIfaceLeaf[SourceImpl]()))
`, "r3-all-ok", executable: true, []string{r3Lib, incompleteLib})
        IlVerifier.Verify(okProg, []string{r3Lib, incompleteLib})
        Assert.Equal("3\n5\n6\n8\n10\n11\n12\n13\n14\n15\n", env.RunExecutable(okProg))
    }

    @Fact
    func Round3HighFindings_GenericBaseIdentityPlatformConcreteRootAndNullableGenericStruct_Verified() {
        using let env = ClosedInteropEnv("cs15-round4-high")
        let csLib = env.CompileCSharp15(`using System.Collections.Generic;
namespace Round4Closed6361 {
    public closed class KvpRoot<T> { }
    public sealed class KvpAny<T> : KvpRoot<T> { }
    public sealed class KvpSpecial : KvpRoot<KeyValuePair<string, int>?> { }
}
`, "Round4Closed6361")

        // Finding #1: `case _ is Root[int32]` must NOT count as covering `Root[X]` (constructed identity mismatch).
        let (genBaseCode, genBaseOut) = env.TryCompileGSharpNet11(`abstract sealed class GenRoot[T any] { }
class GenLeaf[T any] : GenRoot[T] { }
func Check[X any](r GenRoot[X]) int32 {
    return switch r {
        case _ is GenRoot[int32]: 1
    }
}
`, "r4-gen-base-mismatch", executable: false, Array.Empty[string]())
        Assert.NotEqual(0, genBaseCode)
        Assert.Contains("GS0177", genBaseOut, StringComparison.Ordinal)

        // Finding #2: `@Oblivious` concrete `sealed class Root` must require covering `Root` alongside `Leaf` and `nil`.
        let (platConcreteCode, platConcreteOut) = env.TryCompileGSharpNet11(`sealed class ConcreteRoot { }
class ConcreteLeaf : ConcreteRoot { }
func Check(@Oblivious x ConcreteRoot) int32 {
    return switch x {
        case _ is ConcreteLeaf: 1
        case nil: 2
    }
}
`, "r4-plat-concrete-root", executable: false, Array.Empty[string]())
        Assert.NotEqual(0, platConcreteCode)
        Assert.Contains("GS0177", platConcreteOut, StringComparison.Ordinal)
        Assert.Contains("ConcreteRoot", platConcreteOut, StringComparison.Ordinal)

        // Finding #3: `Root[KeyValuePair[string, X]?]` must NOT erase `X` to `object` and discard `KvpSpecial`.
        let (kvpCode, kvpOut) = env.TryCompileGSharpNet11(`import System.Collections.Generic
import Round4Closed6361
func Check[X any](r KvpRoot[KeyValuePair[string, X]?]) int32 {
    return switch r {
        case _ is KvpAny[KeyValuePair[string, X]?]: 1
    }
}
`, "r4-kvp-nullable", executable: false, []string{csLib})
        Assert.NotEqual(0, kvpCode)
        Assert.Contains("GS0177", kvpOut, StringComparison.Ordinal)
        Assert.Contains("KvpSpecial", kvpOut, StringComparison.Ordinal)

        // Positive controls: matching `GenRoot[X]`, covering `ConcreteRoot` + `nil`, and impossible `KeyValuePair[string, double]?`.
        let okProg = env.CompileGSharpNet11(`import System
import System.Collections.Generic
import Round4Closed6361

abstract sealed class GenRoot[T any] { }
class GenLeaf[T any] : GenRoot[T] { }

sealed class ConcreteRoot { }
class ConcreteLeaf : ConcreteRoot { }

func CheckGenRootOk[X any](r GenRoot[X]) int32 {
    return switch r {
        case _ is GenRoot[X]: 1
    }
}

func CheckPlatConcreteOk(@Oblivious x ConcreteRoot) int32 {
    return switch x {
        case _ is ConcreteLeaf: 2
        case _ is ConcreteRoot: 3
        case nil: 4
    }
}

func CheckKvpImpossible(r KvpRoot[KeyValuePair[string, float64]?]) int32 {
    return switch r {
        case _ is KvpAny[KeyValuePair[string, float64]?]: 5
    }
}

Console.WriteLine(CheckGenRootOk[string](GenLeaf[string]()))
Console.WriteLine(CheckPlatConcreteOk(ConcreteRoot()))
Console.WriteLine(CheckPlatConcreteOk(nil))
Console.WriteLine(CheckKvpImpossible(KvpAny[KeyValuePair[string, float64]?]()))
`, "r4-all-ok", executable: true, []string{csLib})
        IlVerifier.Verify(okProg, []string{csLib})
        Assert.Equal("1\n3\n4\n5\n", env.RunExecutable(okProg))
    }

    shared {
        private const ClosedFixtureSource string = `using System;
using System.Runtime.CompilerServices;

[assembly: InternalsVisibleTo("ClosedFriendConsumer")]

namespace ClosedFixture6361 {
    public closed class GateState { }
    public sealed class Closed : GateState { }
    public sealed class Open : GateState {
        public int Percent { get; }
        public Open(int percent) => Percent = percent;
    }

    public closed class EmptyClosed { }

    public closed class TransitiveBase { }
    public closed class MidClosed : TransitiveBase { }
    public sealed class LeafUnderMid : MidClosed { }
    public class OpenMid : TransitiveBase { }
    public sealed class LeafUnderOpen : OpenMid { }

    public closed class HasInternal {
        public static HasInternal CreateInternal() => new IntSub();
    }
    public sealed class PubSub : HasInternal { }
    internal sealed class IntSub : HasInternal { }

    public closed class GenericClosed<T> { }
    public sealed class GenLeaf<U> : GenericClosed<U> { }
    public sealed class ArrLeaf<V> : GenericClosed<V[]> { }
    public sealed class IntLeaf : GenericClosed<int> { }
}
`

        private func VerifyEmittedClosedMetadata(
            assemblyPath string,
            fullName string,
            expectClosed bool,
            expectCfrOnCtors bool,
            expectedDerived []string
        ) {
            let bytes = File.ReadAllBytes(assemblyPath)
            using let pe = PEReader(System.Collections.Immutable.ImmutableArray.Create(bytes))
            let reader = pe.GetMetadataReader()
            var targetHandle = default(TypeDefinitionHandle)
            for tdHandle in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(tdHandle)
                let ns = reader.GetString(td.Namespace)
                let name = reader.GetString(td.Name)
                let combined = if string.IsNullOrEmpty(ns) { name } else { ns + "." + name }
                if combined == fullName {
                    targetHandle = tdHandle
                    break
                }
            }
            Assert.False(targetHandle.IsNil, "Type '$fullName' not found in '$assemblyPath'.")
            let targetDef = reader.GetTypeDefinition(targetHandle)
            var foundIsClosed = false
            var decodedDerived = System.Collections.Immutable.ImmutableArray[string].Empty
            for caHandle in reader.GetCustomAttributes(targetHandle) {
                let ca = reader.GetCustomAttribute(caHandle)
                if GetCustomAttributeFullName(reader, ca) == ClosedTypeMetadata.AttributeFullName {
                    foundIsClosed = true
                    Assert.True(
                        ClosedTypeMetadata.TryDecodeDerivedTypesBlob(
                            reader.GetBlobBytes(ca.Value),
                            out var hasProp,
                            out decodedDerived
                        )
                    )
                    Assert.True(hasProp)
                }
            }
            Assert.Equal(expectClosed, foundIsClosed)
            if expectClosed {
                Assert.True((targetDef.Attributes & TypeAttributes.Abstract) != 0)
                Assert.True((targetDef.Attributes & TypeAttributes.Sealed) == 0)
                Assert.Equal(expectedDerived, decodedDerived.ToArray())
            }
            var ctorCount = 0
            for mdHandle in targetDef.GetMethods() {
                let md = reader.GetMethodDefinition(mdHandle)
                if reader.GetString(md.Name) != ".ctor" {
                    continue
                }
                ctorCount++
                var hasClosedCfr = false
                for caHandle in reader.GetCustomAttributes(mdHandle) {
                    let ca = reader.GetCustomAttribute(caHandle)
                    if GetCustomAttributeFullName(reader, ca) == CompilerFeatureRequiredMetadata.AttributeFullName &&
                        CompilerFeatureRequiredMetadata.TryDecodeBlob(
                            reader.GetBlobBytes(ca.Value),
                            out var featureName,
                            out var isOptional
                        ) &&
                        !isOptional &&
                        featureName == ClosedTypeMetadata.ClosedClassesFeatureName {
                        hasClosedCfr = true
                    }
                }
                Assert.Equal(expectCfrOnCtors, hasClosedCfr)
            }
            Assert.True(ctorCount > 0)
        }

        private func GetCustomAttributeFullName(reader MetadataReader, ca CustomAttribute) string {
            if ca.Constructor.Kind == HandleKind.MemberReference {
                let mref = reader.GetMemberReference(cast[MemberReferenceHandle](ca.Constructor))
                if mref.Parent.Kind == HandleKind.TypeReference {
                    let tref = reader.GetTypeReference(cast[TypeReferenceHandle](mref.Parent))
                    return reader.GetString(tref.Namespace) + "." + reader.GetString(tref.Name)
                }
            }
            return string.Empty
        }
    }

    private class ClosedInteropEnv : IDisposable {
        internal init(prefix string) {
            DirectoryPath = Path.Combine(
                AppContext.BaseDirectory,
                "out",
                "test-artifacts",
                prefix + "-" + Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(DirectoryPath)
            Net11RefPaths = LocateNet11ReferencePaths()
            CscPath = LocateNet11CscDll()
        }

        internal prop DirectoryPath string
        internal prop Net11RefPaths []string
        internal prop CscPath string

        internal func CompileCSharp15(
            source string,
            assemblyName string,
            executable bool = false,
            warnAsError bool = false,
            references []?string = nil
        ) string {
            let (code, output) = TryCompileCSharp15(source, assemblyName, executable, warnAsError, references)
            Assert.True(code == 0, output)
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            if executable {
                WriteRuntimeConfig(outputPath)
            }
            return outputPath
        }

        internal func TryCompileCSharp15(
            source string,
            assemblyName string,
            executable bool = false,
            warnAsError bool = false,
            references []?string = nil
        )(Code int32, Output string) {
            let sourcePath = Path.Combine(DirectoryPath, assemblyName + ".cs")
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            File.WriteAllText(sourcePath, source)
            let rspPath = Path.Combine(DirectoryPath, assemblyName + ".rsp")
            let lines = List[string]{
                if executable { "-target:exe" } else { "-target:library" },
                "-langversion:15",
                "-nullable:enable",
                "-deterministic",
                "-nostdlib+",
                "-out:\"" + outputPath + "\""
            }
            if warnAsError {
                lines.Add("-warnaserror+")
            }
            for refPath in Net11RefPaths {
                lines.Add("-r:\"" + refPath + "\"")
            }
            if references is {} extraRefs {
                for r in extraRefs {
                    lines.Add("-r:\"" + r + "\"")
                }
            }
            lines.Add("\"" + sourcePath + "\"")
            File.WriteAllLines(rspPath, lines)
            return RunDotnet("exec \"" + CscPath + "\" @\"" + rspPath + "\"")
        }

        internal func CompileGSharpNet11(
            source string,
            name string,
            executable bool,
            references []string,
            extra ...string
        ) string {
            let (code, output) = TryCompileGSharpNet11(source, name, executable, references, extra)
            Assert.True(code == 0, output)
            return Path.Combine(DirectoryPath, name + ".dll")
        }

        internal func TryCompileGSharpNet11(
            source string,
            name string,
            executable bool,
            references []string,
            extra ...string
        )(Code int32, Output string) {
            let sourceFile = Path.Combine(DirectoryPath, name + ".gs")
            File.WriteAllText(sourceFile, source)
            let args = List[string]{
                "/out:" + Path.Combine(DirectoryPath, name + ".dll"),
                if executable { "/target:exe" } else { "/target:library" },
                "/targetframework:net11.0"
            }
            for refPath in Net11RefPaths {
                args.Add("/r:" + refPath)
            }
            for r in references {
                args.Add("/r:" + r)
            }
            for e in extra {
                args.Add(e)
            }
            args.Add(sourceFile)
            using let output = StringWriter()
            let stdout = Console.Out
            let stderr = Console.Error
            Console.SetOut(output)
            Console.SetError(output)
            try {
                return (Program.Main(args.ToArray()), output.ToString())
            } finally {
                Console.SetOut(stdout)
                Console.SetError(stderr)
            }
        }

        internal func CompileGSharpNet10(source string, name string) string {
            let sourceFile = Path.Combine(DirectoryPath, name + ".gs")
            File.WriteAllText(sourceFile, source)
            let outputPath = Path.Combine(DirectoryPath, name + ".dll")
            let args = List[string]{"/out:" + outputPath, "/target:library", "/targetframework:net10.0"}
            for refPath in LocateNet10ReferencePaths() {
                args.Add("/r:" + refPath)
            }
            args.Add(sourceFile)
            using let output = StringWriter()
            let stdout = Console.Out
            let stderr = Console.Error
            Console.SetOut(output)
            Console.SetError(output)
            try {
                let code = Program.Main(args.ToArray())
                Assert.True(code == 0, output.ToString())
            } finally {
                Console.SetOut(stdout)
                Console.SetError(stderr)
            }
            return outputPath
        }

        internal func EmitClosedClassWithoutCfr(assemblyName string) string {
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            let metadata = MetadataBuilder()
            let ilStream = BlobBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.Parse("22222222-3333-4444-5555-666666666666")),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let sysRuntimeRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(11, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objTypeRef = metadata.AddTypeReference(
                sysRuntimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let isClosedTypeRef = metadata.AddTypeReference(
                sysRuntimeRef,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("IsClosedTypeAttribute")
            )
            let voidCtorSig = BlobBuilder()
            BlobEncoder(voidCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (_ ParametersEncoder) -> { }
            )
            let voidCtorSigHandle = metadata.GetOrAddBlob(voidCtorSig)
            let objCtorRef = metadata.AddMemberReference(
                objTypeRef,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle
            )
            let isClosedCtorRef = metadata.AddMemberReference(
                isClosedTypeRef,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle
            )
            let methodBodyEncoder = MethodBodyStreamEncoder(ilStream)
            let EmitChainingCtor = func(baseCtor EntityHandle) int32 {
                let il = InstructionEncoder(BlobBuilder())
                il.LoadArgument(0)
                il.OpCode(ILOpCode.Call)
                il.Token(baseCtor)
                il.OpCode(ILOpCode.Ret)
                return methodBodyEncoder.AddMethodBody(il, maxStack: 1)
            }

            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let baseBody = EmitChainingCtor(objCtorRef)
            let baseCtorDef = metadata.AddMethodDefinition(
                MethodAttributes.Family |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle,
                baseBody,
                MetadataTokens.ParameterHandle(1)
            )
            let baseTypeDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
                metadata.GetOrAddString(assemblyName),
                metadata.GetOrAddString("NoCfrClosed"),
                objTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                baseCtorDef
            )
            let attrBlob = BlobBuilder()
            attrBlob.WriteUInt16(0x0001)
            attrBlob.WriteUInt16(1)
            attrBlob.WriteByte(0x54)
            attrBlob.WriteByte(0x1D)
            attrBlob.WriteByte(0x50)
            attrBlob.WriteSerializedString("DerivedTypes")
            attrBlob.WriteInt32(2)
            attrBlob.WriteSerializedString(assemblyName + ".LeafA")
            attrBlob.WriteSerializedString(assemblyName + ".LeafB")
            metadata.AddCustomAttribute(baseTypeDef, isClosedCtorRef, metadata.GetOrAddBlob(attrBlob))

            let leafABody = EmitChainingCtor(baseCtorDef)
            let leafACtorDef = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle,
                leafABody,
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
                metadata.GetOrAddString(assemblyName),
                metadata.GetOrAddString("LeafA"),
                baseTypeDef,
                MetadataTokens.FieldDefinitionHandle(1),
                leafACtorDef
            )

            let leafBBody = EmitChainingCtor(baseCtorDef)
            let leafBCtorDef = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle,
                leafBBody,
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
                metadata.GetOrAddString(assemblyName),
                metadata.GetOrAddString("LeafB"),
                baseTypeDef,
                MetadataTokens.FieldDefinitionHandle(1),
                leafBCtorDef
            )

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                ilStream
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            using let fs = File.Create(outputPath)
            peBlob.WriteContentTo(fs)
            return outputPath
        }

        internal func RunExecutable(executablePath string) string {
            let (code, output) = RunDotnet("\"" + executablePath + "\"")
            Assert.True(code == 0, output)
            return output
        }

        func Dispose() {
            try {
                if Directory.Exists(DirectoryPath) {
                    Directory.Delete(DirectoryPath, recursive: true)
                }
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        private func WriteRuntimeConfig(assemblyPath string) {
            let configPath = Path.ChangeExtension(assemblyPath, ".runtimeconfig.json")
            File.WriteAllText(configPath, `{
  "runtimeOptions": {
    "tfm": "net11.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "11.0.0"
    }
  }
}`)
        }

        private func RunDotnet(arguments string)(Code int32, Output string) {
            let info = ProcessStartInfo("dotnet", arguments){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
            using let process = Process.Start(info)!!
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            process.WaitForExit()
            return (process.ExitCode, ProgramOutput.Text(stdout + stderr))
        }

        shared {
            private func CandidateDotnetRoots() List[string] {
                let candidates = List[string]()
                let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
                if !string.IsNullOrEmpty(dotnetRoot) {
                    candidates.Add(dotnetRoot)
                }
                let processPath = Environment.ProcessPath
                if !string.IsNullOrEmpty(processPath) {
                    let processDir = Path.GetDirectoryName(processPath)
                    if !string.IsNullOrEmpty(processDir) {
                        candidates.Add(processDir)
                    }
                }
                candidates.Add("/usr/local/share/dotnet")
                candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
                candidates.Add("/usr/share/dotnet")
                return candidates
            }

            private func LocateNet10ReferencePaths() []string {
                let home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                let nugetRoot = Path.Combine(home, ".nuget", "packages", "microsoft.netcore.app.ref")
                if Directory.Exists(nugetRoot) {
                    for dir in Directory
                        .GetDirectories(nugetRoot, "10.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let refDir = Path.Combine(dir, "ref", "net10.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                for root in CandidateDotnetRoots() {
                    let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                    if !Directory.Exists(packRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(packRoot, "10.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let refDir = Path.Combine(dir, "ref", "net10.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 10 reference assemblies.")
            }

            private func LocateNet11ReferencePaths() []string {
                for root in CandidateDotnetRoots() {
                    let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                    if !Directory.Exists(packRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(packRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let refDir = Path.Combine(dir, "ref", "net11.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
            }

            private func LocateNet11CscDll() string {
                for root in CandidateDotnetRoots() {
                    let sdkRoot = Path.Combine(root, "sdk")
                    if !Directory.Exists(sdkRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(sdkRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let csc = Path.Combine(dir, "Roslyn", "bincore", "csc.dll")
                        if File.Exists(csc) {
                            return csc
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 csc.dll.")
            }
        }
    }
}
