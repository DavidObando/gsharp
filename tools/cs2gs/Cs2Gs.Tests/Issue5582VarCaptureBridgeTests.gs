// <copyright file="Issue5582VarCaptureBridgeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Linq
import Xunit

/// Issue #5582: a `var` pattern capture has the G# type of the value that the pattern matches. C# types
/// the capture `T?`, so a switch arm (`var c =>`) and a `case var c:` label bridged `Take(c!!)` and threw
/// where C# passes the null on, while `x is var c` passed `c` unbridged. Now one decision covers each form,
/// each property subpattern and each conjunction: the capture is non-null exactly when its input is non-null
/// in the emitted G#. A capture of a nullable or widened input keeps its bridge, also in the `is var` form.
/// @remarks Mutation witnesses (ADR-0154): on 24bb628bb (before this fix) and with
/// `TryGetVarCaptureStaticNonNull` always `false`, the switch-arm and case-label rows emit `c!!` and the
/// translated program throws `NullReferenceException`. On 24bb628bb, and with the decision limited to
/// native `is` bindings, to the scrutinee, or to a capture outside a conjunction, a control row emits
/// `Take(m)` or `Take(c)` with a `Node?` capture, which does not bind (GS0154). Without the type-test rule
/// for a conjunction, `o is Node and var c` emits a redundant `c!!`.
/// Without the emitted-type check, the by-ref rows do not bind; with it only on the capture's own input, the
/// composed by-ref row does not bind.
/// Without `IsNilableOnlyInEmittedGSharp`, the nullable-return and target rows emit `return c!!` or
/// `pair = (c!!, 0)` and throw.
/// Without the slot-chain projection (#5656), a capture whose scrutinee mentions a G#-only `T?` value in an
/// argument or unused type-parameter slot (`LookupArm`, `LookupCase`, `PairArm`, `SecondArm`) emits a throwing
/// `!!`, and an `is var` or nullable-target capture over a generic member read (`ResultIs`, `NullArmReturn`,
/// `BoxArm`) fails to bind (`GS0154`) or throws `NullReferenceException`.
/// The deconstruction row throws `NullReferenceException` when #5598's bridge also asserts a store into a
/// local with no recorded storage, or records an explicit `Node?` local as non-null.
open class Issue5582VarCaptureBridgeTests {
    /// The issue's repro: a `var` capture of a non-null parameter, in the `is`, switch-arm and case-label
    /// forms, takes the null on as C# does.
    @Fact
    func AVarCaptureOfANonNullInput_PassesTheNullOnInEveryForm() {
        let printed = Translate(`
#nullable enable
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class P
    {
        public static string Is(Node p) => p is var captured ? new Sink().Take(captured) : "none";
        public static string Arm(Node q) => q switch { var c => new Sink().Take(c) };
        public static string Case(Node r)
        {
            switch (r)
            {
                case var c: return new Sink().Take(c);
            }
        }
        public static string And(Node s) => s is (var c and _) ? new Sink().Take(c) : "none";
        public static string Typed(object? o) => o is Node and var c ? new Sink().Take(c) : "none";
        public static string Run() =>
            Is(default(Node)!) + " " + Arm(default(Node)!) + " " + Case(default(Node)!) + " " + And(default(Node)!) +
            " " + Typed(new Node());
    }
}`)
        Assert.Contains("case var c: Sink().Take(c)\n", printed)
        Assert.Contains("return Sink().Take(c)\n", printed)
        Assert.DoesNotContain("!!", printed)
        RunsAs(printed, "taken taken taken taken taken")
    }

    /// A `var` capture in a property subpattern, at the top level and nested, has the type of the member
    /// that it reads. A member that stays non-null passes the null on in each form.
    @Fact
    func AVarCaptureOfANonNullMember_PassesTheNullOnInEveryForm() {
        let printed = Translate(`
#nullable enable
namespace Demo
{
    public class Node { }
    public class Holder
    {
        public Holder(Node child, Holder? inner) { Child = child; Inner = inner; }
        public Node Child { get; }
        public Holder? Inner { get; }
    }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class P
    {
        public static string Is(Holder h) => h is { Child: var c } ? new Sink().Take(c) : "none";
        public static string Arm(Holder h) => h switch { { Child: var c } => new Sink().Take(c), _ => "none" };
        public static string Case(Holder h)
        {
            switch (h)
            {
                case { Child: var c }: return new Sink().Take(c);
                default: return "none";
            }
        }
        public static string NestedIs(Holder h) => h is { Inner: { Child: var c } } ? new Sink().Take(c) : "none";
        public static string NestedArm(Holder h) => h switch { { Inner: { Child: var c } } => new Sink().Take(c), _ => "none" };
        public static string TypedArm(Holder h) => h switch { Holder { Child: var c } => new Sink().Take(c) };
        static Holder Make() => new Holder(default(Node)!, new Holder(default(Node)!, null));
        public static string Run() =>
            Is(Make()) + " " + Arm(Make()) + " " + Case(Make()) + " " + NestedIs(Make()) + " " + NestedArm(Make()) + " " +
            TypedArm(Make());
    }
}`)
        Assert.Contains("prop Child Node {", printed)
        Assert.Contains("case { Inner: { Child: var c } }: Sink().Take(c)\n", printed)
        Assert.DoesNotContain("!!", printed)
        RunsAs(printed, "taken taken taken taken taken taken")
    }

    /// Control: a capture of a `Node?` parameter or member has the type `Node?`, so each form keeps the
    /// bridge into the non-null parameter. The `is var` form bridged nothing before this fix.
    @Fact
    func AVarCaptureOfANullableInput_KeepsTheBridgeInEveryForm() {
        let printed = Translate(`
#nullable enable
namespace Demo
{
    public class Node { }
    public class Holder { public Node? Maybe { get; set; } }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class P
    {
        public static string Is(Node? p) => p is var captured ? new Sink().Take(captured!) : "none";
        public static string Arm(Node? q) => q switch { var c => new Sink().Take(c!) };
        public static string Case(Node? r)
        {
            switch (r)
            {
                case var c: return new Sink().Take(c!);
            }
        }
        public static string MemberIs(Holder h) => h is { Maybe: var m } ? new Sink().Take(m!) : "none";
        public static string MemberArm(Holder h) => h switch { { Maybe: var m } => new Sink().Take(m!) };
        public static string TypedArm(Holder h) => h switch { Holder { Maybe: var m } => new Sink().Take(m!) };
        public static string And(Node? s) => s is (var c and _) ? new Sink().Take(c!) : "none";
        public static string NotNullArm(Node? t) => t switch { not null and var c => new Sink().Take(c), _ => "none" };
        public static string Run() =>
            Is(new Node()) + " " + Arm(new Node()) + " " + Case(new Node()) + " " +
            MemberIs(new Holder { Maybe = new Node() }) + " " + MemberArm(new Holder { Maybe = new Node() }) + " " +
            TypedArm(new Holder { Maybe = new Node() }) + " " + And(new Node()) + " " + NotNullArm(new Node());
    }
}`)
        Assert.Contains("if p is var captured { Sink().Take(captured!!) }", printed)
        Assert.Contains("case var c: Sink().Take(c!!)", printed)
        Assert.Contains("return Sink().Take(c!!)", printed)
        Assert.Contains("if h is { Maybe: var m } { Sink().Take(m!!) }", printed)
        Assert.Contains("case { Maybe: var m }: Sink().Take(m!!)", printed)
        Assert.Contains("case Holder { Maybe: var m }: Sink().Take(m!!)", printed)
        Assert.Contains("if s is (var c and _) { Sink().Take(c!!) }", printed)
        Assert.Contains("case not nil and var c: Sink().Take(c!!)", printed)
        RunsAs(printed, "taken taken taken taken taken taken taken taken")
    }

