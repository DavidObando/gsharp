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
    func SubstitutedConstraintForwarding_CompilesVerifiesAndRuns(name string, source string, expectedLines[]string) {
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
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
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

            let goodPath = Path.Combine(tempDir, "GoodObliviousNested.dll")
            let goodLog = Compile(tempDir, "GoodObliviousNested.gs", `package P
import System
import System.Collections.Generic
import ObliviousForwardingControl

class GsItem(Name string) {
    public prop Label string -> Name
}

func Good[X, V IList[IList[X]], W V](value X, items W) IEnumerable[X] ->
    ObliviousApi.Nested[X, W](value, items)

let item = GsItem("nested-ok")
let rows = List[IList[GsItem]]{}
for x in Good[GsItem, List[IList[GsItem]], List[IList[GsItem]]](item, rows) {
    Console.WriteLine(x.Label)
}
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Exact IList[IList[X]] transitive bound must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exit, output) = RunDotnet(goodPath)
            Assert.True(exit == 0, "GoodObliviousNested must run cleanly. Exit $exit:\n$output")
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
func ObliviousForwardA[V Both, W V](value A, items W) IEnumerable[A?] -> ObliviousApi.View[A, W](value, items)
func ObliviousReverseA[V BothRev, W V](value A, items W) IEnumerable[A?] -> ObliviousApi.View[A, W](value, items)
func ObliviousUserSecond[V BothUser, W V](value B, items W) IEnumerable[B?] -> ObliviousApi.View[B, W](value, items)
func ObliviousUserRevSecond[V BothUserRev, W V](value A, items W) IEnumerable[A?] -> ObliviousApi.View[A, W](value, items)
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
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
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
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            let goodPath = Path.Combine(tempDir, "GoodClosedInner.dll")
            let goodLog = Compile(tempDir, "GoodClosedInner.gs", `package P
import System
import System.Collections.Generic
import ObliviousForwardingControl

class Key {
}

let dict = Dictionary[Key, List[string]]{}
Console.WriteLine(ObliviousApi.NeedDict[Key, string, Dictionary[Key, List[string]]](dict))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Closed List[string] inside Dictionary[Key, List[string]] must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})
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
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(badPath), "List[string] must not satisfy List<int32>. Log:\n$badLog")
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadClosedInner.gs(8,18,8,75): error GS0159: Cannot find function NeedDict.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for mismatched closed List[string] vs List<int32>. Log:\n$badLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ConstructedMultiProjectionInterface_MatchesAnyInstantiationRegardlessOfOrder() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_constructed_multi_").FullName
        try {
            let libPath = CompileCSharpObliviousProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)

            // Native C# control: Roslyn compiles Both<A> -> Probe.Need<string, List<A>, W>().
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            let nativeCs = CSharpCompilation.Create(
                "GoodNativeConstructedMulti",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeConstructedMultiSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let nativeEmit = nativeCs.Emit(Path.Combine(tempDir, "GoodNativeConstructedMulti.dll"))
            Assert.True(
                nativeEmit.Success,
                "native C# constructed multi-projection must compile:\n" + string.Join(
                    "\n",
                    nativeEmit.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                )
            )

            let goodPath = Path.Combine(tempDir, "GoodConstructedMulti.dll")
            let goodLog = Compile(tempDir, "GoodConstructedMulti.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class A {
}

func ForwardSecond[V Both[A], W V]() {
    Probe.Need[string, List[A], W]()
}

func ForwardFirst[V Both[A], W V]() {
    Probe.Need[A, A, W]()
}

func ReverseFirst[V BothRev[A], W V]() {
    Probe.Need[string, List[A], W]()
}

func ReverseSecond[V BothRev[A], W V]() {
    Probe.Need[A, A, W]()
}
`, goodPath, "/target:library", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", goodLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Constructed multi-projection must compile in both orders. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath})

            let badPath = Path.Combine(tempDir, "BadConstructedMulti.dll")
            let badLog = Compile(tempDir, "BadConstructedMulti.gs", `import System.Collections.Generic
import ObliviousForwardingControl

class A {
}

class B {
}

func Bad[V Both[A], W V]() {
    Probe.Need[string, List[B], W]()
}
`, badPath, "/target:library", "/reference:" + libPath)
            Assert.False(
                File.Exists(badPath),
                "List[B] must not match Both[A]'s IBound<string, List<A>>. Log:\n$badLog"
            )
            Assert.DoesNotContain("GS9998", badLog, StringComparison.Ordinal)
            Assert.True(
                badLog.Contains(
                    "BadConstructedMulti.gs(11,11,11,37): error GS0159: Cannot find function Need.",
                    StringComparison.Ordinal
                ),
                "Expected exact GS0159 span for mismatched constructed projection List[B]. Log:\n$badLog"
            )
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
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

public static class Api
{
    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };

    public static IEnumerable<T> Nested<T, U>(T value, U items)
        where U : IList<IList<T>> => new[] { value };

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

public static class Probe
{
    public static void Need<X, Y, Z>() where Z : IBound<X, Y> { }
}

public static class ObliviousApi
{
    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };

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
using ObliviousForwardingControl;

public class A { }

public static class GoodNativeConstructed
{
    public static void Forward<V, W>()
        where V : Both<A>
        where W : V => Probe.Need<string, List<A>, W>();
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

        public func ForwardedCases() IEnumerable[[]object] -> [][]object{[]object{"TransitiveInferredTypeArgs", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Transitive[V IList[string], W V](value string, items W) IEnumerable[string] ->
    Api.View(value, items)

for item in Transitive[List[string], List[string]]("inferred", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"inferred"}}, []object{"ThreeHopTransitiveChain", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Deep[A IList[string], B A, C B](value string, items C) IEnumerable[string] ->
    Api.View[string, C](value, items)

for item in Deep[List[string], List[string], List[string]]("deep", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"deep"}}, []object{"ClassBoundImplementingConstructedInterface", `package P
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
}`, []string{"direct-class", "transitive-class"}}, []object{"ConstructedBaseClassBoundDirectAndTransitive", `package P
import System
import ForwardingControl

