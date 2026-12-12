// <copyright file="SynthesizedRefDelegateCache.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Text

/// Issue #3501 A2: per-compile-pass cache of compiler-synthesized delegate
/// types backing native function types with `ref`/`out`/`in`
/// parameters. `System.Func`/`System.Action` cannot carry by-ref
/// type arguments, so a function type spelled `(ref int32) -> void`
/// (or the natural type of a literal `func(ref n int32) { … }`) lowers
/// to a sealed `MulticastDelegate` TypeDef with the matching by-ref
/// `Invoke` signature — the exact shape ADR-0059 named delegates
/// already emit and every call/conversion path already supports. Two
/// spellings of the same shape (same ref kinds, parameter types, and return
/// type) unify to the SAME synthesized symbol within one compile pass,
/// mirroring (cref:AnonymousTypeCache).
internal class SynthesizedRefDelegateCache {
    private let byShape Dictionary[string, DelegateTypeSymbol] = Dictionary[string, DelegateTypeSymbol]()
    private let openDefByShape Dictionary[string, DelegateTypeSymbol] = Dictionary[string, DelegateTypeSymbol]()
    private let symbols List[DelegateTypeSymbol] = List[DelegateTypeSymbol]()
    private var counter int32

    /// Gets every distinct synthesized delegate created so far in this cache, in creation order.
    prop Symbols IReadOnlyList[DelegateTypeSymbol] -> symbols

    /// Gets a value that tells whether a caller asked this cache for a delegate. Only a speculative
    /// copy reads it (ADR-0227 D4, issue #6128).
    prop WasQueried bool {
        get;
        private set;
    }

    /// Gets the number of delegate lookups made against this cache instance (#6270).
    internal prop QueryCount int32 {
        get;
        private set;
    }

    /// Returns a copy for a speculative body bind (ADR-0227 D4, issue #6128), so the bind cannot
    /// add a delegate to the cache of the compilation it binds against.
    func CreateSpeculativeCopy() SynthesizedRefDelegateCache {
        let copy = SynthesizedRefDelegateCache()
        for pair in byShape {
            copy.byShape.Add(pair.Key, pair.Value)
        }
        for pair in openDefByShape {
            copy.openDefByShape.Add(pair.Key, pair.Value)
        }
        copy.symbols.AddRange(symbols)
        copy.counter = counter
        return copy
    }