    /// Control: in a nullable-oblivious file, cs2gs widens a parameter that a null test and a null store
    /// make maybe-null. The capture of the widened `Node?` input keeps its bridge into `List[Node].Add`.
    @Fact
    func AVarCaptureOfAWidenedInput_KeepsTheBridgeInEveryForm() {
        let printed = Translate(`
using System.Collections.Generic;
namespace Demo
{
    public class Node { }
    public static class P
    {
        static Node Field;
        static readonly List<Node> Items = new List<Node>();
        public static int Is(Node p) { if (p == null) { Field = p; } if (p is var captured) { Items.Add(captured); } return Items.Count; }
        public static int Arm(Node q) { if (q == null) { Field = q; } return q switch { var c => Items.IndexOf(c) + 2 }; }
        public static int Case(Node r)
        {
            if (r == null) { Field = r; }
            switch (r)
            {
                case var c: Items.Add(c); return Items.Count;
            }
        }
        public static int Run() => Is(new Node()) + Arm(new Node()) + Case(new Node());
    }
}`)
        Assert.Contains("func Is(p Node?) int32", printed)
        Assert.Contains("Items.Add(captured!!)", printed)
        Assert.Contains("case var c: Items.IndexOf(c!!) + 2", printed)
        Assert.Contains("Items.Add(c!!)", printed)
        RunsAs(printed, "4")
    }

