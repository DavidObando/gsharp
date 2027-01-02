// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Xunit

// Issue #7284: the expected shapes follow the shapes that C# gives for the same lambda parts.
class Issue7284ExpressionTreeShapeTests {
    @Fact
    func TreesOmitImplicitWideningAndTypeNullValues() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Collections.Generic
import System.Linq.Expressions

open class A {}
class B : A {}
class H {
    var F object?
    prop Q object? { get; set; }
    init() {}
    init(o object) {}
    func Inst(o object?) object? -> o
    shared {
        func O(o object?) object? -> o
        func Arr(a ...object) {}
        func OA(o A) A -> o
    }
}

func S[T Delegate](n string, e Expression[T]) { Console.WriteLine(n + ": " + Dump.D(e.Body)) }
class Dump {
    shared {
        func D(e Expression) string {
            if e is ConstantExpression c { return "Const(" + (c.Value?.ToString() ?? "null") + "," + c.Type.Name + ")" }
            if e is ParameterExpression p { return "Param(" + p.Type.Name + ")" }
            if e is UnaryExpression u { return u.NodeType.ToString() + "<" + u.Type.Name + ">(" + Dump.D(u.Operand) + ")" }
            if e is MethodCallExpression m {
                var s = "Call("
                if m.Object != nil { s = s + Dump.D(m.Object!!) + ";" }
                for a in m.Arguments { s = s + Dump.D(a) + "," }
                return s + ")"
            }
            if e is ConditionalExpression cd { return "Cond<" + cd.Type.Name + ">(" + Dump.D(cd.IfTrue) + "," + Dump.D(cd.IfFalse) + ")" }
            if e is BinaryExpression b { return b.NodeType.ToString() + "<" + b.Type.Name + ">(" + Dump.D(b.Left) + "," + Dump.D(b.Right) + ")" }
            if e is NewExpression n {
                var s = "New("
                for a in n.Arguments { s = s + Dump.D(a) + "," }
                return s + ")"
            }
            if e is NewArrayExpression na {
                var s = "Arr("
                for a in na.Expressions { s = s + Dump.D(a) + "," }
                return s + ")"
            }
            if e is MemberInitExpression mi {
                var s = "Init(" + Dump.D(mi.NewExpression) + ";"
                for bb in mi.Bindings { s = s + Dump.D((bb as MemberAssignment)!!.Expression) + "," }
                return s + ")"
            }
            return e.NodeType.ToString() + "<" + e.Type.Name + ">"
        }
    }
}

func Main() {
    let retref Expression[Func[string, object]] = (s string) -> s
    S[Func[string, object]]("retref", retref)
    let retexp Expression[Func[string, object]] = (s string) -> object(s)
    S[Func[string, object]]("retexp", retexp)
    let retnil Expression[Func[string?]] = () -> nil
    S[Func[string?]]("retnil", retnil)
    let retnilint Expression[Func[int32?]] = () -> nil
    S[Func[int32?]]("retnilint", retnilint)
    let expnil Expression[Func[string?]] = () -> string?(nil)
    S[Func[string?]]("expnil", expnil)
    let cond Expression[Func[bool, string, string?]] = (c bool, s string) -> if c { nil } else { s }
    S[Func[bool, string, string?]]("cond", cond)
    let condi Expression[Func[bool, int32, int32?]] = (c bool, s int32) -> if c { nil } else { s }
    S[Func[bool, int32, int32?]]("condi", condi)
    let call Expression[Func[string, object?]] = (s string) -> H.O(s)
    S[Func[string, object?]]("call", call)
    let callexp Expression[Func[string, object?]] = (s string) -> H.O(object(s))
    S[Func[string, object?]]("callexp", callexp)
    let callb Expression[Func[B, object?]] = (s B) -> H.O(s)
    S[Func[B, object?]]("callb", callb)
    let callup Expression[Func[B, object?]] = (s B) -> H.O(A(s))
    S[Func[B, object?]]("callup", callup)
    let callcast Expression[Func[B, object?]] = (s B) -> H.O(cast[A](s))
    S[Func[B, object?]]("callcast", callcast)
    let calluser Expression[Func[B, A]] = (s B) -> H.OA(s)
    S[Func[B, A]]("calluser", calluser)
    let callnil Expression[Func[object?]] = () -> H.O(nil)
    S[Func[object?]]("callnil", callnil)
    let callbox Expression[Func[int32, object?]] = (s int32) -> H.O(s)
    S[Func[int32, object?]]("callbox", callbox)
    let cov Expression[Func[List[string], string]] = (s List[string]) -> string.Join(",", s)
    S[Func[List[string], string]]("cov", cov)
    let fmt Expression[Func[string, int32, string]] = (s string, n int32) -> string.Format("{0}:{1:D2}", s, object(n))
    S[Func[string, int32, string]]("fmt", fmt)
    let fmt2 Expression[Func[string, int32, string]] = (s string, n int32) -> string.Format("{0}:{1:D2}", s, n)
    S[Func[string, int32, string]]("fmt2", fmt2)
    let arrcov Expression[Func[[]string, object?]] = (s []string) -> H.O(s)
    S[Func[[]string, object?]]("arrcov", arrcov)
    let prm Expression[Action[string, string]] = (a string, b string) -> H.Arr(a, b)
    S[Action[string, string]]("params", prm)
    let ctor Expression[Func[string, H]] = (s string) -> H(s)
    S[Func[string, H]]("ctor", ctor)
    let sb Expression[Func[string, Exception]] = (s string) -> Exception(s, nil)
    S[Func[string, Exception]]("ctorclr", sb)
    let inst Expression[Func[string, H, object?]] = (s string, h H) -> h.Inst(s)
    S[Func[string, H, object?]]("inst", inst)
    let init_ Expression[Func[string, H]] = (s string) -> H() { F = s, Q = s }
    S[Func[string, H]]("init", init_)
    let arr Expression[Func[string, []object]] = (s string) -> []object{s}
    S[Func[string, []object]]("arr", arr)
    let dstr Expression[Func[string?]] = () -> default(string?)
    S[Func[string?]]("dstr", dstr)
    let dint Expression[Func[int32]] = () -> default(int32)
    S[Func[int32]]("dint", dint)
    let dnint Expression[Func[int32?]] = () -> default(int32?)
    S[Func[int32?]]("dnint", dnint)
    let denum Expression[Func[DayOfWeek]] = () -> default(DayOfWeek)
    S[Func[DayOfWeek]]("denum", denum)
    let ddec Expression[Func[decimal]] = () -> default(decimal)
    S[Func[decimal]]("ddec", ddec)
    let dbare Expression[Func[string?]] = () -> default
    S[Func[string?]]("dbare", dbare)
    let dbarei Expression[Func[int32]] = () -> default
    S[Func[int32]]("dbarei", dbarei)
    let dcall Expression[Func[object?]] = () -> H.O(default(string?))
    S[Func[object?]]("callobjdef", dcall)
    let optcast Expression[Func[string, object?]] = (s string) -> H.O(object?(s))
    S[Func[string, object?]]("optcast", optcast)
    let nested Expression[Func[object?]] = () -> object?(string?(nil))
    S[Func[object?]]("nestednil", nested)
    let condref Expression[Func[bool, string, object, object]] = (c bool, s string, o object) -> if c { o } else { s }
    S[Func[bool, string, object, object]]("condref", condref)
    var held = "a"
    let captured Expression[Func[object?]] = () -> H.O(object(held))
    S[Func[object?]]("captured", captured)
    let wide Expression[Func[int32, object?]] = (n int32) -> H.O(checked(object(n)))
    S[Func[int32, object?]]("checkedbox", wide)
}
`, "ExpressionTreeShapes", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "retref: Param(String)\n" +
                "retexp: Convert<Object>(Param(String))\n" +
                "retnil: Const(null,String)\n" +
                "retnilint: Const(null,Nullable`1)\n" +
                "expnil: Const(null,String)\n" +
                "cond: Cond<String>(Const(null,String),Param(String))\n" +
                "condi: Cond<Nullable`1>(Const(null,Nullable`1),Convert<Nullable`1>(Param(Int32)))\n" +
                "call: Call(Param(String),)\n" +
                "callexp: Call(Convert<Object>(Param(String)),)\n" +
                "callb: Call(Param(B),)\n" +
                "callup: Call(Convert<A>(Param(B)),)\n" +
                "callcast: Call(Convert<A>(Param(B)),)\n" +
                "calluser: Call(Param(B),)\n" +
                "callnil: Call(Const(null,Object),)\n" +
                "callbox: Call(Convert<Object>(Param(Int32)),)\n" +
                "cov: Call(Const(,,String),Param(List`1),)\n" +
                "fmt: Call(Const({0}:{1:D2},String),Param(String),Convert<Object>(Param(Int32)),)\n" +
                "fmt2: Call(Const({0}:{1:D2},String),Param(String),Convert<Object>(Param(Int32)),)\n" +
                "arrcov: Call(Param(String[]),)\n" +
                "params: Call(Arr(Param(String),Param(String),),)\n" +
                "ctor: New(Param(String),)\n" +
                "ctorclr: New(Param(String),Const(null,Exception),)\n" +
                "inst: Call(Param(H);Param(String),)\n" +
                "init: Init(New();Param(String),Param(String),)\n" +
                "arr: Arr(Param(String),)\n" +
                "dstr: Const(null,String)\n" +
                "dint: Const(0,Int32)\n" +
                "dnint: Const(null,Nullable`1)\n" +
                "denum: Const(Sunday,DayOfWeek)\n" +
                "ddec: Const(0,Decimal)\n" +
                "dbare: Const(null,String)\n" +
                "dbarei: Const(0,Int32)\n" +
                "callobjdef: Call(Const(null,Object),)\n" +
                "optcast: Call(Convert<Object>(Param(String)),)\n" +
                "nestednil: Const(null,Object)\n" +
                "condref: Cond<Object>(Param(Object),Convert<Object>(Param(String)))\n" +
                "captured: Call(Convert<Object>(MemberAccess<String>),)\n" +
                "checkedbox: Call(Convert<Object>(Param(Int32)),)\n",
            fixture.Run(program)
        )
    }
}
