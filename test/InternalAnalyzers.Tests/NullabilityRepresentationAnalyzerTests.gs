// <copyright file="NullabilityRepresentationAnalyzerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers.Tests

import GSharp.InternalAnalyzers
import System.Threading.Tasks
import Xunit

/// GSA0008 (ADR-0193 §3): flags direct type-tests, casts, patterns, `typeof`,
/// generic type arguments, and generic constraints against `NullableTypeSymbol`,
/// `PlatformTypeSymbol`, and `NullabilityAnnotatedTypeSymbol` outside members
/// marked `[NullabilityRepresentation]` and the three wrapper classes themselves.
class NullabilityRepresentationAnalyzerTests {
    private const Preamble = `package GSharp.Core.CodeAnalysis.Symbols

import System

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited: false)
internal class NullabilityRepresentationAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }
    prop Reason string { get; }
}

internal open class TypeSymbol {
    prop Name string -> ""
}

internal class StructSymbol : TypeSymbol {
}

internal class NullableTypeSymbol : TypeSymbol {
    init(underlying TypeSymbol) {
        UnderlyingType = underlying
    }
    prop UnderlyingType TypeSymbol { get; }
    func IsSameWrapper(other TypeSymbol) bool -> other is NullableTypeSymbol || other is PlatformTypeSymbol
}

internal class PlatformTypeSymbol : TypeSymbol {
    init(underlying TypeSymbol) {
        UnderlyingType = underlying
    }
    prop UnderlyingType TypeSymbol { get; }
    func Unwrap(other TypeSymbol) TypeSymbol -> if other is PlatformTypeSymbol p { p.UnderlyingType } else { other }
}

internal class NullabilityAnnotatedTypeSymbol : TypeSymbol {
    init(baseType TypeSymbol) {
        BaseType = baseType
    }
    prop BaseType TypeSymbol { get; }
    func Matches(other TypeSymbol) bool -> other is NullabilityAnnotatedTypeSymbol
}

// ---8<--- cs2gs:next-compilation-unit ---
`

    @Fact
    func ReportsDirectWrapperInspectionsOutsideRepresentationMembers() Task {
        let source = Preamble + `package GSharp.Core.CodeAnalysis.Binding

import System
import GSharp.Core.CodeAnalysis.Symbols

internal class Consumer {
    private func Box[T](value T) T -> value

    private func Inspect(t TypeSymbol) int32 {
        let a = [|t is NullableTypeSymbol|]
        let b = [|t is PlatformTypeSymbol|]
        let c = [|t is NullabilityAnnotatedTypeSymbol|]
        let d = [|t as NullableTypeSymbol|]
        let e = [|cast[PlatformTypeSymbol](t)|]
        let f = [|typeof(NullabilityAnnotatedTypeSymbol)|]
        let _ = [|Box[NullableTypeSymbol](NullableTypeSymbol(t))|]
        let g = switch t {
            case [|n is NullableTypeSymbol|]: 1
            case [|p is PlatformTypeSymbol|]: 2
            case [|a2 is NullabilityAnnotatedTypeSymbol|]: 3
            default: 0
        }
        return if a || b || c || d != nil || e != nil || f != nil { g } else { 0 }
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            NullabilityRepresentationAnalyzer(),
            source,
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008",
            "GSA0008"
        )
    }

    @Fact
    func ExemptsRepresentationMembersWrapperClassesAndNonWrapperTypes() Task {
        let source = Preamble + `package GSharp.Core.CodeAnalysis.Binding

import System
import GSharp.Core.CodeAnalysis.Symbols

internal class RepresentationOwner {
    @NullabilityRepresentation("Test representation property")
    internal prop IsNullableWrapper bool -> Source is NullableTypeSymbol

    internal prop Source TypeSymbol -> TypeSymbol()

    @NullabilityRepresentation("Test representation method")
    internal func Strip(t TypeSymbol) TypeSymbol {
        if t is NullableTypeSymbol n {
            return n.UnderlyingType
        }
        if t is PlatformTypeSymbol p {
            return p.UnderlyingType
        }
        if t is NullabilityAnnotatedTypeSymbol a {
            return a.BaseType
        }
        let _ = t as NullableTypeSymbol
        let _ = typeof(PlatformTypeSymbol)
        return t
    }

    internal func NonWrapperChecks(t TypeSymbol) bool {
        return t is StructSymbol || (t as StructSymbol) != nil || typeof(TypeSymbol) != nil
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(NullabilityRepresentationAnalyzer(), source)
    }

    @Fact
    func IgnoresSameNameTypeInUnrelatedNamespace() Task {
        const Source = `package Some.Other.Namespace

internal open class BaseType {}
internal class NullableTypeSymbol : BaseType {}

internal class UnrelatedConsumer {
    func Check(t BaseType) bool -> t is NullableTypeSymbol
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(NullabilityRepresentationAnalyzer(), Source)
    }
}
