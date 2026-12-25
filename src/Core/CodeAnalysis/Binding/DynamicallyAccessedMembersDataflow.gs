// <copyright file="DynamicallyAccessedMembersDataflow.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Linq
import System.Reflection
import System.Reflection.Metadata

/// One candidate ILLink dataflow warning found in a bound body (ADR-0241).
/// @param Location The argument or receiver span.
/// @param Id `IL2067` or `IL2070`.
/// @param Message The ILLink message text.
/// @param Context The function whose parameter is the source value.
internal data struct DynamicallyAccessedMembersSite(
    Location TextLocation,
    Id string,
    Message string,
    Context FunctionSymbol
) { }

/// Finds the ADR-0241 slice-2 dataflow warnings of a bound body: a bare parameter of the enclosing
/// function flows into a `DynamicallyAccessedMembers`-annotated parameter (IL2067) or `this` (IL2070)
/// and its own annotation does not declare every required member type. Every other operand reports
/// nothing, so the result is a subset of what ILLink reports at publish.
internal sealed class DynamicallyAccessedMembersDataflow : BoundTreeWalker {
    private let contexts Stack[FunctionSymbol] = Stack[FunctionSymbol]()
    private let sites List[DynamicallyAccessedMembersSite] = List[DynamicallyAccessedMembersSite]()
    private let cache ConcurrentDictionary[object, ImmutableArray[int32]]

    private init(context FunctionSymbol?, cache ConcurrentDictionary[object, ImmutableArray[int32]]) {
        this.cache = cache
        if context != nil {
            contexts.Push(context)
        }
    }

