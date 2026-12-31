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
/// @param Id `IL2067`, `IL2070`, `IL2072` or `IL2075`.
/// @param Message The ILLink message text.
/// @param Context The function whose body contains the operand.
internal data struct DynamicallyAccessedMembersSite(
    Location TextLocation,
    Id string,
    Message string,
    Context FunctionSymbol
) { }

/// Finds the ADR-0241 dataflow warnings of a bound body. The source is a direct operand of a call to a
/// `DynamicallyAccessedMembers`-annotated parameter or `this`: a bare parameter of the enclosing function
/// (IL2067, IL2070) or the return value of a call (IL2072, IL2075). The warning is reported when the source's
/// own annotation does not declare every required member type. Every other operand reports nothing, so the
/// result is a subset of what ILLink reports at publish.
internal sealed class DynamicallyAccessedMembersDataflow : BoundTreeWalker {
    private let contexts Stack[FunctionSymbol] = Stack[FunctionSymbol]()
    private let sites List[DynamicallyAccessedMembersSite] = List[DynamicallyAccessedMembersSite]()
    private let cache ConcurrentDictionary[object, ImmutableArray[int32]]
    private let returnCache ConcurrentDictionary[object, int32]
    // Issue #7200: the initializer of each read-only local that the walk found.
    private let initializers Dictionary[VariableSymbol, BoundExpression] = Dictionary[VariableSymbol, BoundExpression](
        ReferenceEqualityComparer.Instance
    )

    private init(
        context FunctionSymbol?,
        cache ConcurrentDictionary[object, ImmutableArray[int32]],
        returnCache ConcurrentDictionary[object, int32]
    ) {
        this.cache = cache
        this.returnCache = returnCache
        if context != nil {
            contexts.Push(context)
        }
    }

    shared {
        /// Annotation value meaning "no annotation".
        private let NoAnnotation int32 = 0
        /// Return annotation value meaning "this call's return is not a classified source".
        private let NotASource int32 = int32.MinValue
        private let AttributeFullName string = "System.Diagnostics.CodeAnalysis.DynamicallyAccessedMembersAttribute"

        /// Collects the candidate sites of one body in source (tree) order.
        /// @param body The bound body.
        /// @param context The function that owns the body, or `null` for top-level statements.
        /// @param cache The per-compilation parameter annotation cache.
        /// @param returnCache The per-compilation return annotation cache.
        /// @returns The candidate sites.
        internal func Collect(
            body BoundNode,
            context FunctionSymbol?,
            cache ConcurrentDictionary[object, ImmutableArray[int32]],
            returnCache ConcurrentDictionary[object, int32]
        ) List[DynamicallyAccessedMembersSite] {
            let walker = DynamicallyAccessedMembersDataflow(context, cache, returnCache)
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
            var missing = required & ~available
            // ILLink names `PublicConstructors` (two bits) when the source does not declare all of it, also when the
            // source declares `PublicParameterlessConstructor` (issue #7200).
            let publicConstructors = cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors)
            if (required & publicConstructors) == publicConstructors &&
                (available & publicConstructors) != publicConstructors {
                missing |= publicConstructors
            }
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
                let flags = BindingFlags.Public |
                    BindingFlags.NonPublic |
                    BindingFlags.Static |
                    BindingFlags.Instance |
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
            // ILLink names an array by its element's bare metadata name (`List`1[]`), which is reflection's Name.
            if type.IsArray {
                return type.Name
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
            if current is SliceTypeSymbol ||
                current is MetadataArrayTypeSymbol ||
                current is RectangularArrayTypeSymbol ||
                current is ArrayTypeSymbol {
                return MetadataName(current)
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

        // An array element's bare metadata name, as ILLink prints arrays: no namespace, no declaring type, no
        // generic arguments, but the arity suffix (`List`1[]`, `Box`1[][]`).
        private func MetadataName(type TypeSymbol?) string {
            let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
            switch current {
                case slice is SliceTypeSymbol {
                    return "${MetadataName(slice.ElementType)}[]"
                }
                case array is MetadataArrayTypeSymbol {
                    return "${MetadataName(array.ElementType)}[]"
                }
                case fixedArray is ArrayTypeSymbol {
                    return "${MetadataName(fixedArray.ElementType)}[]"
                }
                case rectangular is RectangularArrayTypeSymbol {
                    return "${MetadataName(rectangular.ElementType)}[${string.Empty.PadLeft(rectangular.Rank - 1, ',')}]"
                }
                case parameter is TypeParameterSymbol {
                    return parameter.Name
                }
                default { }
            }
            let parameters = if current != nil {
                OwnTypeParameters(current)
            } else {
                ImmutableArray[TypeParameterSymbol].Empty
            }
            if current is StructSymbol || current is InterfaceSymbol {
                let name = ShortName(current?.Name ?? string.Empty)
                return if parameters.IsDefaultOrEmpty { name } else { "${name}`${parameters.Length}" }
            }
            if current != nil && MetadataTypeSymbolQueries.TryGetFullName(current, out var fullName) {
                let bracket = fullName.IndexOf('[')
                let name = if bracket < 0 { fullName } else { fullName.Substring(0, bracket) }
                return name.Substring(Math.Max(name.LastIndexOf('.'), name.LastIndexOf('+')) + 1)
            }
            return ShortName(current?.Name ?? string.Empty)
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

        // Looks through what the compiler inserted around an operand: an implicit conversion shares the operand's
        // syntax (an explicit cast has its own), and an ADR-0186 platform check carries a `PlatformCheckMessage`.
        internal func Operand(expression BoundExpression) BoundExpression {
            var current = expression
            while true {
                if current is BoundConversionExpression conversion &&
                    object.ReferenceEquals(conversion.Syntax, conversion.Expression.Syntax) {
                    current = conversion.Expression
                } else if current is BoundUnaryExpression unary && unary.PlatformCheckMessage != nil {
                    current = unary.Operand
                } else {
                    return current
                }
            }
        }

        private func BareParameter(expression BoundExpression) ParameterSymbol? {
            return if Operand(expression) is BoundVariableExpression{Variable: ParameterSymbol parameter} {
                parameter
            } else {
                nil
            }
        }

        private func SourceCall(expression BoundExpression) BoundCallOperationExpression? {
            return if Operand(expression) is BoundCallOperationExpression call && !call.IsElidedConditionalCall {
                call
            } else {
                nil
            }
        }

        /// Returns whether an operand is a parameter. ILLink does not know the value of a parameter.
        internal func IsParameter(expression BoundExpression) bool -> BareParameter(expression) != nil

        /// Gets the method that a call operand calls, or `null`.
        internal func CalledMethod(expression BoundExpression) MethodBase? {
            if SourceCall(expression) is not{} call {
                return nil
            }
            Resolve(call, out _, out var method, out _)
            return method
        }

        private func Resolve(
            call BoundCallOperationExpression,
            out receiver BoundExpression?,
            out method MethodBase?,
            out function FunctionSymbol?
        ) {
            receiver = nil
            method = nil
            function = nil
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
                    method = user.Method.ImportedMember
                }
                default {
                    function = call.CalledFunction as FunctionSymbol
                    method = function?.ImportedMember
                }
            }
        }

        // ponytail: every ILLink intrinsic (Type.GetType, Object.GetType, MakeGenericType, ...) is declared under
        // System, so System methods are never sources; this also drops their non-intrinsic returns (under-report).
        private func IsFrameworkNamespace(ns string?) bool -> ns == "System" ||
            (ns?.StartsWith("System.", StringComparison.Ordinal) ?? false)
    }

    protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
        Remember(node)
        base.VisitVariableDeclaration(node)
    }

