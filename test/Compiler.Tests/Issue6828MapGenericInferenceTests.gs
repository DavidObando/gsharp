// <copyright file="Issue6828MapGenericInferenceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

class Issue6828MapGenericInferenceTests {
    @Fact
    func SourceMapParameter_InfersKeyAndValueTypeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package Map6828
import System
import System.Collections.Generic
func G[T](a map[string, T]) string -> typeof(T).Name
func K[TK, TV](a map[TK, TV]) string -> typeof(TK).Name + "/" + typeof(TV).Name
func N[T](a map[string, map[T, bool]]) string -> typeof(T).Name
func Main() {
    let m = map[string, int32]{}
    Console.WriteLine(G(m))
    Console.WriteLine(G(Dictionary[string, int64]()))
    Console.WriteLine(K(m))
    Console.WriteLine(N(map[string, map[uint8, bool]]{}))
}`, "Map6828", true)
        IlVerifier.Verify(dll)
        Assert.Equal("Int32\nInt64\nString/Int32\nByte\n", fixture.Run(dll))
    }

    @Fact
    func DictionaryDerivedArgument_InfersLikeADictionaryParameter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package MapDerived6828
import System
import System.Collections.Generic
class MyDict : Dictionary[string, int32] {}
func G[T](a map[string, T]) string -> typeof(T).Name
func DD[T](a Dictionary[string, T]) string -> typeof(T).Name
func Main() {
    let d = MyDict()
    d["a"] = 1
    Console.WriteLine(G(d))
    Console.WriteLine(DD(d))
}`, "MapDerived6828", true)
        IlVerifier.Verify(dll)
        Assert.Equal("Int32\nInt32\n", fixture.Run(dll))
    }

    @Fact
    func MapOverloadsInferableEitherWay_AreAmbiguous() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let result = fixture.TryCompile(`package MapAmbiguity6828
import System
func MP[T](a map[string, int32], b T) string -> "first"
func MP[T](a map[string, T], b int32) string -> "second"
func Main() {
    Console.WriteLine(MP(map[string, int32]{}, 1))
}`, "MapAmbiguity6828", true)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0266", result.Output)
    }
}
