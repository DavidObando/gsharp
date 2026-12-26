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
