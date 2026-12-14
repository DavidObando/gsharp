// <copyright file="Issue4756TupleOverrideContractTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Tests
import System
import System.IO
import System.Reflection
import Xunit

class Issue4756TupleOverrideContractTests {
    @Theory
    @InlineData("Task", "none", false, int32(3))
    @InlineData("ValueTask", "none", false, int32(3))
    @InlineData("Task", "open", false, int32(4))
    @InlineData("ValueTask", "open", false, int32(4))
    @InlineData("Task", "closed", false, int32(4))
    @InlineData("ValueTask", "closed", false, int32(4))
    @InlineData("Task", "none", true, int32(4))
    @InlineData("ValueTask", "none", true, int32(4))
    @InlineData("Task", "open", true, int32(8))
    @InlineData("ValueTask", "open", true, int32(8))
    func ImportedAsyncTuple_OverridesAndImplements(envelope string, genericMode string, isInterface bool, arity int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let generic = genericMode != "none"
        let isOpen = genericMode == "open"
        let kind = if isInterface {
            "interface"
        } else {
            "abstract class"
        }
        let nativeGeneric = if generic {
            "<T> where T : class"
        } else {
            ""
        }
        let nativeRequired = if generic {
            "T"
        } else {
            "Box"
        }
        let sourceGeneric = if isOpen {
            "[T class]"
        } else {
            ""
        }
        let sourceRequired = if isOpen {
            "T"
        } else {
            "Box"
        }
        let parent = if isOpen {
            "Contract[T]"
        } else if generic {
            "Contract[Box]"
        } else {
            "Contract"
        }
        let overrideModifier = if isInterface {
            ""
        } else {
            "override "
        }
        let abstractModifier = if isInterface {
            ""
        } else {
            "abstract "
        }
        let nullableValueNative = if arity >= 4 {
            ", int? Number"
        } else {
            ""
        }
        let nullableValueSource = if arity >= 4 {
            ", Number int32?"
        } else {
            ""
        }
        let nullableValueResult = if arity >= 4 {
            ", nil"
        } else {
            ""
        }
        let tailNative = if arity == 8 {
            ", int D, int E, int F, OptionalBox? Last"
        } else {
            ""
        }
        let tailSource = if arity == 8 {
            ", D int32, E int32, F int32, Last OptionalBox?"
        } else {
            ""
        }
        let tailResult = if arity == 8 {
            ", 4, 5, 6, nil"
        } else {
            ""
        }
        let nativeTuple = "($nativeRequired Required, OptionalBox? Optional, int Code$nullableValueNative$tailNative)"
        let sourceTuple = "(Required $sourceRequired, Optional OptionalBox?, Code int32$nullableValueSource$tailSource)"
        let sourceReturn = if envelope == "ValueTask" {
            "ValueTask[$sourceTuple]"
        } else {
            sourceTuple
        }
        let native = fixture.CompileCSharp(
            "#nullable enable\nusing System.Threading.Tasks;\nnamespace Tuple4756;\n" +
                "public sealed class Box { }\npublic sealed class OptionalBox { }\n" +
                "public $kind Contract$nativeGeneric { public ${abstractModifier}$envelope<$nativeTuple> Read($nativeRequired value); }",
            "native4756"
        )
        let emitted = fixture.Compile(
            "package Tuple4756\nimport System.Threading.Tasks\n" +
                "class Rows$sourceGeneric : $parent {\n" +
                "    ${overrideModifier}async func Read(value $sourceRequired) $sourceReturn {\n" +
                "        return (value, nil, 3$nullableValueResult$tailResult)\n    }\n}",
            "Tuple4756",
            executable: false,
            "/r:" + native
        )
        let closedRows = if isOpen {
            "Rows<Box>"
        } else {
            "Rows"
        }
        let closedContract = if generic {
            "Contract<Box>"
        } else {
            "Contract"
        }
        let valueCheck = if arity >= 4 {
            " || row.Number != null"
        } else {
            ""
        }
        let tailCheck = if arity == 8 {
            " || row.D != 4 || row.E != 5 || row.F != 6 || row.Last != null"
        } else {
            ""
        }
        let consumer = fixture.CompileCSharp(
            "using System;\nusing Tuple4756;\npublic static class Consumer {\n" +
                "public static string Run() { $closedContract rows = new $closedRows(); var value = new Box();\n" +
                "var row = rows.Read(value).GetAwaiter().GetResult();\n" +
                "if (!ReferenceEquals(value, row.Required) || row.Optional != null || row.Code != 3$valueCheck$tailCheck) " +
                "throw new Exception(\"tuple contract\"); return \"tuple:required-identity;nullable-leaves:nil;code:3\"; }\n}",
            "consumer4756",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, "tuple:required-identity;nullable-leaves:nil;code:3")
    }

