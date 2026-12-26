package GSharp.Core.CodeAnalysis.Lowering

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Validates and replaces mapped static calls before execution lowering. See ADR-0235.
internal class InvocationInterceptorLowerer : NestedFunctionBodyRewriter {
    private let targets Dictionary[string, FunctionSymbol] = Dictionary[string, FunctionSymbol](StringComparer.Ordinal)
    private let attributes Dictionary[string, BoundAttribute] = Dictionary[string, BoundAttribute](
        StringComparer.Ordinal
    )
    private let used Dictionary[string, BoundExpression] = Dictionary[string, BoundExpression](StringComparer.Ordinal)
    private let ambiguous HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let diagnostics ImmutableArray[Diagnostic].Builder = ImmutableArray.CreateBuilder[Diagnostic]()

    // ADR-0225: a prefix bind sees only the text before the cut, so a call that the prefix pruned
    // cannot make a missing target final.
    private var prefixBind bool = false

    private func Error(attribute BoundAttribute, message string, futureDependentInPrefix bool = false) {
        let diagnostic = Diagnostic(attribute.Syntax.Location, "GS0650", DiagnosticSeverity.Error, message)
        diagnostics.Add(
            if futureDependentInPrefix && prefixBind {
                diagnostic.WithPrefixFinality(DiagnosticFinality.FutureDependent, "rest-of-program")
            } else {
                diagnostic
            }
        )
    }