    /// A capture has the type that the translation gives its input. `Volatile.Read(ref cache!)` drops the
    /// by-ref `!`, so G# infers its result from `Dictionary?` (issue #4287) and the receiver of a capture
    /// keeps its `!!` in each form, as the direct receiver does.
    @Fact
    func AVarCaptureOfADroppedByRefSuppression_KeepsItsAssertion() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public static class P
    {
        private static Dictionary<string, int>? cache = new Dictionary<string, int> { ["a"] = 1 };
        static int Arm() => Volatile.Read(ref cache!) switch { var c => c.Count };
        static int Case()
        {
            switch (Volatile.Read(ref cache!))
            {
                case var c: return c.Count;
            }
        }
        static int Is() => Volatile.Read(ref cache!) is var c ? c.Count : -1;
        static int Direct() => Volatile.Read(ref cache!).Count;
        static int ParenArm() => Volatile.Read(ref (cache!)) switch { var p => p.Count };
        static int ParenCase()
        {
            switch (Volatile.Read(ref (cache!)))
            {
                case var q: return q.Count;
            }
        }
        static int ParenDirect() => Volatile.Read(ref (cache!)).Count;
        public static string Run() => Arm() + " " + Case() + " " + Is() + " " + Direct() + " " + ParenArm() + " " +
            ParenCase() + " " + ParenDirect();
    }
}`)
        Assert.Contains("case var c: c!!.Count", printed)
        Assert.Contains("return c!!.Count", printed)
        Assert.Contains("is var c { c!!.Count }", printed)
        Assert.Contains("case var p: p!!.Count", printed)
        Assert.Contains("return q!!.Count", printed)
        RunsAs(printed, "1 1 1 1 1 1 1")
    }

    /// The emitted type of each operand decides a composed input: a conditional or a `??` of two
    /// `Volatile.Read(ref cache!)` calls is `Dictionary?` in G#, so the capture keeps its `!!`, and so does a
    /// `var` local initialized from one call (the same shared classification).
    @Fact
    func AVarCaptureOfAComposedDroppedByRefSuppression_KeepsItsAssertion() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public static class P
    {
        private static Dictionary<string, int>? cache = new Dictionary<string, int> { ["a"] = 1 };
        static int Arm(bool flag) => (flag ? Volatile.Read(ref cache!) : Volatile.Read(ref cache!)) switch { var c => c.Count };
        static int Case(bool flag)
        {
            switch (flag ? Volatile.Read(ref cache!) : Volatile.Read(ref cache!))
            {
                case var c: return c.Count;
            }
        }
        static int Is(bool flag) => (flag ? Volatile.Read(ref cache!) : Volatile.Read(ref cache!)) is var c ? c.Count : -1;
        static int Coalesce() => (Volatile.Read(ref cache!) ?? Volatile.Read(ref cache!)) switch { var c => c.Count };
        static int Local() { var d = Volatile.Read(ref cache!); return d.Count; }
        public static string Run() => Arm(true) + " " + Case(false) + " " + Is(true) + " " + Coalesce() + " " + Local();
    }
}`)
        Assert.Contains("case var c: c!!.Count", printed)
        Assert.Contains("return c!!.Count", printed)
        Assert.Contains("is var c { c!!.Count }", printed)
        Assert.Contains("return d!!.Count", printed)
        RunsAs(printed, "1 1 1 1 1")
    }

    /// A nil-accepting declared slot takes the nil as C# does: a capture, a direct call and a local of a
    /// dropped by-ref suppression returned from a method declared `Dictionary?` are not asserted, so a null
    /// `cache` returns null in each form, as C# does.
    @Fact
    func ADroppedByRefSuppressionIntoANullableReturn_ReturnsTheNull() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public static class P
    {
        private static Dictionary<string, int>? cache;
        static Dictionary<string, int>? IsReturn() { if (Volatile.Read(ref cache!) is var c) return c; return null; }
        static Dictionary<string, int>? ArmReturn() => Volatile.Read(ref cache!) switch { var c => c };
        static Dictionary<string, int>? DirectReturn() => Volatile.Read(ref cache!);
        static Dictionary<string, int>? LocalReturn() { var d = Volatile.Read(ref cache!); return d; }
        static Dictionary<string, int>? SwitchLocalReturn(bool flag)
        {
            var d = flag switch { true => Volatile.Read(ref cache!), _ => Volatile.Read(ref cache!) };
            return d;
        }
        public static string Run() =>
            (IsReturn() == null) + " " + (ArmReturn() == null) + " " + (DirectReturn() == null) + " " + (LocalReturn() == null) +
            " " + (SwitchLocalReturn(true) == null);
    }
}`)
        Assert.DoesNotContain("!!", printed)
        RunsAs(printed, "True True True True True")
    }

    /// A capture of a dropped by-ref suppression is `T?` only in G#, so it takes the target-aware bridge: a
    /// tuple element, a field and a local that accept nil store the null as C# does, and a non-null parameter
    /// is asserted in every form.
    @Fact
    func ADroppedByRefSuppressionCapture_IsBridgedByItsTarget() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public class Holder { public Dictionary<string, int>? Slot; }
    public static class P
    {
        private static Dictionary<string, int>? cache;
        private static Dictionary<string, int>? full = new Dictionary<string, int> { ["a"] = 1 };
        static int Take(Dictionary<string, int> d) => d.Count;
        static bool Tuple()
        {
            if (Volatile.Read(ref cache!) is var c) { (Dictionary<string, int>? d, int n) pair; pair = (c, 0); return pair.d == null; }
            return false;
        }
        static bool Field(Holder h) { if (Volatile.Read(ref cache!) is var c) { h.Slot = c; } return h.Slot == null; }
        static bool Local() { if (Volatile.Read(ref cache!) is var c) { Dictionary<string, int>? x; x = c; return x == null; } return false; }
        static int SinkIs() => Volatile.Read(ref full!) is var c ? Take(c) : -1;
        static int SinkArm() => Volatile.Read(ref full!) switch { var c => Take(c) };
        static int SinkCase() { switch (Volatile.Read(ref full!)) { case var c: return Take(c); } }
        static int SinkLocal() { var d = Volatile.Read(ref full!); return Take(d); }
        public static string Run() =>
            Tuple() + " " + Field(new Holder()) + " " + Local() + " " + SinkIs() + " " + SinkArm() + " " + SinkCase() + " " + SinkLocal();
    }
}`)
        Assert.Contains("pair = (c, 0)\n", printed)
        Assert.Contains("h.Slot = c\n", printed)
        Assert.Contains("x = c\n", printed)
        Assert.Contains("is var c { Take(c!!) }", printed)
        Assert.Contains("case var c: Take(c!!)", printed)
        Assert.Contains("return Take(d!!)", printed)
        RunsAs(printed, "True True True 1 1 1 1")
    }

    /// G# infers a generic result from the arguments that supply it. `Id(Volatile.Read(ref cache!))`,
    /// `First(Volatile.Read(ref cache!))` (`params T[]`), `Get(() => Volatile.Read(ref cache!))` (`Func<T>`)
    /// and `c.Echo()` over a capture are `Dictionary?` in G#, so each switch-arm, `case` and `is var` capture
    /// keeps its `!!` (#5656).
    @Fact
    func AVarCaptureOfAnInferredGenericResult_KeepsItsAssertion() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public static class Ext { public static T Echo<T>(this T value) => value; }
    public static class P
    {
        private static Dictionary<string, int>? cache = new Dictionary<string, int> { ["a"] = 1 };
        static T Id<T>(T x) => x;
        static T First<T>(params T[] xs) => xs[0];
        static T Get<T>(System.Func<T> f) => f();
        static int Arm() => Id(Volatile.Read(ref cache!)) switch { var c => c.Count };
        static int Case()
        {
            switch (Id(Volatile.Read(ref cache!)))
            {
                case var c: return c.Count;
            }
        }
        static int Is() => Id(Volatile.Read(ref cache!)) is var c ? c.Count : -1;
        static int Receiver() => Volatile.Read(ref cache!) is var c ? c.Echo() switch { var e => e.Count } : -1;
        static int ReceiverIs() => Volatile.Read(ref cache!) is var c && c.Echo() is var e ? e.Count : -1;
        static int ParamsArm() => First(Volatile.Read(ref cache!)) switch { var p => p.Count };
        static int ParamsCase()
        {
            switch (First(Volatile.Read(ref cache!)))
            {
                case var q: return q.Count;
            }
        }
        static int ParamsIs() => First(Volatile.Read(ref cache!)) is var p ? p.Count : -1;
        static int CallbackArm() => Get(() => Volatile.Read(ref cache!)) switch { var f => f.Count };
        static int CallbackCase()
        {
            switch (Get(() => Volatile.Read(ref cache!)))
            {
                case var g: return g.Count;
            }
        }
        static int CallbackIs() => Get(() => Volatile.Read(ref cache!)) is var f ? f.Count : -1;
        public static string Run() =>
            Arm() + " " + Case() + " " + Is() + " " + Receiver() + " " + ReceiverIs() + " " + ParamsArm() + " " +
            ParamsCase() + " " + ParamsIs() + " " + CallbackArm() + " " + CallbackCase() + " " + CallbackIs();
    }
}`)
        Assert.Contains("case var c: c!!.Count", printed)
        Assert.Contains("return c!!.Count", printed)
        Assert.Contains("is var c { c!!.Count }", printed)
        Assert.Contains("case var e: e!!.Count", printed)
        Assert.Contains("is var e { e!!.Count }", printed)
        Assert.Contains("case var p: p!!.Count", printed)
        Assert.Contains("return q!!.Count", printed)
        Assert.Contains("is var p { p!!.Count }", printed)
        Assert.Contains("case var f: f!!.Count", printed)
        Assert.Contains("return g!!.Count", printed)
        Assert.Contains("is var f { f!!.Count }", printed)
        RunsAs(printed, "1 1 1 1 1 1 1 1 1 1 1")
    }

    /// With #5601's slot query: a capture of an `[AllowNull]` field typed by an unconstrained `T` has the
    /// emitted type `Node` (the slot stays `Value T`), so it goes into a non-null parameter without `!!`. With
    /// `where T : class` the slot is `T?`, and the capture keeps its bridge.
    @Fact
    func AVarCaptureOfAnAllowNullTypeParameterSlot_FollowsTheEmittedSlot() {
        let printed = Translate(`