    private func Remember(declaration BoundVariableDeclaration) {
        if declaration.Variable is LocalVariableSymbol{IsReadOnly: true} local &&
            local.Type is not ByRefTypeSymbol &&
            declaration.Initializer is {} initializer {
            initializers[local] = initializer
        }
    }

    // Issue #7200: finds the expression whose value an operand holds. A read-only local holds the value of its
    // initializer. A reordered named argument is such a local, which the scaffold block of the call declares.
    private func ValueSources(arguments ImmutableArray[BoundExpression]) ImmutableArray[BoundExpression] {
        for argument in arguments {
            if Operand(argument) is BoundBlockExpression block && block.IsNamedArgumentScaffolding {
                for statement in block.Statements {
                    if statement is BoundVariableDeclaration declaration {
                        Remember(declaration)
                    }
                }
            }
        }
        let sources = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        for argument in arguments {
            sources.Add(ValueSource(argument))
        }
        return sources.MoveToImmutable()
    }

    private func ValueSource(expression BoundExpression) BoundExpression {
        var current = Operand(expression)
        // The limit stops the walk on a chain of locals that is too long; the operand then stays unknown.
        for var depth = 0; depth < 16; depth++ {
            if current is BoundBlockExpression block && block.IsNamedArgumentScaffolding {
                current = Operand(block.Expression)
            } else if current is BoundVariableExpression{Variable: LocalVariableSymbol local} &&
                initializers.TryGetValue(local, out var initializer) {
                current = Operand(initializer)
            } else {
                return current
            }
        }
        return current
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
        Resolve(call, out var receiver, out var method, out var function)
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
                if required == NoAnnotation {
                    continue
                }
                let targetParameter = if method != nil {
                    method.GetParameters()[i].Name ?? string.Empty
                } else if function != nil {
                    function.Parameters[i].Name
                } else {
                    string.Empty
                }
                let prefix = "'${targetParameter}' argument does not satisfy {0} in call to '${targetName}'. "
                Report(arguments[i], context, required, "IL2067", "IL2072", prefix)
            }
        }
        // Issue #7200: ILLink derives the `this` requirement of a `BindingFlags` intrinsic from its arguments.
        var thisRequired = annotations[0]
        if method != nil &&
            TrimBindingFlagsIntrinsic.TryGetThisRequirement(method, ValueSources(arguments), out var intrinsic) {
            thisRequired = intrinsic
        }
        if thisRequired != NoAnnotation && receiver != nil {
            let prefix = "'this' argument does not satisfy {0} in call to '${targetName}'. "
            Report(receiver, context, thisRequired, "IL2070", "IL2075", prefix)
        }
    }

    private func Report(
        operand BoundExpression,
        context FunctionSymbol,
        required int32,
        parameterId string,
        returnId string,
        prefix string
    ) {
        if BareParameter(operand) is {} parameter {
            // A captured parameter of an enclosing function is not a direct operand.
            if context.Parameters.Contains(parameter) {
                let source = "The parameter '${parameter.Name}' of method '${FormatFunction(context)}'"
                Report(operand, Read(parameter.Attributes), context, required, parameterId, prefix, source)
            }
        } else if SourceCall(operand) is {} sourceCall {
            Resolve(sourceCall, out var sourceReceiver, out var method, out var function)
            let available = if method != nil {
                ReadReturnAnnotation(method)
            } else if function != nil {
                ReadReturnAnnotation(function)
            } else {
                NotASource
            }
            if available != NotASource {
                let name = if method != nil {
                    FormatMethod(method)
                } else if function != nil {
                    FormatFunction(function, ConstructedOwner(function, sourceReceiver))
                } else {
                    string.Empty
                }
                let source = "The return value of method '${name}'"
                Report(operand, available, context, required, returnId, prefix, source)
            }
        }
    }

    private func Report(
        operand BoundExpression,
        available int32,
        context FunctionSymbol,
        required int32,
        id string,
        prefix string,
        source string
    ) {
        if operand.Syntax is not{} syntax || available == -1 || (required & ~available) == 0 {
            return
        }
        let message = string.Format(CultureInfo.InvariantCulture, prefix, FormatMissing(required, available)) +
            source +
            " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        sites.Add(DynamicallyAccessedMembersSite(syntax.Location, id, message, context))
    }

    // ponytail: a generic source method or a method of a generic type is not classified (its return may be a
    // type parameter); this under-reports, which ADR-0241 permits.
    private func ReadReturnAnnotation(method MethodBase) int32 {
        if returnCache.TryGetValue(method, out var cached) {
            return cached
        }
        let result = if method is not MethodInfo info ||
            method.IsGenericMethod ||
            method.DeclaringType is not{} owner ||
            owner.IsGenericType ||
            IsFrameworkNamespace(owner.Namespace) {
            NotASource
        } else if IsInteresting(info.ReturnType) {
            Read(info.ReturnParameter.GetCustomAttributesData())
        } else {
            NoAnnotation
        }
        returnCache[method] = result
        return result
    }

    // The same exclusion the metadata paths apply to a method of a generic type.
    private func HasGenericOwner(function FunctionSymbol) bool {
        var owner = function.ContainingType
        while owner != nil {
            if owner is StructSymbol{TypeParameters: {IsDefaultOrEmpty: false}} ||
                owner is InterfaceSymbol{TypeParameters: {IsDefaultOrEmpty: false}} {
                return true
            }
            owner = owner.ContainingType
        }
        return false
    }

    private func ReadReturnAnnotation(function FunctionSymbol) int32 {
        let definition = function.OriginalDefinition ?? function
        if definition.MetadataMember is {} metadata {
            if returnCache.TryGetValue(metadata, out var cached) {
                return cached
            }
            let reader = metadata.Owner.Module.Reader
            let methodDefinition = reader.GetMethodDefinition(metadata.Handle)
            let owner = reader.GetTypeDefinition(methodDefinition.GetDeclaringType())
            var result = NotASource
            if methodDefinition.GetGenericParameters().Count == 0 &&
                owner.GetGenericParameters().Count == 0 &&
                !IsFrameworkNamespace(reader.GetString(owner.Namespace)) {
                result = NoAnnotation
                for handle in methodDefinition.GetParameters() {
                    if reader.GetParameter(handle).SequenceNumber == 0 && IsInteresting(definition.Type) {
                        result = Read(reader, handle)
                    }
                }
            }
            returnCache[metadata] = result
            return result
        }
        if definition.IsGeneric || definition.Type is TypeParameterSymbol || HasGenericOwner(definition) {
            return NotASource
        }
        var result = NoAnnotation
        for attribute in definition.Attributes {
            if attribute.Target == AttributeTargetKind.Return && IsInteresting(definition.Type) {
                let value = Read(ImmutableArray.Create(attribute))
                if value != NoAnnotation {
                    result = value
                }
            }
        }
        return result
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