    @Theory
    @InlineData("disable", "Box?", true, "", true)
    @InlineData("disable", "Box", true, "", true)
    @InlineData("enable", "Box?", false, "", true)
    @InlineData("enable", "Box", true, "", true)
    @InlineData("disable", "Box?", true, "Task", true)
    @InlineData("disable", "Box", true, "Task", true)
    @InlineData("enable", "Box?", false, "Task", true)
    @InlineData("enable", "Box", true, "Task", true)
    @InlineData("disable", "Box?", true, "ValueTask", true)
    @InlineData("disable", "Box", true, "ValueTask", true)
    @InlineData("enable", "Box?", false, "ValueTask", true)
    @InlineData("enable", "Box", true, "ValueTask", true)
    @InlineData("disable", "Box?", true, "Task", false)
    @InlineData("disable", "Box?", true, "ValueTask", false)
    @InlineData("enable", "Box?", false, "Task", false)
    @InlineData("enable", "Box?", false, "ValueTask", false)
    func ImportedOverride_DistinguishesObliviousAndStatedNonNull(
        context string,
        leaf string,
        accepted bool,
        envelope string,
        isTuple bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let nativeResult = if isTuple {
            "(Box Value, int Code)"
        } else {
            "Box"
        }
        let sourceResult = if isTuple {
            "(Value $leaf, Code int32)"
        } else {
            leaf
        }
        let nativeReturn = if envelope == "" {
            nativeResult
        } else {
            "$envelope<$nativeResult>"
        }
        let sourceReturn = if envelope == "ValueTask" {
            "ValueTask[$sourceResult]"
        } else {
            sourceResult
        }
        let asyncModifier = if envelope == "" {
            ""
        } else {
            "async "
        }
        let native = fixture.CompileCSharp(
            "#nullable $context\nusing System.Threading.Tasks;\nnamespace Tuple4795;\npublic sealed class Box { }\n" +
                "public abstract class Contract { public abstract $nativeReturn Read(bool choose); }",
            "native4795"
        )
        let result = if !isTuple {
            "nil"
        } else if leaf == "Box?" {
            "(nil, 1)"
        } else {
            "(Box(), 1)"
        }
        let (exit, output) = fixture.TryCompile(
            "package Tuple4795\nimport System.Threading.Tasks\nclass Rows : Contract {\n" +
                "    override ${asyncModifier}func Read(choose bool) $sourceReturn -> $result\n}",
            "Tuple4795",
            executable: false,
            "/r:" + native
        )
        let emitted = Path.Combine(fixture.Directory, "Tuple4795.dll")
        if !accepted {
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0185", output, StringComparison.Ordinal)
            let column = if envelope == "" {
                19
            } else {
                25
            }
            Assert.Contains("Tuple4795.gs(4,$column,4,", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(emitted))
            return
        }
        Assert.True(exit == 0, output)
        let expectedNil = if leaf == "Box?" {
            "true"
        } else {
            "false"
        }
        let awaitSuffix = if envelope == "" {
            ""
        } else {
            ".GetAwaiter().GetResult()"
        }
        let check = if isTuple {
            "(row.Value == null) != $expectedNil || row.Code != 1"
        } else {
            "(row == null) != $expectedNil"
        }
        let expected = if isTuple {
            "tuple:base-dispatch;code:1"
        } else {
            "reference:base-dispatch;nil"
        }
        let consumer = fixture.CompileCSharp(
            "using System;\nusing Tuple4795;\npublic static class Consumer {\n" +
                "public static string Run() { Contract rows = new Rows(); var row = rows.Read(false)$awaitSuffix;\n" +
                "if ($check) throw new Exception(\"return\");\n" +
                "return \"$expected\"; }\n}",
            "consumer4795",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, expected)
    }

