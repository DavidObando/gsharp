// <copyright file="NullabilityImportAdapterAnalyzerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.InternalAnalyzers
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

/// GSA0009 (ADR-0193 Phase 5): flags every read, comparison, switch, cast,
/// mutation, signature, or reference to Roslyn's `NullableAnnotation` or
/// `ClrNullabilityState` in `Cs2Gs.Translator` outside members marked
/// `[NullabilityImportAdapterMember]` on `Cs2Gs.Translator.NullabilityImportAdapter`,
/// regardless of enclosing member return type.
class NullabilityImportAdapterAnalyzerTests {
    private const Preamble = `package Microsoft.CodeAnalysis

internal enum NullableAnnotation {
    None,
    NotAnnotated,
    Annotated
}

internal struct NullabilityInfo {
    prop Annotation NullableAnnotation -> NullableAnnotation.None
}

internal struct TypeInfo {
    prop Nullability NullabilityInfo -> default(NullabilityInfo)
}

internal open class ITypeSymbol {
    prop NullableAnnotation NullableAnnotation -> NullableAnnotation.None
    func WithNullableAnnotation(annotation NullableAnnotation) ITypeSymbol -> this
}

internal class IArrayTypeSymbol : ITypeSymbol {
    prop ElementNullableAnnotation NullableAnnotation -> NullableAnnotation.None
}

// ---8<--- cs2gs:next-compilation-unit ---
package GSharp.Core.CodeAnalysis.Symbols

internal enum ClrNullabilityState {
    Oblivious,
    NotAnnotated,
    Annotated
}

// ---8<--- cs2gs:next-compilation-unit ---
package Cs2Gs.Translator

import System

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited: false)
internal class NullabilityImportAdapterMemberAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }
    prop Reason string { get; }
}

// ---8<--- cs2gs:next-compilation-unit ---
`