#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace Demo
{
    public class Node { public string Name => "node"; }
    public class Box<T>
    {
        public Box(T value) { Value = value; }
        [AllowNull] public T Value;
    }
    public class RefBox<T> where T : class
    {
        public RefBox(T value) { Value = value; }
        [AllowNull] public T Value;
    }
    public static class P
    {
        static string Take(Node n) => n.Name;
        static string Is(Box<Node> b) => b.Value is var c ? Take(c) : "none";
        static string Arm(Box<Node> b) => b switch { { Value: var c } => Take(c), _ => "none" };
        static string RefIs(RefBox<Node> b) => b.Value is var c ? Take(c) : "none";
        static string RefArm(RefBox<Node> b) => b switch { { Value: var c } => Take(c), _ => "none" };
        public static string Run() =>
            Is(new Box<Node>(new Node())) + " " + Arm(new Box<Node>(new Node())) + " " +
            RefIs(new RefBox<Node>(new Node())) + " " + RefArm(new RefBox<Node>(new Node()));
    }
}`)
        Assert.Contains("var Value T\n", printed)
        Assert.Contains("var Value T?", printed)
        Assert.Contains("func Is(b Box[Node]) string -> if b.Value is var c { Take(c) }", printed)
        Assert.Contains("case { Value: var c }: Take(c)\n", printed)
        Assert.Contains("func RefIs(b RefBox[Node]) string -> if b.Value is var c { Take(c!!) }", printed)
        Assert.Contains("case { Value: var c }: Take(c!!)", printed)
        RunsAs(printed, "node node node node")
    }

    /// A value that is `T?` only in G# can flow into a capture through a generic member read (`task.Result`,
    /// also through a local), `await`, `GetAwaiter().GetResult()`, a receiver-dependent method (`box.Get()`), a
    /// block-bodied callback, a generic factory read by a property subpattern, an inferred array element, a
    /// delegate call, and a nest of generic calls. Each switch-arm, `case` and `is var` capture keeps its `!!`
    /// (#5656).
    @Fact
    func AVarCaptureOfAGenericFlow_KeepsItsAssertion() {
        let nested = Nest(8, "Volatile.Read(ref cache!)")
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
namespace Demo
{
    public class Box<T>
    {
        public Box(T value) { Value = value; Items = new T[] { value }; }
        public T Value;
        public T[] Items;
        public T Get() => Value;
        public T[] GetItems<U>() => Items;
        public T this[int index] => Value;
    }
    public static class P
    {
        private static Dictionary<string, int>? cache = new Dictionary<string, int> { ["a"] = 1 };
        static T Id<T>(T x) => x;
        static T Echo<T>(this T x) => x;
        static T Call<T>(System.Func<T> f) => f();
        static T Head<T>(System.Func<(T, int)> f) => f().Item1;
        static Box<T> Wrap<T>(T value) => new Box<T>(value);
        static (Box<T>, int) Pack<T>(T x) => (new Box<T>(x), 0);
        static T Unwrap<T>((T Value, int Tag) p) => p.Value;
        static int LocalResult()
        {
            var task = Task.FromResult(Volatile.Read(ref cache!));
            return (task.Result switch { var l => l.Count }) + (task.Result is var m ? m.Count : -1) - 1;
        }
        static int BlockCallback(bool flag) =>
            (Call(() => { if (flag) { return Volatile.Read(ref cache!); } else { return Volatile.Read(ref cache!); } }) switch { var k => k.Count }) +
            (Call(() => { if (flag) { return Volatile.Read(ref cache!); } else { return Volatile.Read(ref cache!); } }) is var j ? j.Count : -1) - 1;
        static int ReceiverGet() =>
            (Wrap(Volatile.Read(ref cache!)).Get() switch { var g => g.Count }) +
            (Wrap(Volatile.Read(ref cache!)).Get() is var h ? h.Count : -1) - 1;
        static int CapturedTask() =>
            Task.FromResult(Volatile.Read(ref cache!)) is var task ?
                (task.Result switch { var t => t.Count }) + (task.Result is var u ? u.Count : -1) - 1 : -1;
        static int Awaiter() =>
            (Task.FromResult(Volatile.Read(ref cache!)).GetAwaiter().GetResult() switch { var w => w.Count }) +
            (Task.FromResult(Volatile.Read(ref cache!)).GetAwaiter().GetResult() is var x ? x.Count : -1) - 1;
        static int StructSubpatternAwaiter() =>
            Wrap(Task.FromResult(Volatile.Read(ref cache!)).GetAwaiter()) is { Value: var aw } && aw.GetResult() is var awRes ?
                awRes.Count : -1;
        static int ResultArm() => Task.FromResult(Volatile.Read(ref cache!)).Result switch { var r => r.Count };
        static int ResultCase()
        {
            switch (Task.FromResult(Volatile.Read(ref cache!)).Result)
            {
                case var s: return s.Count;
            }
        }
        static int ResultIs() => Task.FromResult(Volatile.Read(ref cache!)).Result is var v ? v.Count : -1;
        static async Task<int> AwaitArm() =>
            ((await Task.FromResult(Volatile.Read(ref cache!))) switch { var a => a.Count }) +
            ((await Task.FromResult(Volatile.Read(ref cache!))) is var d ? d.Count : -1) - 1;
        static int BoxArm() =>
            (Wrap(Volatile.Read(ref cache!)) switch { { Value: var b } => b.Count, _ => -1 }) +
            (Wrap(Volatile.Read(ref cache!)) is { Value: var c } ? c.Count : -1) - 1;
        static int IndexerAndDelegate()
        {
            var read = () => Volatile.Read(ref cache!);
            System.Func<Dictionary<string, int>> alias = read;
            var f1 = true ? read : read;
            var f2 = true ? f1 : f1;
            var pair = (Volatile.Read(ref cache!), 0);
            return (Wrap(Volatile.Read(ref cache!))[0] is var idx ? idx.Count : -1) +
                (Wrap(Volatile.Read(ref cache!))[0] switch { var idxArm => idxArm.Count }) +
                (Wrap(Volatile.Read(ref cache!)).Items[0] switch { var itemArm => itemArm.Count }) +
                (Wrap(Volatile.Read(ref cache!)).Items[0] is var itemIs ? itemIs.Count : -1) +
                (Wrap(Volatile.Read(ref cache!)).Items![0] is var suppItemIs ? suppItemIs.Count : -1) +
                (Wrap(Volatile.Read(ref cache!)).GetItems<int>()[0] is var genItemIs ? genItemIs.Count : -1) +
                (Wrap(Volatile.Read(ref cache!)).Items.Echo()[0] switch { var echoArm => echoArm.Count }) +
                (Wrap(Volatile.Read(ref cache!)).Items.Echo()[0] is var echoIs ? echoIs.Count : -1) +
                (Pack(Volatile.Read(ref cache!)).Item1.Value switch { var packArm => packArm.Count }) +
                (Pack(Volatile.Read(ref cache!)).Item1.Value is var packIs ? packIs.Count : -1) +
                (Head(() => (Volatile.Read(ref cache!), 0)) switch { var headArm => headArm.Count }) +
                (Head(() => (Volatile.Read(ref cache!), 0)) is var headIs ? headIs.Count : -1) +
                (Unwrap(pair) switch { var tupArm => tupArm.Count }) +
                (Unwrap(pair) is var tupIs ? tupIs.Count : -1) +
                (read() is var invoked ? invoked.Count : -1) +
                (alias() is var aliasedInvoked ? aliasedInvoked.Count : -1) +
                (alias() switch { var aliasedArm => aliasedArm.Count }) +
                (f2() is var branchedInvoked ? branchedInvoked.Count : -1) +
                (read() switch { var invokedArm => invokedArm.Count }) - 18;
        }
        static int Nested() => (` + nested + ` switch { var n => n.Count }) + (` + nested + ` is var p ? p.Count : -1) - 1;
        public static string Run() =>
            ResultArm() + " " + ResultCase() + " " + ResultIs() + " " + AwaitArm().Result + " " + BoxArm() + " " +
            Nested() + " " + LocalResult() + " " + BlockCallback(true) + " " + ReceiverGet() + " " + Awaiter() + " " +
            CapturedTask() + " " + IndexerAndDelegate() + " " + StructSubpatternAwaiter();
    }
}`)
        Assert.Contains("case var r: r!!.Count", printed)
        Assert.Contains("return s!!.Count", printed)
        Assert.Contains("is var v { v!!.Count }", printed)
        Assert.Contains("case var a: a!!.Count", printed)
        Assert.Contains("is var d { d!!.Count }", printed)
        Assert.Contains("case { Value: var b }: b!!.Count", printed)
        Assert.Contains("is { Value: var c } { c!!.Count }", printed)
        Assert.Contains("case var n: n!!.Count", printed)
        Assert.Contains("is var p { p!!.Count }", printed)
        Assert.Contains("case var l: l!!.Count", printed)
        Assert.Contains("is var m { m!!.Count }", printed)
        Assert.Contains("case var k: k!!.Count", printed)
        Assert.Contains("is var j { j!!.Count }", printed)
        Assert.Contains("case var g: g!!.Count", printed)
        Assert.Contains("is var h { h!!.Count }", printed)
        Assert.Contains("case var w: w!!.Count", printed)
        Assert.Contains("is var x { x!!.Count }", printed)
        Assert.Contains("case var t: t!!.Count", printed)
        Assert.Contains("is var u { u!!.Count }", printed)
        Assert.Contains("is var idx { idx!!.Count }", printed)
        Assert.Contains("case var idxArm: idxArm!!.Count", printed)
        Assert.Contains("case var itemArm: itemArm!!.Count", printed)
        Assert.Contains("is var itemIs { itemIs!!.Count }", printed)
        Assert.Contains("is var suppItemIs { suppItemIs!!.Count }", printed)
        Assert.Contains("is var genItemIs { genItemIs!!.Count }", printed)
        Assert.Contains("case var echoArm: echoArm!!.Count", printed)
        Assert.Contains("is var echoIs { echoIs!!.Count }", printed)
        Assert.Contains("case var packArm: packArm!!.Count", printed)
        Assert.Contains("is var packIs { packIs!!.Count }", printed)
        Assert.Contains("case var headArm: headArm!!.Count", printed)
        Assert.Contains("is var headIs { headIs!!.Count }", printed)
        Assert.Contains("case var tupArm: tupArm!!.Count", printed)
        Assert.Contains("is var tupIs { tupIs!!.Count }", printed)
        Assert.Contains("is var invoked { invoked!!.Count }", printed)
        Assert.Contains("is var aliasedInvoked { aliasedInvoked!!.Count }", printed)
        Assert.Contains("case var aliasedArm: aliasedArm!!.Count", printed)
        Assert.Contains("case var invokedArm: invokedArm!!.Count", printed)
        Assert.Contains("awRes!!.Count", printed)
        RunsAs(printed, "1 1 1 1 1 1 1 1 1 1 1 1 1")
    }

    /// Issue #5656: the issue's repro and target-aware nullable slots over a generic member read. `LookupArm`,
    /// `LookupCase` and `LookupIs` mention a `T?`-only value in an argument while `Lookup` returns non-null
    /// `Node`, so no `!!` is emitted and a null `Node` is passed on. `ResultArm`, `ResultCase` and `ResultIs`
    /// capture a `Dictionary?` in G#, so a non-null parameter bridges with `c!!` in every form and a nullable
    /// return, field or tuple slot passes a null `cache` through unasserted.
    @Fact
    func TheIssue5656Repro_DecidesEachCaptureByItsEmittedType() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