    override func RewriteExpression(node BoundExpression) BoundExpression {
        let rewritten = base.RewriteExpression(node)
        if rewritten is not BoundCallOperationExpression call ||
            InvocationInterception.Key(call.Syntax) is not{} key ||
            !targets.TryGetValue(key, out var target) {
            return rewritten
        }
        if used.TryGetValue(key, out var previous) && !object.ReferenceEquals(previous, node) {
            if ambiguous.Add(key) {
                Error(
                    attributes[key],
                    "The interceptor location matches more than one call. Use distinct source file names."
                )
            }
            return rewritten
        }
        used[key] = node
        var parameters ImmutableArray[ParameterSymbol] = ImmutableArray[ParameterSymbol].Empty
        var arguments = call.Arguments
        var returnType TypeSymbol = call.Type
        var supported = true
        if call is BoundImportedCallExpression imported {
            supported = !imported.Function.Method.IsGenericMethod &&
                imported.Function.Method.IsStatic &&
                !imported.Function.Method.ReturnType.IsByRef &&
                !HasClrFlowContract(imported.Function.Method) &&
                (
                    imported.ArgumentRefKinds.IsDefaultOrEmpty ||
                        imported.ArgumentRefKinds.All((kind RefKind) -> kind == RefKind.None)
                )
            parameters = imported
                .Function
                .Method
                .GetParameters()
                .Select(
                    (parameter System.Reflection.ParameterInfo, index int32) -> RefCapabilities.CreateParameterSymbol(
                        parameter,
                        imported.Function.GetParameterType(index),
                        "arg"
                    )
                )
                .ToImmutableArray()
            returnType = imported.Function.Type
        } else if call is BoundCallExpression local {
            supported = local.Function.IsStatic &&
                !local.Function.IsAsyncOrSuspending &&
                local.Function.ReturnRefKind == RefKind.None &&
                !HasFlowContract(local.Function.Attributes) &&
                local.Function.TypeParameters.IsDefaultOrEmpty &&
                local.Function.Parameters.All((parameter ParameterSymbol) -> parameter.RefKind == RefKind.None)
            parameters = local.Function.Parameters
            returnType = local.Function.Type
        } else {
            supported = false
        }
        let ownerSupported = target.StaticOwnerType == nil ||
            target.StaticOwnerType is StructSymbol owner &&
            owner.TypeParameters.IsDefaultOrEmpty &&
            owner.ContainingType == nil &&
            (owner.Accessibility == Accessibility.Public || owner.Accessibility == Accessibility.Internal)
        if !supported ||
            call.IsElidedConditionalCall ||
            !ownerSupported ||
            (target.Accessibility != Accessibility.Public && target.Accessibility != Accessibility.Internal) ||
            !target.IsStatic ||
            HasFlowContract(target.Attributes) ||
            target.IsAsyncOrSuspending ||
            KnownAttributes.FindUnmanagedCallersOnly(target.Attributes) != nil ||
            !target.TypeParameters.IsDefaultOrEmpty ||
            target.ReturnRefKind != RefKind.None ||
            target.Parameters.Length != parameters.Length ||
            parameters.Any((parameter ParameterSymbol) -> HasFlowContract(parameter.Attributes)) ||
            target.Parameters.Any((parameter ParameterSymbol) -> HasFlowContract(parameter.Attributes)) ||
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(target.Type, returnType) ||
            !PreservesNullability(target.Type, returnType) ||
            target
                .Parameters
                .Where(
                    (parameter ParameterSymbol, index int32) -> parameter.RefKind != RefKind.None ||
                        !parameter.HasSameRefContract(parameters[index]) ||
                        !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                            parameter.Type,
                            parameters[index].Type
                        ) ||
                        !PreservesNullability(parameters[index].Type, parameter.Type)
                )
                .Any() {
            Error(
                attributes[key],
                "The interceptor must be a non-generic static method with the compatible target signature, nullability and escape contracts, value parameters, and no unsupported flow contracts."
            )
            return rewritten
        }
        return BoundCallExpression(call.Syntax, target, arguments, returnType)
    }

    shared {
        private func IsFlowContract(name string?) bool -> switch name {
            case "System.Diagnostics.CodeAnalysis.AllowNullAttribute" or
                "System.Diagnostics.CodeAnalysis.DisallowNullAttribute" or
                "System.Diagnostics.CodeAnalysis.MaybeNullAttribute" or
                "System.Diagnostics.CodeAnalysis.NotNullAttribute" or
                "System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute" or
                "System.Diagnostics.CodeAnalysis.NotNullWhenAttribute" or
                "System.Diagnostics.CodeAnalysis.NotNullIfNotNullAttribute" or
                "System.Diagnostics.CodeAnalysis.MemberNotNullAttribute" or
                "System.Diagnostics.CodeAnalysis.MemberNotNullWhenAttribute" or
                "System.Diagnostics.CodeAnalysis.DoesNotReturnAttribute" or
                "System.Diagnostics.CodeAnalysis.DoesNotReturnIfAttribute": true
            default: false
        }

        private func HasFlowContract(attributes ImmutableArray[BoundAttribute]) bool -> !attributes.IsDefaultOrEmpty &&
            attributes.Any(
                (attribute BoundAttribute) -> IsFlowContract(
                    if attribute.AttributeType is StructSymbol sourceType {
                        sourceType.PackageName + "." + sourceType.Name
                    } else {
                        MetadataTypeSymbolQueries.GetFullNameOrName(attribute.AttributeType)
                    }
                )
            )

        private func HasClrFlowContract(method System.Reflection.MethodInfo) bool ->
        method
            .GetCustomAttributesData()
            .Any(
                (attribute System.Reflection.CustomAttributeData) -> IsFlowContract(attribute.AttributeType.FullName)
            ) ||
            method
                .ReturnParameter
                .GetCustomAttributesData()
                .Any(
                    (attribute System.Reflection.CustomAttributeData) -> IsFlowContract(
                        attribute.AttributeType.FullName
                    )
                ) ||
            method
                .GetParameters()
                .Any(
                    (parameter System.Reflection.ParameterInfo) -> parameter
                        .GetCustomAttributesData()
                        .Any(
                            (attribute System.Reflection.CustomAttributeData) -> IsFlowContract(
                                attribute.AttributeType.FullName
                            )
                        )
                )

        private func PreservesNullability(source TypeSymbol, target TypeSymbol) bool {
            let conversion = Conversion.Classify(source, target)
            return conversion.IsImplicit && !conversion.RequiresPlatformNilCheck
        }

        private func IsInterceptorAttribute(attribute BoundAttribute) bool {
            let type = attribute.AttributeType
            let fullName = if type is StructSymbol sourceType {
                sourceType.PackageName + "." + sourceType.Name
            } else {
                MetadataTypeSymbolQueries.GetFullNameOrName(type)
            }
            return fullName == InvocationInterception.AttributeName
        }

        internal func CandidateFunctions(functions IEnumerable[FunctionSymbol]) ImmutableArray[FunctionSymbol] ->
        functions
            .Where(
                (function FunctionSymbol) -> !function.Attributes.IsDefaultOrEmpty &&
                    function.Attributes.Any(IsInterceptorAttribute)
            )
            .Distinct()
            .ToImmutableArray()

        /// #6675: maps each interceptor location to its one interceptor, read once per binding pass.
        /// A location that more than one attribute names maps to no interceptor.
        internal func TargetIndex(functions IEnumerable[FunctionSymbol]) Dictionary[string, InterceptorMapping] {
            CompilerEventSource.Log.Count("interceptor.target-index-builds")
            let index = Dictionary[string, InterceptorMapping](StringComparer.Ordinal)
            for function in CandidateFunctions(functions) {
                for attribute in function.Attributes {
                    CompilerEventSource.Log.Count("interceptor.attributes-indexed")
                    let args = attribute.PositionalArguments
                    if IsInterceptorAttribute(attribute) &&
                        args.Length == 2 &&
                        args[0].Value is int32 version &&
                        version == 1 &&
                        args[1].Value is string key {
                        index[key] = if index.ContainsKey(key) {
                            InterceptorMapping(nil, nil)
                        } else {
                            InterceptorMapping(function, attribute)
                        }
                    }
                }
            }
            return index
        }

        internal func SelectedTarget(
            call BoundCallOperationExpression,
            index IReadOnlyDictionary[string, InterceptorMapping]?
        ) FunctionSymbol? {
            if index == nil ||
                InvocationInterception.Key(call.Syntax) is not{} key ||
                !index.TryGetValue(key, out var mapping) ||
                mapping.Function is not{} target ||
                mapping.Attribute is not{} selectedAttribute {
                return nil
            }
            CompilerEventSource.Log.Count("interceptor.targets-validated")
            let rewriter = InvocationInterceptorLowerer()
            rewriter.targets.Add(key, target)
            rewriter.attributes.Add(key, selectedAttribute)
            let rewritten = rewriter.RewriteExpression(call)
            if rewritten is BoundCallExpression replacement &&
                !object.ReferenceEquals(rewritten, call) &&
                object.ReferenceEquals(replacement.Function, target) {
                return target
            }
            return nil
        }

        /// #6631: replaces the mapped calls in the initializer trees the type symbols hold, on the
        /// emit path only, the way (cref:ConstantConversionFolder) rewrites the same trees. The
        /// shared (cref:Lower) pass has already validated and reported these call sites, so this
        /// one is silent.
        /// @param program The program being emitted.
        /// @param globalFunctions The global scope's functions.
        func LowerSymbolInitializers(program BoundProgram, globalFunctions ImmutableArray[FunctionSymbol]) {
            let rewriter = Collect(program, globalFunctions, report: false)
            if rewriter.targets.Count == 0 {
                return
            }
            BoundProgramOrder.RewriteSymbolInitializers(program, rewriter.RewriteExpression, rewriter.RewriteStatement)
        }

        /// Builds the rewriter's location-to-interceptor map. The map is read in
        /// (cref:SymbolSourceOrderComparer) order so a duplicate location reports against the same
        /// attribute in every build.
        /// @param program The program.
        /// @param globalFunctions The global scope's functions.
        /// @param report Whether a malformed or unusable interceptor attribute reports GS0650. Only
        /// the shared validation pass reports; the emit-local initializer pass repeats this map.
        /// @returns The prepared rewriter.
        private func Collect(
            program BoundProgram,
            globalFunctions ImmutableArray[FunctionSymbol],
            report bool
        ) InvocationInterceptorLowerer {
            let rewriter = InvocationInterceptorLowerer()
            rewriter.prefixBind = prefixBind
            let declared = HashSet[FunctionSymbol](globalFunctions)
            // #6696: diagnostics queries run this too, so collection must not force the ordered function view.
            declared.UnionWith(program.Functions.Keys)
            for type in program.Structs {
                declared.UnionWith(type.Methods)
                declared.UnionWith(type.StaticMethods)
            }
            for type in program.Interfaces {
                declared.UnionWith(type.Methods)
                declared.UnionWith(type.StaticMethods)
                declared.UnionWith(type.PrivateMethods)
                declared.UnionWith(type.StaticPrivateMethods)
            }
            for function in CandidateFunctions(declared).OrderBy(
                (function FunctionSymbol) -> function,
                SymbolSourceOrderComparer.Instance
            ) {
                for attribute in function.Attributes {
                    if !IsInterceptorAttribute(attribute) {
                        continue
                    }
                    let args = attribute.PositionalArguments
                    if args.Length != 2 ||
                        args[0].Value is not int32 version ||
                        version != 1 ||
                        args[1].Value is not string key ||
                        !key.StartsWith("gsharp-v1:", StringComparison.Ordinal) {
                        if report {
                            rewriter.Error(
                                attribute,
                                "Unsupported interceptor location. Generate this source with gsgen for the current G# inputs."
                            )
                        }
                        continue
                    }
                    if !program.Functions.ContainsKey(function) {
                        if report {
                            rewriter.Error(attribute, "An interceptor must have a supported method body.")
                        }
                        continue
                    }
                    if !rewriter.targets.TryAdd(key, function) {
                        if report {
                            rewriter.Error(attribute, "More than one interceptor targets the same source location.")
                        }
                    } else {
                        rewriter.attributes.Add(key, attribute)
                    }
                }
            }
            return rewriter
        }

        func Lower(
            program BoundProgram,
            globalFunctions ImmutableArray[FunctionSymbol],
            prefixBind bool = false
        ) BoundProgram {
            let rewriter = Collect(program, globalFunctions, report: true)
            rewriter.prefixBind = prefixBind
            if rewriter.targets.Count == 0 && rewriter.diagnostics.Count == 0 {
                return program
            }
            let functions = program.Functions.ToBuilder()
            for pair in BoundProgramOrder.Functions(program) {
                functions[pair.Key] = cast[BoundBlockStatement](rewriter.RewriteStatement(pair.Value))
            }
            let statement = cast[BoundBlockStatement](rewriter.RewriteStatement(program.Statement))
            // #6631: field initializers, static field initializers, static initializer blocks and
            // base-constructor arguments all live in the initialization plans, so rewriting them
            // here covers every initializer kind and keeps the stale-location check below honest.
            var initializers = program.Initializers
            for pair in BoundProgramOrder.Initializers(program) {
                let rewritten = pair.Value.Rewrite(rewriter.RewriteExpression, rewriter.RewriteStatement)
                if !object.ReferenceEquals(rewritten, pair.Value) {
                    initializers = initializers.SetItem(pair.Key, rewritten)
                }
            }
            // #6631: the type symbols hold the other initializer trees, and the emitter reads them
            // directly. Visiting them here validates and records their call sites, so a located call
            // in an initializer is never reported stale; (cref:LowerSymbolInitializers) performs the
            // emit-local replacement.
            BoundProgramOrder.RewriteSymbolInitializers(
                program,
                (node BoundExpression) -> {
                    rewriter.RewriteExpression(node)
                    return node
                },
                (node BoundStatement) -> {
                    rewriter.RewriteStatement(node)
                    return node
                }
            )
            for pair in rewriter.targets.OrderBy(
                (pair KeyValuePair[string, FunctionSymbol]) -> pair.Key,
                StringComparer.Ordinal
            ) {
                if !rewriter.used.ContainsKey(pair.Key) {
                    rewriter.Error(
                        rewriter.attributes[pair.Key],
                        "The intercepted source location is stale or unsupported. Run gsgen again for the current inputs.",
                        futureDependentInPrefix: true
                    )
                }
            }
            return BoundProgram(
                program.EntryPointPackage,
                program.Packages,
                program.Diagnostics.AddRange(rewriter.diagnostics),
                functions.ToImmutable(),
                program.EntryPoint,
                statement,
                program.Structs,
                program.Interfaces,
                program.Enums,
                program.Globals,
                program.Delegates
            ){
                Initializers = initializers,
                Imports = program.Imports,
                FriendAssemblies = program.FriendAssemblies,
                AssemblyAttributes = program.AssemblyAttributes,
                ModuleAttributes = program.ModuleAttributes,
                ConsumerAssemblyName = program.ConsumerAssemblyName,
                HasExplicitConsumerAssemblyName = program.HasExplicitConsumerAssemblyName,
                NativeProtocols = program.NativeProtocols
            }
        }
    }
}
