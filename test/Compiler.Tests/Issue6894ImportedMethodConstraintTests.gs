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
    func ObliviousGenericBoundsMatchWithoutWeakeningStatedNullability(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
using System;
namespace Contract;
public class GBase<T> {}
public interface IBox<T> {}
public abstract class Self<T> where T : Self<T> {}
public static class Sink {
    public static void NGB<T>(T v) where T : GBase<string> => Console.Write("base;");
    public static void NBox<T>(T v) where T : IBox<string> => Console.Write("box;");
    public static void NSelf<T>(T v) where T : Self<T> => Console.Write("self;");
}
#nullable enable
public static class Strict {
    public static void NGB<T>(T v) where T : GBase<string> {}
    public static void NBox<T>(T v) where T : IBox<string> {}
}`, "nested_lib")
        let reference = "/reference:" + library
        let previousMode = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            let app = fixture.Compile(`import Contract
class UB : GBase[string] {}
class UI : IBox[string] {}
class US : Self[US] {}
func K[U GBase[string], T U](v T) {
    Sink.NGB[T](v)
    Sink.NGB(v)
}
func L[U IBox[string], T U](v T) {
    Sink.NBox[T](v)
    Sink.NBox(v)
}
func M[T Self[T]](v T) {
    Sink.NSelf[T](v)
    Sink.NSelf(v)
}
func Main() {
    K[UB, UB](UB())
    L[UI, UI](UI())
    M[US](US())
    Sink.NGB[UB](UB())
    Sink.NGB(UB())
    Sink.NBox[UI](UI())
    Sink.NBox(UI())
    Sink.NSelf[US](US())
    Sink.NSelf(US())
}`, "nested_app", true, reference)
            IlVerifier.Verify(app, []string{library})
            Assert.Equal(
                Encoding.UTF8.GetBytes("base;base;box;box;self;self;base;base;box;box;self;self;"),
                fixture.RunBytes(app)
            )
            let (code, log) = fixture.TryCompile(`import Contract
class UB : GBase[string?] {}
class UI : IBox[string?] {}
func A(v UB) { Strict.NGB[UB](v) }
func B(v UI) { Strict.NBox(v) }
func C(v UB) { Sink.NGB[UB](v) }
func D(v UI) { Sink.NBox(v) }`, "nested_bad", false, reference)
            Assert.NotEqual(0, code)
            for location in[]string{"4,23,4,33", "5,23,5,30", "6,21,6,31", "7,21,7,28"} {
                Assert.Contains("nested_bad.gs(" + location + "): error GS0159", log)
            }
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previousMode)
        }
    }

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
