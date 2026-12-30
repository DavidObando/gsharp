// <copyright file="Issue5144MemberLookupTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// ADR-0209 PR 3a (#5144): handle-backed member-lookup foundations (Q6 name index, Q12 InternalsVisibleTo and
/// accessibility, Q22 delegate Invoke query, Q26 whole-assembly extension-holder index).
open class Issue5144MemberLookupTests {
    @Fact
    func Q6_MemberIndex_PreservesTableOrderAndClassifiesConstructorsOperatorsIndexers() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144Q6 {",
                    "    public class Widget {",
                    "        static Widget() { }",
                    "        public Widget(int count) { Value = count; }",
                    "        public Widget(string label) { Label = label; }",
                    "        public int Value;",
                    "        public string Label;",
                    "        public int Compute(int x) { return x; }",
                    "        public string Compute(string s) { return s; }",
                    "        public int Compute(int x, int y) { return x + y; }",
                    "        public string Title { get; set; }",
                    "        public int this[int index] { get { return index; } }",
                    "        public string this[string key] { get { return key; } }",
                    "        public event EventHandler Changed;",
                    "        public static Widget operator +(Widget a, Widget b) { return a; }",
                    "        public static bool operator ==(Widget a, Widget b) { return object.ReferenceEquals(a, b); }",
                    "        public static bool operator !=(Widget a, Widget b) { return !object.ReferenceEquals(a, b); }",
                    "        public override bool Equals(object o) { return base.Equals(o); }",
                    "        public override int GetHashCode() { return base.GetHashCode(); }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "MemberIndex5144Q6"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("MemberIndex5144Q6")!!
        module.TryGetDefinition("N5144Q6.Widget", out var handle)
        let widget = module.GetTypeSymbol(handle)

        // Repeated reads return the same published index instance.
        Assert.Same(widget.MemberIndex, widget.MemberIndex)

        // Constructors and static constructors preserve table order.
        Assert.Equal(2, widget.Constructors.Length)
        Assert.Equal(
            []string{"System.Int32", "System.String"},
            widget
                .Constructors
                .Select((c MetadataMethodSymbol) -> MetadataTypeKeys.Of(c.Signature.Parameters[0].Type))
                .ToArray()
        )
        Assert.Equal(1, widget.StaticConstructors.Length)
        Assert.Equal(".cctor", widget.StaticConstructors[0].Name)

        // Overloaded methods keep exact table order.
        let computes = widget.GetMethods("Compute")
        Assert.Equal(3, computes.Length)
        Assert.Equal(
            []int32{1, 1, 2},
            computes.Select((m MetadataMethodSymbol) -> m.Signature.Parameters.Length).ToArray()
        )
        Assert.Equal("System.Int32", MetadataTypeKeys.Of(computes[0].Signature.Parameters[0].Type))
        Assert.Equal("System.String", MetadataTypeKeys.Of(computes[1].Signature.Parameters[0].Type))

        // Indexers and operators are classified without eager signature decode.
        Assert.Equal(2, widget.Indexers.Length)
        Assert.Equal(
            []string{"System.Int32", "System.String"},
            widget
                .Indexers
                .Select((p MetadataPropertySymbol) -> MetadataTypeKeys.Of(p.Signature.Parameters[0].Type))
                .ToArray()
        )
        Assert.Equal(
            []string{"op_Addition", "op_Equality", "op_Inequality"},
            widget.Operators.Select((m MetadataMethodSymbol) -> m.Name).ToArray()
        )

        // Kind-specific lookups and combined GetMembers preserve deterministic kind-then-table order.
        Assert.Equal(1, widget.GetFields("Value").Length)
        Assert.Equal(1, widget.GetProperties("Title").Length)
        Assert.Equal(1, widget.GetEvents("Changed").Length)
        let changedMembers = widget.GetMembers("Changed")
        Assert.Equal(2, changedMembers.Length)
        Assert.Equal(SymbolKind.Field, changedMembers[0].Kind)
        Assert.Equal(SymbolKind.Event, changedMembers[1].Kind)

        Assert.True(widget.HasMemberNamed("Compute"))
        Assert.True(widget.HasMemberNamed("Title"))
        Assert.True(widget.HasMemberNamed("Changed"))
        Assert.False(widget.HasMemberNamed("NoSuchMember"))
        Assert.Empty(widget.GetMethods("NoSuchMember"))
        Assert.Empty(widget.GetMembers("NoSuchMember"))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_AndAccessibilityMatrix_MatchReflection() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "[assembly: InternalsVisibleTo(\"FriendPlain5144\")]",
                    "[assembly: InternalsVisibleTo(\"FriendSigned5144, PublicKey=00000000000000000400000000000000\")]",
                    "namespace N5144Q12 {",
                    "    public class PublicOuter {",
                    "        public class NestedPub { }",
                    "        internal class NestedInt { public class DeepPub { } }",
                    "        protected class NestedProt { }",
                    "        protected internal class NestedProtInt { }",
                    "        private protected class NestedPrivProt { }",
                    "        private class NestedPriv { }",
                    "        public int PubField;",
                    "        internal int IntField;",
                    "        protected int ProtField;",
                    "        protected internal int ProtIntField;",
                    "        private protected int PrivProtField;",
                    "        private int PrivField;",
                    "        public void PubMethod() { }",
                    "        internal void IntMethod() { }",
                    "        protected void ProtMethod() { }",
                    "        protected internal void ProtIntMethod() { }",
                    "        private protected void PrivProtMethod() { }",
                    "        private void PrivMethod() { }",
                    "        public int PubGetIntSet { get; internal set; }",
                    "        public int PubGetProtSet { get; protected set; }",
                    "        internal int IntGetPrivSet { get; private set; }",
                    "        public event EventHandler PubEvent;",
                    "        internal event EventHandler IntEvent;",
                    "        protected event EventHandler ProtEvent;",
                    "        private event EventHandler PrivEvent;",
                    "    }",
                    "    internal class InternalOuter {",
                    "        public class InnerPub { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Access5144Q12"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Access5144Q12")!!

        // InternalsVisibleTo matching: plain name, PublicKey-stripped name, self, and rejections.
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "FriendPlain5144"))
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "FriendSigned5144"))
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "FriendSigned5144, PublicKey=00240000"))
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "Access5144Q12"))
        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, nil))
        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, ""))
        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "   "))
        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "Stranger5144"))
        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "friendplain5144"))

        // Type accessibility across top-level and nested chains.
        let publicOuter = TypeOf(module, "N5144Q12.PublicOuter")
        let internalOuter = TypeOf(module, "N5144Q12.InternalOuter")
        let innerPub = TypeOf(module, "N5144Q12.InternalOuter+InnerPub")
        let nestedPub = TypeOf(module, "N5144Q12.PublicOuter+NestedPub")
        let nestedInt = TypeOf(module, "N5144Q12.PublicOuter+NestedInt")
        let deepPub = TypeOf(module, "N5144Q12.PublicOuter+NestedInt+DeepPub")
        let nestedProt = TypeOf(module, "N5144Q12.PublicOuter+NestedProt")
        let nestedProtInt = TypeOf(module, "N5144Q12.PublicOuter+NestedProtInt")
        let nestedPrivProt = TypeOf(module, "N5144Q12.PublicOuter+NestedPrivProt")
        let nestedPriv = TypeOf(module, "N5144Q12.PublicOuter+NestedPriv")

        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(publicOuter, "Stranger5144"))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(internalOuter, "Stranger5144"))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(internalOuter, "FriendPlain5144"))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(innerPub, "Stranger5144"))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(innerPub, "FriendSigned5144"))

        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedPub, "Stranger5144"))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(nestedInt, "Stranger5144"))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedInt, "FriendPlain5144"))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(deepPub, "Stranger5144"))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(deepPub, "FriendPlain5144"))

        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(nestedProt, "Stranger5144", hasFamilyAccess: false))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedProt, "Stranger5144", hasFamilyAccess: true))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(nestedProtInt, "Stranger5144", hasFamilyAccess: false))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedProtInt, "Stranger5144", hasFamilyAccess: true))
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedProtInt, "FriendPlain5144", hasFamilyAccess: false))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(nestedPrivProt, "Stranger5144", hasFamilyAccess: true))
        Assert.False(
            MetadataAccessibility.IsTypeAccessibleTo(nestedPrivProt, "FriendPlain5144", hasFamilyAccess: false)
        )
        Assert.True(MetadataAccessibility.IsTypeAccessibleTo(nestedPrivProt, "FriendPlain5144", hasFamilyAccess: true))
        Assert.False(MetadataAccessibility.IsTypeAccessibleTo(nestedPriv, "FriendPlain5144", hasFamilyAccess: true))

        // Method accessibility matrix matching ClrMemberVisibility.
        AssertMethodMatrix(publicOuter, "PubMethod", true, true, true, true)
        AssertMethodMatrix(publicOuter, "IntMethod", false, false, true, true)
        AssertMethodMatrix(publicOuter, "ProtMethod", false, true, false, true)
        AssertMethodMatrix(publicOuter, "ProtIntMethod", false, true, true, true)
        AssertMethodMatrix(publicOuter, "PrivProtMethod", false, false, false, false)
        AssertMethodMatrix(publicOuter, "PrivMethod", false, false, false, false)

        // Field accessibility matrix matching ClrMemberVisibility.
        AssertFieldMatrix(publicOuter, "PubField", true, true, true, true)
        AssertFieldMatrix(publicOuter, "IntField", false, false, true, true)
        AssertFieldMatrix(publicOuter, "ProtField", false, true, false, true)
        AssertFieldMatrix(publicOuter, "ProtIntField", false, true, true, true)
        AssertFieldMatrix(publicOuter, "PrivProtField", false, false, false, false)
        AssertFieldMatrix(publicOuter, "PrivField", false, false, false, false)

        // Property and event accessor visibility.
        let pubGetIntSet = publicOuter.GetProperties("PubGetIntSet")[0]
        Assert.NotNull(MetadataAccessibility.GetVisibleGetter(pubGetIntSet, false))
        Assert.Null(MetadataAccessibility.GetVisibleSetter(pubGetIntSet, false))
        Assert.NotNull(MetadataAccessibility.GetVisibleSetter(pubGetIntSet, true))

        let pubGetProtSet = publicOuter.GetProperties("PubGetProtSet")[0]
        Assert.Null(MetadataAccessibility.GetVisibleSetter(pubGetProtSet, false))
        Assert.NotNull(MetadataAccessibility.GetDerivedVisibleSetter(pubGetProtSet, false))

        let intGetPrivSet = publicOuter.GetProperties("IntGetPrivSet")[0]
        Assert.False(MetadataAccessibility.IsVisible(intGetPrivSet, false))
        Assert.True(MetadataAccessibility.IsVisible(intGetPrivSet, true))

        Assert.True(MetadataAccessibility.IsVisible(publicOuter.GetEvents("PubEvent")[0], false))
        Assert.False(MetadataAccessibility.IsVisible(publicOuter.GetEvents("IntEvent")[0], false))
        Assert.True(MetadataAccessibility.IsVisible(publicOuter.GetEvents("IntEvent")[0], true))
        Assert.False(MetadataAccessibility.IsVisible(publicOuter.GetEvents("ProtEvent")[0], false))
        Assert.True(MetadataAccessibility.IsVisibleFromDerived(publicOuter.GetEvents("ProtEvent")[0], false))
        Assert.False(MetadataAccessibility.IsVisibleFromDerived(publicOuter.GetEvents("PrivEvent")[0], true))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q22_DelegateInvokeQuery_HandlesNonGenericGenericByRefAndRejections() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144Q22 {",
                    "    public delegate int PlainDel(string label, ref int count, in double scale);",
                    "    public delegate TOut MapDel<TIn, TOut>(TIn input, out bool ok);",
                    "    public class FakeInvoker { public int Invoke(int x) { return x; } }",
                    "    public interface IInvoker { void Invoke(); }",
                    "}"
                }
            ),
            assemblyName: "Delegates5144Q22"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Delegates5144Q22")!!

        // Non-generic delegate with ref and in parameters reduces by-ref slots to their pointee.
        let plainDel = TypeOf(module, "N5144Q22.PlainDel")
        let plainInvoke = MetadataMemberLookup.TryGetDelegateInvokeMethod(plainDel)
        Assert.NotNull(plainInvoke)
        Assert.Equal("Invoke", plainInvoke!!.Name)
        Assert.True(MetadataMemberLookup.TryGetDelegateSignature(plainDel, out var plainParams, out var plainReturn))
        Assert.Equal("System.Int32", MetadataTypeKeys.Of(plainReturn))
        Assert.Equal(
            []string{"System.String", "System.Int32", "System.Double"},
            plainParams.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray()
        )

        // Generic delegate exposes type-parameter slots and reduces out parameters to their pointee.
        let mapDel = TypeOf(module, "N5144Q22.MapDel`2")
        Assert.NotNull(MetadataMemberLookup.TryGetDelegateInvokeMethod(mapDel))
        Assert.True(MetadataMemberLookup.TryGetDelegateSignature(mapDel, out var mapParams, out var mapReturn))
        Assert.Equal("!1", MetadataTypeKeys.Of(mapReturn))
        Assert.Equal(
            []string{"!0", "System.Boolean"},
            mapParams.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray()
        )

        // Non-delegates that happen to define Invoke are rejected.
        let fakeInvoker = TypeOf(module, "N5144Q22.FakeInvoker")
        Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(fakeInvoker))
        Assert.False(MetadataMemberLookup.TryGetDelegateSignature(fakeInvoker, out _, out _))

        let ifaceInvoker = TypeOf(module, "N5144Q22.IInvoker")
        Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(ifaceInvoker))
        Assert.False(MetadataMemberLookup.TryGetDelegateSignature(ifaceInvoker, out _, out _))

        // System.Delegate and System.MulticastDelegate themselves have no Invoke signature.
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(TypeOf(coreLib, "System.Delegate")))
        Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(TypeOf(coreLib, "System.MulticastDelegate")))

        // Built-in generic delegates System.Action`1 and System.Func`2 resolve cleanly.
        let func2 = TypeOf(coreLib, "System.Func`2")
        Assert.True(MetadataMemberLookup.TryGetDelegateSignature(func2, out var funcParams, out var funcReturn))
        Assert.Equal([]string{"!0"}, funcParams.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray())
        Assert.Equal("!1", MetadataTypeKeys.Of(funcReturn))

        let action1 = TypeOf(coreLib, "System.Action`1")
        Assert.True(MetadataMemberLookup.TryGetDelegateSignature(action1, out var actionParams, out var actionReturn))
        Assert.Equal([]string{"!0"}, actionParams.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray())
        Assert.Equal("System.Void", MetadataTypeKeys.Of(actionReturn))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q26_ExtensionHolderIndex_ScansHoldersInTableOrderAndExcludesNonHolders() {
        using let extFixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "[assembly: InternalsVisibleTo(\"ExtFriend5144\")]",
                    "public static class GlobalExt { public static int GlobalOp(this int x) { return x; } }",
                    "namespace ExtNsA {",
                    "    public static class FirstExt {",
                    "        public static int Double(this int x) { return x * 2; }",
                    "        public static int Helper(int x) { return x; }",
                    "        internal static int Secret(this int x) { return x + 1; }",
                    "    }",
                    "    public static class PlainStatic {",
                    "        public static int NotAnExt(int x) { return x; }",
                    "    }",
                    "    public class InstanceClass { public int Value; }",
                    "    internal static class InternalExt {",
                    "        public static string Tag(this string s) { return s; }",
                    "    }",
                    "    public static class SecondExt {",
                    "        public static int Double(this int x, int n) { return x * n; }",
                    "        public static int Triple(this int x) { return x * 3; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Extensions5144Q26A"
        )
        using let extFixtureB = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace ExtNsB {",
                    "    public static class OtherNsExt {",
                    "        public static bool IsEven(this int x) { return x % 2 == 0; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Extensions5144Q26B"
        )
        using let plainFixture = CSharpFixture(
            "namespace PlainNs5144 { public static class NoExtensions { public static int Id(int x) { return x; } } }",
            assemblyName: "NoExtensions5144Q26"
        )
        using let resolver = HandleResolver(
            []string{extFixture.AssemblyPath, extFixtureB.AssemblyPath, plainFixture.AssemblyPath}
        )
        let set = resolver.ImageSet!!
        let extModule = set.FindModule("Extensions5144Q26A")!!
        let plainModule = set.FindModule("NoExtensions5144Q26")!!

        Assert.True(extModule.HasExtensionAttribute)
        Assert.False(plainModule.HasExtensionAttribute)

        let index = set.ExtensionHolders
        Assert.Same(index, set.ExtensionHolders)

        // Exact metadata table order within ExtNsA; PlainStatic, InstanceClass, OtherNsExt, and GlobalExt excluded.
        let nsAHolders = index.GetHolders("ExtNsA")
        Assert.Equal(
            []string{"ExtNsA.FirstExt", "ExtNsA.InternalExt", "ExtNsA.SecondExt"},
            nsAHolders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
        )
        Assert.Empty(index.GetHolders("PlainNs5144"))
        Assert.Empty(index.GetHolders(""))

        // Visibility filtering respects InternalsVisibleTo without mutating the set-wide index.
        Assert.Equal(
            []string{"ExtNsA.FirstExt", "ExtNsA.SecondExt"},
            index.GetVisibleHolders("ExtNsA", "Stranger5144").Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
        )
        Assert.Equal(
            []string{"ExtNsA.FirstExt", "ExtNsA.InternalExt", "ExtNsA.SecondExt"},
            index.GetVisibleHolders("ExtNsA", "ExtFriend5144").Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
        )

        // Multi-namespace merge preserves reference-set table order even when namespaces are passed in reverse order.
        Assert.Equal(
            []string{"ExtNsA.FirstExt", "ExtNsA.SecondExt", "ExtNsB.OtherNsExt"},
            index
                .GetVisibleHolders([]string{"ExtNsB", "ExtNsA"}, nil)
                .Select((h MetadataTypeSymbol) -> h.FullName)
                .ToArray()
        )

        // Per-holder extension methods include only [Extension] static methods and respect method accessibility.
        let firstExt = nsAHolders[0]
        Assert.Equal(1, index.GetExtensionMethods(firstExt, "Double").Length)
        Assert.Empty(index.GetExtensionMethods(firstExt, "Helper"))
        Assert.Empty(index.GetVisibleExtensionMethods(firstExt, "Secret", "Stranger5144"))
        Assert.Equal(1, index.GetVisibleExtensionMethods(firstExt, "Secret", "ExtFriend5144").Length)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_NonStringConstructor_DoesNotGrantFriendAccess() {
        // 16641 == 0x00004101 -> payload `01 00 01 41 00 00 00 00`, whose int bytes look like length-1 string `"A"`.
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(16641)]",
                    "namespace System.Runtime.CompilerServices {",
                    "    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]",
                    "    internal sealed class InternalsVisibleToAttribute : Attribute {",
                    "        public InternalsVisibleToAttribute(int code) { }",
                    "    }",
                    "}",
                    "namespace N5144Q12Int { internal class Hidden { } }"
                }
            ),
            assemblyName: "IvtIntCtor5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IvtIntCtor5144")!!

        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "A"))
        Assert.Empty(module.FriendAssemblies)
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_MalformedOrTruncatedNamedArgs_DenyAccess_AndValidNamedArgSucceeds() {
        // 1. Missing the 2-byte uint16 named-argument count after `"Friend"`.
        let missingCountPayload = []uint8{0x01, 0x00, 0x06, 0x46, 0x72, 0x69, 0x65, 0x6E, 0x64}
        // 2. NumNamed = 1 with invalid named-arg kind byte `0x99` (must be FIELD 0x53 or PROPERTY 0x54).
        let badKindPayload = []uint8{
            0x01,
            0x00,
            0x06,
            0x46,
            0x72,
            0x69,
            0x65,
            0x6E,
            0x64,
            0x01,
            0x00,
            0x99,
            0x02,
            0x01,
            0x58,
            0x01
        }
        // 3. NumNamed = 1 with PROPERTY (0x54), Boolean (0x02), name `"A"`, truncated value byte.
        let truncatedValuePayload = []uint8{
            0x01,
            0x00,
            0x07,
            0x46,
            0x72,
            0x69,
            0x65,
            0x6E,
            0x64,
            0x32,
            0x01,
            0x00,
            0x54,
            0x02,
            0x01,
            0x41
        }
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let missingCountPath = Path.Combine(dir, "IvtMissingCount5144.dll")
            let malformedNamedPath = Path.Combine(dir, "IvtMalformedNamed5144.dll")
            File.WriteAllBytes(
                missingCountPath,
                BuildIvtAssembly("IvtMissingCount5144", [][]uint8{missingCountPayload})
            )
            File.WriteAllBytes(
                malformedNamedPath,
                BuildIvtAssembly("IvtMalformedNamed5144", [][]uint8{badKindPayload, truncatedValuePayload})
            )
            using let validFixture = CSharpFixture(
                string.Join(
                    "\n",
                    []string{
                        "using System.Runtime.CompilerServices;",
                        "[assembly: InternalsVisibleTo(\"ValidFriend5144\", AllInternalsVisible = true)]",
                        "namespace N5144Q12Valid { internal class Secret { } }"
                    }
                ),
                assemblyName: "IvtValidNamed5144"
            )
            using let resolver = HandleResolver(
                []string{missingCountPath, malformedNamedPath, validFixture.AssemblyPath}
            )
            let set = resolver.ImageSet!!

            let missingMod = set.FindModule("IvtMissingCount5144")!!
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(missingMod, "Friend"))
            Assert.Empty(missingMod.FriendAssemblies)

            let malformedMod = set.FindModule("IvtMalformedNamed5144")!!
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(malformedMod, "Friend"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(malformedMod, "Friend2"))
            Assert.Empty(malformedMod.FriendAssemblies)

            let validMod = set.FindModule("IvtValidNamed5144")!!
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(validMod, "ValidFriend5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_MissingUnrelatedAssemblyAttributeDependency_DeniesExternalFriends() {
        using let attrLib = CSharpFixture(
            "using System; namespace N5144MissingAttr { [AttributeUsage(AttributeTargets.Assembly)] public sealed class ExternalTagAttribute : Attribute { } }",
            assemblyName: "AttrLib5144"
        )
        using let consumer = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.CompilerServices;",
                    "[assembly: InternalsVisibleTo(\"GoodFriend5144\")]",
                    "[assembly: N5144MissingAttr.ExternalTag]",
                    "namespace N5144Q12Dep { internal class Hidden { } }"
                }
            ),
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(attrLib.AssemblyPath)},
            assemblyName: "IvtMissingAttrDep5144"
        )
        // Omit attrLib from the reference set so ExternalTagAttribute cannot be resolved.
        using let resolver = HandleResolver([]string{consumer.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IvtMissingAttrDep5144")!!

        Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend5144"))
        Assert.Empty(module.FriendAssemblies)
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "IvtMissingAttrDep5144"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_MixedValidAndMalformedRow_DeniesAllExternalFriends() {
        let validGoodPayload = []uint8{0x01, 0x00, 0x04, 0x47, 0x6F, 0x6F, 0x64, 0x00, 0x00}
        let truncatedBadPayload = []uint8{0x01, 0x00, 0x03, 0x42, 0x61, 0x64}
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let mixedPath = Path.Combine(dir, "IvtMixed5144.dll")
            File.WriteAllBytes(
                mixedPath,
                BuildIvtAssembly("IvtMixed5144", [][]uint8{validGoodPayload, truncatedBadPayload})
            )
            using let resolver = HandleResolver([]string{mixedPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtMixed5144")!!

            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "Good"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "Bad"))
            Assert.Empty(module.FriendAssemblies)
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "IvtMixed5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_MalformedAssemblyMetadataAttribute_DeniesExternalFriends() {
        let validIvtPayload = []uint8{
            0x01,
            0x00,
            0x0A,
            0x47,
            0x6F,
            0x6F,
            0x64,
            0x46,
            0x72,
            0x69,
            0x65,
            0x6E,
            0x64,
            0x00,
            0x00
        }
        // Invalid prolog (0x0000 instead of 0x0001) on AssemblyMetadataAttribute(string, string).
        let badMetadataPayload = []uint8{0x00, 0x00, 0x01, 0x6B, 0x01, 0x76, 0x00, 0x00}
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let asmPath = Path.Combine(dir, "IvtBadAsmMeta5144.dll")
            File.WriteAllBytes(
                asmPath,
                BuildIvtAndAssemblyMetadataAssembly("IvtBadAsmMeta5144", validIvtPayload, badMetadataPayload)
            )
            using let resolver = HandleResolver([]string{asmPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtBadAsmMeta5144")!!

            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.Empty(module.FriendAssemblies)
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "IvtBadAsmMeta5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_SystemTypeNamedArgumentWithMissingDependency_DeniesExternalFriends() {
        using let missingDep = CSharpFixture(
            "namespace N5144TypeDep { public sealed class OmittedTarget { } }",
            assemblyName: "OmittedTypeDep5144"
        )
        let depRef = []Microsoft
            .CodeAnalysis
            .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(missingDep.AssemblyPath)}
        let attrDef = string.Join(
            "\n",
            []string{
                "namespace System.Runtime.CompilerServices {",
                "    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]",
                "    internal sealed class InternalsVisibleToAttribute : Attribute {",
                "        public InternalsVisibleToAttribute(string name) { }",
                "        public Type Target { get; set; }",
                "        public object Boxed { get; set; }",
                "        public Type[] Targets { get; set; }",
                "    }",
                "}"
            }
        )
        using let directMissing = CSharpFixture(
            "using System;\n[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"GoodFriend\", Target = typeof(N5144TypeDep.OmittedTarget))]\n" +
                attrDef,
            depRef,
            assemblyName: "IvtTypeDirect5144"
        )
        using let boxedMissing = CSharpFixture(
            "using System;\n[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"GoodFriend\", Boxed = typeof(N5144TypeDep.OmittedTarget))]\n" +
                attrDef,
            depRef,
            assemblyName: "IvtTypeBoxed5144"
        )
        using let arrayMissing = CSharpFixture(
            "using System;\n[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"GoodFriend\", Targets = new[] { typeof(N5144TypeDep.OmittedTarget) })]\n" +
                attrDef,
            depRef,
            assemblyName: "IvtTypeArray5144"
        )
        using let resolvableType = CSharpFixture(
            "using System;\n[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"GoodFriend\", Target = typeof(int), Boxed = typeof(string), Targets = new[] { typeof(int[]) })]\n" +
                attrDef,
            assemblyName: "IvtTypeValid5144"
        )
        // Omit missingDep from the reference set so OmittedTarget cannot be resolved.
        using let resolver = HandleResolver(
            []string{
                directMissing.AssemblyPath,
                boxedMissing.AssemblyPath,
                arrayMissing.AssemblyPath,
                resolvableType.AssemblyPath
            }
        )
        let set = resolver.ImageSet!!

        for asmName in[]string{"IvtTypeDirect5144", "IvtTypeBoxed5144", "IvtTypeArray5144"} {
            let mod = set.FindModule(asmName)!!
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(mod, "GoodFriend"))
            Assert.Empty(mod.FriendAssemblies)
        }
        let validMod = set.FindModule("IvtTypeValid5144")!!
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(validMod, "GoodFriend"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_NullSystemTypeNamedArguments_PreserveFriendAccess() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"NullTypeFriend5144\", Target = null, Boxed = (Type)null, Targets = new Type[] { null, typeof(int) })]",
                    "namespace System.Runtime.CompilerServices {",
                    "    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]",
                    "    internal sealed class InternalsVisibleToAttribute : Attribute {",
                    "        public InternalsVisibleToAttribute(string name) { }",
                    "        public Type Target { get; set; }",
                    "        public object Boxed { get; set; }",
                    "        public Type[] Targets { get; set; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "IvtNullType5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IvtNullType5144")!!

        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "NullTypeFriend5144"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_MalformedTypeSpecAssemblyAttribute_DeniesExternalFriendsWithoutThrowing() {
        let validIvtPayload = []uint8{
            0x01,
            0x00,
            0x0A,
            0x47,
            0x6F,
            0x6F,
            0x64,
            0x46,
            0x72,
            0x69,
            0x65,
            0x6E,
            0x64,
            0x00,
            0x00
        }
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let asmPath = Path.Combine(dir, "IvtBadTypeSpec5144.dll")
            File.WriteAllBytes(asmPath, BuildIvtAndMalformedTypeSpecAssembly("IvtBadTypeSpec5144", validIvtPayload))
            using let resolver = HandleResolver([]string{asmPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtBadTypeSpec5144")!!

            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.Empty(module.FriendAssemblies)
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "IvtBadTypeSpec5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q22_DelegateInvokeQuery_RefReadOnlyReturn_StripsOuterModifiers() {
        using let fixture = CSharpFixture(
            "namespace N5144Q22RefRo { public delegate ref readonly int RefReadOnlyReturnDel(in int value); }",
            assemblyName: "DelegatesRefRo5144Q22"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DelegatesRefRo5144Q22")!!
        let del = TypeOf(module, "N5144Q22RefRo.RefReadOnlyReturnDel")

        Assert.True(MetadataMemberLookup.TryGetDelegateSignature(del, out var parameters, out var returnType))
        Assert.False(returnType is MetadataModifiedTypeSymbol)
        let byRefReturn = Assert.IsType[ByRefTypeSymbol](returnType)
        Assert.Same(TypeSymbol.Int32, byRefReturn.PointeeType)
        Assert.Single(parameters)
        Assert.False(parameters[0] is MetadataModifiedTypeSymbol)
        Assert.Same(TypeSymbol.Int32, parameters[0])
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q26_ExtensionAttribute_UnresolvedEarlierAttribute_MatchesReflectionAcrossAssemblyTypeAndMethod() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let earlierMissingPath = Path.Combine(dir, "ExtEarlierMissing5144.dll")
            let unresolvedExtPath = Path.Combine(dir, "ExtUnresolvedExtAttr5144.dll")
            File.WriteAllBytes(earlierMissingPath, BuildExtensionEarlierUnresolvedAttrAssembly("ExtEarlierMissing5144"))
            File.WriteAllBytes(unresolvedExtPath, BuildUnresolvedExtensionAttributeAssembly("ExtUnresolvedExtAttr5144"))
            using let resolver = HandleResolver([]string{earlierMissingPath, unresolvedExtPath})
            let set = resolver.ImageSet!!

            let earlierMod = set.FindModule("ExtEarlierMissing5144")!!
            // Assembly has unresolved attr before [Extension]: fail closed to false.
            Assert.False(earlierMod.HasExtensionAttribute)
            // BlockedHolder has unresolved attr before [Extension]; PartialHolder has [Extension] before unresolved attr (early return).
            let holders = set.ExtensionHolders.GetHolders("ExtDepNs5144")
            Assert.Equal(
                []string{"ExtDepNs5144.PartialHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let partialHolder = holders[0]
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(partialHolder, "BlockedMethod"))
            Assert.Equal(1, set.ExtensionHolders.GetExtensionMethods(partialHolder, "GoodMethod").Length)

            // Unresolved [ExtensionAttribute] itself (from omitted assembly) is rejected at assembly, type, and method levels.
            let unresolvedMod = set.FindModule("ExtUnresolvedExtAttr5144")!!
            Assert.False(unresolvedMod.HasExtensionAttribute)
            Assert.Empty(set.ExtensionHolders.GetHolders("ExtGoneNs5144"))

            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionBlockLoweredMethod_WithUnresolvedEarlierAttribute_RetainedInExtraInstanceMethods() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtBlockEarlierMissing5144.dll")
            File.WriteAllBytes(path, BuildExtensionBlockEarlierUnresolvedAttrAssembly("ExtBlockEarlierMissing5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtBlockDepNs5144")
            Assert.Equal(
                []string{"ExtBlockDepNs5144.BlockHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let pingMethods = set.ExtensionHolders.GetExtensionMethods(holders[0], "Ping")
            Assert.Single(pingMethods)
            Assert.Equal("Ping", pingMethods[0].Name)
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_UnqualifiedCoreTypeInNonCoreAssembly_DeniesExternalFriends() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "IvtUnqualifiedType5144.dll")
            File.WriteAllBytes(path, BuildIvtUnqualifiedTypeArgAssembly("IvtUnqualifiedType5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtUnqualifiedType5144")!!

            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.Empty(module.FriendAssemblies)
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q22_DelegateInvokeQuery_TruncatedInvokeSignature_ReturnsFalseWithoutThrowing() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "TruncatedDel5144.dll")
            File.WriteAllBytes(path, BuildTruncatedDelegateInvokeAssembly("TruncatedDel5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("TruncatedDel5144")!!
            let del = TypeOf(module, "TruncDelNs5144.BrokenDel")

            Assert.NotNull(MetadataMemberLookup.TryGetDelegateInvokeMethod(del))
            Assert.False(MetadataMemberLookup.TryGetDelegateSignature(del, out _, out _))
            let clrDel = resolver.FindTypeForComparison("TruncatedDel5144", "TruncDelNs5144.BrokenDel")!!
            Assert.False(ClrLoadContext.TryGetDelegateSignature(clrDel, out _, out _))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAttribute_Rank33ArrayTypeSpecParent_ReturnsFalseWithoutThrowing() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "Rank33Ext5144.dll")
            File.WriteAllBytes(path, BuildRank33TypeSpecExtensionAssembly("Rank33Ext5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("Rank33Ext5144")!!
            let holder = TypeOf(module, "Rank33Ns5144.Rank33Holder")

            Assert.False(MetadataMemberLookup.HasResolvedExtensionAttribute(module, holder.Handle))
            Assert.Empty(set.ExtensionHolders.GetHolders("Rank33Ns5144"))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionHolderIndex_PartialBaseChainWithMissingGrandparent_RetainsHolder() {
        using let grand = CSharpFixture(
            "namespace PartialGrand5144 { public class GrandBase { } }",
            assemblyName: "PartialGrand5144"
        )
        using let mid = CSharpFixture(
            "namespace PartialMid5144 { public abstract class MidBase : PartialGrand5144.GrandBase { } }",
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(grand.AssemblyPath)},
            assemblyName: "PartialMid5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let childPath = Path.Combine(dir, "PartialChild5144.dll")
            File.WriteAllBytes(childPath, BuildPartialBaseChainHolderAssembly("PartialChild5144"))
            // Include PartialMid5144 (immediate base) but omit PartialGrand5144 (grandparent).
            using let resolver = HandleResolver([]string{mid.AssemblyPath, childPath})
            let set = resolver.ImageSet!!

            let holders = set.ExtensionHolders.GetHolders("PartialChainNs5144")
            Assert.Equal(
                []string{"PartialChainNs5144.PartialChainHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_VisibleExtensionMethods_OmittedReturnTypeDependency_ExcludesFromVisibleButKeepsRawMember() {
        using let retLib = CSharpFixture(
            "namespace N5144OmittedRet { public sealed class MissingResult { } }",
            assemblyName: "OmittedRet5144"
        )
        using let extLib = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144ExtRet {",
                    "    public static class RetExt {",
                    "        public static N5144OmittedRet.MissingResult Make(this int x) { return null; }",
                    "        public static int Good(this int x) { return x; }",
                    "    }",
                    "}"
                }
            ),
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(retLib.AssemblyPath)},
            assemblyName: "ExtOmittedRet5144"
        )
        // Omit retLib so MissingResult resolves to MissingTypeSymbol.
        using let resolver = HandleResolver([]string{extLib.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ExtOmittedRet5144")!!
        let holder = TypeOf(module, "N5144ExtRet.RetExt")

        // Raw Q6 and holder indexes retain Make, while visible extension candidates reject the incomplete signature.
        Assert.Single(holder.GetMethods("Make"))
        Assert.Single(set.ExtensionHolders.GetExtensionMethods(holder, "Make"))
        Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Make", nil))
        Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Good", nil))
    }

    @Fact
    func Q26_ExtensionBlockExtraInstanceMethods_OmittedReturnTypeDependency_Excluded() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtBlockMissingRet5144.dll")
            File.WriteAllBytes(path, BuildExtensionBlockMissingReturnAssembly("ExtBlockMissingRet5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtBlockMissingRetNs5144")
            Assert.Equal(
                []string{"ExtBlockMissingRetNs5144.BlockMissingRetHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let holder = holders[0]
            Assert.Empty(set.GetExtensionBlockMembers(holder).ExtraInstanceMethods)
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, "Make"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_ConstructedNestedEnumNamedArgument_PreservesFriendAccess() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"NestedEnumFriend5144\", Mode = N5144NestedEnum.Container<int>.Kind.Second)]",
                    "namespace N5144NestedEnum {",
                    "    public class Container<T> {",
                    "        public enum Kind : byte { First = 1, Second = 2 }",
                    "    }",
                    "}",
                    "namespace System.Runtime.CompilerServices {",
                    "    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]",
                    "    internal sealed class InternalsVisibleToAttribute : Attribute {",
                    "        public InternalsVisibleToAttribute(string name) { }",
                    "        public N5144NestedEnum.Container<int>.Kind Mode { get; set; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "IvtNestedEnum5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IvtNestedEnum5144")!!

        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "NestedEnumFriend5144"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q26_ExtensionHolderIndex_MalformedBaseTypeSpec_SkipsBadHolderAndKeepsSubsequentHolders() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "MalformedBaseHolder5144.dll")
            File.WriteAllBytes(path, BuildMalformedBaseTypeSpecHolderAssembly("MalformedBaseHolder5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!

            let holders = set.ExtensionHolders.GetHolders("MalformedBaseNs5144")
            Assert.Equal(
                []string{"MalformedBaseNs5144.GoodAfterBadHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionBlock_TruncatedSkeletonAndUnreadableOverloadCandidate_SkippedWithoutHidingValidOverload() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtBlockTruncated5144.dll")
            File.WriteAllBytes(path, BuildTruncatedExtensionBlockAssembly("ExtBlockTruncated5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtBlockTruncNs5144")
            Assert.Equal(
                []string{"ExtBlockTruncNs5144.TruncatedBlockHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let holder = holders[0]
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, "BadSkel"))
            let goodOps = set.ExtensionHolders.GetExtensionMethods(holder, "GoodOp")
            Assert.Single(goodOps)
            Assert.Equal(1, goodOps[0].Signature.Parameters.Length)
            Assert.Same(TypeSymbol.Int32, goodOps[0].Signature.Parameters[0].Type)
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q6_MemberIndex_TruncatedPropertyHeader_KeepsRawPropertyAndUnrelatedMembersQueryable() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "TruncPropHeader5144.dll")
            File.WriteAllBytes(path, BuildTruncatedPropertyHeaderAssembly("TruncPropHeader5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("TruncPropHeader5144")!!
            let host = TypeOf(module, "TruncPropNs5144.TruncPropHost")

            Assert.Single(host.GetMethods("Ping"))
            Assert.Single(host.GetFields("Count"))
            Assert.Single(host.GetProperties("BrokenProp"))
            Assert.Equal([]string{"Item"}, host.Indexers.Select((p MetadataPropertySymbol) -> p.Name).ToArray())
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_ExcludesUnreadableFieldPropertyEventAndMethod() {
        using let depLib = CSharpFixture(
            "namespace N5144AliasDep { public sealed class GoneType { } }",
            assemblyName: "OmittedAliasDep5144"
        )
        using let extLib = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144AliasExt {",
                    "    public static class AliasExt {",
                    "        public static N5144AliasDep.GoneType if_;",
                    "        public static N5144AliasDep.GoneType for_ { get { return null; } }",
                    "        public static event Action<N5144AliasDep.GoneType> while_;",
                    "        public static N5144AliasDep.GoneType let_(N5144AliasDep.GoneType x) { return x; }",
                    "        public static int @if(this int x) { return x; }",
                    "        public static int @for(this int x) { return x; }",
                    "        public static int @while(this int x) { return x; }",
                    "        public static int @let(this int x) { return x; }",
                    "    }",
                    "}"
                }
            ),
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(depLib.AssemblyPath)},
            assemblyName: "ExtAliasScope5144"
        )
        // Omit depLib so if_ (field), for_ (property), while_ (event), and let_ (method) are unreadable.
        using let resolver = HandleResolver([]string{extLib.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ExtAliasScope5144")!!
        let holder = TypeOf(module, "N5144AliasExt.AliasExt")

        // Raw Q6 member index retains all four unreadable members.
        Assert.Single(holder.GetFields("if_"))
        Assert.Single(holder.GetProperties("for_"))
        Assert.Single(holder.GetEvents("while_"))
        Assert.Single(holder.GetMethods("let_"))

        // Extension alias scope excludes unreadable members of all four kinds, so aliases stay single-underscored.
        Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
        Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for_", nil))
        Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while_", nil))
        Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let_", nil))
        Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
        Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for__", nil))
        Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while__", nil))
        Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let__", nil))
    }

    @Fact
    func Q26_ExtensionHolderIndex_MalformedAncestorBaseTypeSpec_RetainsHolderWhoseImmediateBaseResolves() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "MalformedAncestor5144.dll")
            File.WriteAllBytes(path, BuildMalformedAncestorHolderAssembly("MalformedAncestor5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!

            let holders = set.ExtensionHolders.GetHolders("MalformedAncNs5144")
            Assert.Equal(
                []string{"MalformedAncNs5144.ValidHolderOverBadGrandparent"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            // Verify reflection's immediate-base IsClass classification agrees and retains the holder.
            let clrHolder = resolver.FindTypeForComparison(
                "MalformedAncestor5144",
                "MalformedAncNs5144.ValidHolderOverBadGrandparent"
            )!!
            Assert.True(clrHolder.IsClass && clrHolder.IsAbstract && clrHolder.IsSealed)
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_DeeplyNestedJaggedArrayTypeArg_Over20Nodes_MatchesReflection() {
        // 25 jagged array levels -> 26 TypeName nodes, exceeding TypeNameParseOptions default MaxNodes = 20.
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"DeepArrayFriend5144\", Target = typeof(int[][][][][][][][][][][][][][][][][][][][][][][][][]))]",
                    "namespace System.Runtime.CompilerServices {",
                    "    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]",
                    "    internal sealed class InternalsVisibleToAttribute : Attribute {",
                    "        public InternalsVisibleToAttribute(string name) { }",
                    "        public Type Target { get; set; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "IvtDeepArray5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("IvtDeepArray5144")!!
        let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "IvtDeepArray5144")

        Assert.True(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "DeepArrayFriend5144"))
        Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "DeepArrayFriend5144"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func Q12_InternalsVisibleTo_MalformedEnumWithMultipleInstanceFields_DeniesExternalFriends() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "IvtMultiFieldEnum5144.dll")
            File.WriteAllBytes(path, BuildIvtMultiInstanceFieldEnumAssembly("IvtMultiFieldEnum5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtMultiFieldEnum5144")!!
            let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "IvtMultiFieldEnum5144")

            Assert.False(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "GoodFriend"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.Empty(module.FriendAssemblies)
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_DerivedHolder_IncludesInheritedNonPrivateInstanceMembersAndExcludesPrivateOrStaticBaseMembers() {
        using let baseLib = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DerivedBase {",
                    "    public abstract class AliasBase {",
                    "        public int while_;",
                    "        protected int let_() { return 0; }",
                    "        private int if_;",
                    "        public static int for_;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "DerivedAliasBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "DerivedAliasHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildDerivedAliasHolderAssembly("DerivedAliasHolder5144"))
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("DerivedAliasHolder5144")!!
            let holder = TypeOf(module, "DerivedAliasNs5144.DerivedExt")
            let clrHolder = resolver.FindTypeForComparison("DerivedAliasHolder5144", "DerivedAliasNs5144.DerivedExt")!!

            // Verify reflection's exact scope names match our alias assertions.
            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionScope = ClrTypeUtilities
                .SafeGetProperties(clrHolder, allMembers)
                .Select((p PropertyInfo) -> p.Name)
                .Concat(ClrTypeUtilities.SafeGetFields(clrHolder, allMembers).Select((f FieldInfo) -> f.Name))
                .Concat(ClrTypeUtilities.SafeGetEvents(clrHolder, allMembers).Select((e EventInfo) -> e.Name))
                .Concat(ClrTypeUtilities.SafeGetMethods(clrHolder, allMembers).Select((m MethodInfo) -> m.Name))
                .ToArray()
            Assert.Contains("while_", reflectionScope)
            Assert.Contains("let_", reflectionScope)
            Assert.DoesNotContain("if_", reflectionScope)
            Assert.DoesNotContain("for_", reflectionScope)

            // Inherited public/protected instance members reserve while_ and let_ -> double-underscored aliases.
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while_", nil))
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let_", nil))
            // Base private and base static members are NOT inherited by reflection -> single-underscored aliases.
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for__", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionBlockGroupingType_WithUnresolvedEarlierAttribute_RejectedLikeReflection() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtBadGrouping5144.dll")
            File.WriteAllBytes(path, BuildExtensionBlockBadGroupingAttrAssembly("ExtBadGrouping5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtBadGroupNs5144")
            Assert.Equal(
                []string{"ExtBadGroupNs5144.BadGroupingHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let holder = holders[0]
            let clrHolder = resolver.FindTypeForComparison(
                "ExtBadGrouping5144",
                "ExtBadGroupNs5144.BadGroupingHolder"
            )!!
            Assert.Empty(resolver.GetExtensionBlockMembers(clrHolder).ExtraInstanceMethods)
            Assert.Empty(set.GetExtensionBlockMembers(holder).ExtraInstanceMethods)
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, "Ping"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q22_DelegateInvokeQuery_MalformedBaseTypeSpec_ReturnsFalseWithoutThrowing() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "MalformedBaseDel5144.dll")
            File.WriteAllBytes(path, BuildMalformedBaseTypeSpecHolderAssembly("MalformedBaseDel5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("MalformedBaseDel5144")!!
            let badHolder = TypeOf(module, "MalformedBaseNs5144.BadBaseHolder")
            let clrBadHolder = resolver.FindTypeForComparison(
                "MalformedBaseDel5144",
                "MalformedBaseNs5144.BadBaseHolder"
            )!!

            Assert.False(ClrLoadContext.TryGetDelegateSignature(clrBadHolder, out _, out _))
            Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(badHolder))
            Assert.False(MetadataMemberLookup.TryGetDelegateSignature(badHolder, out _, out _))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_PartialBaseChainWithMissingGrandparent_IncludesReachableBaseStaticAndPrivateMembers() {
        using let grand = CSharpFixture(
            "namespace N5144PartialScopeGrand { public class Grand { } }",
            assemblyName: "PartialScopeGrand5144"
        )
        using let mid = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144PartialScopeMid {",
                    "    public abstract class Mid : N5144PartialScopeGrand.Grand {",
                    "        public static int if_;",
                    "        private int for_;",
                    "    }",
                    "}"
                }
            ),
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(grand.AssemblyPath)},
            assemblyName: "PartialScopeMid5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "PartialScopeHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildPartialScopeHolderAssembly("PartialScopeHolder5144"))
            // Omit PartialScopeGrand5144 so the base chain is incomplete.
            using let resolver = HandleResolver([]string{mid.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("PartialScopeHolder5144")!!
            let holder = TypeOf(module, "PartialScopeNs5144.PartialExt")
            let clrHolder = resolver.FindTypeForComparison("PartialScopeHolder5144", "PartialScopeNs5144.PartialExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionFields = ClrTypeUtilities
                .SafeGetFields(clrHolder, allMembers)
                .Select((f FieldInfo) -> f.Name)
                .ToArray()
            Assert.Contains("if_", reflectionFields)
            Assert.Contains("for_", reflectionFields)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "for_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_UnreadableDerivedEventAndPropertyHidingReadableBase_DoesNotReExposeBaseName() {
        using let missingDep = CSharpFixture(
            "namespace N5144HideDep { public sealed class MissingPayload { } }",
            assemblyName: "HideDep5144"
        )
        using let baseLib = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "namespace N5144HideBase {",
                    "    public abstract class HideBase {",
                    "        public event Action while_;",
                    "        public int let_ { get { return 0; } }",
                    "        public int if_;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "HideBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "HideDerivedHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildHideDerivedHolderAssembly("HideDerivedHolder5144"))
            // Omit HideDep5144 so derived while_ (event), let_ (property), and if_ (field) are unreadable.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("HideDerivedHolder5144")!!
            let holder = TypeOf(module, "HideDerivedNs5144.HideExt")
            let clrHolder = resolver.FindTypeForComparison("HideDerivedHolder5144", "HideDerivedNs5144.HideExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionScope = ClrTypeUtilities
                .SafeGetProperties(clrHolder, allMembers)
                .Select((p PropertyInfo) -> p.Name)
                .Concat(ClrTypeUtilities.SafeGetFields(clrHolder, allMembers).Select((f FieldInfo) -> f.Name))
                .Concat(ClrTypeUtilities.SafeGetEvents(clrHolder, allMembers).Select((e EventInfo) -> e.Name))
                .Concat(ClrTypeUtilities.SafeGetMethods(clrHolder, allMembers).Select((m MethodInfo) -> m.Name))
                .ToArray()
            Assert.DoesNotContain("while_", reflectionScope)
            Assert.Contains("let_", reflectionScope)
            Assert.Contains("if_", reflectionScope)

            // Hidden base event while_ is NOT re-exposed -> single-underscored alias.
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "while__", nil))
            // Property let_ triggers SafeGetProperties' DeclaredOnly fallback (retaining base let_), and
            // field if_ is not hidden by derived fields in reflection -> double-underscored aliases.
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "let_", nil))
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionBlockSkeleton_WithUnresolvedEarlierAttributeBeforeMarker_RejectedLikeReflection() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtBadSkelAttr5144.dll")
            File.WriteAllBytes(path, BuildExtensionBlockBadSkeletonAttrAssembly("ExtBadSkelAttr5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtBadSkelNs5144")
            Assert.Equal(
                []string{"ExtBadSkelNs5144.BadSkelAttrHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let holder = holders[0]
            let clrHolder = resolver.FindTypeForComparison("ExtBadSkelAttr5144", "ExtBadSkelNs5144.BadSkelAttrHolder")!!
            Assert.Empty(resolver.GetExtensionBlockMembers(clrHolder).ExtraInstanceMethods)
            Assert.Empty(set.GetExtensionBlockMembers(holder).ExtraInstanceMethods)
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, "Ping"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_ThreeLevelStaticAncestorEvent_HidesBaseInstanceEvent() {
        using let baseLib = CSharpFixture(
            "using System; namespace N5144Ev3Base { public abstract class EvBase { public event Action if_; } }",
            assemblyName: "Ev3Base5144"
        )
        using let midLib = CSharpFixture(
            "using System; namespace N5144Ev3Mid { public abstract class EvMid : N5144Ev3Base.EvBase { public static new event Action if_; } }",
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(baseLib.AssemblyPath)},
            assemblyName: "Ev3Mid5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "Ev3Holder5144.dll")
            File.WriteAllBytes(
                holderPath,
                BuildSimpleDerivedIfHolderAssembly(
                    "Ev3Holder5144",
                    "Ev3Mid5144",
                    "N5144Ev3Mid",
                    "EvMid",
                    "Ev3HolderNs5144",
                    "EvExt"
                )
            )
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, midLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("Ev3Holder5144")!!
            let holder = TypeOf(module, "Ev3HolderNs5144.EvExt")
            let clrHolder = resolver.FindTypeForComparison("Ev3Holder5144", "Ev3HolderNs5144.EvExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionEvents = ClrTypeUtilities
                .SafeGetEvents(clrHolder, allMembers)
                .Select((e EventInfo) -> e.Name)
                .ToArray()
            Assert.DoesNotContain("if_", reflectionEvents)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_BaseEventWithPrivateAddAndPublicRemove_ExcludedLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let basePath = Path.Combine(dir, "MixedEvBase5144.dll")
            let holderPath = Path.Combine(dir, "MixedEvHolder5144.dll")
            File.WriteAllBytes(basePath, BuildMixedAccessibilityEventBaseAssembly("MixedEvBase5144"))
            File.WriteAllBytes(
                holderPath,
                BuildSimpleDerivedIfHolderAssembly(
                    "MixedEvHolder5144",
                    "MixedEvBase5144",
                    "MixedEvNs5144",
                    "MixedEvBase",
                    "MixedEvHolderNs5144",
                    "MixedEvExt"
                )
            )
            using let resolver = HandleResolver([]string{basePath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("MixedEvHolder5144")!!
            let holder = TypeOf(module, "MixedEvHolderNs5144.MixedEvExt")
            let clrHolder = resolver.FindTypeForComparison("MixedEvHolder5144", "MixedEvHolderNs5144.MixedEvExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionEvents = ClrTypeUtilities
                .SafeGetEvents(clrHolder, allMembers)
                .Select((e EventInfo) -> e.Name)
                .ToArray()
            Assert.DoesNotContain("if_", reflectionEvents)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_UnreadableDerivedNonHideBySigMethod_DoesNotSuppressBaseMethod() {
        using let depLib = CSharpFixture(
            "namespace N5144NoHbsDep { public sealed class MissingArg { } }",
            assemblyName: "NoHbsDep5144"
        )
        using let baseLib = CSharpFixture(
            "namespace N5144NoHbsBase { public abstract class NoHbsBase { public int if_() { return 0; } } }",
            assemblyName: "NoHbsBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "NoHbsHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildNonHideBySigDerivedMethodHolderAssembly("NoHbsHolder5144"))
            // Omit NoHbsDep5144 so derived non-HideBySig if_(MissingArg) is unreadable.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("NoHbsHolder5144")!!
            let holder = TypeOf(module, "NoHbsHolderNs5144.NoHbsExt")
            let clrHolder = resolver.FindTypeForComparison("NoHbsHolder5144", "NoHbsHolderNs5144.NoHbsExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionMethods = ClrTypeUtilities
                .SafeGetMethods(clrHolder, allMembers)
                .Select((m MethodInfo) -> m.Name)
                .ToArray()
            Assert.Contains("if_", reflectionMethods)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_VirtualOverrideWithOmittedReturnDependency_TriggersFallbackAndRetainsBaseMethod() {
        using let depLib = CSharpFixture(
            "namespace N5144OvRetDep { public sealed class MissingRet { } }",
            assemblyName: "OvRetDep5144"
        )
        using let baseLib = CSharpFixture(
            "namespace N5144OvRetBase { public abstract class OvRetBase { public virtual object if_() { return null; } } }",
            assemblyName: "OvRetBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "OvRetHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildVirtualOverrideMissingReturnHolderAssembly("OvRetHolder5144"))
            // Omit OvRetDep5144 so virtual ReuseSlot override MissingRet if_() has an omitted return dependency.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("OvRetHolder5144")!!
            let holder = TypeOf(module, "OvRetHolderNs5144.OvRetExt")
            let clrHolder = resolver.FindTypeForComparison("OvRetHolder5144", "OvRetHolderNs5144.OvRetExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionMethods = ClrTypeUtilities
                .SafeGetMethods(clrHolder, allMembers)
                .Select((m MethodInfo) -> m.Name)
                .ToArray()
            Assert.Contains("if_", reflectionMethods)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionBlockSkeleton_MultiArgumentExtensionMarkerAttribute_RejectedLikeReflection() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtMultiArgMarker5144.dll")
            File.WriteAllBytes(path, BuildExtensionBlockMultiArgMarkerAssembly("ExtMultiArgMarker5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let holders = set.ExtensionHolders.GetHolders("ExtMultiArgNs5144")
            Assert.Equal(
                []string{"ExtMultiArgNs5144.MultiArgMarkerHolder"},
                holders.Select((h MetadataTypeSymbol) -> h.FullName).ToArray()
            )
            let holder = holders[0]
            let clrHolder = resolver.FindTypeForComparison(
                "ExtMultiArgMarker5144",
                "ExtMultiArgNs5144.MultiArgMarkerHolder"
            )!!
            Assert.Empty(resolver.GetExtensionBlockMembers(clrHolder).ExtraInstanceMethods)
            Assert.Empty(set.GetExtensionBlockMembers(holder).ExtraInstanceMethods)
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, "Ping"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_VirtualOverrideMismatchedGenericArityWithUnreadableSignature_TriggersFallback() {
        using let depLib = CSharpFixture(
            "namespace N5144ArityOvDep { public sealed class MissingT { } }",
            assemblyName: "ArityOvDep5144"
        )
        using let baseLib = CSharpFixture(
            "namespace N5144ArityOvBase { public abstract class ArityOvBase { public virtual void M() { } public static int if_() { return 0; } } }",
            assemblyName: "ArityOvBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "ArityOvHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildVirtualOverrideMismatchedArityHolderAssembly("ArityOvHolder5144"))
            // Omit ArityOvDep5144 so derived virtual ReuseSlot M<T>(MissingT) fails signature decode before arity check.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ArityOvHolder5144")!!
            let holder = TypeOf(module, "ArityOvHolderNs5144.ArityOvExt")
            let clrHolder = resolver.FindTypeForComparison("ArityOvHolder5144", "ArityOvHolderNs5144.ArityOvExt")!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionMethods = ClrTypeUtilities
                .SafeGetMethods(clrHolder, allMembers)
                .Select((m MethodInfo) -> m.Name)
                .ToArray()
            Assert.Contains("if_", reflectionMethods)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionMethodIndex_AttributedStaticConstructor_ExcludedLikeReflection() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ExtCctor5144.dll")
            File.WriteAllBytes(path, BuildAttributedStaticCtorHolderAssembly("ExtCctor5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ExtCctor5144")!!
            let holder = TypeOf(module, "CctorExtNs5144.CctorExtHolder")
            let clrHolder = resolver.FindTypeForComparison("ExtCctor5144", "CctorExtNs5144.CctorExtHolder")!!

            // Raw Q6 index still preserves `.cctor`, while reflection `GetMethods` excludes constructors.
            Assert.Single(holder.StaticConstructors)
            Assert.Single(holder.GetMethods(".cctor"))
            const declared = BindingFlags.DeclaredOnly |
                BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            Assert.Equal([]string{"Ping"}, clrHolder.GetMethods(declared).Select((m MethodInfo) -> m.Name).ToArray())

            let entry = Assert.Single(set.ExtensionHolders.GetEntries("CctorExtNs5144"))
            Assert.Equal(
                []string{"Ping"},
                entry.MethodIndex.AllMethods.Select((m MetadataMethodSymbol) -> m.Name).ToArray()
            )
            Assert.Empty(set.ExtensionHolders.GetExtensionMethods(holder, ".cctor"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_BaseStaticCollidingUnreadableProperty_TriggersFallback() {
        using let depLib = CSharpFixture(
            "namespace N5144BaseStatPropDep { public sealed class MissingT { } }",
            assemblyName: "BaseStatPropDep5144"
        )
        using let baseLib = CSharpFixture(
            "namespace N5144BaseStatPropBase { public abstract class BaseStatProp { public static N5144BaseStatPropDep.MissingT P { get { return null; } } public static int if_ { get { return 0; } } } }",
            []Microsoft
                .CodeAnalysis
                .MetadataReference{Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(depLib.AssemblyPath)},
            assemblyName: "BaseStatPropBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "BaseStatPropHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildBaseStaticCollidingPropHolderAssembly("BaseStatPropHolder5144"))
            // Omit BaseStatPropDep5144 so colliding static ancestor property `Base.P` triggers SafeEnumerate fallback.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("BaseStatPropHolder5144")!!
            let holder = TypeOf(module, "BaseStatPropHolderNs5144.BaseStatPropExt")
            let clrHolder = resolver.FindTypeForComparison(
                "BaseStatPropHolder5144",
                "BaseStatPropHolderNs5144.BaseStatPropExt"
            )!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionProps = ClrTypeUtilities
                .SafeGetProperties(clrHolder, allMembers)
                .Select((p PropertyInfo) -> p.Name)
                .ToArray()
            Assert.Contains("if_", reflectionProps)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_PropertyAccessorNameAndPrivatePrimaryAccessor_MatchesMlc() {
        using let depLib = CSharpFixture(
            "namespace N5144PropAccDep { public sealed class MissingT { } }",
            assemblyName: "PropAccDep5144"
        )
        using let baseLib = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144PropAccBase {",
                    "    public abstract class SetOnlyBase {",
                    "        public int P { set { } }",
                    "        public static int if_ { get { return 0; } }",
                    "    }",
                    "    public abstract class GetOnlyBase {",
                    "        public int P { get { return 0; } }",
                    "        public static int if_ { get { return 0; } }",
                    "    }",
                    "    public abstract class PrivateGetterBase {",
                    "        public int P { private get { return 0; } set { } }",
                    "        public static int if_ { get { return 0; } }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "PropAccBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "PropAccHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildPropertyAccessorOrderHoldersAssembly("PropAccHolder5144"))
            // Omit PropAccDep5144: none of the 3 holders collide by primary accessor name/visibility, so no fallback runs.
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("PropAccHolder5144")!!
            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance

            for holderName in[]string{
                "PropAccHolderNs5144.GetOverSetExt",
                "PropAccHolderNs5144.SetOverGetExt",
                "PropAccHolderNs5144.GetOverPrivateGetExt"
            } {
                let holder = TypeOf(module, holderName)
                let clrHolder = resolver.FindTypeForComparison("PropAccHolder5144", holderName)!!
                let reflectionProps = ClrTypeUtilities
                    .SafeGetProperties(clrHolder, allMembers)
                    .Select((p PropertyInfo) -> p.Name)
                    .ToArray()
                Assert.DoesNotContain("if_", reflectionProps)

                Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
                Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            }
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_EnumNamedArgWithValueTypeRefInt32_MatchesReflection() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "IvtValTypeEnum5144.dll")
            File.WriteAllBytes(path, BuildIvtValueTypeRefEnumAssembly("IvtValTypeEnum5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtValTypeEnum5144")!!
            let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "IvtValTypeEnum5144")

            Assert.True(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "GoodFriend"))
            Assert.False(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "Other5144"))
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "Other5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionMethodIndex_PartialBaseChainWithMissingGrandparent_ExcludesBaseStaticExtensionLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let midPath = Path.Combine(dir, "PartialExtMid5144.dll")
            File.WriteAllBytes(midPath, BuildPartialChainMidWithExtensionsAssembly("PartialExtMid5144"))
            let holderPath = Path.Combine(dir, "PartialExtHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildPartialChainInheritedExtensionHolderAssembly("PartialExtHolder5144"))
            // Omit PartialExtGrand5144: MLC's RoType.NeedToSearchImmediateTypeOnly(Public | NonPublic | Static)
            // returns true without Instance or FlattenHierarchy, so SafeGetMethods does not walk BaseType or
            // trigger fallback and never retains Mid's static [Extension] methods; meanwhile allMembers (with
            // Instance) DOES trigger fallback.
            using let resolver = HandleResolver([]string{midPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("PartialExtHolder5144")!!
            let holder = TypeOf(module, "PartialExtHolderNs5144.PartialExtHolder")
            let clrHolder = resolver.FindTypeForComparison(
                "PartialExtHolder5144",
                "PartialExtHolderNs5144.PartialExtHolder"
            )!!

            const staticFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
            const allMembers = staticFlags | BindingFlags.Instance
            let reflectionStaticNames = ClrTypeUtilities
                .SafeGetMethods(clrHolder, staticFlags)
                .Select((m MethodInfo) -> m.Name)
                .ToArray()
            Assert.DoesNotContain("Ping", reflectionStaticNames)
            let reflectionAllNames = ClrTypeUtilities
                .SafeGetMethods(clrHolder, allMembers)
                .Select((m MethodInfo) -> m.Name)
                .ToArray()
            Assert.Contains("Ping", reflectionAllNames)

            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Ping", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Overload", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Shadowed", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q6_MemberIndex_UnflaggedCtorAndCctorNamedMethods_ExcludedFromConstructorsLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "UnflaggedCtor5144.dll")
            File.WriteAllBytes(path, BuildUnflaggedCtorNamedMethodsAssembly("UnflaggedCtor5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("UnflaggedCtor5144")!!
            let host = TypeOf(module, "UnflaggedCtorNs5144.Host")
            let clrHost = resolver.FindTypeForComparison("UnflaggedCtor5144", "UnflaggedCtorNs5144.Host")!!

            const declared = BindingFlags.DeclaredOnly |
                BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionCtors = clrHost.GetConstructors(declared)
            Assert.Single(reflectionCtors)
            Assert.Equal(".ctor", reflectionCtors[0].Name)
            let reflectionMethodNames = clrHost.GetMethods(declared).Select((m MethodInfo) -> m.Name).ToArray()
            Assert.Equal([]string{".ctor", ".cctor"}, reflectionMethodNames)

            Assert.Single(host.Constructors)
            Assert.Empty(host.StaticConstructors)
            Assert.Equal(2, host.GetMethods(".ctor").Length)
            Assert.Single(host.GetMethods(".cctor"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_InternalsVisibleTo_EnumFieldWithOmittedModoptDependency_DeniedLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "IvtModoptEnum5144.dll")
            File.WriteAllBytes(path, BuildIvtModoptMissingEnumAssembly("IvtModoptEnum5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("IvtModoptEnum5144")!!
            let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "IvtModoptEnum5144")

            Assert.False(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "GoodFriend"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(module, "GoodFriend"))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_Q26_CustomAttributeWithReadableTypeSpecParent_MatchesMlcAcrossIvtExtensionAndMarker() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "TypeSpecAttr5144.dll")
            File.WriteAllBytes(path, BuildReadableTypeSpecAttributesAssembly("TypeSpecAttr5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("TypeSpecAttr5144")!!
            let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "TypeSpecAttr5144")
            let clrHolder = resolver.FindTypeForComparison("TypeSpecAttr5144", "TypeSpecAttrNs5144.TypeSpecExtHolder")!!

            // MLC oracle checks across all 3 sites: IVT, [Extension], and [ExtensionMarker].
            Assert.True(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "TypeSpecFriend5144"))
            Assert.Equal(
                []string{"BlockOp"},
                resolver
                    .GetExtensionBlockMembers(clrHolder)
                    .ExtraInstanceMethods
                    .Select((m MethodInfo) -> m.Name)
                    .ToArray()
            )

            // Handle model checks across all 3 sites.
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "TypeSpecFriend5144"))
            Assert.True(module.HasExtensionAttribute)
            let holders = set.ExtensionHolders.GetHolders("TypeSpecAttrNs5144")
            let holder = Assert.Single(holders)
            Assert.Equal("TypeSpecAttrNs5144.TypeSpecExtHolder", holder.FullName)
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Ping", nil))
            Assert.Equal(
                []string{"BlockOp"},
                set
                    .GetExtensionBlockMembers(holder)
                    .ExtraInstanceMethods
                    .Select((m MetadataMethodSymbol) -> m.Name)
                    .ToArray()
            )
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "BlockOp", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q12_Q26_CustomAttributeWithModifiedTypeSpecParent_MatchesMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let resolvedPath = Path.Combine(dir, "ModTypeSpecAttr5144.dll")
            File.WriteAllBytes(
                resolvedPath,
                BuildReadableTypeSpecAttributesAssembly("ModTypeSpecAttr5144", addResolvedModifier: true)
            )
            using let resolver = HandleResolver([]string{resolvedPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ModTypeSpecAttr5144")!!
            let clrAsm = resolver.Assemblies.First((a Assembly) -> a.GetName().Name == "ModTypeSpecAttr5144")
            let clrHolder = resolver.FindTypeForComparison(
                "ModTypeSpecAttr5144",
                "TypeSpecAttrNs5144.TypeSpecExtHolder"
            )!!

            // MLC oracle accepts resolved modopt(M) CLASS <Attr> across IVT, [Extension], and [ExtensionMarker].
            Assert.True(ImportedAssemblySemantics.GrantsInternalAccessTo(clrAsm, "TypeSpecFriend5144"))
            Assert.Equal(
                []string{"BlockOp"},
                resolver
                    .GetExtensionBlockMembers(clrHolder)
                    .ExtraInstanceMethods
                    .Select((m MethodInfo) -> m.Name)
                    .ToArray()
            )

            // Handle model matches MLC across all 3 sites.
            Assert.True(MetadataAccessibility.GrantsInternalAccessTo(module, "TypeSpecFriend5144"))
            Assert.True(module.HasExtensionAttribute)
            let holder = Assert.Single(set.ExtensionHolders.GetHolders("TypeSpecAttrNs5144"))
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "Ping", nil))
            Assert.Equal(
                []string{"BlockOp"},
                set
                    .GetExtensionBlockMembers(holder)
                    .ExtraInstanceMethods
                    .Select((m MetadataMethodSymbol) -> m.Name)
                    .ToArray()
            )
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))

            // Negative case: modopt([OmittedMod5144]N.M) CLASS InternalsVisibleToAttribute must deny friend access.
            let missingPath = Path.Combine(dir, "MissingModTypeSpecAttr5144.dll")
            File.WriteAllBytes(missingPath, BuildMissingModTypeSpecIvtAssembly("MissingModTypeSpecAttr5144"))
            using let missingResolver = HandleResolver([]string{missingPath})
            let missingSet = missingResolver.ImageSet!!
            let missingModule = missingSet.FindModule("MissingModTypeSpecAttr5144")!!
            let missingClrAsm = missingResolver.Assemblies.First(
                (a Assembly) -> a.GetName().Name == "MissingModTypeSpecAttr5144"
            )
            Assert.False(ImportedAssemblySemantics.GrantsInternalAccessTo(missingClrAsm, "TypeSpecFriend5144"))
            Assert.False(MetadataAccessibility.GrantsInternalAccessTo(missingModule, "TypeSpecFriend5144"))
            Assert.Empty(MetadataModelComparison.CompareFixture(missingResolver, missingSet))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_PropertyGetterReturnWithOmittedModopt_ExcludedLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "PropAccModopt5144.dll")
            File.WriteAllBytes(path, BuildPropertyGetterOmittedModoptAssembly("PropAccModopt5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("PropAccModopt5144")!!
            let holder = TypeOf(module, "PropAccModoptNs5144.PropAccModoptExt")
            let clrHolder = resolver.FindTypeForComparison(
                "PropAccModopt5144",
                "PropAccModoptNs5144.PropAccModoptExt"
            )!!

            // Raw Q6 index retains the property, while SafeGetProperties excludes it via GetIndexParameters().
            Assert.Single(holder.GetProperties("if_"))
            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionProps = ClrTypeUtilities
                .SafeGetProperties(clrHolder, allMembers)
                .Select((p PropertyInfo) -> p.Name)
                .ToArray()
            Assert.DoesNotContain("if_", reflectionProps)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_TypeSpecBaseEncoding_ClassBaseAliasAndValueTypeEnumExclusion_MatchesMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "TypeSpecBase5144.dll")
            File.WriteAllBytes(path, BuildTypeSpecBaseEncodingAssembly("TypeSpecBase5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("TypeSpecBase5144")!!
            let derived = TypeOf(module, "TypeSpecBaseNs5144.TypeSpecDerivedExt")
            let clrDerived = resolver.FindTypeForComparison(
                "TypeSpecBase5144",
                "TypeSpecBaseNs5144.TypeSpecDerivedExt"
            )!!
            let clrValueType = resolver.FindTypeForComparison(
                "TypeSpecBase5144",
                "TypeSpecBaseNs5144.TypeSpecValueType"
            )!!
            let clrEnum = resolver.FindTypeForComparison("TypeSpecBase5144", "TypeSpecBaseNs5144.TypeSpecEnum")!!

            // MLC resolves TypeSpec bases for inherited fields and ValueType/Enum classification.
            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            Assert.Contains(
                "if_",
                ClrTypeUtilities.SafeGetFields(clrDerived, allMembers).Select((f FieldInfo) -> f.Name).ToArray()
            )
            Assert.True(clrValueType.IsValueType)
            Assert.False(clrValueType.IsClass)
            Assert.True(clrEnum.IsValueType)
            Assert.True(clrEnum.IsEnum)
            Assert.False(clrEnum.IsClass)

            // Handle model excludes ValueType/Enum TypeSpec bases from holders and includes Base.if_ in alias scope.
            Assert.Equal(
                []string{"TypeSpecBaseNs5144.TypeSpecDerivedExt"},
                set
                    .ExtensionHolders
                    .GetHolders("TypeSpecBaseNs5144")
                    .Select((h MetadataTypeSymbol) -> h.FullName)
                    .ToArray()
            )
            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(derived, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(derived, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q22_DelegateSignature_BaseWithOmittedModoptDependency_ReturnsFalseLikeMlc() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let path = Path.Combine(dir, "ModoptDelBase5144.dll")
            File.WriteAllBytes(path, BuildModoptDelegateBaseAssembly("ModoptDelBase5144"))
            using let resolver = HandleResolver([]string{path})
            let set = resolver.ImageSet!!
            let module = set.FindModule("ModoptDelBase5144")!!
            let del = TypeOf(module, "ModoptDelNs5144.ModoptDel")
            let clrDel = resolver.FindTypeForComparison("ModoptDelBase5144", "ModoptDelNs5144.ModoptDel")!!

            Assert.False(del.IsBaseChainComplete)
            Assert.False(ClrLoadContext.TryGetDelegateSignature(clrDel, out _, out _))
            Assert.Null(MetadataMemberLookup.TryGetDelegateInvokeMethod(del))
            Assert.False(MetadataMemberLookup.TryGetDelegateSignature(del, out _, out _))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q26_ExtensionAliasScope_InheritedPropertyWithPrivateGetAndPublicSet_RetainedLikeMlc() {
        using let baseLib = CSharpFixture(
            "namespace N5144MixedPropBase { public abstract class MixedPropBase { public int if_ { private get { return 0; } set { } } } }",
            assemblyName: "MixedPropBase5144"
        )
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let holderPath = Path.Combine(dir, "MixedPropHolder5144.dll")
            File.WriteAllBytes(holderPath, BuildMixedPropBaseHolderAssembly("MixedPropHolder5144"))
            using let resolver = HandleResolver([]string{baseLib.AssemblyPath, holderPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("MixedPropHolder5144")!!
            let holder = TypeOf(module, "MixedPropHolderNs5144.MixedPropExt")
            let clrHolder = resolver.FindTypeForComparison(
                "MixedPropHolder5144",
                "MixedPropHolderNs5144.MixedPropExt"
            )!!

            const allMembers = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Static |
                BindingFlags.Instance
            let reflectionProps = ClrTypeUtilities
                .SafeGetProperties(clrHolder, allMembers)
                .Select((p PropertyInfo) -> p.Name)
                .ToArray()
            Assert.Contains("if_", reflectionProps)

            Assert.Single(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if__", nil))
            Assert.Empty(set.ExtensionHolders.GetVisibleExtensionMethods(holder, "if_", nil))
            Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func Q6_CompareMode_TypeDeclaringMissingMemberProbeName_HasZeroDisagreements() {
        using let fixture = CSharpFixture(
            "namespace N5144Q6Probe { public class ProbeNameHost { public int __MissingMember5144__() { return 1; } } }",
            assemblyName: "ProbeName5144Q6"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("ProbeName5144Q6")!!
        let host = TypeOf(module, "N5144Q6Probe.ProbeNameHost")

        Assert.True(host.HasMemberNamed("__MissingMember5144__"))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    private func BuildIvtAssembly(assemblyName string, payloads [][]uint8) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let ivtTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute")
        )
        let ivtCtorRef = metadata.AddMemberReference(
            ivtTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        for payload in payloads {
            metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtorRef, metadata.GetOrAddBlob(payload))
        }
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtAndAssemblyMetadataAssembly(
        assemblyName string,
        ivtPayload []uint8,
        metadataPayload []uint8
    ) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let ivtTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute")
        )
        let ivtCtorRef = metadata.AddMemberReference(
            ivtTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let metaTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let metaCtorRef = metadata.AddMemberReference(
            metaTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x02, 0x01, 0x0E, 0x0E})
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtorRef, metadata.GetOrAddBlob(ivtPayload))
        metadata.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            metaCtorRef,
            metadata.GetOrAddBlob(metadataPayload)
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtAndMalformedTypeSpecAssembly(assemblyName string, ivtPayload []uint8) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let ivtTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute")
        )
        let ivtCtorRef = metadata.AddMemberReference(
            ivtTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        // Truncated GENERICINST TypeSpec blob (0x15 with no following bytes).
        let badTypeSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x15}))
        let badCtorRef = metadata.AddMemberReference(
            badTypeSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtorRef, metadata.GetOrAddBlob(ivtPayload))
        metadata.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            badCtorRef,
            metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionEarlierUnresolvedAttrAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedExtDep5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let missingAttrRef = metadata.AddTypeReference(
            goneRef,
            metadata.GetOrAddString("MissingNs"),
            metadata.GetOrAddString("EarlierTagAttribute")
        )
        let missingCtorRef = metadata.AddMemberReference(
            missingAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        // static int(int)
        let staticMethodSig = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let blockedMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("BlockedMethod"),
            staticMethodSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let goodMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("GoodMethod"),
            staticMethodSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let blockedHolder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtDepNs5144"),
            metadata.GetOrAddString("BlockedHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let partialHolder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtDepNs5144"),
            metadata.GetOrAddString("PartialHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            blockedMethod
        )

        // Assembly: unresolved attribute BEFORE [Extension].
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        // BlockedHolder: unresolved attribute BEFORE [Extension].
        metadata.AddCustomAttribute(blockedHolder, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(blockedHolder, extCtorRef, emptyAttrBlob)
        // PartialHolder: [Extension] BEFORE unresolved attribute (early-return true).
        metadata.AddCustomAttribute(partialHolder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(partialHolder, missingCtorRef, emptyAttrBlob)
        // BlockedMethod: unresolved attribute BEFORE [Extension].
        metadata.AddCustomAttribute(blockedMethod, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(blockedMethod, extCtorRef, emptyAttrBlob)
        // GoodMethod: [Extension] BEFORE unresolved attribute (early-return true).
        metadata.AddCustomAttribute(goodMethod, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(goodMethod, missingCtorRef, emptyAttrBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildUnresolvedExtensionAttributeAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneExtRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("GoneExtAttrLib5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let unresolvedExtRef = metadata.AddTypeReference(
            goneExtRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let unresolvedExtCtor = metadata.AddMemberReference(
            unresolvedExtRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let fakeMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("FakeExtMethod"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let fakeHolder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtGoneNs5144"),
            metadata.GetOrAddString("FakeExtHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            fakeMethod
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, unresolvedExtCtor, emptyAttrBlob)
        metadata.AddCustomAttribute(fakeHolder, unresolvedExtCtor, emptyAttrBlob)
        metadata.AddCustomAttribute(fakeMethod, unresolvedExtCtor, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionBlockEarlierUnresolvedAttrAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedBlockDep5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let markerAttrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute")
        )
        let markerAttrCtorRef = metadata.AddMemberReference(
            markerAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let missingAttrRef = metadata.AddTypeReference(
            goneRef,
            metadata.GetOrAddString("MissingNs"),
            metadata.GetOrAddString("EarlierTagAttribute")
        )
        let missingCtorRef = metadata.AddMemberReference(
            missingAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        // Prolog + "<M>$0" (5 bytes) + NumNamed = 0
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Lowered method on BlockHolder: static int Ping(int)
        let loweredPing = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Skeleton instance method on grouping type: instance int Ping()
        let skeletonPing = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Marker method on marker type: static void <Extension>$(int)
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )

        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtBlockDepNs5144"),
            metadata.GetOrAddString("BlockHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            loweredPing
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonPing
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)

        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonPing, markerAttrCtorRef, markerBlob)
        // Lowered method has unresolved attribute BEFORE [Extension]: regular scan rejects it, ExtraInstanceMethods retains it.
        metadata.AddCustomAttribute(loweredPing, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(loweredPing, extCtorRef, emptyAttrBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtUnqualifiedTypeArgAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let attributeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ivtCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ivtCtor
        )
        // Prolog + "GoodFriend" + NumNamed=1 + PROPERTY(0x54) + Type(0x50) + "T" + unqualified "System.Int32"
        let payload = []uint8{
            0x01,
            0x00,
            0x0A,
            0x47,
            0x6F,
            0x6F,
            0x64,
            0x46,
            0x72,
            0x69,
            0x65,
            0x6E,
            0x64,
            0x01,
            0x00,
            0x54,
            0x50,
            0x01,
            0x54,
            0x0C,
            0x53,
            0x79,
            0x73,
            0x74,
            0x65,
            0x6D,
            0x2E,
            0x49,
            0x6E,
            0x74,
            0x33,
            0x32
        }
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtor, metadata.GetOrAddBlob(payload))
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildTruncatedDelegateInvokeAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let multicastRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("MulticastDelegate")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Truncated Invoke signature: HASTHIS (0x20), paramCount=1 (0x01), return=Int32 (0x08), missing param0 type.
        let invokeMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot,
            MethodImplAttributes.Runtime,
            metadata.GetOrAddString("Invoke"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("TruncDelNs5144"),
            metadata.GetOrAddString("BrokenDel"),
            multicastRef,
            MetadataTokens.FieldDefinitionHandle(1),
            invokeMethod
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildRank33TypeSpecExtensionAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        // ARRAY (0x14) of Int32 (0x08) with rank 33 (0x21), 0 sizes, 0 lo-bounds.
        let rank33Spec = metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x14, 0x08, 0x21, 0x00, 0x00}))
        let rank33Ctor = metadata.AddMemberReference(
            rank33Spec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("Rank33Ns5144"),
            metadata.GetOrAddString("Rank33Holder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(holder, rank33Ctor, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPartialBaseChainHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PartialMid5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midBaseRef = metadata.AddTypeReference(
            midRef,
            metadata.GetOrAddString("PartialMid5144"),
            metadata.GetOrAddString("MidBase")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PartialChainNs5144"),
            metadata.GetOrAddString("PartialChainHolder"),
            midBaseRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionBlockMissingReturnAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedBlockRet5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let goneRetRef = metadata.AddTypeReference(
            goneRef,
            metadata.GetOrAddString("MissingNs"),
            metadata.GetOrAddString("GoneRet")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let markerAttrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute")
        )
        let markerAttrCtorRef = metadata.AddMemberReference(
            markerAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        let loweredSigBuilder = BlobBuilder()
        let loweredEnc = BlobEncoder(loweredSigBuilder).MethodSignature(isInstanceMethod: false)
        loweredEnc.Parameters(
            1,
            (ret ReturnTypeEncoder) -> ret.Type().Type(goneRetRef, false),
            (parms ParametersEncoder) -> parms.AddParameter().Type().Int32()
        )
        let skeletonSigBuilder = BlobBuilder()
        let skeletonEnc = BlobEncoder(skeletonSigBuilder).MethodSignature(isInstanceMethod: true)
        skeletonEnc.Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(goneRetRef, false),
            (parms ParametersEncoder) -> { }
        )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let loweredMake = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Make"),
            metadata.GetOrAddBlob(loweredSigBuilder),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let skeletonMake = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Make"),
            metadata.GetOrAddBlob(skeletonSigBuilder),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtBlockMissingRetNs5144"),
            metadata.GetOrAddString("BlockMissingRetHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            loweredMake
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonMake
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonMake, markerAttrCtorRef, markerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildMalformedBaseTypeSpecHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        // Truncated GENERICINST TypeSpec (0x15 with no following bytes).
        let badBaseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x15}))
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let badHolder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("MalformedBaseNs5144"),
            metadata.GetOrAddString("BadBaseHolder"),
            badBaseSpec,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let goodHolder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("MalformedBaseNs5144"),
            metadata.GetOrAddString("GoodAfterBadHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(badHolder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(goodHolder, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildTruncatedExtensionBlockAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let markerAttrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute")
        )
        let markerAttrCtorRef = metadata.AddMemberReference(
            markerAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // First static candidate on holder: truncated signature (0x00, paramCount=1, return=Int32, missing param0).
        let badCandidate = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("GoodOp"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Second static candidate on holder: valid static int GoodOp(int).
        let goodCandidate = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("GoodOp"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Truncated skeleton instance method on grouping type (HASTHIS, paramCount=1, return=Int32, missing param0).
        let badSkeleton = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("BadSkel"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Valid skeleton instance method on grouping type: instance int GoodOp().
        let goodSkeleton = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("GoodOp"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtBlockTruncNs5144"),
            metadata.GetOrAddString("TruncatedBlockHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            badCandidate
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            badSkeleton
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(badSkeleton, markerAttrCtorRef, markerBlob)
        metadata.AddCustomAttribute(goodSkeleton, markerAttrCtorRef, markerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildTruncatedPropertyHeaderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let countField = metadata.AddFieldDefinition(
            FieldAttributes.Public,
            metadata.GetOrAddString("Count"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        let pingMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let host = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            metadata.GetOrAddString("TruncPropNs5144"),
            metadata.GetOrAddString("TruncPropHost"),
            objectRef,
            countField,
            pingMethod
        )
        // Property with truncated 1-byte signature header (0x28 only, missing parameter count).
        let brokenProp = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("BrokenProp"),
            metadata.GetOrAddBlob([]uint8{0x28})
        )
        let validIndexer = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("Item"),
            metadata.GetOrAddBlob([]uint8{0x28, 0x01, 0x08, 0x08})
        )
        metadata.AddPropertyMap(host, brokenProp)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildMalformedAncestorHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        // Truncated GENERICINST TypeSpec on the grandparent link (MidWithBadBase.BaseType).
        let badGrandparentSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x15}))
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let midWithBadBase = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract,
            metadata.GetOrAddString("MalformedAncNs5144"),
            metadata.GetOrAddString("MidWithBadBase"),
            badGrandparentSpec,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("MalformedAncNs5144"),
            metadata.GetOrAddString("ValidHolderOverBadGrandparent"),
            midWithBadBase,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtMultiInstanceFieldEnumAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let enumRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let field1 = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        metadata.AddFieldDefinition(
            FieldAttributes.Public,
            metadata.GetOrAddString("extra"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        let ivtCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("BadEnumNs5144"),
            metadata.GetOrAddString("BadEnum"),
            enumRef,
            field1,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(3),
            ivtCtor
        )
        // Prolog + "GoodFriend" + NumNamed=1 + PROPERTY(0x54) + ENUM(0x55) + "BadEnumNs5144.BadEnum" + "M" + int32(1)
        let enumNameBytes = System.Text.Encoding.UTF8.GetBytes("BadEnumNs5144.BadEnum")
        let payload = List[uint8]()
        payload.AddRange([]uint8{0x01, 0x00, 0x0A, 0x47, 0x6F, 0x6F, 0x64, 0x46, 0x72, 0x69, 0x65, 0x6E, 0x64})
        payload.AddRange([]uint8{0x01, 0x00, 0x54, 0x55, uint8(enumNameBytes.Length)})
        payload.AddRange(enumNameBytes)
        payload.AddRange([]uint8{0x01, 0x4D, 0x01, 0x00, 0x00, 0x00})
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtor, metadata.GetOrAddBlob(payload.ToArray()))
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildDerivedAliasHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("DerivedAliasBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144DerivedBase"),
            metadata.GetOrAddString("AliasBase")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let staticSig = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let mWhile = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("while"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mLet = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("let"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mFor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("for"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("DerivedAliasNs5144"),
            metadata.GetOrAddString("DerivedExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            mWhile
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mWhile, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mLet, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mIf, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mFor, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionBlockBadGroupingAttrAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedGroupingAttr5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let markerAttrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute")
        )
        let markerAttrCtorRef = metadata.AddMemberReference(
            markerAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let missingAttrRef = metadata.AddTypeReference(
            goneRef,
            metadata.GetOrAddString("MissingNs"),
            metadata.GetOrAddString("EarlierTagAttribute")
        )
        let missingCtorRef = metadata.AddMemberReference(
            missingAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let loweredPing = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let skeletonPing = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtBadGroupNs5144"),
            metadata.GetOrAddString("BadGroupingHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            loweredPing
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonPing
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        // Grouping type has unresolved attribute BEFORE [Extension]: reflection rejects the group.
        metadata.AddCustomAttribute(groupingType, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonPing, markerAttrCtorRef, markerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPartialScopeHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PartialScopeMid5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midTypeRef = metadata.AddTypeReference(
            midAsmRef,
            metadata.GetOrAddString("N5144PartialScopeMid"),
            metadata.GetOrAddString("Mid")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let staticSig = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let mIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mFor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("for"),
            staticSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PartialScopeNs5144"),
            metadata.GetOrAddString("PartialExt"),
            midTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            mIf
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mIf, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mFor, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildHideDerivedHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("HideBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let missingDepRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("HideDep5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144HideBase"),
            metadata.GetOrAddString("HideBase")
        )
        let missingPayloadRef = metadata.AddTypeReference(
            missingDepRef,
            metadata.GetOrAddString("N5144HideDep"),
            metadata.GetOrAddString("MissingPayload")
        )
        let action1Ref = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Action`1")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let staticExtSig = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})

        let actionMissingBlob = BlobBuilder()
        BlobEncoder(actionMissingBlob)
            .TypeSpecificationSignature()
            .GenericInstantiation(action1Ref, 1, false)
            .AddArgument()
            .Type(missingPayloadRef, false)
        let actionMissingSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(actionMissingBlob))

        let fieldSigBlob = BlobBuilder()
        BlobEncoder(fieldSigBlob).FieldSignature().Type(missingPayloadRef, false)
        let propSigBlob = BlobBuilder()
        BlobEncoder(propSigBlob).PropertySignature(isInstanceProperty: true).Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(missingPayloadRef, false),
            (p ParametersEncoder) -> { }
        )
        let getterSigBlob = BlobBuilder()
        BlobEncoder(getterSigBlob).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(missingPayloadRef, false),
            (p ParametersEncoder) -> { }
        )
        let eventAccSigBlob = BlobBuilder()
        BlobEncoder(eventAccSigBlob)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (p ParametersEncoder) -> p
                    .AddParameter()
                    .Type()
                    .GenericInstantiation(action1Ref, 1, false)
                    .AddArgument()
                    .Type(missingPayloadRef, false)
            )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let badFieldIf = metadata.AddFieldDefinition(
            FieldAttributes.Public,
            metadata.GetOrAddString("if_"),
            metadata.GetOrAddBlob(fieldSigBlob)
        )
        let getLet = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_let_"),
            metadata.GetOrAddBlob(getterSigBlob),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let addWhile = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("add_while_"),
            metadata.GetOrAddBlob(eventAccSigBlob),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let removeWhile = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("remove_while_"),
            metadata.GetOrAddBlob(eventAccSigBlob),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mWhile = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("while"),
            staticExtSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mLet = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("let"),
            staticExtSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let mIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            staticExtSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("HideDerivedNs5144"),
            metadata.GetOrAddString("HideExt"),
            baseTypeRef,
            badFieldIf,
            getLet
        )
        let badPropLet = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("let_"),
            metadata.GetOrAddBlob(propSigBlob)
        )
        metadata.AddPropertyMap(holder, badPropLet)
        metadata.AddMethodSemantics(badPropLet, MethodSemanticsAttributes.Getter, getLet)

        let badEventWhile = metadata.AddEvent(
            EventAttributes.None,
            metadata.GetOrAddString("while_"),
            actionMissingSpec
        )
        metadata.AddEventMap(holder, badEventWhile)
        metadata.AddMethodSemantics(badEventWhile, MethodSemanticsAttributes.Adder, addWhile)
        metadata.AddMethodSemantics(badEventWhile, MethodSemanticsAttributes.Remover, removeWhile)

        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mWhile, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mLet, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mIf, extCtorRef, emptyAttrBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionBlockBadSkeletonAttrAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let goneRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedSkelAttr5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let markerAttrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute")
        )
        let markerAttrCtorRef = metadata.AddMemberReference(
            markerAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let missingAttrRef = metadata.AddTypeReference(
            goneRef,
            metadata.GetOrAddString("MissingNs"),
            metadata.GetOrAddString("EarlierTagAttribute")
        )
        let missingCtorRef = metadata.AddMemberReference(
            missingAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let loweredPing = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let skeletonPing = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtBadSkelNs5144"),
            metadata.GetOrAddString("BadSkelAttrHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            loweredPing
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonPing
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        // Skeleton method has unresolved attribute BEFORE [ExtensionMarker]: reflection returns null.
        metadata.AddCustomAttribute(skeletonPing, missingCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonPing, markerAttrCtorRef, markerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildSimpleDerivedIfHolderAssembly(
        assemblyName string,
        baseAssemblyName string,
        baseNamespace string,
        baseTypeName string,
        holderNamespace string,
        holderTypeName string
    ) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(baseAssemblyName),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString(baseNamespace),
            metadata.GetOrAddString(baseTypeName)
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let mIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString(holderNamespace),
            metadata.GetOrAddString(holderTypeName),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            mIf
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(mIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildMixedAccessibilityEventBaseAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let actionRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Action")
        )
        let accSigBlob = BlobBuilder()
        BlobEncoder(accSigBlob)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(actionRef, false)
            )
        let accSig = metadata.GetOrAddBlob(accSigBlob)
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Private add accessor + Public remove accessor.
        let addIf = metadata.AddMethodDefinition(
            MethodAttributes.Private | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("add_if_"),
            accSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let removeIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("remove_if_"),
            accSig,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let baseType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract,
            metadata.GetOrAddString("MixedEvNs5144"),
            metadata.GetOrAddString("MixedEvBase"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            addIf
        )
        let evIf = metadata.AddEvent(EventAttributes.None, metadata.GetOrAddString("if_"), actionRef)
        metadata.AddEventMap(baseType, evIf)
        metadata.AddMethodSemantics(evIf, MethodSemanticsAttributes.Adder, addIf)
        metadata.AddMethodSemantics(evIf, MethodSemanticsAttributes.Remover, removeIf)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildNonHideBySigDerivedMethodHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("NoHbsBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let depAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("NoHbsDep5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144NoHbsBase"),
            metadata.GetOrAddString("NoHbsBase")
        )
        let missingArgRef = metadata.AddTypeReference(
            depAsmRef,
            metadata.GetOrAddString("N5144NoHbsDep"),
            metadata.GetOrAddString("MissingArg")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let badMethodSig = BlobBuilder()
        BlobEncoder(badMethodSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Type().Int32(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(missingArgRef, false)
            )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Non-virtual, WITHOUT HideBySig, unreadable parameter type.
        let badDerivedIf = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if_"),
            metadata.GetOrAddBlob(badMethodSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("NoHbsHolderNs5144"),
            metadata.GetOrAddString("NoHbsExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            badDerivedIf
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildVirtualOverrideMissingReturnHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OvRetBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let depAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OvRetDep5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144OvRetBase"),
            metadata.GetOrAddString("OvRetBase")
        )
        let missingRetRef = metadata.AddTypeReference(
            depAsmRef,
            metadata.GetOrAddString("N5144OvRetDep"),
            metadata.GetOrAddString("MissingRet")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let ovSig = BlobBuilder()
        BlobEncoder(ovSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(missingRetRef, false),
            (p ParametersEncoder) -> { }
        )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Virtual ReuseSlot override (no NewSlot) with 0 params and missing return type.
        let ovIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if_"),
            metadata.GetOrAddBlob(ovSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("OvRetHolderNs5144"),
            metadata.GetOrAddString("OvRetExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ovIf
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildExtensionBlockMultiArgMarkerAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        // Prolog + "<M>$0" + int32(1) + NumNamed = 0
        let twoArgMarkerBlob = metadata.GetOrAddBlob(
            []uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00}
        )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Namesake ExtensionMarkerAttribute(string, int)
        let markerAttrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x02, 0x01, 0x0E, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let loweredPing = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let skeletonPing = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerAttrCtor
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ExtMultiArgNs5144"),
            metadata.GetOrAddString("MultiArgMarkerHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            loweredPing
        )
        let groupingType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonPing
        )
        let markerType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(groupingType, holderType)
        metadata.AddNestedType(markerType, groupingType)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holderType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(groupingType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonPing, markerAttrCtor, twoArgMarkerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildVirtualOverrideMismatchedArityHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("ArityOvBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let depAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("ArityOvDep5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144ArityOvBase"),
            metadata.GetOrAddString("ArityOvBase")
        )
        let missingTRef = metadata.AddTypeReference(
            depAsmRef,
            metadata.GetOrAddString("N5144ArityOvDep"),
            metadata.GetOrAddString("MissingT")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        // Generic instance method void M<T>(MissingT) with generic arity 1.
        let genOvSig = BlobBuilder()
        BlobEncoder(genOvSig)
            .MethodSignature(isInstanceMethod: true, genericParameterCount: 1)
            .Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(missingTRef, false)
            )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Virtual ReuseSlot generic method M<T>(MissingT) colliding by name with non-generic virtual base M().
        let ovM = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("M"),
            metadata.GetOrAddBlob(genOvSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddGenericParameter(ovM, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("ArityOvHolderNs5144"),
            metadata.GetOrAddString("ArityOvExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ovM
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildAttributedStaticCtorHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let cctor = metadata.AddMethodDefinition(
            MethodAttributes.Private |
                MethodAttributes.Static |
                MethodAttributes.HideBySig |
                MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".cctor"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x00, 0x01}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let ping = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("CctorExtNs5144"),
            metadata.GetOrAddString("CctorExtHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            cctor
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(cctor, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(ping, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildBaseStaticCollidingPropHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("BaseStatPropBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144BaseStatPropBase"),
            metadata.GetOrAddString("BaseStatProp")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let getP = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_P"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("BaseStatPropHolderNs5144"),
            metadata.GetOrAddString("BaseStatPropExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            getP
        )
        let propP = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("P"),
            metadata.GetOrAddBlob([]uint8{0x28, 0x00, 0x08})
        )
        metadata.AddPropertyMap(holder, propP)
        metadata.AddMethodSemantics(propP, MethodSemanticsAttributes.Getter, getP)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPropertyAccessorOrderHoldersAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PropAccBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let depAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PropAccDep5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let setOnlyBaseRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144PropAccBase"),
            metadata.GetOrAddString("SetOnlyBase")
        )
        let getOnlyBaseRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144PropAccBase"),
            metadata.GetOrAddString("GetOnlyBase")
        )
        let privateGetterBaseRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144PropAccBase"),
            metadata.GetOrAddString("PrivateGetterBase")
        )
        let missingTRef = metadata.AddTypeReference(
            depAsmRef,
            metadata.GetOrAddString("N5144PropAccDep"),
            metadata.GetOrAddString("MissingT")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})

        let missingPropSig = BlobBuilder()
        BlobEncoder(missingPropSig).PropertySignature(isInstanceProperty: true).Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(missingTRef, false),
            (p ParametersEncoder) -> { }
        )
        let missingPropBlob = metadata.GetOrAddBlob(missingPropSig)

        let missingGetSig = BlobBuilder()
        BlobEncoder(missingGetSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (ret ReturnTypeEncoder) -> ret.Type().Type(missingTRef, false),
            (p ParametersEncoder) -> { }
        )
        let missingGetBlob = metadata.GetOrAddBlob(missingGetSig)

        let missingSetSig = BlobBuilder()
        BlobEncoder(missingSetSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(missingTRef, false)
            )
        let missingSetBlob = metadata.GetOrAddBlob(missingSetSig)
        let extIfBlob = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        // Holder 1: GetOverSetExt : SetOnlyBase (unreadable get-only P over readable set-only Base.P)
        let h1GetP = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_P"),
            missingGetBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h1If = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            extIfBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h1 = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PropAccHolderNs5144"),
            metadata.GetOrAddString("GetOverSetExt"),
            setOnlyBaseRef,
            MetadataTokens.FieldDefinitionHandle(1),
            h1GetP
        )
        let h1PropP = metadata.AddProperty(PropertyAttributes.None, metadata.GetOrAddString("P"), missingPropBlob)
        metadata.AddPropertyMap(h1, h1PropP)
        metadata.AddMethodSemantics(h1PropP, MethodSemanticsAttributes.Getter, h1GetP)

        // Holder 2: SetOverGetExt : GetOnlyBase (unreadable set-only P over readable get-only Base.P)
        let h2SetP = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("set_P"),
            missingSetBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h2If = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            extIfBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h2 = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PropAccHolderNs5144"),
            metadata.GetOrAddString("SetOverGetExt"),
            getOnlyBaseRef,
            MetadataTokens.FieldDefinitionHandle(1),
            h2SetP
        )
        let h2PropP = metadata.AddProperty(PropertyAttributes.None, metadata.GetOrAddString("P"), missingPropBlob)
        metadata.AddPropertyMap(h2, h2PropP)
        metadata.AddMethodSemantics(h2PropP, MethodSemanticsAttributes.Setter, h2SetP)

        // Holder 3: GetOverPrivateGetExt : PrivateGetterBase (unreadable get-only P over Base.P with private get + public set)
        let h3GetP = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_P"),
            missingGetBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h3If = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            extIfBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let h3 = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PropAccHolderNs5144"),
            metadata.GetOrAddString("GetOverPrivateGetExt"),
            privateGetterBaseRef,
            MetadataTokens.FieldDefinitionHandle(1),
            h3GetP
        )
        let h3PropP = metadata.AddProperty(PropertyAttributes.None, metadata.GetOrAddString("P"), missingPropBlob)
        metadata.AddPropertyMap(h3, h3PropP)
        metadata.AddMethodSemantics(h3PropP, MethodSemanticsAttributes.Getter, h3GetP)

        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h1, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h1If, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h2, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h2If, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h3, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(h3If, extCtorRef, emptyAttrBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtValueTypeRefEnumAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let enumRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let int32Ref = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Int32")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Encode `value__` using ELEMENT_TYPE_VALUETYPE (0x11) referencing TypeRef System.Int32.
        let valueFieldSig = BlobBuilder()
        BlobEncoder(valueFieldSig).FieldSignature().Type(int32Ref, isValueType: true)
        let valueField = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob(valueFieldSig)
        )
        let ivtCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("ValTypeEnumNs5144"),
            metadata.GetOrAddString("ValTypeEnum"),
            enumRef,
            valueField,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(2),
            ivtCtor
        )
        // Prolog + "GoodFriend" + NumNamed=1 + PROPERTY(0x54) + ENUM(0x55) + "ValTypeEnumNs5144.ValTypeEnum" + "M" + int32(1)
        let enumNameBytes = System.Text.Encoding.UTF8.GetBytes("ValTypeEnumNs5144.ValTypeEnum")
        let payload = List[uint8]()
        payload.AddRange([]uint8{0x01, 0x00, 0x0A, 0x47, 0x6F, 0x6F, 0x64, 0x46, 0x72, 0x69, 0x65, 0x6E, 0x64})
        payload.AddRange([]uint8{0x01, 0x00, 0x54, 0x55, uint8(enumNameBytes.Length)})
        payload.AddRange(enumNameBytes)
        payload.AddRange([]uint8{0x01, 0x4D, 0x01, 0x00, 0x00, 0x00})
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtor, metadata.GetOrAddBlob(payload.ToArray()))
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPartialChainMidWithExtensionsAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let grandAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PartialExtGrand5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let grandTypeRef = metadata.AddTypeReference(
            grandAsmRef,
            metadata.GetOrAddString("N5144PartialExtGrand"),
            metadata.GetOrAddString("Grand")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let intToIntBlob = metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ping = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            intToIntBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let shadowed = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Shadowed"),
            intToIntBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let overload = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Overload"),
            intToIntBlob,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract,
            metadata.GetOrAddString("N5144PartialExtMid"),
            metadata.GetOrAddString("Mid"),
            grandTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ping
        )
        metadata.AddCustomAttribute(ping, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(shadowed, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(overload, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPartialChainInheritedExtensionHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("PartialExtMid5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let midTypeRef = metadata.AddTypeReference(
            midAsmRef,
            metadata.GetOrAddString("N5144PartialExtMid"),
            metadata.GetOrAddString("Mid")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Non-[Extension] HideBySig static int Shadowed(int) hides Mid.Shadowed(int).
        let shadowed = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Shadowed"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Non-[Extension] HideBySig static int Overload(string) does NOT hide Mid.Overload(int).
        let overload = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Overload"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PartialExtHolderNs5144"),
            metadata.GetOrAddString("PartialExtHolder"),
            midTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            shadowed
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildUnflaggedCtorNamedMethodsAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Real constructor (SpecialName | RTSpecialName).
        let realCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public |
                MethodAttributes.HideBySig |
                MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Ordinary method named ".ctor" missing SpecialName/RTSpecialName.
        metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        // Ordinary static method named ".cctor" missing SpecialName/RTSpecialName.
        metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".cctor"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x00, 0x01}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            metadata.GetOrAddString("UnflaggedCtorNs5144"),
            metadata.GetOrAddString("Host"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            realCtor
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildIvtModoptMissingEnumAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let missingDepRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedModoptDep5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let enumRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let missingModRef = metadata.AddTypeReference(
            missingDepRef,
            metadata.GetOrAddString("N5144Modopt"),
            metadata.GetOrAddString("MissingMod")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Field signature: int32 modopt([OmittedModoptDep5144]N5144Modopt.MissingMod).
        let fieldSig = BlobBuilder()
        let fieldEncoder = BlobEncoder(fieldSig).FieldSignature()
        fieldEncoder.CustomModifiers().AddModifier(missingModRef, isOptional: true)
        fieldEncoder.Int32()
        let valueField = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob(fieldSig)
        )
        let ivtCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("ModoptEnumNs5144"),
            metadata.GetOrAddString("ModoptEnum"),
            enumRef,
            valueField,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(2),
            ivtCtor
        )
        // Prolog + "GoodFriend" + NumNamed=1 + PROPERTY(0x54) + ENUM(0x55) + "ModoptEnumNs5144.ModoptEnum" + "M" + int32(1)
        let enumNameBytes = System.Text.Encoding.UTF8.GetBytes("ModoptEnumNs5144.ModoptEnum")
        let payload = List[uint8]()
        payload.AddRange([]uint8{0x01, 0x00, 0x0A, 0x47, 0x6F, 0x6F, 0x64, 0x46, 0x72, 0x69, 0x65, 0x6E, 0x64})
        payload.AddRange([]uint8{0x01, 0x00, 0x54, 0x55, uint8(enumNameBytes.Length)})
        payload.AddRange(enumNameBytes)
        payload.AddRange([]uint8{0x01, 0x4D, 0x01, 0x00, 0x00, 0x00})
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, ivtCtor, metadata.GetOrAddBlob(payload.ToArray()))
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildReadableTypeSpecAttributesAssembly(
        assemblyName string,
        addResolvedModifier bool = false
    ) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let ivtTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let volatileRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("IsVolatile")
        )
        // Wrap IVT and Extension TypeRefs inside readable CLASS TypeSpecs (optionally with modopt(IsVolatile)).
        let ivtSpecBlob = BlobBuilder()
        let ivtEncoder = BlobEncoder(ivtSpecBlob).TypeSpecificationSignature()
        if addResolvedModifier {
            ivtEncoder.CustomModifiers().AddModifier(volatileRef, isOptional: true)
        }
        ivtEncoder.Type(ivtTypeRef, isValueType: false)
        let ivtSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(ivtSpecBlob))
        let ivtCtorRef = metadata.AddMemberReference(
            ivtSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )

        let extSpecBlob = BlobBuilder()
        let extEncoder = BlobEncoder(extSpecBlob).TypeSpecificationSignature()
        if addResolvedModifier {
            extEncoder.CustomModifiers().AddModifier(volatileRef, isOptional: true)
        }
        extEncoder.Type(extTypeRef, isValueType: false)
        let extSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(extSpecBlob))
        let extCtorRef = metadata.AddMemberReference(
            extSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )

        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Local ExtensionMarkerAttribute(string) referenced through a CLASS TypeSpec.
        let markerAttrCtorDef = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let ping = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("Ping"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let loweredBlockOp = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("BlockOp"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let skeletonBlockOp = metadata.AddMethodDefinition(
            MethodAttributes.Public,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("BlockOp"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("<Extension>$"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let markerAttrDef = metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionMarkerAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerAttrCtorDef
        )
        let markerSpecBlob = BlobBuilder()
        let markerEncoder = BlobEncoder(markerSpecBlob).TypeSpecificationSignature()
        if addResolvedModifier {
            markerEncoder.CustomModifiers().AddModifier(volatileRef, isOptional: true)
        }
        markerEncoder.Type(markerAttrDef, isValueType: false)
        let markerSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(markerSpecBlob))
        let markerCtorRef = metadata.AddMemberReference(
            markerSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("TypeSpecAttrNs5144"),
            metadata.GetOrAddString("TypeSpecExtHolder"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ping
        )
        let grouping = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class | TypeAttributes.Sealed | TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<G>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            skeletonBlockOp
        )
        let marker = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic |
                TypeAttributes.Class |
                TypeAttributes.Abstract |
                TypeAttributes.Sealed |
                TypeAttributes.SpecialName,
            default(StringHandle),
            metadata.GetOrAddString("<M>$0"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            markerMethod
        )
        metadata.AddNestedType(grouping, holder)
        metadata.AddNestedType(marker, grouping)

        let friendBytes = System.Text.Encoding.UTF8.GetBytes("TypeSpecFriend5144")
        let ivtPayload = List[uint8]()
        ivtPayload.AddRange([]uint8{0x01, 0x00, uint8(friendBytes.Length)})
        ivtPayload.AddRange(friendBytes)
        ivtPayload.AddRange([]uint8{0x00, 0x00})
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        let markerBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x05, 0x3C, 0x4D, 0x3E, 0x24, 0x30, 0x00, 0x00})

        metadata.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            ivtCtorRef,
            metadata.GetOrAddBlob(ivtPayload.ToArray())
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(ping, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(grouping, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(skeletonBlockOp, markerCtorRef, markerBlob)

        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildMissingModTypeSpecIvtAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let missingModAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedModTypeSpecDep5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let ivtTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("InternalsVisibleToAttribute")
        )
        let missingModRef = metadata.AddTypeReference(
            missingModAsmRef,
            metadata.GetOrAddString("N5144MissingMod"),
            metadata.GetOrAddString("MissingMod")
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ivtSpecBlob = BlobBuilder()
        let ivtEncoder = BlobEncoder(ivtSpecBlob).TypeSpecificationSignature()
        ivtEncoder.CustomModifiers().AddModifier(missingModRef, isOptional: true)
        ivtEncoder.Type(ivtTypeRef, isValueType: false)
        let ivtSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(ivtSpecBlob))
        let ivtCtorRef = metadata.AddMemberReference(
            ivtSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0E})
        )
        let friendBytes = System.Text.Encoding.UTF8.GetBytes("TypeSpecFriend5144")
        let ivtPayload = List[uint8]()
        ivtPayload.AddRange([]uint8{0x01, 0x00, uint8(friendBytes.Length)})
        ivtPayload.AddRange(friendBytes)
        ivtPayload.AddRange([]uint8{0x00, 0x00})
        metadata.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            ivtCtorRef,
            metadata.GetOrAddBlob(ivtPayload.ToArray())
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildPropertyGetterOmittedModoptAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let omittedRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedPropMod5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let missingModRef = metadata.AddTypeReference(
            omittedRef,
            metadata.GetOrAddString("N5144PropMod"),
            metadata.GetOrAddString("MissingMod")
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        // Getter returns `int32 modopt([OmittedPropMod5144]N5144PropMod.MissingMod)` while Property sig is plain `int32`.
        let getterSig = BlobBuilder()
        BlobEncoder(getterSig).MethodSignature(isInstanceMethod: false).Parameters(
            0,
            (ret ReturnTypeEncoder) -> {
                ret.CustomModifiers().AddModifier(missingModRef, isOptional: true)
                ret.Type().Int32()
            },
            (p ParametersEncoder) -> { }
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let getIf = metadata.AddMethodDefinition(
            MethodAttributes.Public |
                MethodAttributes.Static |
                MethodAttributes.SpecialName |
                MethodAttributes.HideBySig,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("get_if_"),
            metadata.GetOrAddBlob(getterSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("PropAccModoptNs5144"),
            metadata.GetOrAddString("PropAccModoptExt"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            getIf
        )
        let propIf = metadata.AddProperty(
            PropertyAttributes.None,
            metadata.GetOrAddString("if_"),
            metadata.GetOrAddBlob([]uint8{0x08, 0x00, 0x08})
        )
        metadata.AddPropertyMap(holder, propIf)
        metadata.AddMethodSemantics(propIf, MethodSemanticsAttributes.Getter, getIf)
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildTypeSpecBaseEncodingAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let valueTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("ValueType")
        )
        let enumRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let baseField = metadata.AddFieldDefinition(
            FieldAttributes.Public,
            metadata.GetOrAddString("if_"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        let enumValueField = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x08})
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let baseClass = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract,
            metadata.GetOrAddString("TypeSpecBaseNs5144"),
            metadata.GetOrAddString("BaseClass"),
            objectRef,
            baseField,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let baseSpecBlob = BlobBuilder()
        BlobEncoder(baseSpecBlob).TypeSpecificationSignature().Type(baseClass, isValueType: false)
        let baseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(baseSpecBlob))

        let vtSpecBlob = BlobBuilder()
        BlobEncoder(vtSpecBlob).TypeSpecificationSignature().Type(valueTypeRef, isValueType: false)
        let vtSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(vtSpecBlob))

        let enumSpecBlob = BlobBuilder()
        BlobEncoder(enumSpecBlob).TypeSpecificationSignature().Type(enumRef, isValueType: false)
        let enumSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(enumSpecBlob))

        let derived = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("TypeSpecBaseNs5144"),
            metadata.GetOrAddString("TypeSpecDerivedExt"),
            baseSpec,
            MetadataTokens.FieldDefinitionHandle(2),
            extIf
        )
        let vtType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("TypeSpecBaseNs5144"),
            metadata.GetOrAddString("TypeSpecValueType"),
            vtSpec,
            MetadataTokens.FieldDefinitionHandle(2),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let enumType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("TypeSpecBaseNs5144"),
            metadata.GetOrAddString("TypeSpecEnum"),
            enumSpec,
            enumValueField,
            MetadataTokens.MethodDefinitionHandle(2)
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(derived, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(vtType, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(enumType, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildModoptDelegateBaseAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let omittedRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("OmittedDelBaseMod5144"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let multicastRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("MulticastDelegate")
        )
        let missingModRef = metadata.AddTypeReference(
            omittedRef,
            metadata.GetOrAddString("N5144DelMod"),
            metadata.GetOrAddString("MissingMod")
        )
        let baseSpecBlob = BlobBuilder()
        let baseEncoder = BlobEncoder(baseSpecBlob).TypeSpecificationSignature()
        baseEncoder.CustomModifiers().AddModifier(missingModRef, isOptional: true)
        baseEncoder.Type(multicastRef, isValueType: false)
        let baseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(baseSpecBlob))
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let invokeMethod = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot,
            MethodImplAttributes.Runtime,
            metadata.GetOrAddString("Invoke"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("ModoptDelNs5144"),
            metadata.GetOrAddString("ModoptDel"),
            baseSpec,
            MetadataTokens.FieldDefinitionHandle(1),
            invokeMethod
        )
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func BuildMixedPropBaseHolderAssembly(assemblyName string) []uint8 {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("MixedPropBase5144"),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            cast[AssemblyFlags](0),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            metadata.GetOrAddString("N5144MixedPropBase"),
            metadata.GetOrAddString("MixedPropBase")
        )
        let extTypeRef = metadata.AddTypeReference(
            coreRef,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("ExtensionAttribute")
        )
        let extCtorRef = metadata.AddMemberReference(
            extTypeRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob([]uint8{0x20, 0x00, 0x01})
        )
        let emptyAttrBlob = metadata.GetOrAddBlob([]uint8{0x01, 0x00, 0x00, 0x00})
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let extIf = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("if"),
            metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x08, 0x08}),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let holder = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            metadata.GetOrAddString("MixedPropHolderNs5144"),
            metadata.GetOrAddString("MixedPropExt"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            extIf
        )
        metadata.AddCustomAttribute(EntityHandle.AssemblyDefinition, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(holder, extCtorRef, emptyAttrBlob)
        metadata.AddCustomAttribute(extIf, extCtorRef, emptyAttrBlob)
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder())
        let blob = BlobBuilder()
        pe.Serialize(blob)
        return blob.ToArray()
    }

    private func AssertMethodMatrix(
        owner MetadataTypeSymbol,
        name string,
        nonFriendGeneral bool,
        nonFriendDerived bool,
        friendGeneral bool,
        friendDerived bool
    ) {
        let method = owner.GetMethods(name)[0]
        Assert.Equal(
            nonFriendGeneral,
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, "Stranger5144", isDerivedAccess: false)
        )
        Assert.Equal(
            nonFriendDerived,
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, "Stranger5144", isDerivedAccess: true)
        )
        Assert.Equal(
            friendGeneral,
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, "FriendPlain5144", isDerivedAccess: false)
        )
        Assert.Equal(
            friendDerived,
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, "FriendPlain5144", isDerivedAccess: true)
        )
    }

    private func AssertFieldMatrix(
        owner MetadataTypeSymbol,
        name string,
        nonFriendGeneral bool,
        nonFriendDerived bool,
        friendGeneral bool,
        friendDerived bool
    ) {
        let field = owner.GetFields(name)[0]
        Assert.Equal(
            nonFriendGeneral,
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, "Stranger5144", isDerivedAccess: false)
        )
        Assert.Equal(
            nonFriendDerived,
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, "Stranger5144", isDerivedAccess: true)
        )
        Assert.Equal(
            friendGeneral,
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, "FriendPlain5144", isDerivedAccess: false)
        )
        Assert.Equal(
            friendDerived,
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, "FriendPlain5144", isDerivedAccess: true)
        )
    }

    private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
        Assert.True(module.TryGetDefinition(fullName, out var handle), fullName)
        return module.GetTypeSymbol(handle)
    }

    private func HandleResolver(paths []string) ReferenceResolver {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        return ReferenceResolver.WithReferences(paths)
    }
}
