// <copyright file="Issue6894ImportedMethodConstraintTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Text
import Xunit

class Issue6894ImportedMethodConstraintTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ObliviousSpecialConstraintsCheckTheArgumentInsteadOfItsErasure(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
using System;
namespace Contract;
public static class Sink {
    public static void NNew<T>(T v) where T : new() => Console.Write("new;");
    public static void NCls<T>(T v) where T : class => Console.Write("class;");
    public static void NVal<T>(T v) where T : struct => Console.Write("struct;");
}`, "special_lib")
        let reference = "/reference:" + library
        let previousMode = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            let (code, log) = fixture.TryCompile(`import Contract
class UNo { init(x int32) {} }
func BadCtor() { Sink.NNew[UNo](UNo(1)) }
func BadOpen[T class](v T) { Sink.NNew[T](v) }
func BadClass[T](v T) { Sink.NCls[T](v) }
func BadStruct[T](v T) { Sink.NVal(v) }`, "special_bad", false, reference)
            Assert.NotEqual(0, code)
            Assert.Contains("special_bad.gs(3,27,3,32): error GS0152", log)
            Assert.Contains("special_bad.gs(4,39,4,42): error GS0152", log)
            Assert.Contains("special_bad.gs(5,30,5,40): error GS0159", log)
            Assert.Contains("special_bad.gs(6,31,6,38): error GS0159", log)

            let app = fixture.Compile(`import Contract
class UYes {}
func GoodClass[T class](v T) {
    Sink.NCls[T](v)
    Sink.NCls(v)
}
func GoodStruct[T struct](v T) {
    Sink.NVal[T](v)
    Sink.NVal(v)
}
func Main() {
    Sink.NNew[UYes](UYes())
    Sink.NNew(UYes())
    GoodClass[UYes](UYes())
    GoodStruct[int32](1)
}`, "special_app", true, reference)
            IlVerifier.Verify(app, []string{library})
            Assert.Equal(Encoding.UTF8.GetBytes("new;new;class;class;struct;struct;"), fixture.RunBytes(app))
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previousMode)
        }
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ImportsClassAndInterfaceConstraints(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
using System;
namespace Contract;
public interface Root {}
public interface Derived : Root {}
public class Leaf : Derived {}
public static class Sink {
    public static void NeedType<T>(T value) where T : Type => Console.Write("type;");
    public static void NeedRoot<T>(T value) where T : Root => Console.Write("root;");
}`, "constraint_lib")
        let reference = "/reference:" + library
        let previousMode = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            let app = fixture.Compile(`import System
import Contract

func Direct[T Type](value T) {
    Sink.NeedType[T](value)
    Sink.NeedType(value)
}
func ThroughBase[U Type, V U, T V](value T) {
    Sink.NeedType[T](value)
    Sink.NeedType(value)
}
func ThroughInterface[U Derived, T U](value T) {
    Sink.NeedRoot[T](value)
    Sink.NeedRoot(value)
}
func ThroughClass[U Leaf, T U](value T) {
    Sink.NeedRoot[T](value)
    Sink.NeedRoot(value)
}
func Main() {
    Direct[Type](typeof(string))
    ThroughBase[Type, Type, Type](typeof(string))
    ThroughInterface[Derived, Leaf](Leaf())
    ThroughClass[Leaf, Leaf](Leaf())
}`, "constraint_app", true, reference)
            Assert.Equal(Encoding.UTF8.GetBytes("type;type;type;type;root;root;root;root;"), fixture.RunBytes(app))

            let (code, log) = fixture.TryCompile(`import System
import Contract
func Bad[T class](value T) {
    Sink.NeedType[T](value)
    Sink.NeedRoot(value)
}`, "constraint_bad", false, reference)
            Assert.NotEqual(0, code)
            Assert.Contains("constraint_bad.gs(4,10,4,28): error GS0159", log)
            Assert.Contains("constraint_bad.gs(5,10,5,25): error GS0159", log)
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previousMode)
        }
    }
}