    @Fact
    func ReportsNullableAnnotationAndClrNullabilityStateOutsideAdapter() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class TranslatorConsumer {
    private func Box[T](value T) T -> value

    internal func CheckType(t ITypeSymbol, arr IArrayTypeSymbol, info TypeInfo) bool {
        let a = [|t.NullableAnnotation|] == [|NullableAnnotation.Annotated|]
        let b = [|arr.ElementNullableAnnotation|] == [|NullableAnnotation.None|]
        let c = [|info.Nullability.Annotation|] == [|NullableAnnotation.NotAnnotated|]
        let d = [|t.WithNullableAnnotation([|NullableAnnotation.Annotated|])|]
        let e = [|ClrNullabilityState.Oblivious|]
        let _ = [|Box[NullableAnnotation]([|default(NullableAnnotation)|])|]
        let _ = [|typeof(ClrNullabilityState)|]
        let f = switch [|t.NullableAnnotation|] {
            case [|NullableAnnotation.Annotated|]: 1
            default: 0
        }
        return a || b || c || d != nil || e == [|ClrNullabilityState.Oblivious|] || f == 1
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsUnmarkedMemberInsideAdapterAndMarkedMemberOutsideAdapter() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal shared class NullabilityImportAdapter {
    internal func UnmarkedHelper(t ITypeSymbol) bool ->
        [|t.NullableAnnotation|] == [|NullableAnnotation.Annotated|]
}

internal class RogueConsumer {
    @NullabilityImportAdapterMember("Not allowed outside NullabilityImportAdapter")
    internal func Bypass(t ITypeSymbol) bool ->
        [|t.NullableAnnotation|] == [|NullableAnnotation.None|]
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsForbiddenSignatureTypesOutsideAdapter() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class BadSignatures {
    [|internal func TakeAnnotation(a NullableAnnotation) bool -> true|]
    [|internal func ReturnState() ClrNullabilityState -> [|ClrNullabilityState.Oblivious|]|]
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsNamedDelegatesAndBodylessInterfaceAndAbstractMembers() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

[|internal delegate ReadAnnotation() NullableAnnotation;|]

[|internal delegate ConsumeState(state ClrNullabilityState) bool;|]

internal interface IAnnotationReader {
    [|func Read() NullableAnnotation;|]
    [|func Write(a NullableAnnotation);|]
    [|prop Current NullableAnnotation { get; }|]
    [|prop this[state NullableAnnotation] bool { get; }|]
}

internal abstract class AbstractAnnotationReader {
    [|open func ReadAbstract() NullableAnnotation;|]
    [|abstract prop this[state ClrNullabilityState] bool { get; }|]
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsConstructorAndArrayCreationTypesWithoutDoubleReportingInitializedLocals() Task {
        let source = Preamble + `package Cs2Gs.Translator

import System.Collections.Generic
import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class Box[T] {
    init() { }
}

internal class Creations {
    internal func Build() int32 {
        let annotations = [|List[NullableAnnotation]()|]
        let box = [|Box[ClrNullabilityState]()|]
        let slice = [|[]NullableAnnotation{}|]
        let fixedArr = [|[1]NullableAnnotation|]
        let entries = [|map[string, ClrNullabilityState]{}|]
        [|let values List[NullableAnnotation]? = nil|]
        return annotations.Count + if box != nil && slice != nil && fixedArr != nil && entries != nil && values == nil { 1 } else { 0 }
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsSliceRectangularArrayAndCompoundRawEnumSignatures() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class CompoundSignatures {
    [|internal func CheckSlice(values []NullableAnnotation) bool -> values[0] == values[1]|]
    [|internal func CheckRect(values [,]NullableAnnotation) int32 -> 0|]
    [|internal func CheckMap(values map[string, ClrNullabilityState]) int32 -> 0|]
    [|internal func CheckSeq(values sequence[NullableAnnotation]) int32 -> 0|]
    [|internal func CheckFunc(cb (NullableAnnotation) -> bool) int32 -> 0|]
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsGenericBaseClassAndBaseInterfaceCalls() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal open class BaseHelper {
    open func Check[T]() bool -> true
}

internal interface IDefaultHelper {
    func CheckDim[T]() bool {
        return true
    }
}

internal class DerivedHelper : BaseHelper, IDefaultHelper {
    internal func Run() bool {
        let a = [|base.Check[NullableAnnotation]()|]
        let b = [|base[IDefaultHelper].CheckDim[ClrNullabilityState]()|]
        return a && b
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsGenericConstraintsOnFunctionsTypesDelegatesAndInterfaces() Task {
        let source = Preamble + `package Cs2Gs.Translator

import System
import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal interface IMarker[T] { }
internal open class BaseHolder[T] { }

[|internal delegate ConstrainedDelegate[T IMarker[NullableAnnotation]](value T) bool;|]

[|internal interface IConstrainedInterface[T IMarker[NullableAnnotation]] {
    [|func Work[U IComparable[ClrNullabilityState]](value U) bool;|]
}|]

[|internal class ConstrainedClass[T BaseHolder[NullableAnnotation]] {
    [|internal func Check[U IComparable[NullableAnnotation]](value U) bool -> true|]
}|]

[|internal class DerivedFromHolder : BaseHolder[ClrNullabilityState] { }|]
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsNestedNativeStructAndInterfaceEnclosingTypeArguments() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class Outer[T] {
    internal class Inner[U] { }
    internal class PlainInner { }
    internal interface IInner[U] { }
    internal interface IPlainInner { }
}

internal class NestedConsumers {
    [|internal func TakeGenericInner(x Outer[NullableAnnotation].Inner[int32]) bool -> x != nil|]
    [|internal func TakePlainInner(x Outer[ClrNullabilityState].PlainInner) bool -> x != nil|]
    [|internal func TakeGenericIface(x Outer[NullableAnnotation].IInner[int32]) bool -> x != nil|]
    [|internal func TakePlainIface(x Outer[ClrNullabilityState].IPlainInner) bool -> x != nil|]
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsConstructedStaticQualifierCallsFieldsAndProperties() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class Box[T] {
    shared {
        internal var Flag bool = false
        internal prop IsReady bool { get; set; }
        internal func Check() bool -> true
    }
}

internal interface IStaticBox[T] {
    shared {
        func CheckInterface() bool {
            return true
        }
    }
}

internal class StaticQualifierConsumers {
    internal func Run() bool {
        let a = [|Box[NullableAnnotation].Check()|]
        let b = [|Box[NullableAnnotation].Flag|]
        [|Box[ClrNullabilityState].Flag = true|]
        let c = [|Box[NullableAnnotation].IsReady|]
        [|Box[ClrNullabilityState].IsReady = true|]
        let d = [|IStaticBox[NullableAnnotation].CheckInterface()|]
        return a && b && c && d
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ExemptsMarkedAdapterMembersAndIgnoresOtherNamespaces() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal shared class NullabilityImportAdapter {
    @NullabilityImportAdapterMember("Adapter predicate")
    internal func IsDeclaredNullable(t ITypeSymbol) bool ->
        Classify(t.NullableAnnotation) == ClrNullabilityState.Annotated

    @NullabilityImportAdapterMember("Adapter flow predicate")
    internal func IsFlowNullable(info TypeInfo) bool ->
        Classify(info.Nullability.Annotation) == ClrNullabilityState.Annotated

    @NullabilityImportAdapterMember("Adapter element predicate")
    internal func IsElementDeclaredOblivious(arr IArrayTypeSymbol) bool ->
        Classify(arr.ElementNullableAnnotation) == ClrNullabilityState.Oblivious

    @NullabilityImportAdapterMember("Adapter mutator")
    internal func WithDeclaredNullable(t ITypeSymbol) ITypeSymbol ->
        t.WithNullableAnnotation(NullableAnnotation.Annotated)

    @NullabilityImportAdapterMember("Adapter classifier")
    private func Classify(annotation NullableAnnotation) ClrNullabilityState -> switch annotation {
        case NullableAnnotation.Annotated: ClrNullabilityState.Annotated
        case NullableAnnotation.NotAnnotated: ClrNullabilityState.NotAnnotated
        default: ClrNullabilityState.Oblivious
    }
}

// ---8<--- cs2gs:next-compilation-unit ---
package Other.Tool

import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class NonTranslator {
    func Check(t ITypeSymbol) bool ->
        t.NullableAnnotation == NullableAnnotation.Annotated &&
            ClrNullabilityState.Oblivious != ClrNullabilityState.Annotated
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(NullabilityImportAdapterAnalyzer(), source)
    }

    @Fact
    func ReportsArrayAndGenericWrappedForbiddenTypesWithoutClrType() Task {
        let source = Preamble + `package Cs2Gs.Translator

import System
import System.Collections.Generic
import Microsoft.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols

internal class ArrayAndGenericConsumer {
    [|internal func AcceptArr(arr []NullableAnnotation) int32 -> arr.Length|]
    [|internal func AcceptList(list List[NullableAnnotation]) int32 -> list.Count|]
    [|internal func AcceptStates(states List[ClrNullabilityState]) int32 -> states.Count|]
    [|internal func AcceptListArray(items []List[NullableAnnotation]) int32 -> items.Length|]
    internal func CreateImportedArray() int32 {
        let arr = [|Array.Empty[List[NullableAnnotation]]()|]
        return arr.Length
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityImportAdapterAnalyzer(),
            source,
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009",
            "GSA0009"
        )
    }

    @Fact
    func ReportsImportedClrArrayOfGenericForbiddenTypeWithoutClrType() {
        // Emit a real referenced assembly exposing `List<NullableAnnotation>[]` so the consumer
        // binds a legacy ImportedTypeSymbol wrapping `List`1[NullableAnnotation][]` (whose
        // ConstructedTypeArguments and GetWrappedTypes are empty).
        let dir = Path.Combine(AppContext.BaseDirectory, "gsa0009-imported-arr-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let libPath = Path.Combine(dir, "FakeRoslyn5144.dll")
            const libSource = `package Microsoft.CodeAnalysis

import System.Collections.Generic

public enum NullableAnnotation {
    None,
    Annotated
}

public class FakeRoslynApi {
    shared {
        func GetListArray() []List[NullableAnnotation] -> []List[NullableAnnotation]{}
    }
}
`
            let libTree = SyntaxTree.Parse(libSource)
            let libComp = Compilation(libTree){IsLibrary = true, AssemblyName = "FakeRoslyn5144"}
            {
                using let peStream = File.Create(libPath)
                let emitResult = libComp.Emit(peStream)
                Assert.True(
                    emitResult.Success,
                    string.Join("\n", emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString()))
                )
            }

            const consumerSource = `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class ImportedArrayConsumer {
    internal func ReadImportedArray() int32 {
        let arr = FakeRoslynApi.GetListArray()
        return arr.Length
    }
}
`
            using let refs = ReferenceResolver.WithRuntimeReferences([]string{libPath})
            let consumerTree = SyntaxTree.Parse(consumerSource)
            let consumerComp = Compilation(refs, consumerTree){IsLibrary = true}
            let compileErrors = consumerComp
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToList()
            Assert.Empty(compileErrors)

            let analyzerDiags = GSharpAnalyzerDriver.Run(
                consumerComp,
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](NullabilityImportAdapterAnalyzer())
            )
            let gsa0009 = analyzerDiags.Where((d Diagnostic) -> d.Id == "GSA0009").ToList()
            Assert.NotEmpty(gsa0009)
            Assert.Contains(
                gsa0009,
                (d Diagnostic) -> d.Message.Contains("NullableAnnotation", StringComparison.Ordinal)
            )
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                // Best-effort cleanup of test fixture directory.

            }
        }
    }
}