    @Theory
    @InlineData("nullable", "disable", true)
    @InlineData("nullable", "enable", false)
    @InlineData("ref", "disable", true)
    @InlineData("ref", "enable", false)
    @InlineData("Task", "disable", true)
    @InlineData("Task", "enable", false)
    @InlineData("ValueTask", "disable", true)
    @InlineData("ValueTask", "enable", false)
    func WrappedTupleOverride_PreservesTheLeafContract(shape string, context string, accepted bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const Tuple = "(Value Box?, Code int32)"
        const NativeTuple = "(Box Value, int Code)"
        let nativeReturn = switch shape {
            case "nullable": NativeTuple + "?"
            case "ref": "ref " + NativeTuple
            default: "$shape<$NativeTuple>"
        }
        let sourceReturn = switch shape {
            case "nullable": Tuple + "?"
            case "ref": "ref " + Tuple
            default: "$shape[$Tuple]"
        }
        let value = switch shape {
            case "nullable": "row"
            case "ref": "ref row"
            case "Task": "Task.FromResult[$Tuple](row)"
            default: "ValueTask[$Tuple](row)"
        }
        let native = fixture.CompileCSharp(
            "#nullable $context\nusing System.Threading.Tasks;\nnamespace Wrapped4795;\npublic sealed class Box { }\n" +
                "public abstract class Contract { public abstract $nativeReturn Read(); }",
            "nativeWrapped4795"
        )
        let (exit, output) = fixture.TryCompile(
            "package Wrapped4795\nimport System.Threading.Tasks\nclass Rows : Contract {\n" +
                "    var row $Tuple = (nil, 1)\n" +
                "    override func Read() $sourceReturn { return $value }\n}",
            "Wrapped4795",
            executable: false,
            "/r:" + native
        )
        let emitted = Path.Combine(fixture.Directory, "Wrapped4795.dll")
        if !accepted {
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0185", output, StringComparison.Ordinal)
            Assert.Contains("Wrapped4795.gs(5,19,5,", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(emitted))
            return
        }
        Assert.True(exit == 0, output)
        let read = switch shape {
            case "nullable": "var maybe = rows.Read(); if (!maybe.HasValue) throw new Exception(\"presence\"); var row = maybe.Value;"
            case "ref": "ref var row = ref rows.Read(); row.Code = 9; if (rows.Read().Code != 9) throw new Exception(\"alias\"); row.Code = 1;"
            default: "var row = rows.Read().GetAwaiter().GetResult();"
        }
        let consumer = fixture.CompileCSharp(
            "using System;\nusing Wrapped4795;\npublic static class Consumer {\n" +
                "public static string Run() { Contract rows = new Rows(); $read\n" +
                "if (row.Value != null || row.Code != 1) throw new Exception(\"wrapped return\");\n" +
                "return \"wrapped:base-dispatch;nil;code:1\"; }\n}",
            "consumerWrapped4795",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, "wrapped:base-dispatch;nil;code:1")
    }