func DirectBox[V Box[string]](box V) string -> Api.NeedsBox[string, V](box)
func TransitiveBox[V Box[string], W V](box W) string -> Api.NeedsBox[string, W](box)

let b = Box[string]("boxed")
Console.WriteLine(DirectBox[Box[string]](b))
Console.WriteLine(TransitiveBox[Box[string], Box[string]](b))`, []string{
                    "boxed",
                    "boxed"
                }}, []object{"TransitiveWithErasedTypeParameterAndUserClass", `package P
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
}`, []string{"user-item", "user-item"}}, []object{"TransitiveMatchingNullableElement", `package P
import System
import System.Collections.Generic
import ForwardingControl

func TransitiveNullable[V IList[string?], W V](value string?, items W) IEnumerable[string?] ->
    Api.View[string?, W](value, items)

for item in TransitiveNullable[List[string?], List[string?]]("nullable-ok", List[string?]{}) {
    Console.WriteLine(item ?? "<nil>")
}`, []string{"nullable-ok"}}}

        public func RejectedCases() IEnumerable[[]object] -> [][]object{[]object{"WrongSubstitutedElementType", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[int32], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "WrongSubstitutedElementType.gs(5,9,5,38): error GS0159: Cannot find function View."}, []object{
                "UnconstrainedTransitiveParameter",
                `import System.Collections.Generic
import ForwardingControl

func Bad[V, W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`,
                "UnconstrainedTransitiveParameter.gs(5,9,5,38): error GS0159: Cannot find function View."
            }, []object{"InnerNullabilityMismatch", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[string?], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "InnerNullabilityMismatch.gs(5,9,5,38): error GS0159: Cannot find function View."}, []object{
                "WrongSubstitutedBaseClassBound",
                `import ForwardingControl

func Bad[V Box[int32], W V](box W) string ->
    Api.NeedsBox[string, W](box)
`,
                "WrongSubstitutedBaseClassBound.gs(4,9,4,33): error GS0159: Cannot find function NeedsBox."
            }, []object{"ErasedMismatchedTypeParameter", `import System.Collections.Generic
import ForwardingControl

func Bad[X, Y, V IList[X], W V](value Y, items W) IEnumerable[Y] ->
    Api.View[Y, W](value, items)
`, "ErasedMismatchedTypeParameter.gs(5,9,5,33): error GS0159: Cannot find function View."}, []object{
                "SelfReferentialErasedGuardPreserved",
                `import System
import ForwardingControl

class GsEq : IEquatable[GsEq] {
    public func Equals(other GsEq?) bool -> other != nil
}

func Bad[T GsEq]() string ->
    Api.NeedsEquatable[T]()
`,
                "SelfReferentialErasedGuardPreserved.gs(9,9,9,28): error GS0159: Cannot find function NeedsEquatable."
            }, []object{"InvariantNestedTypeParameterEnabled", `import System.Collections.Generic
import ForwardingControl

func Bad[X, V IList[X], W IList[V]](value X, items W) IEnumerable[X] ->
    Api.Nested[X, W](value, items)
`, "InvariantNestedTypeParameterEnabled.gs(5,9,5,35): error GS0159: Cannot find function Nested."}}

        private func CompileCSharpProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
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
                "C# producer must compile:\n" + string.Join(
                    "\n",
                    result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                )
            )
            return libPath
        }

        private func CompileCSharpObliviousProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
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
                "oblivious C# producer must compile:\n" + string.Join(
                    "\n",
                    result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                )
            )
            return libPath
        }

        private func CompileCSharpConsumer(tempDir string, producerPath string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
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
                "native C# consumer must compile:\n" + string.Join(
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

        private func SplitLines(output string)[]string -> output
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
