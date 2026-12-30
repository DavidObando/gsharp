// <copyright file="Issue6296TransitiveSubstitutedConstraintForwardingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Security.Cryptography
import System.Text
import Xunit

/// Issue #6296: transitive type-parameter bounds forward imported substituted
/// interface and base-class constraints across both concrete and erased type
/// arguments while preserving unsatisfied-constraint and nullability rejections.
open class Issue6296TransitiveSubstitutedConstraintForwardingTests {
    @Fact
    func OriginalReproducer_CompilesVerifiesAndMatchesNativeCSharp() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_repro_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)
            let nativePath = CompileCSharpConsumer(tempDir, libPath)
            let (nativeExit, nativeOutput) = RunDotnet(nativePath)
            Assert.True(nativeExit == 0, "native C# consumer must run cleanly. Exit $nativeExit:\n$nativeOutput")

            let appPath = Path.Combine(tempDir, "Consumer.dll")
            let appLog = Compile(
                tempDir,
                "Consumer.gs",
                OriginalReproducerExeSource,
                appPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0152", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "original #6296 reproducer must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath, []string{libPath})
            let (gsExit, gsOutput) = RunDotnet(appPath)
            Assert.True(gsExit == 0, "G# consumer must run cleanly. Exit $gsExit:\n$gsOutput")
            let expectedLines = SplitLines(nativeOutput)
            let actualLines = SplitLines(gsOutput)
            Assert.NotEmpty(expectedLines)
            Assert.Equal(expectedLines, actualLines)
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Theory
    @MemberData("ForwardedCases")
    func SubstitutedConstraintForwarding_CompilesVerifiesAndRuns(name string, source string, expectedLines []string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_pos_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let appLog = Compile(tempDir, name + ".gs", source, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0152", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "'$name' must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, "'$name' must run cleanly. Exit $exit:\n$output")
            Assert.NotEmpty(expectedLines)
            Assert.Equal(expectedLines, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Theory
    @MemberData("RejectedCases")
    func UnsatisfiedOrUnsoundConstraint_IsRejectedWithExactSpan(
        name string,
        source string,
        expectedDiagnosticHeader string
    ) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_neg_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let appLog = Compile(tempDir, name + ".gs", source, appPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(appPath), "'$name' must not compile. Log:\n$appLog")
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.True(
                appLog.Contains(expectedDiagnosticHeader, StringComparison.Ordinal),
                "'$name' must report '$expectedDiagnosticHeader'. Log:\n$appLog"
            )
            let occurrences = appLog.Split("GS0159", StringSplitOptions.None).Length - 1
            Assert.True(occurrences == 1, "'$name' must report GS0159 once, saw $occurrences. Log:\n$appLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InvariantInnerArgument_ObliviousProducer_RequiresIdentityAndMatchesRoslyn() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_obliv_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            // Native C# control: Roslyn rejects IList<V> for IList<IList<X>> with CS0311.
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let badCs = CSharpCompilation.Create(
                "BadNativeNested",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeInvalidNestedSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.NotEmpty(csErrors)
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0314")

            let badTpPath = Path.Combine(tempDir, "BadObliviousNestedTp.dll")
            let badTpLog = Compile(tempDir, "BadObliviousNestedTp.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X, V IList[X], W IList[V]](value X, items W) IEnumerable[X] ->
    ObliviousApi.Nested[X, W](value, items)
`, badTpPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badTpPath), "IList[V] must not satisfy oblivious IList<IList<X>>. Log:\n$badTpLog")
            Assert.DoesNotContain("GS9998", badTpLog, StringComparison.Ordinal)
            Assert.True(
                badTpLog.Contains(
                    "BadObliviousNestedTp.gs(5,18,5,44): error GS0159: Cannot find function Nested.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for oblivious nested type parameter. Log:\n$badTpLog"
            )

            let badConcretePath = Path.Combine(tempDir, "BadObliviousNestedList.dll")
            let badConcreteLog = Compile(tempDir, "BadObliviousNestedList.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X, W IList[List[X]]](value X, items W) IEnumerable[X] ->
    ObliviousApi.Nested[X, W](value, items)
`, badConcretePath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badConcretePath),
                "IList[List[X]] must not satisfy oblivious IList<IList<X>>. Log:\n$badConcreteLog"
            )
            Assert.DoesNotContain("GS9998", badConcreteLog, StringComparison.Ordinal)
            Assert.True(
                badConcreteLog.Contains(
                    "BadObliviousNestedList.gs(5,18,5,44): error GS0159: Cannot find function Nested.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for oblivious nested List[X]. Log:\n$badConcreteLog"
            )

            let badVariantPath = Path.Combine(tempDir, "BadObliviousNestedVariant.dll")
            let badVariantLog = Compile(tempDir, "BadObliviousNestedVariant.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X, V IEnumerable[X], W IList[V]](value X, items W) IEnumerable[X] ->
    ObliviousApi.NestedVariant[X, W](value, items)
`, badVariantPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badVariantPath),
                "IList[V] must not satisfy oblivious IList<IEnumerable<X>>. Log:\n$badVariantLog"
            )
            Assert.DoesNotContain("GS9998", badVariantLog, StringComparison.Ordinal)
            Assert.True(
                badVariantLog.Contains(
                    "BadObliviousNestedVariant.gs(5,18,5,51): error GS0159: Cannot find function NestedVariant.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for oblivious nested variant type parameter. Log:\n$badVariantLog"
            )

            let enabledLibPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodEnabledNested.dll")
            let goodLog = Compile(tempDir, "GoodEnabledNested.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class GsItem(Name string) {
    public prop Label string -> Name
}

func Good[X, V IList[IList[X]], W V](value X, items W) IEnumerable[X] ->
    Api.Nested[X, W](value, items)

let item = GsItem("nested-ok")
let rows = List[IList[GsItem]]{}
for x in Good[GsItem, List[IList[GsItem]], List[IList[GsItem]]](item, rows) {
    Console.WriteLine(x.Label)
}
`, goodPath, "/target:exe", "/reference:" + enabledLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Exact IList[IList[X]] transitive bound must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{enabledLibPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodEnabledNested must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"nested-ok"}, SplitLines(output))
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func MultipleInterfaceProjections_MatchesAnyInstantiationRegardlessOfOrder() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_multi_").FullName
        try {
            let enabledLibPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "MultiProjection.dll")
            let goodLog = Compile(tempDir, "MultiProjection.gs", `import System.Collections.Generic
import ForwardingControl
import ObliviousForwardingControl

class A {
}

class B {
}

interface Both : IList[string], IList[A] {
}

interface BothRev : IList[A], IList[string] {
}

interface BothUser : IList[A], IList[B] {
}

interface BothUserRev : IList[B], IList[A] {
}

func ForwardDirectA[V Both](value A, items V) IEnumerable[A] -> Api.View[A, V](value, items)
func ForwardDirectStr[V Both](value string, items V) IEnumerable[string] -> Api.View[string, V](value, items)
func ForwardTransitiveA[V Both, W V](value A, items W) IEnumerable[A] -> Api.View[A, W](value, items)
func ForwardTransitiveStr[V Both, W V](value string, items W) IEnumerable[string] -> Api.View[string, W](value, items)
func ReverseDirectA[V BothRev](value A, items V) IEnumerable[A] -> Api.View[A, V](value, items)
func ReverseDirectStr[V BothRev](value string, items V) IEnumerable[string] -> Api.View[string, V](value, items)
func ReverseTransitiveA[V BothRev, W V](value A, items W) IEnumerable[A] -> Api.View[A, W](value, items)
func ReverseTransitiveStr[V BothRev, W V](value string, items W) IEnumerable[string] -> Api.View[string, W](value, items)
func UserForwardFirst[V BothUser](value A, items V) IEnumerable[A] -> Api.View[A, V](value, items)
func UserForwardSecond[V BothUser](value B, items V) IEnumerable[B] -> Api.View[B, V](value, items)
func UserForwardTransitiveSecond[V BothUser, W V](value B, items W) IEnumerable[B] -> Api.View[B, W](value, items)
func UserReverseFirst[V BothUserRev](value B, items V) IEnumerable[B] -> Api.View[B, V](value, items)
func UserReverseSecond[V BothUserRev](value A, items V) IEnumerable[A] -> Api.View[A, V](value, items)
func UserReverseTransitiveSecond[V BothUserRev, W V](value A, items W) IEnumerable[A] -> Api.View[A, W](value, items)
func ObliviousForwardA[V Both, W V]() { ObliviousApi.View0[A, W]() }
func ObliviousReverseA[V BothRev, W V]() { ObliviousApi.View0[A, W]() }
func ObliviousUserSecond[V BothUser, W V]() { ObliviousApi.View0[B, W]() }
func ObliviousUserRevSecond[V BothUserRev, W V]() { ObliviousApi.View0[A, W]() }
`, goodPath, "/target:library", "/reference:" + enabledLibPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Both interface orders must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{enabledLibPath, obliviousLibPath})

            let badPath = Path.Combine(tempDir, "MultiProjectionMismatch.dll")
            let badLog = Compile(tempDir, "MultiProjectionMismatch.gs", `import System.Collections.Generic
import ForwardingControl

class A {
}

class B {
}

interface Both : IList[string], IList[A] {
}

func Bad[V Both, W V](value B, items W) IEnumerable[B] ->
    Api.View[B, W](value, items)
`, badPath, "/target:library", "/reference:" + enabledLibPath)
            Assert.False(File.Exists(badPath), "Unimplemented instantiation B must be rejected. Log:\n$badLog")
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "MultiProjectionMismatch.gs(14,9,14,33): error GS0159: Cannot find function View.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for unimplemented B instantiation. Log:\n$badLog"
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ErasedCandidateBound_ObliviousObjectTarget_IsRejectedForInterfaceAndClass() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_erased_cand_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            // Native C# control: Roslyn rejects forwarding IList<X> / ObliviousBox<X>
            // to object-substituted IList<object> / ObliviousBox<object> with CS0314.
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let badCs = CSharpCompilation.Create(
                "BadNativeErasedCandidate",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeInvalidErasedCandidateSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.True(csErrors.Count >= 2, "Roslyn must reject both interface and class erased-candidate calls.")
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0314")
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0311")

            let badIfacePath = Path.Combine(tempDir, "BadErasedIfaceToObject.dll")
            let badIfaceLog = Compile(tempDir, "BadErasedIfaceToObject.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X, V IList[X], W V](value object, items W) IEnumerable[object?] ->
    ObliviousApi.View[object, W](value, items)
`, badIfacePath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badIfacePath),
                "Erased IList[X] must not satisfy oblivious IList<object>. Log:\n$badIfaceLog"
            )
            Assert.DoesNotContain("GS9998", badIfaceLog, StringComparison.Ordinal)
            Assert.True(
                badIfaceLog.Contains(
                    "BadErasedIfaceToObject.gs(5,18,5,47): error GS0159: Cannot find function View.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for erased IList[X] -> IList<object>. Log:\n$badIfaceLog"
            )

            let badClassPath = Path.Combine(tempDir, "BadErasedBoxToObject.dll")
            let badClassLog = Compile(tempDir, "BadErasedBoxToObject.gs", `import ObliviousForwardingControl

func Bad[X, V ObliviousBox[X], W V](box W) object? ->
    ObliviousApi.NeedsBox[object, W](box)
`, badClassPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badClassPath),
                "Erased ObliviousBox[X] must not satisfy oblivious ObliviousBox<object>. Log:\n$badClassLog"
            )
            Assert.DoesNotContain("GS9998", badClassLog, StringComparison.Ordinal)
            Assert.True(
                badClassLog.Contains(
                    "BadErasedBoxToObject.gs(4,18,4,42): error GS0159: Cannot find function NeedsBox.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for erased ObliviousBox[X] -> ObliviousBox<object>. Log:\n$badClassLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedImportedInnerArgument_ObliviousDictionaryWithErasedKey_CompilesAndVerifies() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_closed_inner_").FullName
        try {
            let enabledLibPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(enabledLibPath)

            let goodPath = Path.Combine(tempDir, "GoodClosedInner.dll")
            let goodLog = Compile(tempDir, "GoodClosedInner.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Key {
}

let dict = Dictionary[Key, List[string]]{}
Console.WriteLine(Api.NeedDict[Key, string, Dictionary[Key, List[string]]](dict))
`, goodPath, "/target:exe", "/reference:" + enabledLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Closed List[string] inside Dictionary[Key, List[string]] must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{enabledLibPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodClosedInner must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"0"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadClosedInner.dll")
            let badLog = Compile(tempDir, "BadClosedInner.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class Key {
}

func Bad(dict Dictionary[Key, List[string]]) int32 ->
    ObliviousApi.NeedDict[Key, int32, Dictionary[Key, List[string]]](dict)
`, badPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.False(File.Exists(badPath), "List[string] must not satisfy List<int32>. Log:\n$badLog")
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadClosedInner.gs(8,18,8,75): error GS0159: Cannot find function NeedDict.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for mismatched closed List[string] vs List<int32>. Log:\n$badLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(enabledLibPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ConstructedMultiProjectionInterface_MatchesAnyInstantiationRegardlessOfOrder() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_constructed_multi_").FullName
        try {
            let enabledLibPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(enabledLibPath)

            // Native C# control: Roslyn compiles BothEnabled<A> -> ProbeEnabled.Need<string, List<A>, W>().
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(enabledLibPath))
            let nativeCs = CSharpCompilation.Create(
                "GoodNativeConstructedMulti",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeConstructedMultiSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeEmit = nativeCs.Emit(Path.Combine(tempDir, "GoodNativeConstructedMulti.dll"))
            Assert.True(
                nativeEmit.Success,
                "native C# constructed multi-projection must compile:\n" +
                    string.Join(
                        "\n",
                        nativeEmit.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )

            let goodPath = Path.Combine(tempDir, "GoodConstructedMulti.dll")
            let goodLog = Compile(tempDir, "GoodConstructedMulti.gs", `import System.Collections.Generic
import ForwardingControl

class A {
}

func ForwardSecond[V BothEnabled[A], W V]() {
    ProbeEnabled.Need[string, List[A], W]()
}

func ForwardFirst[V BothEnabled[A], W V]() {
    ProbeEnabled.Need[A, A, W]()
}

func ReverseFirst[V BothEnabledRev[A], W V]() {
    ProbeEnabled.Need[string, List[A], W]()
}

func ReverseSecond[V BothEnabledRev[A], W V]() {
    ProbeEnabled.Need[A, A, W]()
}
`, goodPath, "/target:library", "/reference:" + enabledLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Constructed multi-projection must compile in both orders. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{enabledLibPath})

            let badPath = Path.Combine(tempDir, "BadConstructedMulti.dll")
            let badLog = Compile(tempDir, "BadConstructedMulti.gs", `import System.Collections.Generic
import ForwardingControl

class A {
}

class B {
}

func Bad[V BothEnabled[A], W V]() {
    ProbeEnabled.Need[string, List[B], W]()
}
`, badPath, "/target:library", "/reference:" + enabledLibPath)
            Assert.False(
                File.Exists(badPath),
                "List[B] must not match BothEnabled[A]'s IBoundEnabled<string, List<A>>. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadConstructedMulti.gs(11,18,11,44): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for mismatched constructed projection List[B]. Log:\n$badLog"
            )

            // Oblivious Both<T> carries IBound<string!, List<T>!>, which must not satisfy
            // non-null invariant IBound<string, List<A>>.
            let badOblivPath = Path.Combine(tempDir, "BadObliviousPlatformInvariant.dll")
            let badOblivLog = Compile(tempDir, "BadObliviousPlatformInvariant.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class A {
}

func Bad[V Both[A], W V]() {
    Probe.Need[string, List[A], W]()
}
`, badOblivPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.False(
                File.Exists(badOblivPath),
                "Oblivious IBound<string!, List<A>!> must not satisfy non-null IBound<string, List<A>>. Log:\n$badOblivLog"
            )
            Assert.DoesNotContain("GS9998", badOblivLog, StringComparison.Ordinal)
            Assert.True(
                badOblivLog.Contains(
                    "BadObliviousPlatformInvariant.gs(8,11,8,37): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for oblivious invariant platform mismatch. Log:\n$badOblivLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(enabledLibPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func TopLevelCovariance_ReferenceClassAndClassConstrainedPass_UnconstrainedAndStructRejected() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_covar_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let enabledLibPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(obliviousLibPath)

            let goodPath = Path.Combine(tempDir, "GoodCovariant.dll")
            let goodLog = Compile(tempDir, "GoodCovariant.gs", `import System.Collections.Generic
import ForwardingControl
import ObliviousForwardingControl

class Item {
}

func ForwardItemOblivious[V IEnumerable[Item], W V]() {
    ObliviousApi.NeedEnumerable[object, W]()
}

func ForwardItemEnabled[V IEnumerable[Item], W V]() {
    Api.NeedEnumerable[object, W]()
}

func ForwardClassTp[X class, V IEnumerable[X], W V]() {
    ObliviousApi.NeedEnumerable[object, W]()
}
`, goodPath, "/target:library", "/reference:" + obliviousLibPath, "/reference:" + enabledLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Valid reference covariance must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{obliviousLibPath, enabledLibPath})

            let badUnconstrainedPath = Path.Combine(tempDir, "BadCovariantUnconstrained.dll")
            let badUnconstrainedLog = Compile(
                tempDir,
                "BadCovariantUnconstrained.gs",
                `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X, V IEnumerable[X], W V]() {
    ObliviousApi.NeedEnumerable[object, W]()
}
`,
                badUnconstrainedPath,
                "/target:library",
                "/reference:" + obliviousLibPath
            )
            Assert.False(
                File.Exists(badUnconstrainedPath),
                "Unconstrained X must not covariantly convert to object. Log:\n$badUnconstrainedLog"
            )
            Assert.DoesNotContain("GS9998", badUnconstrainedLog, StringComparison.Ordinal)
            Assert.True(
                badUnconstrainedLog.Contains(
                    "BadCovariantUnconstrained.gs(5,18,5,45): error GS0159: Cannot find function NeedEnumerable.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for unconstrained covariant X. Log:\n$badUnconstrainedLog"
            )

            let badStructPath = Path.Combine(tempDir, "BadCovariantStruct.dll")
            let badStructLog = Compile(tempDir, "BadCovariantStruct.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[X struct, V IEnumerable[X], W V]() {
    ObliviousApi.NeedEnumerable[object, W]()
}
`, badStructPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.False(
                File.Exists(badStructPath),
                "Struct-constrained X must not covariantly convert to object. Log:\n$badStructLog"
            )
            Assert.DoesNotContain("GS9998", badStructLog, StringComparison.Ordinal)
            Assert.True(
                badStructLog.Contains(
                    "BadCovariantStruct.gs(5,18,5,45): error GS0159: Cannot find function NeedEnumerable.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for struct covariant X. Log:\n$badStructLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(obliviousLibPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func IntroducedInterfaceImplNullability_ObliviousConstraint_PreservesInnerContract() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mixed_null_").FullName
        try {
            let libPath = CompileCSharpMixedProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let badPath = Path.Combine(tempDir, "BadMixedNull.dll")
            let badLog = Compile(tempDir, "BadMixedNull.gs", `import System.Collections.Generic
import MixedForwardingControl

class A {
}

func Bad[V BothNullable[A], W V]() {
    MixedProbe.Need[string, List[A], W]()
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "BothNullable[A] implements IBound<string, List<A?>>, not IBound<string, List<A>>. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadMixedNull.gs(8,16,8,42): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for introduced List<T?> mismatch. Log:\n$badLog"
            )

            let goodPath = Path.Combine(tempDir, "GoodMixedNull.dll")
            let goodLog = Compile(tempDir, "GoodMixedNull.gs", `import System.Collections.Generic
import MixedForwardingControl

class A {
}

func Good[V BothNullable[A], W V]() {
    MixedProbe.Need[string, List[A?], W]()
}
`, goodPath, "/target:library", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Matching List[A?] must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CrossedAlternativeProjections_ObliviousConstraint_RejectedAtomically() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_crossed_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let badCs = CSharpCompilation.Create(
                "BadNativeCrossed",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeInvalidCrossedSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.NotEmpty(csErrors)
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0314")

            let badPath = Path.Combine(tempDir, "BadCrossed.dll")
            let badLog = Compile(tempDir, "BadCrossed.gs", `import ObliviousForwardingControl

class A {
}

class B {
}

interface Crossed : IBound[B, string], IBound[A, int32] {
}

func Bad[V Crossed]() {
    Probe.NeedString[A, V]()
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "Crossed alternatives IBound[B, string] + IBound[A, int32] must not satisfy IBound<A, string>. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadCrossed.gs(13,11,13,29): error GS0159: Cannot find function NeedString.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for crossed alternatives. Log:\n$badLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func FixedGenericCarrier_UnusedErasedParameter_ProjectsToConcreteInterface() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_fixed_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "GoodNativeFixed",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeFixedCarrierSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let nativeEmit = nativeCs.Emit(Path.Combine(tempDir, "GoodNativeFixed.dll"))
            Assert.True(nativeEmit.Success, "Native C# Fixed<X> -> IList<string> must compile.")

            let goodPath = Path.Combine(tempDir, "GoodFixedCarrier.dll")
            let goodLog = Compile(tempDir, "GoodFixedCarrier.gs", `package P
import System
import ObliviousForwardingControl

func Direct[X, V Fixed[X]](items V) int32 -> ObliviousApi.NeedStringList[V](items)
func Transitive[X, V Fixed[X], W V](items W) int32 -> ObliviousApi.NeedStringList[W](items)

let f = Fixed[int32]{}
Console.WriteLine(Direct[int32, Fixed[int32]](f))
Console.WriteLine(Transitive[int32, Fixed[int32], Fixed[int32]](f))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Fixed[X] : List<string> must satisfy IList<string>. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodFixedCarrier must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"0", "0"}, SplitLines(output))
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ObliviousPlatformElement_Covariant_RejectsNonNullTargetAndAcceptsNullableOrEnabled() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_legacy_plat_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let enabledLibPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(obliviousLibPath)

            // Oblivious Legacy<T> : IEnumerable<string!> must NOT satisfy non-null object target
            // (`Conversion.IsVarianceArgumentCompatible(string!, object, allowPlatformNilCheck: false)` is false).
            let badPath = Path.Combine(tempDir, "BadLegacyPlatformCovariant.dll")
            let badLog = Compile(tempDir, "BadLegacyPlatformCovariant.gs", `import ObliviousForwardingControl

func Bad[X, V Legacy[X], W V]() {
    ObliviousApi.NeedEnumerable[object, W]()
}
`, badPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.False(
                File.Exists(badPath),
                "Oblivious Legacy[X] (IEnumerable[string!]) must not satisfy non-null IEnumerable[object]. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadLegacyPlatformCovariant.gs(4,18,4,45): error GS0159: Cannot find function NeedEnumerable.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for oblivious string! -> non-null object. Log:\n$badLog"
            )

            // Widening string! -> object? and non-null EnabledLegacy (IEnumerable[string]) -> object both pass.
            let goodPath = Path.Combine(tempDir, "GoodLegacyCovariant.dll")
            let goodLog = Compile(tempDir, "GoodLegacyCovariant.gs", `import ForwardingControl
import ObliviousForwardingControl

func GoodNullable[X, V Legacy[X], W V]() {
    ObliviousApi.NeedEnumerable[object?, W]()
}

func GoodEnabled[X, V EnabledLegacy[X], W V]() {
    Api.NeedEnumerable[object, W]()
}
`, goodPath, "/target:library", "/reference:" + obliviousLibPath, "/reference:" + enabledLibPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Legacy[X] -> object? and EnabledLegacy[X] -> object must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{obliviousLibPath, enabledLibPath})
            Assert.Equal(producerHashBefore, Sha256Hex(obliviousLibPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func OpenGenericTypeForwarding_FixedCarrierPasses_AndUnsatisfiedReportsGS0580() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_open_type_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "GoodNativeOpenType",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeOpenTypeFixedSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let nativeEmit = nativeCs.Emit(Path.Combine(tempDir, "GoodNativeOpenType.dll"))
            Assert.True(nativeEmit.Success, "Native C# open type Forward<X, V> : RequireStrings<V> must compile.")

            let goodPath = Path.Combine(tempDir, "GoodOpenTypeFixed.dll")
            let goodLog = Compile(tempDir, "GoodOpenTypeFixed.gs", `package P
import System
import ObliviousForwardingControl

class Forward[X, V Fixed[X]] : RequireStrings[V] {
}

let f = Forward[int32, Fixed[int32]]()
Console.WriteLine(f.Tag)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0580", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Open type Forward[X, V Fixed[X]] : RequireStrings[V] must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodOpenTypeFixed must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"strings-ok"}, SplitLines(output))

            let badErasedPath = Path.Combine(tempDir, "BadOpenTypeErasedObj.dll")
            let badErasedLog = Compile(tempDir, "BadOpenTypeErasedObj.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class Bad[X, V IList[X]] : RequireObjectList[V] {
}
`, badErasedPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badErasedPath),
                "IList[X] must not satisfy RequireObjectList<U>. Log:\n$badErasedLog"
            )
            Assert.DoesNotContain("GS9998", badErasedLog, StringComparison.Ordinal)
            Assert.True(
                badErasedLog.Contains("BadOpenTypeErasedObj.gs(4,28,4,45): error GS0580:", StringComparison.Ordinal),
                "Expected exact GS0580 span for open-type erased IList[X] -> IList<object>. Log:\n$badErasedLog"
            )

            let badWrongPath = Path.Combine(tempDir, "BadOpenTypeWrongElem.dll")
            let badWrongLog = Compile(tempDir, "BadOpenTypeWrongElem.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class Bad[X, V IList[int32]] : RequireStrings[V] {
}
`, badWrongPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badWrongPath),
                "IList[int32] must not satisfy RequireStrings<U>. Log:\n$badWrongLog"
            )
            Assert.DoesNotContain("GS9998", badWrongLog, StringComparison.Ordinal)
            Assert.True(
                badWrongLog.Contains("BadOpenTypeWrongElem.gs(4,32,4,46): error GS0580:", StringComparison.Ordinal),
                "Expected exact GS0580 span for open-type IList[int32] -> IList<string>. Log:\n$badWrongLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func DeclaringTypeParameterMethodConstraint_DeferredToReceiverValidation_AcceptsMatchAndRejectsMismatch() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_decl_tp_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let goodCs = CSharpCompilation.Create(
                "GoodNativeHost",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeHostGoodSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            Assert.True(
                goodCs.Emit(Path.Combine(tempDir, "GoodNativeHost.dll")).Success,
                "Native Host<A>.Need<List<A>>() must compile."
            )

            let badCs = CSharpCompilation.Create(
                "BadNativeHost",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeHostBadSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.NotEmpty(csErrors)
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0311")

            let goodPath = Path.Combine(tempDir, "GoodHostDeclTp.dll")
            let goodLog = Compile(tempDir, "GoodHostDeclTp.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class A {
}

class DerivedA : Box[A] {
    init(v A) : base(v) {
    }
}

Console.WriteLine(Host[A].Need[List[A]]())
let h = Host[A]()
Console.WriteLine(h.NeedInstance[List[A]]())
Console.WriteLine(Host[A].NeedBase[DerivedA]())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Host[A].Need[List[A]]() and NeedBase[DerivedA]() must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodHostDeclTp must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"List`1", "List`1", "DerivedA"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadHostDeclTp.dll")
            let badLog = Compile(tempDir, "BadHostDeclTp.gs", `import System.Collections.Generic
import ForwardingControl

class A {
}

class B {
}

func Bad() string -> Host[A].Need[List[B]]()
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badPath), "Host[A].Need[List[B]]() must be rejected. Log:\n$badLog")
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadHostDeclTp.gs(10,30,10,45): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for Host[A].Need[List[B]](). Log:\n$badLog"
            )

            let badBasePath = Path.Combine(tempDir, "BadHostDeclTpBase.dll")
            let badBaseLog = Compile(tempDir, "BadHostDeclTpBase.gs", `import ForwardingControl

class A {
}

class B {
}

class DerivedB : Box[B] {
    init(v B) : base(v) {
    }
}

func Bad() string -> Host[A].NeedBase[DerivedB]()
`, badBasePath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badBasePath), "Host[A].NeedBase[DerivedB]() must be rejected. Log:\n$badBaseLog")
            Assert.DoesNotContain("GS9998", badBaseLog, StringComparison.Ordinal)
            Assert.True(
                badBaseLog.Contains(
                    "BadHostDeclTpBase.gs(14,30,14,50): error GS0159: Cannot find function NeedBase.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for Host[A].NeedBase[DerivedB](). Log:\n$badBaseLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ObliviousMutableTarget_NonNullCandidate_PutNullIsRejected() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_putnull_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let badPath = Path.Combine(tempDir, "BadPutNull.dll")
            let badLog = Compile(tempDir, "BadPutNull.gs", `import System.Collections.Generic
import ObliviousForwardingControl

func Bad[V IList[string], W V](items W) {
    ObliviousApi.PutNull[W](items)
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "Non-null IList[string] must not satisfy oblivious mutable IList<string!> (PutNull can write null). Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadPutNull.gs(5,18,5,35): error GS0159: Cannot find function PutNull.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for PutNull mutable platform target. Log:\n$badLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NonGenericDerivedStaticAndInstanceHost_EnforcesInheritedClosedConstraint() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_derived_host_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let goodCs = CSharpCompilation.Create(
                "GoodNativeDerivedHost",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeDerivedHostGoodSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            Assert.True(goodCs.Emit(Path.Combine(tempDir, "GoodNativeDerivedHost.dll")).Success)

            let badCs = CSharpCompilation.Create(
                "BadNativeDerivedHost",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeDerivedHostBadSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.NotEmpty(csErrors)
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0311")

            let goodPath = Path.Combine(tempDir, "GoodDerivedHost.dll")
            let goodLog = Compile(tempDir, "GoodDerivedHost.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

Console.WriteLine(StringHost.Need[List[string]]())
let sh = StringHost()
Console.WriteLine(sh.NeedInstance[List[string]]())
Console.WriteLine(ObjectHost.Need[List[object]]())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Valid StringHost/ObjectHost calls must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodDerivedHost must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"List`1", "List`1", "List`1"}, SplitLines(output))

            let badStrPath = Path.Combine(tempDir, "BadStringHost.dll")
            let badStrLog = Compile(tempDir, "BadStringHost.gs", `import System.Collections.Generic
import ForwardingControl

func Bad() string -> StringHost.Need[List[int32]]()
`, badStrPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badStrPath), "StringHost.Need[List[int32]]() must be rejected. Log:\n$badStrLog")
            Assert.DoesNotContain("GS9998", badStrLog, StringComparison.Ordinal)
            Assert.True(
                badStrLog.Contains(
                    "BadStringHost.gs(4,33,4,52): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for StringHost.Need[List[int32]](). Log:\n$badStrLog"
            )

            let badObjPath = Path.Combine(tempDir, "BadObjectHost.dll")
            let badObjLog = Compile(tempDir, "BadObjectHost.gs", `import System.Collections.Generic
import ForwardingControl

func Bad() string -> ObjectHost.Need[List[int32]]()
`, badObjPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badObjPath), "ObjectHost.Need[List[int32]]() must be rejected. Log:\n$badObjLog")
            Assert.DoesNotContain("GS9998", badObjLog, StringComparison.Ordinal)
            Assert.True(
                badObjLog.Contains(
                    "BadObjectHost.gs(4,33,4,52): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for ObjectHost.Need[List[int32]](). Log:\n$badObjLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodPartialConstraintProbe_SecondTypeParameter_InfersAndValidatesCorrectly() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_ext_partial_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let goodCs = CSharpCompilation.Create(
                "GoodNativeExt",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeExtGoodSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            Assert.True(goodCs.Emit(Path.Combine(tempDir, "GoodNativeExt.dll")).Success)

            let badCs = CSharpCompilation.Create(
                "BadNativeExt",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeExtBadSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let csErrors = badCs
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.NotEmpty(csErrors)
            Assert.Contains(csErrors, (d Diagnostic) -> d.Id == "CS0311")

            let goodPath = Path.Combine(tempDir, "GoodExtPartial.dll")
            let goodLog = Compile(tempDir, "GoodExtPartial.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Items : List[string] {
}

let xs = Items()
Console.WriteLine(xs.Ext("hi"))
let fn Func[string, string] = xs.Ext
Console.WriteLine(fn("mg-hi"))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0158", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0218", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Extension method and Func[string, string] method group on Items : List[string] must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodExtPartial must run cleanly. Exit $exit:\n$output")
            Assert.Equal([]string{"hi", "mg-hi"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadExtPartial.dll")
            let badLog = Compile(tempDir, "BadExtPartial.gs", `import System.Collections.Generic
import ForwardingControl

class Items : List[string] {
}

func Bad(xs Items) int32 -> xs.Ext(42)
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "Items.Ext(42) must be rejected because Items does not implement IList<int>. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadExtPartial.gs(7,32,7,39): error GS0159: Cannot find function Ext.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for Items.Ext(42). Log:\n$badLog"
            )

            let badMgPath = Path.Combine(tempDir, "BadExtMethodGroup.dll")
            let badMgLog = Compile(tempDir, "BadExtMethodGroup.gs", `import System
import System.Collections.Generic
import ForwardingControl

class Items : List[string] {
}

func Bad(xs Items) Func[int32, int32] -> xs.Ext
`, badMgPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badMgPath),
                "Items.Ext method group as Func[int32, int32] must be rejected. Log:\n$badMgLog"
            )
            Assert.DoesNotContain("GS9998", badMgLog, StringComparison.Ordinal)
            Assert.True(
                badMgLog.Contains(
                    "BadExtMethodGroup.gs(8,42,8,48): error GS0218: Cannot convert method group 'Ext' to 'System.Func[int32, int32]'.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0218 span for Items.Ext as Func[int32, int32]. Log:\n$badMgLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NonGenericDerivedHostOverloadFallback_ExplicitAndInferred_SelectsSecondOverload() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_host_fallback_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "NativeHostFallback",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeHostFallbackSource)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeExe = Path.Combine(tempDir, "NativeHostFallback.dll")
            Assert.True(nativeCs.Emit(nativeExe).Success)
            File.WriteAllText(Path.Combine(tempDir, "NativeHostFallback.runtimeconfig.json"), `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            let (nativeExit, nativeOutput) = RunDotnet(nativeExe)
            Assert.True(nativeExit == 0, "NativeHostFallback must run cleanly. Exit $nativeExit:\n$nativeOutput")
            let expectedLines = SplitLines(nativeOutput)
            Assert.Equal([]string{"fallback", "fallback-nongeneric", "constrained"}, expectedLines)

            let goodPath = Path.Combine(tempDir, "GoodHostFallback.dll")
            let goodLog = Compile(tempDir, "GoodHostFallback.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

Console.WriteLine(ObjectHost.Pick[string]("x"))
Console.WriteLine(ObjectHost.Pick("x"))
Console.WriteLine(ObjectHost.Pick(List[object]{}))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ObjectHost.Pick fallback overloads must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (gsExit, gsOutput) = RunDotnet(goodPath)
            Assert.True(gsExit == 0, "GoodHostFallback must run cleanly. Exit $gsExit:\n$gsOutput")
            Assert.Equal(expectedLines, SplitLines(gsOutput))
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_SameCompilationClassDelegateParameter_BindsEmitsVerifiesAndInvokes() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_item_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodItemExt.dll")
            let goodLog = Compile(tempDir, "GoodItemExt.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Item {
    public var Tag string = ""
}

class Items : List[Item] {}

let xs = Items()
let it = Item(){ Tag = "item-ok" }
let fn Func[Item, Item] = xs.Ext
Console.WriteLine(fn(it).Tag)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Same-compilation Item delegate method group must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodItemExt must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"item-ok"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadItemExt.dll")
            let badLog = Compile(tempDir, "BadItemExt.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Item {}
class Other {}
class Items : List[Item] {}

let xs = Items()
let fn Func[Other, Other] = xs.Ext
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "Mismatched same-compilation Item/Other delegate must not emit. Log:\n$badLog"
            )
            Assert.Contains("error GS0218:", badLog, StringComparison.Ordinal)

            let badRetPath = Path.Combine(tempDir, "BadItemReturnExt.dll")
            let badRetLog = Compile(tempDir, "BadItemReturnExt.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class A {}
class B {}
class Items : List[A] {}

let xs = Items()
let fn Func[A, B] = xs.Ext
`, badRetPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badRetPath),
                "Incompatible same-compilation return type Func[A, B] must not emit. Log:\n$badRetLog"
            )
            Assert.Contains("(11,21,11,27): error GS0218:", badRetLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ByRefTransitiveTypeParameterReceiverCapturedInLambda_PreservesSymbolicArgsAndVerifies() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_byref_cap_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodByRefCapExt.dll")
            let goodLog = Compile(tempDir, "GoodByRefCapExt.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Run[V IList[string], W V](xs W) string {
    let make = () -> {
        let fn RefExt = xs.ExtRef
        var cur = "before"
        let prev = fn(ref cur)
        return "$prev|$cur"
    }
    return make()
}

let xs = List[string]{}
xs.Add("after")
Console.WriteLine(Run[List[string], List[string]](xs))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.True(
                File.Exists(goodPath),
                "Captured by-ref transitive W extension method group must compile. Log:\n$goodLog"
            )
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodByRefCapExt must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"before|after"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ByRefTransitiveTypeParameterReceiver_EmitsVerifiesAndMutates() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_byref_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodByRefExt.dll")
            let goodLog = Compile(tempDir, "GoodByRefExt.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Run[V IList[string], W V](xs W) string {
    let fn RefExt = xs.ExtRef
    var cur = "before"
    let prev = fn(ref cur)
    return "$prev|$cur"
}

let xs = List[string]{}
xs.Add("after")
Console.WriteLine(Run[List[string], List[string]](xs))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.True(
                File.Exists(goodPath),
                "By-ref transitive W extension method group must compile. Log:\n$goodLog"
            )
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodByRefExt must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"before|after"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ValueTypeReceiverWithSymbolicTupleArg_BoxesReceiverEvaluatesOnceAndVerifies() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_boxrecv_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodBoxRecv.dll")
            let goodLog = Compile(tempDir, "GoodBoxRecv.gs", `package P
import System
import ForwardingControl

var evals = 0

func GetReceiver() int32 {
    evals = evals + 1
    return 42
}

let fn Func[(int32, int32), (int32, int32)] = GetReceiver().Echo
let a = fn((1, 2))
let b = fn((3, 4))
let a1 = a.Item1
let a2 = a.Item2
let b1 = b.Item1
let b2 = b.Item2
Console.WriteLine("$evals|$a1,$a2|$b1,$b2")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Value-type receiver with symbolic tuple arg must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodBoxRecv must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"1|1,2|3,4"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_SourceStructReturnConvertedToObjectDelegate_BoxesResultAndVerifies() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_boxret_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodBoxRet.dll")
            let goodLog = Compile(tempDir, "GoodBoxRet.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

struct Tag {
    public var Value int32
    public init(v int32) {
        this.Value = v
    }
}

let xs = List[Tag]{}
xs.Add(Tag(77))
let fn Func[object] = xs.Head
let boxed = fn()
let result = if boxed is Tag t { t.Value } else { -1 }
Console.WriteLine(result)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Source struct return converted to Func[object] must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodBoxRet must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"77"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ParameterNullabilityContract_AcceptsSafeAndRejectsNullableToNonNull() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_paramnull_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            // Native Roslyn nullable-analysis control: safe parameter contracts compile cleanly
            // while nullable-delegate-param -> non-null-method-param raises CS8622.
            let references = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                .Split(Path.PathSeparator)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let cs8622Error = Dictionary[string, ReportDiagnostic]()
            cs8622Error["CS8622"] = ReportDiagnostic.Error
            let csOptions = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
                .WithNullableContextOptions(NullableContextOptions.Enable)
                .WithSpecificDiagnosticOptions(cs8622Error)
            let nativeGood = CSharpCompilation.Create(
                "NativeParamNullGood",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using System.Collections.Generic;
using ForwardingControl;
public sealed class Items : List<int> { }
public static class Probe
{
    public static int Run()
    {
        var xs = new Items();
        Func<int, string, int> exact = xs.ExtText;
        Func<int, string, int> widen = xs.ExtNullableText;
        return exact(7, "ok") + widen(9, "ok");
    }
}
`)},
                references,
                csOptions
            )
            Assert.True(nativeGood.Emit(Path.Combine(tempDir, "NativeParamNullGood.dll")).Success)

            let nativeBad = CSharpCompilation.Create(
                "NativeParamNullBad",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using System.Collections.Generic;
using ForwardingControl;
public sealed class Items : List<int> { }
public static class Probe
{
    public static Func<int, string?, int> Run()
    {
        var xs = new Items();
        Func<int, string?, int> bad = xs.ExtText;
        return bad;
    }
}
`)},
                references,
                csOptions
            )
            let nativeBadResult = nativeBad.Emit(Path.Combine(tempDir, "NativeParamNullBad.dll"))
            Assert.False(nativeBadResult.Success)
            Assert.Contains(nativeBadResult.Diagnostics, (d Diagnostic) -> d.Id == "CS8622")

            let goodPath = Path.Combine(tempDir, "GoodParamNull.dll")
            let goodLog = Compile(tempDir, "GoodParamNull.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Items : List[int32] {}

let xs = Items()
let exact Func[int32, string, int32] = xs.ExtText
let widen Func[int32, string, int32] = xs.ExtNullableText
let a = exact(7, "ok")
let b = widen(9, "ok")
Console.WriteLine("$a|$b")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Safe exact and contravariant parameter contracts must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodParamNull must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"7|9"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadParamNull.dll")
            let badLog = Compile(tempDir, "BadParamNull.gs", `package P
import System
import System.Collections.Generic
import ForwardingControl

class Items : List[int32] {}

func Probe() {
    let xs = Items()
    let fn Func[int32, string?, int32] = xs.ExtText
    let _ = fn
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "Nullable delegate parameter to non-null method parameter must not emit. Log:\n$badLog"
            )
            Assert.Contains("(10,42,10,52): error GS0218:", badLog, StringComparison.Ordinal)
            let errorCount = SplitLines(badLog).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(errorCount == 1, "Expected 1 error, got $errorCount. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ByRefOverloadSpecificity_FiltersErasedObjectCandidateBeforeRanking() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_refpick_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            // Native Roslyn control: RefPick<Item> selects generic Pick<R, A>,
            // while RefPick<object> selects more-specific Pick<R>(ref object).
            let references = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                .Split(Path.PathSeparator)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "NativeRefPick",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using ForwardingControl;
public sealed class Item { }
public static class Program
{
    public static void Main()
    {
        RefPick<Item> pickItem = "r".Pick;
        RefPick<object> pickObj = "r".Pick;
        var item = new Item();
        object obj = new object();
        Console.WriteLine($"{pickItem(ref item)}|{pickObj(ref obj)}");
    }
}
`)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeExe = Path.Combine(tempDir, "NativeRefPick.dll")
            Assert.True(nativeCs.Emit(nativeExe).Success)
            File.WriteAllText(Path.Combine(tempDir, "NativeRefPick.runtimeconfig.json"), `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            let (nativeExit, nativeOutput) = RunDotnet(nativeExe)
            Assert.True(nativeExit == 0, "NativeRefPick must run cleanly. Exit $nativeExit:\n$nativeOutput")
            Assert.Equal([]string{"generic|object"}, SplitLines(nativeOutput))

            let nativeClosedBad = CSharpCompilation.Create(
                "NativeClosedRefPickBad",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using ForwardingControl;
public sealed class Item { }
public static class Probe
{
    public static RefPick<Item> Bad() => "r".ClosedPick;
}
`)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeClosedBadResult = nativeClosedBad.Emit(Path.Combine(tempDir, "NativeClosedRefPickBad.dll"))
            Assert.False(nativeClosedBadResult.Success)
            Assert.Contains(nativeClosedBadResult.Diagnostics, (d Diagnostic) -> d.Id == "CS0123")

            let goodPath = Path.Combine(tempDir, "GoodRefPick.dll")
            let goodLog = Compile(tempDir, "GoodRefPick.gs", `package P
import System
import ForwardingControl

class Item {}

let pickItem RefPick[Item] = "r".Pick
let pickObj RefPick[object] = "r".Pick
var item = Item()
var obj object = "x"
let a = pickItem(ref item)
let b = pickObj(ref obj)
Console.WriteLine("$a|$b")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "RefPick[Item] and RefPick[object] must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodRefPick must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"generic|object"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "BadRefPick.dll")
            let badLog = Compile(tempDir, "BadRefPick.gs", `package P
import System
import ForwardingControl

class Item {}

func Probe() {
    let bad RefPick[Item] = "r".PickOnlyObject
    let _ = bad
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "RefPick[Item] against ref-object-only method must not emit. Log:\n$badLog"
            )
            Assert.Contains("(8,29,8,47): error GS0218:", badLog, StringComparison.Ordinal)
            let errorCount = SplitLines(badLog).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(errorCount == 1, "Expected 1 error, got $errorCount. Log:\n$badLog")

            // Non-generic closed by-ref extension method (single-candidate fastpath):
            // RefPick[object] binds/emits/verifies/runs; RefPick[Item] must be rejected with GS0218.
            let closedGoodPath = Path.Combine(tempDir, "GoodClosedRefPick.dll")
            let closedGoodLog = Compile(tempDir, "GoodClosedRefPick.gs", `package P
import System
import ForwardingControl

let pickObj RefPick[object] = "r".ClosedPick
var obj object = "x"
Console.WriteLine(pickObj(ref obj))
`, closedGoodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", closedGoodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(closedGoodPath),
                "RefPick[object] against non-generic ClosedPick must compile. Log:\n$closedGoodLog"
            )
            IlVerifier.Verify(closedGoodPath, []string{libPath})
            let (closedExit, closedOutput) = RunDotnet(closedGoodPath)
            Assert.True(closedExit == 0, "GoodClosedRefPick must run cleanly. Exit $closedExit:\n$closedOutput")
            Assert.Equal([]string{"object"}, SplitLines(closedOutput))

            let closedBadPath = Path.Combine(tempDir, "BadClosedRefPick.dll")
            let closedBadLog = Compile(tempDir, "BadClosedRefPick.gs", `package P
import System
import ForwardingControl

class Item {}

func Probe() {
    let bad RefPick[Item] = "r".ClosedPick
    let _ = bad
}
`, closedBadPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(closedBadPath),
                "RefPick[Item] against non-generic ClosedPick(ref object) must not emit. Log:\n$closedBadLog"
            )
            Assert.Contains("(8,29,8,43): error GS0218:", closedBadLog, StringComparison.Ordinal)
            let closedErrorCount = SplitLines(closedBadLog).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(closedErrorCount == 1, "Expected 1 error, got $closedErrorCount. Log:\n$closedBadLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_ByRefReturn_BindsEmitsVerifiesAndMutatesThroughReturnedRef() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_refret_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            let references = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                .Split(Path.PathSeparator)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "NativeRefReturn",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using ForwardingControl;
public static class Program
{
    public static void Main()
    {
        var cell = new Cell<int> { Value = 10 };
        Getter<int> getter = cell.Borrow;
        ref int slot = ref getter();
        slot = 42;
        Console.WriteLine(cell.Value);
    }
}
`)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeExe = Path.Combine(tempDir, "NativeRefReturn.dll")
            Assert.True(nativeCs.Emit(nativeExe).Success)
            File.WriteAllText(Path.Combine(tempDir, "NativeRefReturn.runtimeconfig.json"), `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            let (nativeExit, nativeOutput) = RunDotnet(nativeExe)
            Assert.True(nativeExit == 0, "NativeRefReturn must run cleanly. Exit $nativeExit:\n$nativeOutput")
            Assert.Equal([]string{"42"}, SplitLines(nativeOutput))

            let goodPath = Path.Combine(tempDir, "GoodRefReturn.dll")
            let goodLog = Compile(tempDir, "GoodRefReturn.gs", `package P
import System
import ForwardingControl

func Run() int32 {
    let cell = Cell[int32]()
    cell.Value = 10
    let getter Getter[int32] = cell.Borrow
    let ref slot = getter()
    slot = 42
    return cell.Value
}

Console.WriteLine(Run())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Generic extension ref-return method group must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodRefReturn must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"42"}, SplitLines(output))

            let badPointeePath = Path.Combine(tempDir, "BadRefReturnPointee.dll")
            let badPointeeLog = Compile(tempDir, "BadRefReturnPointee.gs", `package P
import System
import ForwardingControl

class A {}
class B {}

func Probe() {
    let cell = Cell[A]()
    let bad Getter[B] = cell.Borrow
    let _ = bad
}
`, badPointeePath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPointeePath),
                "Incompatible ref-return pointee Getter[B] = Cell[A].Borrow must not emit. Log:\n$badPointeeLog"
            )
            Assert.Contains("(10,25,10,36): error GS0218:", badPointeeLog, StringComparison.Ordinal)
            let badPointeeCount = SplitLines(badPointeeLog).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(badPointeeCount == 1, "Expected 1 error, got $badPointeeCount. Log:\n$badPointeeLog")

            let badReadOnlyPath = Path.Combine(tempDir, "BadRefReturnReadOnly.dll")
            let badReadOnlyLog = Compile(tempDir, "BadRefReturnReadOnly.gs", `package P
import System
import ForwardingControl

func Probe() {
    let cell = Cell[int32]()
    let bad Getter[int32] = cell.BorrowReadOnly
    let _ = bad
}
`, badReadOnlyPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badReadOnlyPath),
                "ref-readonly return assigned to mutable ref-return Getter must not emit. Log:\n$badReadOnlyLog"
            )
            Assert.Contains("error GS", badReadOnlyLog, StringComparison.Ordinal)

            // Value-type first formal (`BorrowVal<T>(this T)` with `T = int32`):
            // CLR Delegate.CreateDelegate cannot close over a value-type first formal, so
            // it must lower through a ref-preserving adapter (evaluating receiver once and
            // mutating through the returned ref). Reference-type first formal (`this object`)
            // receiving a boxed int32 expression must also succeed and mutate.
            let valFormalPath = Path.Combine(tempDir, "GoodRefReturnValFormal.dll")
            let valFormalLog = Compile(tempDir, "GoodRefReturnValFormal.gs", `package P
import System
import ForwardingControl

var evals = 0

func GetReceiver() int32 {
    evals = evals + 1
    return 7
}

func Run() string {
    ListExt.BorrowValSlot = 10
    ListExt.BorrowObjSlot = 20
    let getVal IntGetter = GetReceiver().BorrowVal
    let objVal = 1
    let getObj IntGetter = objVal.BorrowObj
    let ref valSlot = getVal()
    valSlot = 55
    let ref valSlot2 = getVal()
    valSlot2 = valSlot2 + 1
    let ref objSlot = getObj()
    objSlot = 88
    let a = ListExt.BorrowValSlot
    let b = ListExt.BorrowObjSlot
    return "$evals|$a|$b"
}

Console.WriteLine(Run())
`, valFormalPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", valFormalLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(valFormalPath),
                "Value-type first-formal ref-return method group must compile. Log:\n$valFormalLog"
            )
            IlVerifier.Verify(valFormalPath, []string{libPath})
            let (valExit, valOutput) = RunDotnet(valFormalPath)
            Assert.True(valExit == 0, "GoodRefReturnValFormal must run cleanly. Exit $valExit:\n$valOutput")
            Assert.Equal([]string{"1|56|88"}, SplitLines(valOutput))

            // Reference-type first formal with by-value input requiring boxing (`int32 -> object`)
            // and ref return (`ref int`): Delegate.CreateDelegate cannot box ordinary delegate
            // arguments, so it must lower through a ref-preserving adapter that boxes `marker`
            // and returns the managed reference.
            let boxedArgPath = Path.Combine(tempDir, "GoodRefReturnBoxedArg.dll")
            let boxedArgLog = Compile(tempDir, "GoodRefReturnBoxedArg.gs", `package P
import System
import ForwardingControl

func Run() string {
    let cell = Cell[int32]()
    cell.Value = 5
    let getter MarkerGetter = cell.BorrowWithMarker
    let ref slot = getter(123)
    slot = 91
    let v = cell.Value
    let m = ListExt.LastMarker
    return "$v|$m"
}

Console.WriteLine(Run())
`, boxedArgPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", boxedArgLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(boxedArgPath),
                "Ref-return method group with boxed input argument must compile. Log:\n$boxedArgLog"
            )
            IlVerifier.Verify(boxedArgPath, []string{libPath})
            let (boxedExit, boxedOutput) = RunDotnet(boxedArgPath)
            Assert.True(boxedExit == 0, "GoodRefReturnBoxedArg must run cleanly. Exit $boxedExit:\n$boxedOutput")
            Assert.Equal([]string{"91|123"}, SplitLines(boxedOutput))

            // Mixed by-ref input + boxed ordinary input + ref return (`BorrowWithRefMarker`),
            // and by-ref input + boxed value return (`Read<int>` -> `object BoxPick(ref int)`).
            // Neither can bind via direct Delegate.CreateDelegate; both lower through the
            // unified adapter preserving ref inputs, ref/boxed returns, and single receiver eval.
            let mixedPath = Path.Combine(tempDir, "GoodRefParamMixedAdapter.dll")
            let mixedLog = Compile(tempDir, "GoodRefParamMixedAdapter.gs", `package P
import System
import ForwardingControl

var cellEvals = 0
var strEvals = 0

func GetCell(c Cell[int32]) Cell[int32] {
    cellEvals = cellEvals + 1
    return c
}

func GetStr() string {
    strEvals = strEvals + 1
    return "r"
}

func Run() string {
    let cell = Cell[int32]()
    cell.Value = 5
    let getter RefMarkerGetter = GetCell(cell).BorrowWithRefMarker
    var x = 7
    let ref slot = getter(ref x, 456)
    slot = 99

    let boxPick BoxPick = GetStr().Read
    var y = 33
    let boxed = boxPick(ref y)
    let unboxed = if boxed is int32 n { n } else { -1 }

    let v = cell.Value
    let m = ListExt.LastMarker
    return "$cellEvals|$x|$v|$m|$strEvals|$unboxed"
}

Console.WriteLine(Run())
`, mixedPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", mixedLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(mixedPath),
                "Mixed by-ref input + boxed input/return method groups must compile. Log:\n$mixedLog"
            )
            IlVerifier.Verify(mixedPath, []string{libPath})
            let (mixedExit, mixedOutput) = RunDotnet(mixedPath)
            Assert.True(mixedExit == 0, "GoodRefParamMixedAdapter must run cleanly. Exit $mixedExit:\n$mixedOutput")
            Assert.Equal([]string{"1|17|99|456|1|33"}, SplitLines(mixedOutput))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExtensionMethodGroup_BoxedValueReceiverAdapter_PreservesSingleBoxedIdentityAcrossCalls() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mg_boxid_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            // Native Roslyn reference control: capturing a pre-boxed object receiver once
            // preserves identical box reference identity across two invocations.
            let references = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")))
                .Split(Path.PathSeparator)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "NativeBoxedReceiverIdentity",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using ForwardingControl;
public static class Program
{
    public static void Main()
    {
        ListExt.FirstProbeReceiver = null;
        object boxed = 42;
        RefProbe probe = (ref int v) => boxed.ProbeIdentity(ref v);
        int x = 10;
        object a = probe(ref x);
        object b = probe(ref x);
        Console.WriteLine($"1|{a}|{b}|{x}");
    }
}
`)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let nativeExe = Path.Combine(tempDir, "NativeBoxedReceiverIdentity.dll")
            Assert.True(nativeCs.Emit(nativeExe).Success)
            File.WriteAllText(Path.Combine(tempDir, "NativeBoxedReceiverIdentity.runtimeconfig.json"), `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            let (nativeExit, nativeOutput) = RunDotnet(nativeExe)
            Assert.True(
                nativeExit == 0,
                "NativeBoxedReceiverIdentity must run cleanly. Exit $nativeExit:\n$nativeOutput"
            )
            Assert.Equal([]string{"1|First|Same|12"}, SplitLines(nativeOutput))

            let goodPath = Path.Combine(tempDir, "GoodBoxedReceiverIdentity.dll")
            let goodLog = Compile(tempDir, "GoodBoxedReceiverIdentity.gs", `package P
import System
import ForwardingControl

var evals = 0

func GetReceiver() int32 {
    evals = evals + 1
    return 42
}

func Run() string {
    ListExt.FirstProbeReceiver = nil
    let probe RefProbe = GetReceiver().ProbeIdentity
    var x = 10
    let a = probe(ref x)
    let b = probe(ref x)
    return "$evals|$a|$b|$x"
}

Console.WriteLine(Run())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Adapter-lowered boxed value receiver must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodBoxedReceiverIdentity must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"1|First|Same|12"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const RunTimeout int32 = 60_000

        private const ProducerSource string = `using System;
using System.Collections.Generic;

namespace ForwardingControl;

public class Box<T>
{
    public T Value { get; }
    public Box(T value) => Value = value;
}

public interface IBoundEnabled<X, Y> { }

public interface BothEnabled<T> : IBoundEnabled<T, T>, IBoundEnabled<string, List<T>> { }

public interface BothEnabledRev<T> : IBoundEnabled<string, List<T>>, IBoundEnabled<T, T> { }

public static class ProbeEnabled
{
    public static void Need<X, Y, Z>() where Z : IBoundEnabled<X, Y> { }
}

public interface EnabledLegacy<T> : IEnumerable<string> { }

public class Host<T>
{
    public static string Need<U>() where U : IList<T> => typeof(U).Name;
    public string NeedInstance<U>() where U : IList<T> => typeof(U).Name;
    public static string NeedBase<U>() where U : Box<T> => typeof(U).Name;
    public static string Pick<U>(U value) where U : IList<T> => "constrained";
    public static string Pick<U>(object value) => "fallback";
    public static string Pick(object value) => "fallback-nongeneric";
}

public class StringHost : Host<string> { }

public class ObjectHost : Host<object> { }

public delegate string RefExt(ref string value);

public delegate string RefPick<A>(ref A value);

public sealed class Cell<T>
{
    public T Value = default!;
}

public delegate ref T Getter<T>();

public delegate ref int IntGetter();

public delegate ref int MarkerGetter(int marker);

public delegate ref int RefMarkerGetter(ref int value, int marker);

public delegate object BoxPick(ref int value);

public delegate object RefProbe(ref int value);

public static class ListExt
{
    public static T Ext<T, U>(this U items, T value) where U : IList<T> => value;

    public static T ExtRef<T, U>(this U items, ref T value) where U : IList<T>
    {
        var prev = value;
        if (items.Count > 0)
        {
            value = items[0];
        }
        return prev;
    }

    public static T Echo<T>(this object receiver, T value) => value;

    public static T Head<T>(this List<T> items) => items[0];

    public static T ExtText<T, U>(this U items, T value, string text) where U : IList<T>
    {
        _ = text.Length;
        return value;
    }

    public static T ExtNullableText<T, U>(this U items, T value, string? text) where U : IList<T> => value;

    public static string Pick<R>(this R receiver, ref object value) => "object";

    public static string Pick<R, A>(this R receiver, ref A value) => "generic";

    public static string PickOnlyObject<R>(this R receiver, ref object value) => "object";

    public static string ClosedPick(this string receiver, ref object value) => "object";

    public static ref T Borrow<T>(this Cell<T> cell) => ref cell.Value;

    public static ref readonly T BorrowReadOnly<T>(this Cell<T> cell) => ref cell.Value;

    public static int BorrowValSlot;

    public static ref int BorrowVal<T>(this T receiver) => ref BorrowValSlot;

    public static int BorrowObjSlot;

    public static ref int BorrowObj(this object receiver) => ref BorrowObjSlot;

    public static object? LastMarker;

    public static ref int BorrowWithMarker(this Cell<int> cell, object marker)
    {
        LastMarker = marker;
        return ref cell.Value;
    }

    public static ref int BorrowWithRefMarker(this Cell<int> cell, ref int value, object marker)
    {
        value += 10;
        LastMarker = marker;
        return ref cell.Value;
    }

    public static T Read<T>(this string receiver, ref T value) => value;

    public static object? FirstProbeReceiver;

    public static string ProbeIdentity(this object receiver, ref int value)
    {
        value += 1;
        if (FirstProbeReceiver is null)
        {
            FirstProbeReceiver = receiver;
            return "First";
        }
        return object.ReferenceEquals(FirstProbeReceiver, receiver) ? "Same" : "Changed";
    }
}

public static class Api
{
    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };

    public static IEnumerable<T> Nested<T, U>(T value, U items)
        where U : IList<IList<T>> => new[] { value };

    public static int NeedDict<K, T, U>(U dict)
        where U : IDictionary<K, List<T>> => dict.Count;

    public static void NeedEnumerable<T, U>()
        where U : IEnumerable<T> { }

    public static T NeedsBox<T, U>(U box)
        where U : Box<T> => box.Value;

    public static string NeedsEquatable<T>()
        where T : IEquatable<T> => typeof(T).Name;
}
`

        private const ObliviousProducerSource string = `using System.Collections.Generic;

namespace ObliviousForwardingControl;

public class ObliviousBox<T>
{
    public T Value { get; }
    public ObliviousBox(T value) => Value = value;
}

public interface IBound<X, Y> { }

public interface Both<T> : IBound<T, T>, IBound<string, List<T>> { }

public interface BothRev<T> : IBound<string, List<T>>, IBound<T, T> { }

public class Fixed<T> : List<string> { }

public interface Legacy<T> : IEnumerable<string> { }

public class RequireStrings<U> where U : IList<string>
{
    public string Tag => "strings-ok";
}

public class RequireObjectList<U> where U : IList<object> { }

public static class Probe
{
    public static void Need<X, Y, Z>() where Z : IBound<X, Y> { }

    public static void NeedString<T, U>() where U : IBound<T, string> { }
}

public static class ObliviousApi
{
    public static void View0<T, U>()
        where U : IList<T> { }

    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };

    public static void NeedEnumerable<T, U>()
        where U : IEnumerable<T> { }

    public static int NeedStringList<U>(U items)
        where U : IList<string> => items.Count;

    public static void PutNull<U>(U items)
        where U : IList<string> => items[0] = null;

    public static T NeedsBox<T, U>(U box)
        where U : ObliviousBox<T> => box.Value;

    public static int NeedDict<K, T, U>(U dict)
        where U : IDictionary<K, List<T>> => dict.Count;

    public static IEnumerable<T> Nested<T, U>(T value, U items)
        where U : IList<IList<T>> => new[] { value };

    public static IEnumerable<T> NestedVariant<T, U>(T value, U items)
        where U : IList<IEnumerable<T>> => new[] { value };
}
`

        private const NativeInvalidErasedCandidateSource string = `using System.Collections.Generic;
using ObliviousForwardingControl;

public static class BadNativeErased
{
    public static IEnumerable<object> BadIface<X, V, W>(object value, W items)
        where V : IList<X>
        where W : V => ObliviousApi.View<object, W>(value, items);

    public static object BadBox<X, V, W>(W box)
        where V : ObliviousBox<X>
        where W : V => ObliviousApi.NeedsBox<object, W>(box);
}
`

        private const NativeConstructedMultiSource string = `using System.Collections.Generic;
using ForwardingControl;

public class A { }

public static class GoodNativeConstructed
{
    public static void Forward<V, W>()
        where V : BothEnabled<A>
        where W : V => ProbeEnabled.Need<string, List<A>, W>();
}
`

        private const NativeOpenTypeFixedSource string = `using ObliviousForwardingControl;

public class Forward<X, V> : RequireStrings<V> where V : Fixed<X> { }
`

        private const NativeHostGoodSource string = `using System.Collections.Generic;
using ForwardingControl;

public class A { }

public static class GoodHostUse
{
    public static string Call() => Host<A>.Need<List<A>>();
}
`

        private const NativeHostBadSource string = `using System.Collections.Generic;
using ForwardingControl;

public class A { }
public class B { }

public static class BadHostUse
{
    public static string Call() => Host<A>.Need<List<B>>();
}
`

        private const NativeDerivedHostGoodSource string = `using System.Collections.Generic;
using ForwardingControl;

public static class GoodDerivedUse
{
    public static string Call() => StringHost.Need<List<string>>();
}
`

        private const NativeDerivedHostBadSource string = `using System.Collections.Generic;
using ForwardingControl;

public static class BadDerivedUse
{
    public static string Call() => StringHost.Need<List<int>>();
}
`

        private const NativeExtGoodSource string = `using System.Collections.Generic;
using ForwardingControl;

public class Items : List<string> { }

public static class GoodExtUse
{
    public static string Call() => new Items().Ext("hi");
}
`

        private const NativeExtBadSource string = `using System.Collections.Generic;
using ForwardingControl;

public class Items : List<string> { }

public static class BadExtUse
{
    public static int Call() => new Items().Ext(42);
}
`

        private const NativeHostFallbackSource string = `using System;
using System.Collections.Generic;
using ForwardingControl;

public static class Program
{
    public static void Main()
    {
        Console.WriteLine(ObjectHost.Pick<string>("x"));
        Console.WriteLine(ObjectHost.Pick("x"));
        Console.WriteLine(ObjectHost.Pick(new List<object>()));
    }
}
`

        private const MixedProducerSource string = `using System.Collections.Generic;

namespace MixedForwardingControl;

#nullable enable
public interface IBound<X, Y> { }

public interface BothNullable<T> : IBound<T, T>, IBound<string, List<T?>> where T : class { }
#nullable disable

public static class MixedProbe
{
    public static void Need<X, Y, Z>() where Z : IBound<X, Y> { }
}
`

        private const NativeInvalidCrossedSource string = `using ObliviousForwardingControl;

public class A { }
public class B { }
public interface Crossed : IBound<B, string>, IBound<A, int> { }

public static class BadNativeCrossed
{
    public static void Bad<V>() where V : Crossed => Probe.NeedString<A, V>();
}
`

        private const NativeFixedCarrierSource string = `using ObliviousForwardingControl;

public static class GoodNativeFixed
{
    public static int Forward<X, V>(V items) where V : Fixed<X> => ObliviousApi.NeedStringList<V>(items);
}
`

        private const NativeInvalidNestedSource string = `using System.Collections.Generic;
using ObliviousForwardingControl;

public static class BadNative
{
    public static IEnumerable<X> Bad<X, V, W>(X value, W items)
        where V : IList<X>
        where W : IList<V> => ObliviousApi.Nested<X, W>(value, items);
}
`

        private const NativeConsumerSource string = `using System;
using System.Collections.Generic;
using ForwardingControl;

public static class Program
{
    private static IEnumerable<string> Direct<V>(string value, V items)
        where V : IList<string> => Api.View<string, V>(value, items);

    private static IEnumerable<string> Transitive<V, W>(string value, W items)
        where V : IList<string>
        where W : V => Api.View<string, W>(value, items);

    public static void Main()
    {
        var items = new List<string> { "seed" };
        foreach (var item in Direct("direct", items))
        {
            Console.WriteLine(item);
        }
        foreach (var item in Transitive<List<string>, List<string>>("transitive", items))
        {
            Console.WriteLine(item);
        }
    }
}
`

        private const OriginalReproducerExeSource string = `package P
import System
import System.Collections.Generic
import ForwardingControl

func Direct[V IList[string]](value string, items V) IEnumerable[string] ->
    Api.View[string, V](value, items)

func Transitive[V IList[string], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)

let items = List[string]{"seed"}
for item in Direct[List[string]]("direct", items) {
    Console.WriteLine(item)
}
for item in Transitive[List[string], List[string]]("transitive", items) {
    Console.WriteLine(item)
}
`

        public func ForwardedCases() IEnumerable[[]object] -> [][]object{
            []object{"TransitiveInferredTypeArgs", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Transitive[V IList[string], W V](value string, items W) IEnumerable[string] ->
    Api.View(value, items)

for item in Transitive[List[string], List[string]]("inferred", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"inferred"}},
            []object{"ThreeHopTransitiveChain", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Deep[A IList[string], B A, C B](value string, items C) IEnumerable[string] ->
    Api.View[string, C](value, items)

for item in Deep[List[string], List[string], List[string]]("deep", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"deep"}},
            []object{"ClassBoundImplementingConstructedInterface", `package P
import System
import System.Collections.Generic
import ForwardingControl

func DirectClass[V List[string]](value string, items V) IEnumerable[string] ->
    Api.View[string, V](value, items)

func TransitiveClass[V List[string], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)

let xs = List[string]{}
for item in DirectClass[List[string]]("direct-class", xs) {
    Console.WriteLine(item)
}
for item in TransitiveClass[List[string], List[string]]("transitive-class", xs) {
    Console.WriteLine(item)
}`, []string{"direct-class", "transitive-class"}},
            []object{"ConstructedBaseClassBoundDirectAndTransitive", `package P
import System
import ForwardingControl

func DirectBox[V Box[string]](box V) string -> Api.NeedsBox[string, V](box)
func TransitiveBox[V Box[string], W V](box W) string -> Api.NeedsBox[string, W](box)

let b = Box[string]("boxed")
Console.WriteLine(DirectBox[Box[string]](b))
Console.WriteLine(TransitiveBox[Box[string], Box[string]](b))`, []string{"boxed", "boxed"}},
            []object{"TransitiveWithErasedTypeParameterAndUserClass", `package P
import System
import System.Collections.Generic
import ForwardingControl

class GsItem(Name string) {
    public prop Label string -> Name
}

func TransitiveOpen[X, V IList[X], W V](value X, items W) IEnumerable[X] ->
    Api.View[X, W](value, items)

func TransitiveUser[V IList[GsItem], W V](value GsItem, items W) IEnumerable[GsItem] ->
    Api.View[GsItem, W](value, items)

let item = GsItem("user-item")
let list = List[GsItem]{}
for x in TransitiveOpen[GsItem, List[GsItem], List[GsItem]](item, list) {
    Console.WriteLine(x.Label)
}
for x in TransitiveUser[List[GsItem], List[GsItem]](item, list) {
    Console.WriteLine(x.Label)
}`, []string{"user-item", "user-item"}},
            []object{"TransitiveMatchingNullableElement", `package P
import System
import System.Collections.Generic
import ForwardingControl

func TransitiveNullable[V IList[string?], W V](value string?, items W) IEnumerable[string?] ->
    Api.View[string?, W](value, items)

for item in TransitiveNullable[List[string?], List[string?]]("nullable-ok", List[string?]{}) {
    Console.WriteLine(item ?? "<nil>")
}`, []string{"nullable-ok"}}
        }

        public func RejectedCases() IEnumerable[[]object] -> [][]object{
            []object{"WrongSubstitutedElementType", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[int32], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "WrongSubstitutedElementType.gs(5,9,5,38): error GS0159: Cannot find function View."},
            []object{"UnconstrainedTransitiveParameter", `import System.Collections.Generic
import ForwardingControl

func Bad[V, W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "UnconstrainedTransitiveParameter.gs(5,9,5,38): error GS0159: Cannot find function View."},
            []object{"InnerNullabilityMismatch", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[string?], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "InnerNullabilityMismatch.gs(5,9,5,38): error GS0159: Cannot find function View."},
            []object{"WrongSubstitutedBaseClassBound", `import ForwardingControl

func Bad[V Box[int32], W V](box W) string ->
    Api.NeedsBox[string, W](box)
`, "WrongSubstitutedBaseClassBound.gs(4,9,4,33): error GS0159: Cannot find function NeedsBox."},
            []object{"ErasedMismatchedTypeParameter", `import System.Collections.Generic
import ForwardingControl

func Bad[X, Y, V IList[X], W V](value Y, items W) IEnumerable[Y] ->
    Api.View[Y, W](value, items)
`, "ErasedMismatchedTypeParameter.gs(5,9,5,33): error GS0159: Cannot find function View."},
            []object{"SelfReferentialErasedGuardPreserved", `import System
import ForwardingControl

class GsEq : IEquatable[GsEq] {
    public func Equals(other GsEq?) bool -> other != nil
}

func Bad[T GsEq]() string ->
    Api.NeedsEquatable[T]()
`, "SelfReferentialErasedGuardPreserved.gs(9,9,9,28): error GS0159: Cannot find function NeedsEquatable."},
            []object{"InvariantNestedTypeParameterEnabled", `import System.Collections.Generic
import ForwardingControl

func Bad[X, V IList[X], W IList[V]](value X, items W) IEnumerable[X] ->
    Api.Nested[X, W](value, items)
`, "InvariantNestedTypeParameterEnabled.gs(5,9,5,35): error GS0159: Cannot find function Nested."}
        }

        private func CompileCSharpProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            let compilation = CSharpCompilation.Create(
                "ForwardingControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libPath = Path.Combine(tempDir, "ForwardingControl.dll")
            let result = compilation.Emit(libPath)
            Assert.True(
                result.Success,
                "C# producer must compile:\n" +
                    string.Join(
                        "\n",
                        result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )
            return libPath
        }

        private func CompileCSharpObliviousProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            let compilation = CSharpCompilation.Create(
                "ObliviousForwardingControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ObliviousProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let libPath = Path.Combine(tempDir, "ObliviousForwardingControl.dll")
            let result = compilation.Emit(libPath)
            Assert.True(
                result.Success,
                "oblivious C# producer must compile:\n" +
                    string.Join(
                        "\n",
                        result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )
            return libPath
        }

        private func CompileCSharpMixedProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            let compilation = CSharpCompilation.Create(
                "MixedForwardingControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(MixedProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            let libPath = Path.Combine(tempDir, "MixedForwardingControl.dll")
            let result = compilation.Emit(libPath)
            Assert.True(
                result.Success,
                "mixed C# producer must compile:\n" +
                    string.Join(
                        "\n",
                        result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )
            return libPath
        }

        private func CompileCSharpConsumer(tempDir string, producerPath string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(producerPath))
            let compilation = CSharpCompilation.Create(
                "NativeConsumer",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeConsumerSource)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let exePath = Path.Combine(tempDir, "NativeConsumer.dll")
            let result = compilation.Emit(exePath)
            Assert.True(
                result.Success,
                "native C# consumer must compile:\n" +
                    string.Join(
                        "\n",
                        result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )
            let runtimeConfigPath = Path.Combine(tempDir, "NativeConsumer.runtimeconfig.json")
            File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            return exePath
        }

        private func Compile(dir string, fileName string, source string, outPath string, extra ...string) string {
            let srcPath = Path.Combine(dir, fileName)
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/targetframework:net10.0"}
            args.AddRange(extra)
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return compileOut.ToString() + compileErr.ToString()
        }

        private func RunDotnet(assemblyPath string)(Exit int32, Output string) {
            let psi = ProcessStartInfo("dotnet", "\"$assemblyPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(assemblyPath) ?? "."
            }
            using let process = Process.Start(psi) ?? throw InvalidOperationException("could not start dotnet")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(RunTimeout) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    // The process exited between the timeout and the kill.
                }
                return (-1, "timed out after ${RunTimeout / 1000}s.")
            }
            let output = StringBuilder()
            output.Append(stdout.GetAwaiter().GetResult())
            output.Append(stderr.GetAwaiter().GetResult())
            return (process.ExitCode, output.ToString())
        }

        private func SplitLines(output string) []string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func Sha256Hex(path string) string {
            using let stream = File.OpenRead(path)
            return Convert.ToHexString(SHA256.HashData(stream))
        }

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            return tpa.Split(Path.PathSeparator).Where(File.Exists)
        }
    }
}
