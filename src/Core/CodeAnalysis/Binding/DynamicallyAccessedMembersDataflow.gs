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
            // The walk checks an outer call before its arguments; report in source order (OrderBy is stable).
            return walker.sites.OrderBy((site DynamicallyAccessedMembersSite) -> site.Location.Span.Start).ToList()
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

        private func OpenDefinition(method MethodBase) MethodBase {
            var definition = if method is MethodInfo{IsGenericMethod: true} info {
                info.GetGenericMethodDefinition()
            } else {
                method
            }
            if definition.DeclaringType is {IsConstructedGenericType: true} declaring {
                let token = definition.MetadataToken
                let flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance |
                BindingFlags.DeclaredOnly
                for candidate in declaring.GetGenericTypeDefinition().GetMembers(flags) {
                    if candidate is MethodBase generic && generic.MetadataToken == token {
                        definition = generic
                    }
                }
            }
            return definition
        }

        private func FormatMethod(method MethodBase) string {
            let definition = OpenDefinition(method)
            let parameters = List[string]()
            for parameter in definition.GetParameters() {
                parameters.Add(DisplayClr(parameter.ParameterType))
            }
            let owner = if method.DeclaringType is {} declaring { "${FormatType(declaring)}." } else { string.Empty }
            let generics = if definition.IsGenericMethod {
                FormatGenericParameters(definition.GetGenericArguments().Select((t Type) -> t.Name))
            } else {
                string.Empty
            }
            return "${owner}${method.Name}${generics}(${string.Join(", ", parameters)})"
        }

        // ILLink's display: `Namespace.Outer.Inner<T>`, with the definition's generic parameter names.
        private func FormatType(type Type) string {
            let definition = if type.IsGenericType { type.GetGenericTypeDefinition() } else { type }
            let tick = definition.Name.IndexOf('`')
            let name = if tick < 0 { definition.Name } else { definition.Name.Substring(0, tick) }
            let own = definition
                .GetGenericArguments()
                .Skip(definition.DeclaringType?.GetGenericArguments().Length ?? 0)
                .Select((t Type) -> t.Name)
            let generics = if tick < 0 { string.Empty } else { FormatGenericParameters(own) }
            let prefix = if definition.DeclaringType is {} outer {
                "${FormatType(outer)}."
            } else if string.IsNullOrEmpty(definition.Namespace) {
                string.Empty
            } else {
                "${definition.Namespace}."
            }
            return "${prefix}${name}${generics}"
        }

        // ILLink's GetDisplayNameWithoutNamespace for a reflection type: generic arguments (or open parameter
        // names) on the level that declares them, nested levels joined with '.', arrays as `T[]`.
        private func DisplayClr(type Type) string {
            if type.IsGenericParameter {
                return type.Name
            }
            if type.IsArray && type.GetElementType() is {} element {
                return "${DisplayClr(element)}[${string.Empty.PadLeft(type.GetArrayRank() - 1, ',')}]"
            }
            let arguments = if type.IsGenericType { type.GetGenericArguments() } else { Type.EmptyTypes }
            let levels = List[Type]()
            var level Type? = type
            while level != nil {
                levels.Insert(0, level)
                level = level.DeclaringType
            }
            var next = 0
            let parts = List[string]()
            for part in levels {
                let tick = part.Name.IndexOf('`')
                if tick < 0 {
                    parts.Add(part.Name)
                    continue
                }
                let arity = int32.Parse(part.Name.Substring(tick + 1), CultureInfo.InvariantCulture)
                let names = List[string]()
                for var i = 0; i < arity && next < arguments.Length; i++ {
                    names.Add(DisplayClr(arguments[next++]))
                }
                parts.Add(part.Name.Substring(0, tick) + FormatGenericParameters(names))
            }
            return string.Join(".", parts)
        }

        private func FormatGenericParameters(names IEnumerable[string]) string -> "<${string.Join(",", names)}>"

        // ILLink's method display: the declaring type with its namespace, then the name, the method's generic
        // parameters and the parameter types without namespaces. A top-level function lives in the emitted
        // `<Program>` type of its package's namespace.
        private func FormatFunction(function FunctionSymbol, owner TypeSymbol? = nil) string {
            let definition = function.OriginalDefinition ?? function
            let parameters = List[string]()
            for parameter in definition.Parameters {
                parameters.Add(DisplayType(parameter.Type))
            }
            let declaring = owner ?? function.ContainingType
            let ownerName = if declaring != nil && !string.IsNullOrEmpty(declaring.Name) {
                Qualify(Namespace(declaring), DisplayType(declaring))
            } else {
                Qualify(definition.Package?.Name, "<Program>")
            }
            let generics = if definition.IsGeneric {
                FormatGenericParameters(definition.TypeParameters.Select((t TypeParameterSymbol) -> t.Name))
            } else {
                string.Empty
            }
            return "${ownerName}.${definition.Name}${generics}(${string.Join(", ", parameters)})"
        }

        private func Qualify(ns string?, name string) string -> if string.IsNullOrEmpty(ns) {
            name
        } else {
            "${ns}.${name}"
        }

        // The namespace of a nested type is its outermost type's namespace.
        private func Namespace(type TypeSymbol) string? {
            var outermost = type
            while outermost.ContainingType is {} containing && !string.IsNullOrEmpty(containing.Name) {
                outermost = containing
            }
            return switch MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(outermost) {
                case structType is StructSymbol: structType.PackageName
                case interfaceType is InterfaceSymbol: interfaceType.PackageName
                default: nil
            }
        }

        // A source member of a type nested in a generic type is named through the receiver's construction
        // (`Box<Object>.Slot`), found on the receiver's base chain by definition.
        private func ConstructedOwner(function FunctionSymbol, receiver BoundExpression?) TypeSymbol? {
            let start = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiver?.Type)
            switch function.ContainingType {
                case containing is StructSymbol {
                    let target = containing.Definition ?? containing
                    var candidate StructSymbol? = start as StructSymbol
                    var depth = 0
                    while candidate != nil && depth++ < 64 {
                        if object.ReferenceEquals(candidate.Definition ?? candidate, target) {
                            return candidate
                        }
                        candidate = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
                            candidate.BaseType
                        ) as StructSymbol
                    }
                }
                case containingInterface is InterfaceSymbol {
                    if start is InterfaceSymbol receiverInterface &&
                        object.ReferenceEquals(
                            receiverInterface.Definition ?? receiverInterface,
                            containingInterface.Definition ?? containingInterface
                        ) {
                        return receiverInterface
                    }
                }
                default { }
            }
            return function.ContainingType
        }

        // ILLink's GetDisplayNameWithoutNamespace for a source type: each enclosing level keeps its own generic
        // arguments (or its parameter names when open), and nested names are joined with '.'.
        private func DisplayType(type TypeSymbol?) string {
            let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
            if current is TypeParameterSymbol parameter {
                return parameter.Name
            }
            if current is StructSymbol || current is InterfaceSymbol {
                let chain = List[TypeSymbol]()
                var level TypeSymbol? = current
                while level != nil && !string.IsNullOrEmpty(level.Name) {
                    chain.Insert(0, level)
                    level = level.ContainingType
                }
                let enclosing = Queue[TypeSymbol](
                    switch current {
                        case nested is StructSymbol: nested.EnclosingTypeArguments
                        case nestedInterface is InterfaceSymbol: nestedInterface.EnclosingTypeArguments
                        default: ImmutableArray[TypeSymbol].Empty
                    }
                )
                let parts = List[string]()
                for part in chain {
                    let arguments = OwnTypeArguments(part)
                    let parameters = OwnTypeParameters(part)
                    let names = List[string]()
                    if !arguments.IsDefaultOrEmpty {
                        for argument in arguments {
                            names.Add(DisplayType(argument))
                        }
                    } else {
                        for typeParameter in parameters {
                            names.Add(
                                if !object.ReferenceEquals(part, current) && enclosing.Count > 0 {
                                    DisplayType(enclosing.Dequeue())
                                } else {
                                    typeParameter.Name
                                }
                            )
                        }
                    }
                    let generics = if names.Count == 0 { string.Empty } else { FormatGenericParameters(names) }
                    parts.Add("${ShortName(part.Name)}${generics}")
                }
                return string.Join(".", parts)
            }
            if current != nil && MetadataTypeSymbolQueries.TryGetFullName(current, out var fullName) {
                return DisplayImported(fullName, current)
            }
            return ShortName(current?.Name ?? string.Empty)
        }

        // An imported type: drop the namespace, name nested levels with '.', and give each level the symbolic
        // arguments its backtick arity owns (`Outer`1+Inner`1` takes one argument each, outermost first).
        private func DisplayImported(fullName string, type TypeSymbol) string {
            // A closed reflection name carries assembly-qualified arguments after '['.
            let bracket = fullName.IndexOf('[')
            let name = if bracket < 0 { fullName } else { fullName.Substring(0, bracket) }
            let plus = name.IndexOf('+')
            let head = if plus < 0 { name } else { name.Substring(0, plus) }
            let levels = name.Substring(head.LastIndexOf('.') + 1).Split('+')
            let arguments = if StatementBinderHandleQueries.TryGetImportedGenericArguments(type, out var symbolic) {
                symbolic
            } else {
                ImmutableArray[TypeSymbol].Empty
            }
            var next = 0
            let parts = List[string]()
            for level in levels {
                let tick = level.IndexOf('`')
                if tick < 0 {
                    parts.Add(level)
                    continue
                }
                let arity = int32.Parse(level.Substring(tick + 1), CultureInfo.InvariantCulture)
                let names = List[string]()
                for var i = 0; i < arity && next < arguments.Length; i++ {
                    names.Add(DisplayType(arguments[next++]))
                }
                parts.Add(
                    level.Substring(0, tick) + if names.Count == arity {
                        FormatGenericParameters(names)
                    } else {
                        string.Empty
                    }
                )
            }
            return string.Join(".", parts)
        }

        private func OwnTypeArguments(type TypeSymbol) ImmutableArray[TypeSymbol] -> switch type {
            case structType is StructSymbol: structType.TypeArguments
            case interfaceType is InterfaceSymbol: interfaceType.TypeArguments
            default: ImmutableArray[TypeSymbol].Empty
        }

        private func OwnTypeParameters(type TypeSymbol) ImmutableArray[TypeParameterSymbol] -> switch type {
            case structType is StructSymbol: structType.DeclaredTypeParameters
            case interfaceType is InterfaceSymbol: interfaceType.DeclaredTypeParameters
            default: ImmutableArray[TypeParameterSymbol].Empty
        }

        // ILLink keeps an annotation only on a string, System.Type or a type derived from it (looking through a
        // byref); it ignores every other annotation. ponytail: IReflect implementations that do not derive from
        // System.Type are treated as uninteresting, which only under-reports.
        // ILLink rejects a generic parameter before it looks at its constraints.
        private func IsInteresting(type Type?) bool {
            var current = if type != nil && type.IsByRef { type.GetElementType() } else { type }
            if current == nil || current.IsGenericParameter {
                return false
            }
            if current.FullName == "System.String" {
                return true
            }
            while current != nil {
                if current.FullName == "System.Type" {
                    return true
                }
                current = current.BaseType
            }
            return false
        }

        private func IsInteresting(type TypeSymbol?) bool {
            var current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
            if current is ByRefTypeSymbol byRef {
                current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(byRef.PointeeType)
            }
            if current is TypeParameterSymbol {
                return false
            }
            if current != nil &&
                MetadataTypeSymbolQueries.TryGetFullName(current, out var first) &&
                first == "System.String" {
                return true
            }
            var depth = 0
            while current != nil && depth++ < 64 {
                if MetadataTypeSymbolQueries.TryGetFullName(current, out var name) && name == "System.Type" {
                    return true
                }
                current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current.BaseType)
            }
            return false
        }

        // ILLink names parameter types without their namespace.
        private func ShortName(name string) string {
            if name.StartsWith("[]", StringComparison.Ordinal) {
                return "${ShortName(name.Substring(2))}[]"
            }
            let generic = name.IndexOf('[')
            let bare = if generic < 0 { name } else { name.Substring(0, generic) }
            let tick = bare.IndexOf('`')
            let simple = if tick < 0 { bare } else { bare.Substring(0, tick) }
            return simple.Substring(simple.LastIndexOf('.') + 1)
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
            FormatFunction(function, ConstructedOwner(function, receiver))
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
        // Parameter types are judged on the definition, where a generic parameter is still a generic parameter.
        let parameters = OpenDefinition(method).GetParameters()
        let builder = ImmutableArray.CreateBuilder[int32](parameters.Length + 1)
        builder.Add(
            if method.IsStatic || !IsInteresting(method.DeclaringType) {
                NoAnnotation
            } else {
                Read(method.GetCustomAttributesData())
            }
        )
        var any = builder[0] != NoAnnotation
        for parameter in parameters {
            let value = if IsInteresting(parameter.ParameterType) {
                Read(parameter.GetCustomAttributesData())
            } else {
                NoAnnotation
            }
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
            if (methodDefinition.Attributes & MethodAttributes.Static) == 0 &&
                IsInteresting(definition.ContainingType) {
                values[0] = Read(reader, metadata.Handle)
            }
            for handle in methodDefinition.GetParameters() {
                let parameter = reader.GetParameter(handle)
                if parameter.SequenceNumber > 0 &&
                    parameter.SequenceNumber <= count &&
                    IsInteresting(definition.Parameters[parameter.SequenceNumber - 1].Type) {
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
        builder.Add(
            if definition.IsInstanceMethod && IsInteresting(definition.ContainingType) {
                Read(
                    definition
                        .Attributes
                        .Where((a BoundAttribute) -> a.Target != AttributeTargetKind.Return)
                        .ToImmutableArray()
                )
            } else {
                NoAnnotation
            }
        )
        var any = builder[0] != NoAnnotation
        for parameter in definition.Parameters {
            let value = if IsInteresting(parameter.Type) { Read(parameter.Attributes) } else { NoAnnotation }
            any = any || value != NoAnnotation
            builder.Add(value)
        }
        return if any { builder.MoveToImmutable() } else { ImmutableArray[int32].Empty }
    }
}