    /// Returns the cached synthesized delegate for the given signature,
    /// creating and caching a new one on first use. At least one parameter
    /// is expected to carry a non-(cref:RefKind.None) ref kind —
    /// by-value-only shapes stay on (cref:FunctionTypeSymbol).
    /// @param parameters The parameter symbols (names, types, and ref kinds preserved for emit).
    /// @param returnType The delegate's return type ((cref:TypeSymbol.Void) for none).
    /// @param packageName The package (CLR namespace) the synthesized TypeDef is emitted into.
    /// @returns The (cached) synthesized (cref:DelegateTypeSymbol).
    func GetOrCreate(
        parameters ImmutableArray[ParameterSymbol],
        returnType TypeSymbol,
        packageName string?,
        preferGenericShape bool = false
    ) DelegateTypeSymbol {
        WasQueried = true
        QueryCount++
        let key = if preferGenericShape {
            "CG:" + BuildKey(parameters, returnType)
        } else {
            BuildKey(parameters, returnType)
        }
        if byShape.TryGetValue(key, out var existing) {
            return existing
        }
        if preferGenericShape && CanUseCanonicalGenericShape(parameters, returnType) {
            let isVoid = returnType == TypeSymbol.Void
            let shapeKeyBuilder = StringBuilder()
            shapeKeyBuilder
                .Append("CG:")
                .Append(
                if isVoid {
                    'V'
                } else {
                    'R'
                }
            )
                .Append(':')
            for var i = 0; i < parameters.Length; i++ {
                if i > 0 {
                    shapeKeyBuilder.Append(',')
                }
                shapeKeyBuilder.Append(int32(parameters[i].RefKind))
            }
            let openKey = shapeKeyBuilder.ToString()
            if !openDefByShape.TryGetValue(openKey, out var openDef) {
                let tpCount = parameters.Length +
                    (
                    if isVoid {
                        0
                    } else {
                        1
                    }
                )
                let tps = ImmutableArray.CreateBuilder[TypeParameterSymbol](tpCount)
                for var i = 0; i < parameters.Length; i++ {
                    tps.Add(TypeParameterSymbol("T$i", i, TypeParameterConstraint.Any, TypeParameterVariance.None))
                }
                if !isVoid {
                    tps.Add(
                        TypeParameterSymbol(
                            "TResult",
                            parameters.Length,
                            TypeParameterConstraint.Any,
                            TypeParameterVariance.None
                        )
                    )
                }
                let builtTps = tps.MoveToImmutable()
                let openParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameters.Length)
                for var i = 0; i < parameters.Length; i++ {
                    let parameter = parameters[i]
                    openParameters.Add(
                        ParameterSymbol(parameter, builtTps[i], parameter.DeclaringSyntax, name: "arg${i}")
                    )
                }
                let openReturnType TypeSymbol = if isVoid {
                    TypeSymbol.Void
                } else {
                    builtTps[parameters.Length]
                }
                openDef = DelegateTypeSymbol(
                    "<>RefFunc${counter++}",
                    packageName ?? string.Empty,
                    Accessibility.Internal,
                    ImmutableArray[ParameterSymbol].Empty,
                    TypeSymbol.Void,
                    declaration: nil
                )
                openDef.SetTypeParameters(builtTps)
                openDef.SetSignature(openParameters.MoveToImmutable(), openReturnType)
                openDefByShape[openKey] = openDef
                symbols.Add(openDef)
            }
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol](
                parameters.Length +
                    (
                    if isVoid {
                        0
                    } else {
                        1
                    }
                )
            )
            for parameter in parameters {
                argBuilder.Add(parameter.Type)
            }
            if !isVoid {
                argBuilder.Add(returnType)
            }
            let constructed = DelegateTypeSymbol.Construct(openDef, argBuilder.MoveToImmutable())!!
            byShape[key] = constructed
            return constructed
        }
        let freeTypeParams = List[TypeParameterSymbol]()
        for parameter in parameters {
            TypeSymbol.CollectReferencedTypeParameters(parameter.Type, freeTypeParams)
        }
        TypeSymbol.CollectReferencedTypeParameters(returnType, freeTypeParams)
        SynthesizedClosureReifier.ExpandWithConstraintDependencies(freeTypeParams)
        // Roslyn synthesizes `<>A{…}`/`<>F{…}` for ref-kind lambdas; the
        // angle-bracket prefix keeps the name unspeakable in source while
        // remaining a valid CLR TypeDef name.
        if freeTypeParams.Count > 0 {
            let origTPs = freeTypeParams.ToImmutableArray()
            let tpSlots = Dictionary[TypeParameterSymbol, int32](origTPs.Length, ReferenceEqualityComparer.Instance)
            for var i = 0; i < origTPs.Length; i++ {
                tpSlots[origTPs[i]] = i
            }
            let openKey = BuildPositionalOpenKey(parameters, returnType, origTPs, tpSlots)
            if !openDefByShape.TryGetValue(openKey, out var openDef) {
                let delegateTypeParams = SynthesizedClosureReifier.CloneWithRemappedConstraints(
                    origTPs,
                    preserveVariance: false
                )
                let subst = Dictionary[TypeParameterSymbol, TypeSymbol](origTPs.Length)
                for var i = 0; i < origTPs.Length; i++ {
                    subst[origTPs[i]] = delegateTypeParams[i]
                }
                let openParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameters.Length)
                for var i = 0; i < parameters.Length; i++ {
                    let parameter = parameters[i]
                    let openParamType = StructSymbol.SubstituteTypeParameters(parameter.Type, subst)!!
                    let openParam = ParameterSymbol(
                        parameter,
                        openParamType,
                        parameter.DeclaringSyntax,
                        name: "arg${i}"
                    )
                    if parameter.HasExplicitDefaultValue {
                        openParam.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
                    }
                    openParameters.Add(openParam)
                }
                let openReturnType = StructSymbol.SubstituteTypeParameters(returnType, subst)!!
                openDef = DelegateTypeSymbol(
                    "<>RefFunc${counter++}",
                    packageName ?? string.Empty,
                    Accessibility.Internal,
                    ImmutableArray[ParameterSymbol].Empty,
                    TypeSymbol.Void,
                    declaration: nil
                )
                openDef.SetTypeParameters(delegateTypeParams)
                openDef.SetSignature(openParameters.MoveToImmutable(), openReturnType)
                openDefByShape[openKey] = openDef
                symbols.Add(openDef)
            }
            let typeArgs = origTPs.Cast[TypeSymbol]().ToImmutableArray()
            let constructed = DelegateTypeSymbol.Construct(openDef, typeArgs)!!
            byShape[key] = constructed
            return constructed
        }
        let canonicalParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameters.Length)
        for var i = 0; i < parameters.Length; i++ {
            let parameter = parameters[i]
            let canonicalParam = ParameterSymbol(parameter, parameter.Type, parameter.DeclaringSyntax, name: "arg${i}")
            if parameter.HasExplicitDefaultValue {
                canonicalParam.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
            }
            canonicalParameters.Add(canonicalParam)
        }
        let symbol = DelegateTypeSymbol(
            "<>RefFunc${counter++}",
            packageName ?? string.Empty,
            Accessibility.Internal,
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil
        )
        symbol.SetSignature(canonicalParameters.MoveToImmutable(), returnType)
        byShape[key] = symbol
        symbols.Add(symbol)
        return symbol
    }

    shared {
        private func CanUseCanonicalGenericShape(
            parameters ImmutableArray[ParameterSymbol],
            returnType TypeSymbol
        ) bool {
            let IsValidGenericSlot = func (t TypeSymbol) bool {
                return !TypeSymbol.IsByRefLike(t) &&
                    !(t is PointerTypeSymbol or FunctionPointerTypeSymbol or ByRefTypeSymbol)
            }
            if returnType != TypeSymbol.Void && !IsValidGenericSlot(returnType) {
                return false
            }
            for parameter in parameters {
                if parameter.HasExplicitDefaultValue ||
                    parameter.CallerInfo.HasAny ||
                    parameter.IsVariadic ||
                    !IsValidGenericSlot(parameter.Type) {
                    return false
                }
            }
            return parameters.Length > 0 || returnType != TypeSymbol.Void
        }

        private func BuildKey(parameters ImmutableArray[ParameterSymbol], returnType TypeSymbol) string {
            let sb = StringBuilder()
            AppendSignatureKey(sb, parameters, returnType, tpSlots: nil)
            return sb.ToString()
        }

        private func BuildPositionalOpenKey(
            parameters ImmutableArray[ParameterSymbol],
            returnType TypeSymbol,
            origTPs ImmutableArray[TypeParameterSymbol],
            tpSlots Dictionary[TypeParameterSymbol, int32]
        ) string {
            let sb = StringBuilder()
            AppendSignatureKey(sb, parameters, returnType, tpSlots)
            sb.Append("|tp:")
            for var i = 0; i < origTPs.Length; i++ {
                let tp = origTPs[i]
                sb
                    .Append(i)
                    .Append('[')
                    .Append(int32(tp.Constraint))
                    .Append(':')
                    .Append(tp.HasReferenceTypeConstraint)
                    .Append(':')
                    .Append(tp.HasNullableReferenceTypeConstraint)
                    .Append(':')
                    .Append(tp.HasNotNullConstraint)
                    .Append(':')
                    .Append(tp.HasValueTypeConstraint)
                    .Append(':')
                    .Append(tp.HasDefaultConstructorConstraint)
                    .Append(':')
                    .Append(tp.HasUnmanagedConstraint)
                    .Append(':')
                    .Append(tp.HasNullableClassBound)
                    .Append(':')
                    .Append(tp.HasNullableInterfaceConstraint)
                    .Append('|')
                if tp.TypeParameterBound is {} tpBound {
                    AppendTypeKey(sb, tpBound, tpSlots)
                }
                sb.Append('|')
                if tp.ClassConstraint is {} clsBound {
                    AppendTypeKey(sb, clsBound, tpSlots)
                }
                sb.Append('|')
                if tp.InterfaceConstraint is {} ifaceBound {
                    AppendTypeKey(sb, ifaceBound, tpSlots)
                }
                sb.Append('|')
                if tp.ClrInterfaceConstraint is {} clrIfaceBound {
                    AppendTypeKey(sb, clrIfaceBound, tpSlots)
                }
                sb.Append("];")
            }
            return sb.ToString()
        }

        private func AppendSignatureKey(
            sb StringBuilder,
            parameters ImmutableArray[ParameterSymbol],
            returnType TypeSymbol,
            tpSlots Dictionary[TypeParameterSymbol, int32]?
        ) {
            for parameter in parameters {
                sb.Append(int32(parameter.RefKind)).Append(':')
                AppendTypeKey(sb, parameter.Type, tpSlots)
                if parameter.HasExplicitDefaultValue {
                    sb.Append('=')
                    if parameter.ExplicitDefaultValue is decimal decimalDefault {
                        let bits = decimal.GetBits(decimalDefault)
                        sb
                            .Append("System.Decimal:")
                            .Append(bits[0])
                            .Append(',')
                            .Append(bits[1])
                            .Append(',')
                            .Append(bits[2])
                            .Append(',')
                            .Append(bits[3])
                    } else if parameter.ExplicitDefaultValue is {} defaultValue {
                        let defaultText = Convert.ToString(defaultValue, CultureInfo.InvariantCulture) ?? string.Empty
                        sb
                            .Append(defaultValue.GetType().FullName)
                            .Append(':')
                            .Append(defaultText.Length)
                            .Append(':')
                            .Append(defaultText)
                    } else {
                        sb.Append("nil")
                    }
                }
                if parameter.CallerInfo.HasAny {
                    let callerInfo = parameter.CallerInfo
                    sb
                        .Append("@ci:")
                        .Append(
                        if callerInfo.HasCallerLineNumber {
                            'L'
                        } else {
                            '-'
                        }
                    )
                        .Append(
                        if callerInfo.HasCallerFilePath {
                            'F'
                        } else {
                            '-'
                        }
                    )
                        .Append(
                        if callerInfo.HasCallerMemberName {
                            'M'
                        } else {
                            '-'
                        }
                    )
                    if callerInfo.CallerArgumentExpressionParameterName is {} argExprName {
                        sb.Append(':').Append(argExprName.Length).Append(':').Append(argExprName)
                    }
                }
                if parameter.IsVariadic {
                    sb.Append("...")
                }
                sb.Append(';')
            }
            sb.Append("->")
            AppendTypeKey(sb, returnType, tpSlots)
        }

        private func AppendTypeKey(
            sb StringBuilder,
            type TypeSymbol?,
            tpSlots Dictionary[TypeParameterSymbol, int32]?
        ) {
            if type == nil {
                FunctionTypeSymbol.AppendIdentityKey(sb, type)
                return
            }
            if tpSlots != nil && type is TypeParameterSymbol tp && tpSlots.TryGetValue(tp, out var slot) {
                sb.Append("!pos").Append(slot)
                return
            }
            if type is DelegateTypeSymbol delSym && delSym.TypeArguments.IsDefaultOrEmpty {
                FunctionTypeSymbol.AppendIdentityKey(sb, delSym)
                return
            }
            if type is ImportedTypeSymbol imported && !imported.TypeArguments.IsDefaultOrEmpty {
                let openDef = imported.OpenDefinition ?? imported.ClrType
                sb.Append("!imported:")
                if openDef != nil {
                    sb
                        .Append(openDef.Assembly.FullName ?? "")
                        .Append("::")
                        .Append(openDef.FullName ?? openDef.Name)
                        .Append('#')
                        .Append(openDef.MetadataToken)
                } else {
                    sb.Append(imported.Name)
                }
                sb.Append('(')
                for var i = 0; i < imported.TypeArguments.Length; i++ {
                    if i > 0 {
                        sb.Append(',')
                    }
                    AppendTypeKey(sb, imported.TypeArguments[i], tpSlots)
                }
                sb.Append(')')
                return
            }
            let isRecursiveComposite = type.IsStatedNullable ||
                type.ReferenceNullability == ReferenceNullabilityKind.Platform ||
                type.HasNullabilityAnnotation ||
                switch type {
                case ByRefTypeSymbol,
                PointerTypeSymbol,
                PinnedTypeSymbol,
                SliceTypeSymbol,
                ArrayTypeSymbol,
                RectangularArrayTypeSymbol,
                MapTypeSymbol,
                SequenceTypeSymbol,
                AsyncSequenceTypeSymbol,
                ChannelTypeSymbol,
                TupleTypeSymbol,
                FunctionPointerTypeSymbol: true
                case fn is FunctionTypeSymbol: fn.Parameters.IsDefaultOrEmpty ||
                    (tpSlots != nil && TypeSymbol.ContainsTypeParameter(fn))
                case st is StructSymbol: !st.EnclosingTypeArguments.IsDefaultOrEmpty ||
                    !st.TypeArguments.IsDefaultOrEmpty
                case iface is InterfaceSymbol: !iface.EnclosingTypeArguments.IsDefaultOrEmpty ||
                    !iface.TypeArguments.IsDefaultOrEmpty
                case en is EnumSymbol: !en.EnclosingTypeArguments.IsDefaultOrEmpty
                case del is DelegateTypeSymbol: !del.TypeArguments.IsDefaultOrEmpty
                default: tpSlots != nil && TypeSymbol.ContainsTypeParameter(type)
            }
            if isRecursiveComposite {
                FunctionTypeSymbol.AppendStructuralKey(
                    sb,
                    type,
                    appendComponent: (b StringBuilder, t TypeSymbol?) -> AppendTypeKey(b, t, tpSlots)
                )
                return
            }
            FunctionTypeSymbol.AppendIdentityKey(sb, type)
        }
    }
}