    @Theory
    @InlineData("nongeneric-base", true)
    @InlineData("native-subclass", true)
    @InlineData("generic-subclass", true)
    @InlineData("source-subclass", true)
    @InlineData("nullable-subclass", false)
    @InlineData("nullable-generic-subclass", false)
    func CovariantTaskOverride_ProjectsOnlyTheContractResult(shape string, accepted bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let annotation = if accepted {
            ""
        } else {
            "?"
        }
        let value = if accepted {
            "new Box()"
        } else {
            "null"
        }
        let nativeReturn = if shape == "nongeneric-base" {
            "Task"
        } else {
            "Task<(Box Value, int Code)>"
        }
        let native = fixture.CompileCSharp(
            "#nullable enable\nusing System.Threading.Tasks;\nnamespace Covariant4795;\npublic sealed class Box { }\n" +
                "public abstract class Contract { public abstract $nativeReturn Read(); }\n" +
                "public class RowsTask : Task<(Box$annotation Value, int Code)> {\n" +
                "public RowsTask() : base(() => ($value, 1)) { RunSynchronously(); } }\n" +
                "public class GenericRowsTask<T> : RowsTask { }",
            "nativeCovariant4795"
        )
        let sourceReturn = switch shape {
            case "nongeneric-base": "Task[Box]"
            case "generic-subclass", "nullable-generic-subclass": "GenericRowsTask[Box?]"
            case "source-subclass": "SourceTask"
            default: "RowsTask"
        }
        let sourceValue = if shape == "nongeneric-base" {
            "Task.FromResult[Box](Box())"
        } else {
            "$sourceReturn()"
        }
        let (exit, output) = fixture.TryCompile(
            "package Covariant4795\nimport System.Threading.Tasks\nclass SourceTask : RowsTask { }\n" +
                "class Rows : Contract {\n    override func Read() $sourceReturn -> $sourceValue\n}",
            "Covariant4795",
            executable: false,
            "/r:" + native
        )
        let emitted = Path.Combine(fixture.Directory, "Covariant4795.dll")
        if !accepted {
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0185", output, StringComparison.Ordinal)
            Assert.Contains("Covariant4795.gs(5,19,5,", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(emitted))
            return
        }
        Assert.True(exit == 0, output)
        let check = if shape == "nongeneric-base" {
            "task.GetAwaiter().GetResult(); if (task is not Task<Box> typed || typed.Result == null) throw new Exception(\"result\");"
        } else {
            "var row = task.GetAwaiter().GetResult(); if (row.Value == null || row.Code != 1) throw new Exception(\"result\");"
        }
        let genericCheck = if shape == "generic-subclass" {
            "if (task.GetType().GetGenericArguments()[0] != typeof(Box)) throw new Exception(\"erasure\");"
        } else {
            ""
        }
        let consumer = fixture.CompileCSharp(
            "using System;\nusing System.Threading.Tasks;\nusing Covariant4795;\npublic static class Consumer {\n" +
                "public static string Run() { Contract rows = new Rows(); var task = rows.Read(); $check $genericCheck\n" +
                "return \"covariant:base-dispatch;nonnull-result\"; }\n}",
            "consumerCovariant4795",
            native,
            emitted
        )
        if shape != "nongeneric-base" && Environment.Version.Major >= 11 {
            // Issue #5765: .NET 11.0.0 CoreCLR throws TypeLoadException on cross-assembly
            // covariant return overrides of Task<ValueTuple<...>> even for Roslyn-compiled C#.
            // Verify IL strictly and assert runtime parity with an equivalent C# control.
            IlVerifier.Verify(native)
            IlVerifier.Verify(emitted, []string{native})
            IlVerifier.Verify(consumer, []string{native, emitted})
            let assemblies = EmittedFixture.LoadTogether(native, emitted, consumer)
            let entry = assemblies[2].GetType("Consumer", throwOnError: true)!!.GetMethod("Run")!!
            try {
                Assert.Equal("covariant:base-dispatch;nonnull-result", entry.Invoke(nil, nil))
            } catch (ex TargetInvocationException) when ex.InnerException is TypeLoadException loadEx {
                Assert.Contains("Method 'Read' in type 'Covariant4795.Rows'", loadEx.Message, StringComparison.Ordinal)
                let csControl = fixture.CompileCSharp(
                    "using System;\nusing System.Threading.Tasks;\nusing Covariant4795;\n" +
                        "public class CsRows : Contract { public override RowsTask Read() => new RowsTask(); }\n" +
                        "public static class CsConsumer { public static string Run() { Contract r = new CsRows(); return r.Read().GetAwaiter().GetResult().Code.ToString(); } }",
                    "csControlCovariant4795",
                    native
                )
                let controlAssemblies = EmittedFixture.LoadTogether(native, csControl)
                let controlEntry = controlAssemblies[1].GetType("CsConsumer", throwOnError: true)!!.GetMethod("Run")!!
                let controlEx = Assert.Throws[TargetInvocationException](() -> controlEntry.Invoke(nil, nil))
                let controlLoad = Assert.IsType[TypeLoadException](controlEx.InnerException)
                Assert.Contains("Method 'Read' in type 'CsRows'", controlLoad.Message, StringComparison.Ordinal)
            }
            return
        }
        VerifyAndRun(native, emitted, consumer, "covariant:base-dispatch;nonnull-result")
    }