namespace Demo
{
    public class Node { }
    public class Holder
    {
        public Holder(Node child) { Child = child; }
        public Node Child { get; }
        public Dictionary<string, int>? Slot;
    }
    public class Sink
    {
        public virtual string Take(Node n) => "taken";
        public virtual string TakeD(Dictionary<string, int> d) => d.Count.ToString();
    }
    public static class P
    {
        private static Dictionary<string, int>? cache;
        private static Dictionary<string, int>? full = new Dictionary<string, int> { ["a"] = 1 };
        static Node Lookup(int n) => new Holder(default(Node)!).Child;
        static string LookupArm() => Lookup(Volatile.Read(ref full!).Count) switch { var c => new Sink().Take(c) };
        static string LookupCase() { switch (Lookup(Volatile.Read(ref full!).Count)) { case var c: return new Sink().Take(c); } }
        static string LookupIs() => Lookup(Volatile.Read(ref full!).Count) is var c ? new Sink().Take(c) : "none";
        static string ResultArm() => Task.FromResult(Volatile.Read(ref full!)).Result switch { var c => new Sink().TakeD(c) };
        static string ResultCase() { switch (Task.FromResult(Volatile.Read(ref full!)).Result) { case var c: return new Sink().TakeD(c); } }
        static string ResultIs() => Task.FromResult(Volatile.Read(ref full!)).Result is var c ? new Sink().TakeD(c) : "none";
        static Dictionary<string, int>? NullArmReturn() => Task.FromResult(Volatile.Read(ref cache!)).Result switch { var c => c };
        static Dictionary<string, int>? NullCaseReturn() { switch (Task.FromResult(Volatile.Read(ref cache!)).Result) { case var c: return c; } }
        static Dictionary<string, int>? NullIsReturn() => Task.FromResult(Volatile.Read(ref cache!)).Result is var c ? c : null;
        static bool NullField(Holder h)
        {
            switch (Task.FromResult(Volatile.Read(ref cache!)).Result)
            {
                case var c: h.Slot = c; break;
            }
            return h.Slot == null;
        }
        static bool NullTuple()
        {
            switch (Task.FromResult(Volatile.Read(ref cache!)).Result)
            {
                case var c: (Dictionary<string, int>? d, int n) pair = (c, 0); return pair.d == null;
            }
        }
        public static string Run() =>
            LookupArm() + " " + LookupCase() + " " + LookupIs() + " " +
            ResultArm() + " " + ResultCase() + " " + ResultIs() + " " +
            (NullArmReturn() == null) + " " + (NullCaseReturn() == null) + " " + (NullIsReturn() == null) + " " +
            NullField(new Holder(default(Node)!)) + " " + NullTuple();
    }
}`)
        Assert.Contains("case var c: Sink().Take(c)\n", printed)
        Assert.Contains("return Sink().Take(c)\n", printed)
        Assert.Contains("is var c { Sink().Take(c) }", printed)
        Assert.Contains("case var c: Sink().TakeD(c!!)", printed)
        Assert.Contains("return Sink().TakeD(c!!)", printed)
        Assert.Contains("is var c { Sink().TakeD(c!!) }", printed)
        Assert.Contains("case var c: c\n", printed)
        Assert.Contains("return c\n", printed)
        Assert.Contains("h.Slot = c\n", printed)
        Assert.Contains("= (c, 0)\n", printed)
        RunsAs(printed, "taken taken taken 1 1 1 True True True True True")
    }

    /// A subpattern member whose declared type does not follow the scrutinee's type arguments (`Node Child` of
    /// `Box<T>`) has its own emitted type, so its capture is decided by that member even when `T` is `T?` only
    /// in G#. A null `Child` is passed on as C# does.
    @Fact
    func AVarCaptureOfAFixedMemberOfAGenericFlow_FollowsTheMember() {
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public class Box<T>
    {
        public Box(T value, Node child) { Value = value; Child = child; }
        public T Value;
        public Node Child;
    }
    public class Pair<T, U>
    {
        public Pair(T first, U second) { First = first; Second = second; }
        public T First;
        public U Second;
    }
    public static class P
    {
        private static Dictionary<string, int>? cache;
        static Box<T> Wrap<T>(T value) => new Box<T>(value, default(Node)!);
        static Pair<T, U> MakePair<T, U>(T first, U second) => new Pair<T, U>(first, second);
        static string Arm() => Wrap(Volatile.Read(ref cache!)) switch { { Child: var c } => new Sink().Take(c), _ => "none" };
        static string Case()
        {
            switch (Wrap(Volatile.Read(ref cache!)))
            {
                case { Child: var c }: return new Sink().Take(c);
                default: return "none";
            }
        }
        static string Is() => Wrap(Volatile.Read(ref cache!)) is { Child: var c } ? new Sink().Take(c) : "none";
        static string SecondArm() =>
            MakePair(Volatile.Read(ref cache!), Wrap(0).Child) switch { { Second: var s } => new Sink().Take(s), _ => "none" };
        static string NullableSecondIs(Node? maybe, Pair<int, Node?> pair) =>
            (MakePair(0, maybe) is { Second: var m } ? new Sink().Take(m!) : "none") + " " +
            (pair is { Second: var n } ? new Sink().Take(n!) : "none");
        public static string Run() =>
            Arm() + " " + Case() + " " + Is() + " " + SecondArm() + " " +
            NullableSecondIs(new Node(), new Pair<int, Node?>(0, new Node()));
    }
}`)
        Assert.Contains("case { Child: var c }: Sink().Take(c)\n", printed)
        Assert.Contains("return Sink().Take(c)\n", printed)
        Assert.Contains("is { Child: var c } { Sink().Take(c) }", printed)
        Assert.DoesNotContain("Take(c!!)", printed)
        Assert.DoesNotContain("Take(s!!)", printed)
        Assert.Contains("case { Second: var s }: Sink().Take(s)\n", printed)
        Assert.Contains("is { Second: var m } { Sink().Take(m!!) }", printed)
        Assert.Contains("is { Second: var n } { Sink().Take(n!!) }", printed)
        RunsAs(printed, "taken taken taken taken taken taken")
    }

    /// `??` removes the nil of its left operand, and a switch expression returns its arms, not its governing
    /// expression. So `Id(Volatile.Read(ref cache!) ?? fallback)` and `Id(Volatile.Read(ref cache!) switch
    /// { _ => fallback })` are not `T?` only in G#, and their captures pass a null `fallback` on in every form.
    @Fact
    func AVarCaptureOfACoalescedOrSwitchedGenericFlow_PassesTheNullOn() {
        let printed = Translate(`
#nullable enable
using System.Threading;
namespace Demo
{
    public class Bag { }
    public class Sink { public virtual string Take(Bag b) => "taken"; }
    public static class P
    {
        private static Bag? cache;
        static T Id<T>(T x) => x;
        static string Coalesce(Bag fallback) =>
            Id(Volatile.Read(ref cache!) ?? fallback) is var c ? new Sink().Take(c) : "none";
        static string CoalesceArm(Bag fallback) =>
            Id(Volatile.Read(ref cache!) ?? fallback) switch { var c => new Sink().Take(c) };
        static string Switched(Bag fallback) =>
            Id(Volatile.Read(ref cache!) switch { _ => fallback }) is var d ? new Sink().Take(d) : "none";
        static string SwitchedArm(Bag fallback) =>
            Id(Volatile.Read(ref cache!) switch { _ => fallback }) switch { var d => new Sink().Take(d) };
        public static string Run() =>
            Coalesce(default(Bag)!) + " " + CoalesceArm(default(Bag)!) + " " + Switched(default(Bag)!) + " " +
            SwitchedArm(default(Bag)!);
    }
}`)
        Assert.Contains("Sink().Take(c)", printed)
        Assert.Contains("Sink().Take(d)", printed)
        Assert.DoesNotContain("Take(c!!)", printed)
        Assert.DoesNotContain("Take(d!!)", printed)
        RunsAs(printed, "taken taken taken taken")
    }

    /// A value that is `T?` only in G# passed to a generic call does not make the call's result `T?` when G#
    /// infers the result from another input (`Second(Volatile.Read(ref cache!), node)`,
    /// `Keep(callback, node)`, `Pick<T>(T? ignored, T value)`, `Name<T>(T)` returning `Node`,
    /// `MakePair(Volatile.Read(ref cache!), node).Second`). Every capture form passes a null `Node` on (#5656).
    @Fact
    func AVarCaptureOfAResultThatDoesNotFollowTheInput_PassesTheNullOn() {
        let printed = Translate(`
#nullable enable
using System.Threading;
namespace Demo
{
    public class Node { }
    public class Holder { public Holder(Node child) { Child = child; } public Node Child { get; } }
    public class Pair<T, U> { public Pair(T first, U second) { First = first; Second = second; } public T First; public U Second; }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class P
    {
        private static Node? cache;
        static T Id<T>(T x) => x;
        static U Second<T, U>(T first, U second) => second;
        static Pair<T, U> MakePair<T, U>(T first, U second) => new Pair<T, U>(first, second);
        static Node Name<T>(T x) => new Holder(default(Node)!).Child;
        static T Keep<T, U>(System.Func<T, U> f, T x) => x;
        static T Pick<T>(T? ignored, T value) where T : class => value;
        static T UnwrapSecond<T>((T? Ignored, T Value) p) where T : class => p.Value;
        static string PairIs() =>
            Id(Second(Volatile.Read(ref cache!), new Holder(default(Node)!).Child)) is var c ? new Sink().Take(c) : "none";
        static string PairArm() =>
            Id(Second(Volatile.Read(ref cache!), new Holder(default(Node)!).Child)) switch { var c => new Sink().Take(c) };
        static string NameIs() => Name(Volatile.Read(ref cache!)) is var d ? new Sink().Take(d) : "none";
        static string NameArm() => Name(Volatile.Read(ref cache!)) switch { var d => new Sink().Take(d) };
        static string KeepIs() =>
            Keep((Node _) => Volatile.Read(ref cache!), new Holder(default(Node)!).Child) is var k ? new Sink().Take(k) : "none";
        static string KeepArm() =>
            Keep((Node _) => Volatile.Read(ref cache!), new Holder(default(Node)!).Child) switch { var k => new Sink().Take(k) };
        static string PickIs() => Pick(Volatile.Read(ref cache!), new Holder(default(Node)!).Child) is var q ? new Sink().Take(q) : "none";
        static string PickArm() => Pick(Volatile.Read(ref cache!), new Holder(default(Node)!).Child) switch { var q => new Sink().Take(q) };
        static string TupleWrapperIs()
        {
            var pair = (Volatile.Read(ref cache!), new Holder(default(Node)!).Child);
            return UnwrapSecond(pair) is var tw ? new Sink().Take(tw) : "none";
        }
        static string SecondMemberArm() =>
            Id(MakePair(Volatile.Read(ref cache!), new Holder(default(Node)!).Child).Second) switch { var s => new Sink().Take(s) };
        static string FixedLambdaAliasIs()
        {
            System.Func<Node> fixedRead = () => new Holder(default(Node)!).Child;
            var alias = fixedRead;
            return alias() is var fa ? new Sink().Take(fa) : "none";
        }
        public static string Run() =>
            PairIs() + " " + PairArm() + " " + NameIs() + " " + NameArm() + " " + KeepIs() + " " + KeepArm() + " " +
            PickIs() + " " + PickArm() + " " + TupleWrapperIs() + " " + SecondMemberArm() + " " + FixedLambdaAliasIs();
    }
}`)
        Assert.Contains("is var c { Sink().Take(c) }", printed)
        Assert.Contains("case var c: Sink().Take(c)\n", printed)
        Assert.Contains("is var d { Sink().Take(d) }", printed)
        Assert.Contains("case var d: Sink().Take(d)\n", printed)
        Assert.Contains("is var k { Sink().Take(k) }", printed)
        Assert.Contains("case var k: Sink().Take(k)\n", printed)
        Assert.Contains("is var q { Sink().Take(q) }", printed)
        Assert.Contains("case var q: Sink().Take(q)\n", printed)
        Assert.Contains("is var tw { Sink().Take(tw) }", printed)
        Assert.Contains("case var s: Sink().Take(s)\n", printed)
        Assert.Contains("is var fa { Sink().Take(fa) }", printed)
        RunsAs(printed, "taken taken taken taken taken taken taken taken taken taken taken")
    }

    /// G# infers `Volatile.Read(ref h.Value)` from the emitted storage of `h.Value`, which `[AllowNull]` widens
    /// to `Node?`. The result is `T?` in G#, although no suppression was dropped, so a switch-arm and a
    /// `case` capture keep their `!!`.
    @Fact
    func AVarCaptureOfAByRefReadOfWidenedStorage_KeepsItsAssertion() {
        let printed = Translate(`
#nullable enable
using System.Diagnostics.CodeAnalysis;
using System.Threading;
namespace Demo
{
    public class Node { public string Name => "node"; }
    public class Holder { [AllowNull] public Node Value = new Node(); }
    public static class P
    {
        static T Read<T>(in T value) => value;
        static string Arm(Holder h) => Volatile.Read(ref h.Value) switch { var c => c.Name };
        static string Case(Holder h)
        {
            switch (Volatile.Read(ref h.Value))
            {
                case var d: return d.Name;
            }
        }
        static string InArm(Holder h) => Read(h.Value) switch { var e => e.Name };
        static string InCase(Holder h)
        {
            switch (Read(h.Value))
            {
                case var f: return f.Name;
            }
        }
        static string InIs(Holder h) => Read(h.Value) is var g ? g.Name : "";
        public static string Run() => Arm(new Holder()) + " " + Case(new Holder()) + " " + InArm(new Holder()) +
            " " + InCase(new Holder()) + " " + InIs(new Holder());
    }
}`)
        Assert.Contains("var Value Node?", printed)
        Assert.Contains("case var c: c!!.Name", printed)
        Assert.Contains("return d!!.Name", printed)
        Assert.Contains("case var e: e!!.Name", printed)
        Assert.Contains("return f!!.Name", printed)
        Assert.Contains("g!!.Name", printed)
        RunsAs(printed, "node node node node node")
    }

    /// A by-reference argument at a `T?` parameter (`ref T? ignored`) does not carry its widened storage's
    /// `?` to a `T` result: G# infers `T` from the storage's non-null part, so the capture of the result
    /// follows the other argument and passes the null on in every form, as C# does.
    @Fact
    func AByRefArgumentAtANullableParameter_DoesNotMakeTheResultNilable() {
        let printed = Translate(`
#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace Demo
{
    public class Node { }
    public class Holder { [AllowNull] public Node Value = new Node(); }
    public static class P
    {
        private static Node? cache = new Node();
        static T Pick<T>(ref T? ignored, T value) where T : class => value;
        static T Allow<T>([AllowNull] ref T ignored, T value) where T : class => value;
        static string Take(Node n) => "taken";
        static string Is(Holder h, Node node) => Pick(ref h.Value, node) is var c ? Take(c) : "";
        static string Arm(Holder h, Node node) => Pick(ref h.Value, node) switch { var d => Take(d) };
        static string Case(Holder h, Node node)
        {
            switch (Pick(ref h.Value, node))
            {
                case var e: return Take(e);
            }
        }
        static string SuppressedIs(Node node) => Pick(ref cache!, node) is var f ? Take(f) : "";
        static string SuppressedArm(Node node) => Pick(ref cache!, node) switch { var g => Take(g) };
        static string AllowIs(Holder h, Node node) => Allow(ref h.Value, node) is var i ? Take(i) : "";
        static string AllowArm(Holder h, Node node) => Allow(ref h.Value, node) switch { var j => Take(j) };
        static string AllowCase(Holder h, Node node)
        {
            switch (Allow(ref h.Value, node))
            {
                case var k: return Take(k);
            }
        }
        public static string Run() => Is(new Holder(), default(Node)!) + " " + Arm(new Holder(), default(Node)!) + " " +
            Case(new Holder(), default(Node)!) + " " + SuppressedIs(default(Node)!) + " " +
            SuppressedArm(default(Node)!) + " " + AllowIs(new Holder(), default(Node)!) + " " +
            AllowArm(new Holder(), default(Node)!) + " " + AllowCase(new Holder(), default(Node)!);
    }
}`)
        Assert.Contains("var Value Node?", printed)
        Assert.Contains("Allow[T class](@AllowNull ref ignored T?", printed)
        for capture in[]string{"c", "d", "e", "f", "g", "i", "j", "k"} {
            Assert.DoesNotContain("Take(" + capture + "!!)", printed)
        }
        RunsAs(printed, "taken taken taken taken taken taken taken taken")
    }

    /// The capture query records each expression it decides, so a nest of 24 generic calls or a 24-link
    /// branching callable alias chain over a non-null value translates without asking each inner node again
    /// at each level, and the capture needs no `!!`. Translation only: gsc binds such a nest in exponential
    /// time (#5652).
    @Fact
    func ADeepNestOfGenericCalls_IsDecidedOncePerCall() {
        let callableLocalChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "var f" +
                        i.ToString() +
                        " = flag ? f" +
                        (i - 1).ToString() +
                        " : f" +
                        (i - 1).ToString() +
                        "; "
                )
        )
        let callableCaptureChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "(flag ? f" +
                        (i - 1).ToString() +
                        " : f" +
                        (i - 1).ToString() +
                        ") is var f" +
                        i.ToString() +
                        " && "
                )
        )
        let arrayLocalChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "var a" +
                        i.ToString() +
                        " = flag ? a" +
                        (i - 1).ToString() +
                        " : a" +
                        (i - 1).ToString() +
                        "; "
                )
        )
        let arrayCaptureChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "(flag ? a" +
                        (i - 1).ToString() +
                        " : a" +
                        (i - 1).ToString() +
                        ") is var a" +
                        i.ToString() +
                        " && "
                )
        )
        let tupleLocalChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "var t" +
                        i.ToString() +
                        " = flag ? t" +
                        (i - 1).ToString() +
                        " : t" +
                        (i - 1).ToString() +
                        "; "
                )
        )
        let tupleCaptureChain = String.Concat(
            Enumerable
                .Range(1, 24)
                .Select(
                    (i int32) -> "(flag ? t" +
                        (i - 1).ToString() +
                        " : t" +
                        (i - 1).ToString() +
                        ") is var t" +
                        i.ToString() +
                        " && "
                )
        )
        let printed = TranslateOnly(`
#nullable enable
using System;
using System.Collections.Generic;
using System.Threading;
namespace Demo
{
    public static class P
    {
        private static Dictionary<string, int>? cache;
        static T Id<T>(T x) => x;
        static int Nested() => ` + Nest(24, "new Dictionary<string, int>()") + ` switch { var n => n.Count };
        static int CallableLocalChain(bool flag)
        {
            Func<Dictionary<string, int>> f0 = () => new Dictionary<string, int>();
            ` + callableLocalChain + `return f24() is var cl ? cl.Count : -1;
        }
        static int CallableCaptureChain(bool flag)
        {
            Func<Dictionary<string, int>> f0 = () => new Dictionary<string, int>();
            return ` + callableCaptureChain + `f24() is var cc ? cc.Count : -1;
        }
        static int ArrayLocalChain(bool flag)
        {
            var a0 = new[] { new Dictionary<string, int>() };
            ` + arrayLocalChain + `return a24[0] is var al ? al.Count : -1;
        }
        static int ArrayCaptureChain(bool flag)
        {
            var a0 = new[] { new Dictionary<string, int>() };
            return ` + arrayCaptureChain + `a24[0] is var ac ? ac.Count : -1;
        }
        static int TupleLocalChain(bool flag)
        {
            var t0 = (new Dictionary<string, int>(), 0);
            ` + tupleLocalChain + `return t24.Item1 is var tl ? tl.Count : -1;
        }
        static int TupleCaptureChain(bool flag)
        {
            var t0 = (new Dictionary<string, int>(), 0);
            return ` + tupleCaptureChain + `t24.Item1 is var tc ? tc.Count : -1;
        }
    }
}`)
        Assert.Contains("case var n: n.Count", printed)
        Assert.Contains("is var cl { cl.Count }", printed)
        Assert.Contains("is var cc { cc.Count }", printed)
        Assert.Contains("is var al { al.Count }", printed)
        Assert.Contains("is var ac { ac.Count }", printed)
        Assert.Contains("is var tl { tl.Count }", printed)
        Assert.Contains("is var tc { tc.Count }", printed)
    }

    /// With #5651's by-reference narrowing (#5617): a narrowed `ref` parameter read after an accessor that
    /// gsc counts as a write of by-reference storage is `T?` in G#, so a capture of it keeps its `!!` in
    /// every form. Without the accessor gsc keeps the fact, so the capture is non-null and gets no `!!`.
    @Fact
    func AVarCaptureOfANarrowedByRefParameter_FollowsItsGSharpNarrowing() {
        let printed = Translate(`
#nullable enable
namespace Demo
{
    public class Node { public string Name => "n"; }
    public sealed class Counter { private int count; public int Next => ++count; }
    public static class P
    {
        static string Take(Node n) => n.Name;
        static string ArmAfter(ref Node? s, Counter k) { if (s == null) return "0"; var n = k.Next; return s switch { var a => Take(a) }; }
        static string CaseAfter(ref Node? s, Counter k) { if (s == null) return "0"; var n = k.Next; switch (s) { case var b: return Take(b); } }
        static string IsAfter(ref Node? s, Counter k) { if (s == null) return "0"; var n = k.Next; return s is var c ? Take(c) : ""; }
        static string Arm(ref Node? s) { if (s == null) return "0"; return s switch { var d => Take(d) }; }
        static string Case(ref Node? s) { if (s == null) return "0"; switch (s) { case var e: return Take(e); } }
        static string Is(ref Node? s) { if (s == null) return "0"; return s is var f ? Take(f) : ""; }
        public static string Run()
        {
            Node? x = new Node();
            var k = new Counter();
            return ArmAfter(ref x, k) + CaseAfter(ref x, k) + IsAfter(ref x, k) + Arm(ref x) + Case(ref x) + Is(ref x);
        }
    }
}`)
        Assert.Contains("case var a: Take(a!!)", printed)
        Assert.Contains("return Take(b!!)", printed)
        Assert.Contains("Take(c!!)", printed)
        Assert.Contains("case var d: Take(d)", printed)
        Assert.Contains("return Take(e)", printed)
        Assert.Contains("{ Take(f) }", printed)
        RunsAs(printed, "nnnnnn")
    }

    /// With #5598's store bridge: a deconstruction stores a widened element into a `var` capture or into a
    /// local initialized from one. A capture has no recorded storage, so its store is not bridged (#5605).
    /// The taint widens a local that receives the element, so its store is not bridged either. Each form
    /// stores the null, as C# does, also when the capture's input is non-null.
    @Fact
    func ADeconstructionIntoACaptureOrItsLocal_StoresTheNull() {
        let printed = Translate(`
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
    public static class P
    {
        static Entry Empty() => new Entry(null, 0);
        static string IsLocal(Node q)
        {
            if (q is var c) { var x = c; int i; (x, i) = Empty(); object o = x; return (o == null) + ":" + i; }
            return "none";
        }
        static string CaseLocal(Node q)
        {
            switch (q)
            {
                case var c: var x = c; int i; (x, i) = Empty(); object o = x; return (o == null) + ":" + i;
            }
        }
        static string NewInputCaseLocal()
        {
            switch (new Node())
            {
                case var c: var x = c; int i; (x, i) = Empty(); object o = x; return (o == null) + ":" + i;
            }
        }
        static string MemberLocal(Entry e)
        {
            switch (e)
            {
                case { Item: var c }: var x = c; int i; (x, i) = Empty(); object o = x; return (o == null) + ":" + i;
                default: return "none";
            }
        }
        static string IsCapture(Node q)
        {
            if (q is var c) { int i; (c, i) = Empty(); object o = c; return (o == null) + ":" + i; }
            return "none";
        }
        static string CaseCapture(Node q)
        {
            switch (q)
            {
                case var c: int i; (c, i) = Empty(); object o = c; return (o == null) + ":" + i;
            }
        }
        public static string Run()
        {
            var n = new Node();
            return IsLocal(n) + " " + CaseLocal(n) + " " + NewInputCaseLocal() + " " + MemberLocal(new Entry(n, 1)) + " " +
                IsCapture(n) + " " + CaseCapture(n);
        }
    }
}`)
        Assert.DoesNotContain("Value!!", printed)
        RunsAs(printed, "True:0 True:0 True:0 True:0 True:0 True:0")
    }

    shared {
        private func Translate(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            TranslationTestValidation.AssertBinds(printed)
            return printed
        }

        private func TranslateOnly(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            return GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        }

        // `Id(Id(…inner…))`, `depth` calls deep.
        private func Nest(depth int32, inner string) string -> String.Concat(Enumerable.Repeat("Id(", depth)) +
            inner +
            String(')', depth)

        // Compiles `printed` with gsc, runs `P.Run()` and compares what it prints.
        private func RunsAs(printed string, expected string) -> LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "System.Console.WriteLine(P.Run())",
            expected
        )
    }
}