    shared {
        /// Annotation value meaning "no annotation".
        private let NoAnnotation int32 = 0
        private let AttributeFullName string = "System.Diagnostics.CodeAnalysis.DynamicallyAccessedMembersAttribute"

        /// Collects the candidate sites of one body in source (tree) order.
        /// @param body The bound body.
        /// @param context The function that owns the body, or `null` for top-level statements.
        /// @param cache The per-compilation annotation cache.
        /// @returns The candidate sites.
        internal func Collect(
            body BoundNode,
            context FunctionSymbol?,
            cache ConcurrentDictionary[object, ImmutableArray[int32]]
        ) List[DynamicallyAccessedMembersSite] {
            let walker = DynamicallyAccessedMembersDataflow(context, cache)
            walker.Visit(body)
            return walker.sites
        }

        /// Reads the `DynamicallyAccessedMemberTypes` of a source attribute list, or 0.
        internal func Read(attributes ImmutableArray[BoundAttribute]) int32 {
            if attributes.IsDefaultOrEmpty {
                return NoAnnotation
            }
            for attribute in attributes {
                if MetadataTypeSymbolQueries.TryGetFullName(attribute.AttributeType, out var name) &&
                    name == AttributeFullName &&
                    attribute.GetConstructorArgument(0, "memberTypes")?.Value is IConvertible value {
                    return value.ToInt32(CultureInfo.InvariantCulture)
                }
            }
            return NoAnnotation
        }

        /// Formats ILLink's list of the member types that the source does not declare.
        internal func FormatMissing(required int32, available int32) string {
            let missing = required & ~available
            if missing == -1 {
                return "'DynamicallyAccessedMemberTypes.All'"
            }
            let names = List[string]()
            for value in Enum.GetValues[DynamicallyAccessedMemberTypes]() {
                let bits = cast[int32](value)
                if bits == 0 || bits == -1 || (missing & bits) != bits {
                    continue
                }
                if value == DynamicallyAccessedMemberTypes.PublicParameterlessConstructor &&
                    (missing & cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors)) ==
                cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors) {
                    continue
                }
                names.Add("'DynamicallyAccessedMemberTypes.${value}'")
            }
            return string.Join(", ", names)
        }

        private func Read(attributes IList[CustomAttributeData]) int32 {
            for attribute in attributes {
                if attribute.AttributeType.FullName == AttributeFullName &&
                    attribute.ConstructorArguments.Count == 1 &&
                    attribute.ConstructorArguments[0].Value is IConvertible value {
                    return value.ToInt32(CultureInfo.InvariantCulture)
                }
            }
            return NoAnnotation
        }

        private func Read(reader MetadataReader, entity EntityHandle) int32 {
            if !MetadataAttributes.TryFindAttribute(
                reader,
                entity,
                MetadataAttributes.CodeAnalysisNamespace,
                "DynamicallyAccessedMembersAttribute",
                out var attribute
            ) {
                return NoAnnotation
            }
            var blob = reader.GetBlobReader(attribute.Value)
            if blob.RemainingBytes < 6 || blob.ReadUInt16() != 1 {
                return NoAnnotation
            }
            return blob.ReadInt32()
        }

        private func FormatMethod(method MethodBase) string {
            let parameters = List[string]()
            for parameter in method.GetParameters() {
                parameters.Add(parameter.ParameterType.Name)
            }
            return "${method.DeclaringType?.FullName ?? string.Empty}.${method.Name}(${string.Join(", ", parameters)})"
        }

        private func FormatFunction(function FunctionSymbol) string {
            let parameters = List[string]()
            for parameter in function.Parameters {
                parameters.Add(ShortName(parameter.Type.Name))
            }
            let owner = function.ContainingType?.Name
            let name = if string.IsNullOrEmpty(owner) { function.Name } else { "${owner}.${function.Name}" }
            return "${name}(${string.Join(", ", parameters)})"
        }

        // ILLink names parameter types without their namespace.
        private func ShortName(name string) string {
            let generic = name.IndexOf('[')
            let dot = if generic < 0 { name.LastIndexOf('.') } else { name.LastIndexOf('.', generic) }
            return name.Substring(dot + 1)
        }

        // A compiler-inserted conversion shares the operand's syntax; an explicit cast has its own.
        private func BareParameter(expression BoundExpression) ParameterSymbol? {
            var current = expression
            while current is BoundConversionExpression conversion &&
                object.ReferenceEquals(conversion.Syntax, conversion.Expression.Syntax) {
                current = conversion.Expression
            }
            return if current is BoundVariableExpression{Variable: ParameterSymbol parameter} { parameter } else { nil }
        }
    }

    override func VisitExpression(node BoundExpression?) {
        if node is BoundFunctionLiteralExpression literal {
            contexts.Push(literal.Function)
            Visit(literal.Body)
            let _ = contexts.Pop()
        }
        if node is BoundCallOperationExpression call && !call.IsElidedConditionalCall {
            Check(call)
        }
        base.VisitExpression(node)
    }

    private func Check(call BoundCallOperationExpression) {
        var receiver BoundExpression? = nil
        var method MethodBase? = nil
        var function FunctionSymbol? = nil
        switch call {
            case instance is BoundImportedInstanceCallExpression {
                receiver = instance.Receiver
                method = instance.Method
            }
            case imported is BoundImportedCallExpression {
                method = imported.Function.Method
            }
            case clr is BoundClrStaticCallExpression {
                method = clr.Method
            }
            case user is BoundUserInstanceCallExpression {
                receiver = user.Receiver
                function = user.Method
                method = function.ImportedMember
            }
            default {
                function = call.CalledFunction as FunctionSymbol
                method = function?.ImportedMember
            }
        }
        // The annotations: index 0 is `this`, then one entry per parameter.
        let annotations = if method != nil {
            ReadAnnotations(method)
        } else if function != nil {
            ReadAnnotations(function)
        } else {
            return
        }
        if annotations.IsDefaultOrEmpty {
            return
        }
        CompilerEventSource.Log.Count("trim-dataflow.calls")
        if contexts.Count == 0 {
            return
        }
        let context = contexts.Peek()
        let targetName = if method != nil {
            FormatMethod(method)
        } else if function != nil {
            FormatFunction(function)
        } else {
            return
        }
        let arguments = call.Arguments
        if arguments.Length == annotations.Length - 1 {
            for var i = 0; i < arguments.Length; i++ {
                let required = annotations[i + 1]
                if required == NoAnnotation || BareParameter(arguments[i]) is not{} source {
                    continue
                }
                let targetParameter = if method != nil {
                    method.GetParameters()[i].Name ?? string.Empty
                } else if function != nil {
                    function.Parameters[i].Name
                } else {
                    string.Empty
                }
                Report(
                    arguments[i],
                    source,
                    context,
                    required,
                    "IL2067",
                    "'${targetParameter}' argument does not satisfy {0} in call to '${targetName}'. "
                )
            }
        }
        if annotations[0] != NoAnnotation && receiver != nil && BareParameter(receiver) is {} thisSource {
            Report(
                receiver,
                thisSource,
                context,
                annotations[0],
                "IL2070",
                "'this' argument does not satisfy {0} in call to '${targetName}'. "
            )
        }
    }

    private func Report(
        operand BoundExpression,
        source ParameterSymbol,
        context FunctionSymbol,
        required int32,
        id string,
        prefix string
    ) {
        // A captured parameter of an enclosing function is not a direct operand.
        if operand.Syntax is not{} syntax || !context.Parameters.Contains(source) {
            return
        }
        let available = Read(source.Attributes)
        if available == -1 || (required & ~available) == 0 {
            return
        }
        let message = string.Format(CultureInfo.InvariantCulture, prefix, FormatMissing(required, available)) +
            "The parameter '${source.Name}' of method '${FormatFunction(context)}' does not have matching " +
            "annotations. The source value must declare at least the same requirements as those declared on " +
            "the target location it is assigned to."
        sites.Add(DynamicallyAccessedMembersSite(syntax.Location, id, message, context))
    }

    private func ReadAnnotations(method MethodBase) ImmutableArray[int32] {
        if cache.TryGetValue(method, out var cached) {
            return cached
        }
        let parameters = method.GetParameters()
        let builder = ImmutableArray.CreateBuilder[int32](parameters.Length + 1)
        builder.Add(if method.IsStatic { NoAnnotation } else { Read(method.GetCustomAttributesData()) })
        var any = builder[0] != NoAnnotation
        for parameter in parameters {
            let value = Read(parameter.GetCustomAttributesData())
            any = any || value != NoAnnotation
            builder.Add(value)
        }
        let result = if any { builder.MoveToImmutable() } else { ImmutableArray[int32].Empty }
        cache[method] = result
        return result
    }

    private func ReadAnnotations(function FunctionSymbol) ImmutableArray[int32] {
        let definition = function.OriginalDefinition ?? function
        if definition.MetadataMember is {} metadata {
            if cache.TryGetValue(metadata, out var cached) {
                return cached
            }
            let reader = metadata.Owner.Module.Reader
            let methodDefinition = reader.GetMethodDefinition(metadata.Handle)
            let count = definition.Parameters.Length
            let values = ImmutableArray.CreateBuilder[int32](count + 1)
            values.Count = count + 1
            if (methodDefinition.Attributes & MethodAttributes.Static) == 0 {
                values[0] = Read(reader, metadata.Handle)
            }
            for handle in methodDefinition.GetParameters() {
                let parameter = reader.GetParameter(handle)
                if parameter.SequenceNumber > 0 && parameter.SequenceNumber <= count {
                    values[parameter.SequenceNumber] = Read(reader, handle)
                }
            }
            let result = if values.Any((value int32) -> value != NoAnnotation) {
                values.MoveToImmutable()
            } else {
                ImmutableArray[int32].Empty
            }
            cache[metadata] = result
            return result
        }
        // Source functions: a bound attribute list, read on each call (no cache: the symbol is per compilation).
        let builder = ImmutableArray.CreateBuilder[int32](definition.Parameters.Length + 1)
        builder.Add(NoAnnotation)
        var any = false
        for parameter in definition.Parameters {
            let value = Read(parameter.Attributes)
            any = any || value != NoAnnotation
            builder.Add(value)
        }
        return if any { builder.MoveToImmutable() } else { ImmutableArray[int32].Empty }
    }
}