    @Theory
    @InlineData("ref", "?", "", false)
    @InlineData("ref", "?", "?", true)
    @InlineData("ref readonly", "?", "", true)
    @InlineData("", "?", "", true)
    @InlineData("ref readonly", "", "?", false)
    @InlineData("", "", "?", false)
    func TupleReturn_OnlyWritableAliasesRequireBothDirections(
        modifier string,
        nativeAnnotation string,
        sourceAnnotation string,
        accepted bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let prefix = if modifier == "" {
            ""
        } else {
            modifier + " "
        }
        let native = fixture.CompileCSharp(
            "#nullable enable\nnamespace Alias4795;\npublic sealed class Box { }\n" +
                "public abstract class Contract { public abstract ${prefix}(Box$nativeAnnotation Value, int Code) Read(); }",
            "nativeAlias4795"
        )
        let value = if modifier == "" {
            "row"
        } else {
            "ref row"
        }
        let (exit, output) = fixture.TryCompile(
            "package Alias4795\nclass Rows : Contract {\n" +
                "    var row (Value Box$sourceAnnotation, Code int32) = (Box(), 1)\n" +
                "    override func Read() ${prefix}(Value Box$sourceAnnotation, Code int32) { return $value }\n}",
            "Alias4795",
            executable: false,
            "/r:" + native
        )
        let emitted = Path.Combine(fixture.Directory, "Alias4795.dll")
        if !accepted {
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0185", output, StringComparison.Ordinal)
            Assert.Contains("Alias4795.gs(4,19,4,", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(emitted))
            return
        }
        Assert.True(exit == 0, output)
        let action = if modifier == "ref" {
            "ref var row = ref rows.Read(); row.Value = null; row.Code = 9; " +
                "if (rows.Read().Value != null || rows.Read().Code != 9) throw new Exception(\"alias\");"
        } else {
            "var row = rows.Read(); if (row.Value == null || row.Code != 1) throw new Exception(\"nonnull result\");"
        }
        let expected = if modifier == "ref" {
            "alias:nil;code:9"
        } else {
            "return:nonnull;code:1"
        }
        let consumer = fixture.CompileCSharp(
            "using System;\nusing Alias4795;\npublic static class Consumer {\n" +
                "public static string Run() { Contract rows = new Rows(); $action return \"$expected\"; }\n}",
            "consumerAlias4795",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, expected)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func UnconstrainedGenericRefTuple_UsesTheInScopeMethodArgument(genericOwner bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let nativeOwner = if genericOwner {
            "<O> where O : class"
        } else {
            ""
        }
        let sourceOwner = if genericOwner {
            "[O class]"
        } else {
            ""
        }
        let parent = if genericOwner {
            "Contract[O]"
        } else {
            "Contract"
        }
        let native = fixture.CompileCSharp(
            "#nullable enable\nnamespace GenericRef4795;\npublic sealed class Box { }\n" +
                "public abstract class Contract$nativeOwner {\n" +
                "public abstract ref (T? Value, int Code) Read<T>((T? Value, int Code)[] values); }",
            "nativeGenericRef4795"
        )
        let emitted = fixture.Compile(
            "package GenericRef4795\nclass Rows$sourceOwner : $parent {\n" +
                "    override func Read[U any](values [](Value U, Code int32)) ref (Value U, Code int32) {\n" +
                "        return ref values[0]\n    }\n}",
            "GenericRef4795",
            executable: false,
            "/r:" + native
        )
        let owner = if genericOwner {
            "<Box>"
        } else {
            ""
        }
        let consumer = fixture.CompileCSharp(
            "#nullable enable\nusing System;\nusing GenericRef4795;\npublic static class Consumer {\n" +
                "public static string Run() { Contract$owner rows = new Rows$owner(); var box = new Box();\n" +
                "var first = new (Box? Value, int Code)[] { (box, 1) }; ref var reference = ref rows.Read<Box>(first);\n" +
                "reference.Code = 9; if (!ReferenceEquals(box, first[0].Value) || first[0].Code != 9) throw new Exception(\"reference alias\");\n" +
                "var second = new (int Value, int Code)[] { (7, 1) }; ref var value = ref rows.Read<int>(second);\n" +
                "value.Code = 9; if (second[0].Value != 7 || second[0].Code != 9) throw new Exception(\"value alias\");\n" +
                "return \"generic-ref:box-identity;int:7;alias:9\"; }\n}",
            "consumerGenericRef4795",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, "generic-ref:box-identity;int:7;alias:9")
    }

    @Theory
    @InlineData("Task", "disable", "", true)
    @InlineData("ValueTask", "disable", "", true)
    @InlineData("Task", "enable", "", false)
    @InlineData("ValueTask", "enable", "", false)
    @InlineData("Task", "enable", "?", true)
    @InlineData("ValueTask", "enable", "?", true)
    func ImportedGenericMethodTuple_PreservesEachLeafContract(
        envelope string,
        context string,
        requiredAnnotation string,
        accepted bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let optionalAnnotation = if context == "enable" {
            "?"
        } else {
            ""
        }
        let native = fixture.CompileCSharp(
            "#nullable $context\nusing System.Threading.Tasks;\nnamespace Generic4756;\n" +
                "public sealed class Box { }\npublic abstract class Contract {\n" +
                "public abstract $envelope<(T Value, Box$requiredAnnotation Required, Box$optionalAnnotation Optional)> " +
                "Read<T>(T value) where T : class;\n}",
            "nativeGeneric4756"
        )
        let tuple = "(Value U, Required Box?, Optional Box?)"
        let sourceReturn = if envelope == "ValueTask" {
            "ValueTask[$tuple]"
        } else {
            tuple
        }
        let (exit, output) = fixture.TryCompile(
            "package Generic4756\nimport System.Threading.Tasks\nclass Rows : Contract {\n" +
                "    override async func Read[U class](value U) $sourceReturn -> (value, nil, nil)\n}",
            "Generic4756",
            executable: false,
            "/r:" + native
        )
        let emitted = Path.Combine(fixture.Directory, "Generic4756.dll")
        if !accepted {
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0185", output, StringComparison.Ordinal)
            Assert.Contains("Generic4756.gs(4,25,4,", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(emitted))
            return
        }
        Assert.True(exit == 0, output)
        let consumer = fixture.CompileCSharp(
            "using System;\nusing Generic4756;\npublic static class Consumer {\n" +
                "public static string Run() { Contract rows = new Rows(); var value = new Box();\n" +
                "var row = rows.Read(value).GetAwaiter().GetResult();\n" +
                "if (!ReferenceEquals(value, row.Value) || row.Required != null || row.Optional != null) " +
                "throw new Exception(\"generic return\"); return \"generic:identity;nullable-leaves:nil\"; }\n}",
            "consumerGeneric4756",
            native,
            emitted
        )
        VerifyAndRun(native, emitted, consumer, "generic:identity;nullable-leaves:nil")
    }

    @Theory
    @InlineData("string?", "string?", "null", "nullable")
    @InlineData("[]string?", "string?[]", "new string?[] { null, \"x\" }", "array")
    @InlineData("(Value string?, Code int32)", "(string? Value, int Code)", "(null, 7)", "tuple")
    func NamedDelegateReturn_NativeReflectionMatchesRoslyn(
        sourceReturn string,
        nativeReturn string,
        expression string,
        shape string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let native = fixture.CompileCSharp(
            "#nullable enable\nnamespace Delegate4763;\npublic delegate $nativeReturn Result(string value);",
            "native4763"
        )
        let emitted = fixture.Compile(
            "package Delegate4763\ndelegate Result(value string) $sourceReturn;",
            "delegate4763",
            executable: false
        )
        let expected = switch shape {
            case "array": "NotNull/Nullable"
            case "tuple": "NotNull/Nullable/NotNull"
            default: "Nullable"
        }
        for producer in[]string{native, emitted} {
            IlVerifier.Verify(producer)
            let consumer = fixture.CompileCSharp(`#nullable enable
using System;
using System.Reflection;
using Delegate4763;
public static class Consumer {
    public static string Run() {
        Result callback = value => ` + expression + `;
        var result = callback("x");
        ` + switch shape {
                    case "array": "if (result.Length != 2 || result[0] != null || result[1] != \"x\") throw new Exception(\"array\");"
                    case "tuple": "if (result.Value != null || result.Code != 7) throw new Exception(\"tuple\");"
                    default: "if (result != null) throw new Exception(\"nullable\");"
                } + `
        var invoke = typeof(Result).GetMethod("Invoke") ?? throw new Exception("Invoke");
        var context = new NullabilityInfoContext();
        if (context.Create(invoke.GetParameters()[0]).ReadState != NullabilityState.NotNull)
            throw new Exception("parameter");
        var info = context.Create(invoke.ReturnParameter);
        var states = info.ReadState.ToString();
        if (info.ElementType != null) states += "/" + info.ElementType.ReadState;
        foreach (var argument in info.GenericTypeArguments) states += "/" + argument.ReadState;
        return states;
    }
}`, Path.GetFileNameWithoutExtension(producer) + "Consumer", producer)
            IlVerifier.Verify(consumer, []string{producer})
            let pair = EmittedFixture.LoadTogether(producer, consumer)
            let entry = pair[1].GetType("Consumer", throwOnError: true)!!.GetMethod("Run")!!
            Assert.Equal(expected, entry.Invoke(nil, nil))
        }
    }

    shared {
        private func VerifyAndRun(native string, emitted string, consumer string, expected string) {
            IlVerifier.Verify(native)
            IlVerifier.Verify(emitted, []string{native})
            IlVerifier.Verify(consumer, []string{native, emitted})
            let assemblies = EmittedFixture.LoadTogether(native, emitted, consumer)
            let entry = assemblies[2].GetType("Consumer", throwOnError: true)!!.GetMethod("Run")!!
            Assert.Equal(expected, entry.Invoke(nil, nil))
        }
    }
}
