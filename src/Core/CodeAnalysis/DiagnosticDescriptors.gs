// <copyright file="DiagnosticDescriptors.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

internal shared class DiagnosticDescriptors {
    internal const AmbiguousOverloadCandidatesMessageFormat string = " Candidates: {0}."
    internal const NonVoidFallthroughGuardMessage string = "Compiler-generated guard reached: non-void function fell through without returning a value."
    internal const ObsoleteUseDetailMessageFormat string = ": '{0}'"
    internal const EntryPointNameCaseHintMessageFormat string = " Did you mean 'Main'? Entry-point names are case-sensitive, so '{0}' is not an entry point."
    internal let ReservedParameterAttribute DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0700",
        DiagnosticSeverity.Error,
        "Attribute '{0}' is reserved for compiler-generated parameter metadata."
    )
    internal let ComImportRequiresGuid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0655",
        DiagnosticSeverity.Error,
        "A @ComImport type must also have a @Guid attribute."
    )
    internal let ConflictingParameterDirection DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0652",
        DiagnosticSeverity.Error,
        "Parameter direction '{0}' conflicts with @{1}."
    )
    internal let ComImportInstanceInitialization DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0653",
        DiagnosticSeverity.Error,
        "A @ComImport class cannot declare an instance constructor or require instance field initialization."
    )
    internal let ComImportManagedMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0654",
        DiagnosticSeverity.Error,
        "A @ComImport type member must be abstract or external."
    )
    internal let ComImportBaseClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0656",
        DiagnosticSeverity.Error,
        "A @ComImport class cannot declare an explicit base class."
    )
    internal let RefReadonlyArgumentWithoutModifier DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0657",
        DiagnosticSeverity.Warning,
        "An argument to a 'ref readonly' parameter should be passed with 'in' or 'ref'."
    )
    internal let IncompatibleCoreLibrary DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0658",
        DiagnosticSeverity.Error,
        "Library '{0}' was compiled against '{1}', which is not supplied by the compilation's references. Compile the library against the reference pack or pass the implementation assemblies."
    )
    internal let StructLayoutInvalidNamedArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0649",
        DiagnosticSeverity.Error,
        "Invalid @StructLayout {0} value '{1}'."
    )
    internal let ManagedReference DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0604",
        DiagnosticSeverity.Error,
        "Invalid persistent managed reference: {0}."
    )
    internal let RichAnonymousFieldInference DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0605",
        DiagnosticSeverity.Error,
        "Cannot infer a heap-storable type for rich anonymous field '{0}'; add an explicit type."
    )
    internal let StructuralAdaptation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0606",
        DiagnosticSeverity.Error,
        "Cannot adapt '{0}' to '{1}': {2}."
    )
    internal let NativeSliceRuntime DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0600",
        DiagnosticSeverity.Error,
        "Native slices require .NET 10 and compatible Gsharp.Runtime.Values runtime support. Reference the runtime shipped with the G# SDK."
    )
    internal let NativeSliceType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0601",
        DiagnosticSeverity.Error,
        "Invalid native buffer type or operation: {0}."
    )
    internal let NativeSliceReadOnlyElement DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0603",
        DiagnosticSeverity.Error,
        "Cannot modify an element through 'readonly slice[T]'; use a writable alias or explicitly clone the logical range."
    )
    internal let BadCharacter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0001",
        DiagnosticSeverity.Error,
        "Bad character input: '{0}'."
    )
    internal let UnterminatedComment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0002",
        DiagnosticSeverity.Error,
        "Unterminated comment."
    )
    internal let UnterminatedString DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0003",
        DiagnosticSeverity.Error,
        "Unterminated string literal."
    )
    internal let InvalidNumber DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0004",
        DiagnosticSeverity.Error,
        "The number {0} isn't valid {1}."
    )
    internal let UnexpectedToken DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0005",
        DiagnosticSeverity.Error,
        "Unexpected token <{0}>, expected <{1}>.{2}"
    )
    internal let AllPathsMustReturn DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0100",
        DiagnosticSeverity.Error,
        "Not all code paths return a value."
    )
    internal let ParameterAlreadyDeclared DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0101",
        DiagnosticSeverity.Error,
        "A parameter with the name '{0}' already exists."
    )
    internal let SymbolAlreadyDeclared DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0102",
        DiagnosticSeverity.Error,
        "'{0}' is already declared."
    )

    // GS0103 (MethodReceiverMustBeStructOrClass) retired by ADR-0182: it
    // rejected a same-package non-aggregate receiver under the
    // ownership-dependent binding rule ADR-0182 removes; a receiver of any
    // kind (owned or not) is now a valid extension receiver.
    // internal static readonly DiagnosticDescriptor MethodReceiverMustBeStructOrClass = new("GS0103", DiagnosticSeverity.Error, "Method receiver type '{0}' must be a struct or class declared in the same package.");
    internal let EmptyDataStruct DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0104",
        DiagnosticSeverity.Error,
        "'data {0} {1}' requires at least one field; use '{2}' instead."
    )

    internal let InlineStructRequiresExactlyOneField DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0105",
        DiagnosticSeverity.Error,
        "'inline struct {0}' requires exactly one field, but has {1}."
    )
    internal let InlineCannotBeCombinedWithData DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0106",
        DiagnosticSeverity.Error,
        "'inline' cannot be combined with 'data' or 'record'."
    )
    internal let InlineCannotBeCombinedWithOpen DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0107",
        DiagnosticSeverity.Error,
        "'inline struct' cannot be combined with 'open'."
    )
    internal let InlineStructSynthesizedMemberConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0108",
        DiagnosticSeverity.Error,
        "Inline struct '{0}' synthesizes member '{1}'; it cannot be declared explicitly."
    )
    internal let RecordCannotBeCombinedWithDataKeyword DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0109",
        DiagnosticSeverity.Error,
        "'record' is an alias for 'data struct' and cannot be combined with 'data'."
    )
    internal let EmptyEnumDeclaration DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0110",
        DiagnosticSeverity.Error,
        "Enum '{0}' must declare at least one member."
    )
    internal let DuplicateEnumMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0111",
        DiagnosticSeverity.Error,
        "Enum '{0}' already declares a member named '{1}'."
    )
    internal let UndefinedEnumMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0112",
        DiagnosticSeverity.Error,
        "Enum '{0}' does not define a member named '{1}'."
    )
    internal let UndefinedType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0113",
        DiagnosticSeverity.Error,
        "Type '{0}' doesn't exist."
    )
    internal let InvalidArrayLength DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0114",
        DiagnosticSeverity.Error,
        "Array length '{0}' must be a non-negative integer literal."
    )
    internal let ArrayLiteralLengthMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0115",
        DiagnosticSeverity.Error,
        "Array literal expects {0} initialisers but got {1}."
    )
    internal let TypeNotIndexable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0116",
        DiagnosticSeverity.Error,
        "Type '{0}' is not indexable."
    )
    internal let IntrinsicArgumentType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0117",
        DiagnosticSeverity.Error,
        "Built-in '{0}' cannot be applied to a value of type '{1}'."
    )
    internal let TryWithoutCatchOrFinally DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0118",
        DiagnosticSeverity.Error,
        "A 'try' statement requires at least one catch or finally clause."
    )
    internal let TypeNotDisposable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0119",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot be used in a 'using' statement because it does not provide a public Dispose() method."
    )
    internal let InvalidBreakOrContinue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0120",
        DiagnosticSeverity.Error,
        "The keyword '{0}' can only be used inside of loops."
    )
    internal let InvalidReturn DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0121",
        DiagnosticSeverity.Error,
        "The 'return' keyword can only be used inside of functions."
    )
    internal let InvalidReturnExpression DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0122",
        DiagnosticSeverity.Error,
        "Since the function '{0}' does not return a value the 'return' keyword cannot be followed by an expression."
    )
    internal let MissingReturnExpression DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0123",
        DiagnosticSeverity.Error,
        "An expression of type '{0}' is expected."
    )
    internal let ExpressionMustHaveValue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0124",
        DiagnosticSeverity.Error,
        "Expression must have a value."
    )
    internal let UndefinedVariable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0125",
        DiagnosticSeverity.Error,
        "Variable '{0}' doesn't exist."
    )
    internal let NotAVariable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0126",
        DiagnosticSeverity.Error,
        "'{0}' is not a variable."
    )
    internal let CannotAssign DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0127",
        DiagnosticSeverity.Error,
        "Variable '{0}' is read-only and cannot be assigned to."
    )
    internal let UndefinedUnaryOperator DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0128",
        DiagnosticSeverity.Error,
        "Unary operator '{0}' is not defined for type '{1}'."
    )
    internal let UndefinedBinaryOperator DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0129",
        DiagnosticSeverity.Error,
        "Binary operator '{0}' is not defined for types '{1}' and '{2}'."
    )
    internal let UndefinedFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0130",
        DiagnosticSeverity.Error,
        "Function '{0}' doesn't exist."
    )
    internal let NotAFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0131",
        DiagnosticSeverity.Error,
        "'{0}' is not a function."
    )
    internal let AwaitOutsideAsyncFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0132",
        DiagnosticSeverity.Error,
        "'await' needs an enclosing function to make suspending, and there is none here."
    )
    internal let TypeIsNotAwaitable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0133",
        DiagnosticSeverity.Error,
        "Expression of type '{0}' cannot be awaited; expected a 'Task' or 'Task[T]'."
    )
    internal let TypeIsNotAsyncEnumerable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0134",
        DiagnosticSeverity.Error,
        "Expression of type '{0}' cannot be iterated with 'await for'; expected an 'IAsyncEnumerable[T]'."
    )
    internal let AsyncModifierInTypeClauseRequiresSequenceOrFunc DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0135",
        DiagnosticSeverity.Error,
        "The 'async' modifier in a type clause is only valid before 'sequence[T]', '(T) -> R', or 'func(...)'; found '<{0}>'."
    )
    internal let YieldOutsideIteratorFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0136",
        DiagnosticSeverity.Error,
        "'yield' statement is not allowed outside an iterator function (a function returning IEnumerable[T] or sequence[T])."
    )
    internal let GoOperandIsNotACall DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0137",
        DiagnosticSeverity.Error,
        "'go' must be followed by a function or method call."
    )
    internal let DeferOperandIsNotACall DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0138",
        DiagnosticSeverity.Error,
        "'defer' must be followed by a function or method call."
    )
    internal let ReceiveOperandIsNotChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0139",
        DiagnosticSeverity.Error,
        "The receive operator '<-' requires a channel operand; got '{0}'."
    )
    internal let SendTargetIsNotChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0140",
        DiagnosticSeverity.Error,
        "The send operator '<-' requires a channel on the left; got '{0}'."
    )
    internal let CloseOperandIsNotChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0141",
        DiagnosticSeverity.Error,
        "'close' requires a channel operand; got '{0}'."
    )
    internal let SelectWithNoCases DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0142",
        DiagnosticSeverity.Error,
        "'select' with no cases is unreachable."
    )
    internal let SelectDuplicateDefault DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0143",
        DiagnosticSeverity.Error,
        "'select' may have at most one 'default' arm."
    )
    internal let WrongArgumentCount DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0144",
        DiagnosticSeverity.Error,
        "Function '{0}' requires {1} arguments but was given {2}."
    )
    internal let VariadicParameterMustBeLast DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0145",
        DiagnosticSeverity.Error,
        "Variadic parameter '{0}' must be the last parameter."
    )
    internal let VariadicParameterNotSupportedHere DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0146",
        DiagnosticSeverity.Error,
        "Variadic parameter '{0}' is only supported on top-level function declarations."
    )
    internal let TooFewArgumentsForVariadic DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0147",
        DiagnosticSeverity.Error,
        "Function '{0}' requires at least {1} arguments but was given {2}."
    )
    internal let WrongTypeArgumentCount DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0148",
        DiagnosticSeverity.Error,
        "Generic function '{0}' requires {1} type arguments but was given {2}."
    )
    internal let TypeNotGeneric DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0149",
        DiagnosticSeverity.Error,
        "Type '{0}' is not generic."
    )
    internal let TypeParameterVariancePositionViolation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0150",
        DiagnosticSeverity.Error,
        "Type parameter '{0}' declared '{1}' cannot appear in {2} position."
    )
    internal let TypeArgumentInferenceFailed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0151",
        DiagnosticSeverity.Error,
        "Cannot infer type argument '{0}' for generic function '{1}'; supply it explicitly via '[{2}]'."
    )
    internal let TypeArgumentDoesNotSatisfyConstraint DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0152",
        DiagnosticSeverity.Error,
        "Type argument '{0}' for type parameter '{1}' does not satisfy the '{2}' constraint."
    )
    internal let ConstraintNotInterface DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0153",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot be used as a type-parameter constraint because it is neither an interface, a class, nor a type parameter."
    )
    internal let WrongArgumentType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0154",
        DiagnosticSeverity.Error,
        "Parameter '{0}' requires a value of type '{1}' but was given a value of type '{2}'.{3}"
    )
    internal let CannotConvert DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0155",
        DiagnosticSeverity.Error,
        "Cannot convert type '{0}' to '{1}'.{2}"
    )
    internal let CannotConvertImplicitly DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0156",
        DiagnosticSeverity.Error,
        "Cannot convert type '{0}' to '{1}'. An explicit conversion exists (are you missing a cast?)"
    )
    internal let UnableToFindType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0157",
        DiagnosticSeverity.Error,
        "Cannot find type {0}. Are you missing an import?"
    )
    internal let UnableToFindMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0158",
        DiagnosticSeverity.Error,
        "{0}"
    )
    internal let UnableToFindFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0159",
        DiagnosticSeverity.Error,
        "{0}"
    )
    internal let AmbiguousOverload DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0160",
        DiagnosticSeverity.Error,
        "Call to '{0}' is ambiguous between {1} applicable overloads.{2}"
    )
    internal let CopyOrWithNotDataStruct DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0161",
        DiagnosticSeverity.Error,
        "copy/with requires a data class or data struct receiver, but got '{0}'."
    )
    internal let NamedArgumentOnlyValidForCopy DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0162",
        DiagnosticSeverity.Error,
        "Named arguments are only supported for data-struct .copy(...)."
    )
    internal let DeconstructionFieldCountMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0163",
        DiagnosticSeverity.Error,
        "Deconstruction requires {0} fields but was given {1}."
    )
    internal let DeconstructionRequiresTupleOrDataStruct DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0164",
        DiagnosticSeverity.Error,
        "Deconstruction requires a tuple, data struct, or accessible Deconstruct method, but got '{0}'."
    )
    internal let MultipleTopLevelFiles DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0165",
        DiagnosticSeverity.Error,
        "Top-level statements may appear in at most one package per compilation."
    )
    internal let TopLevelStatementsConflictWithMain DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0166",
        DiagnosticSeverity.Warning,
        "The entry point of the program is global statements; ignoring the explicit Main function entry point."
    )
    internal let MultiAssignmentMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0167",
        DiagnosticSeverity.Error,
        "Multi-assignment has {0} target(s) but {1} value(s)."
    )

    // Issue #3501 A3: `fallthrough` is now a real statement (Go semantics),
    // so GS0168 became the placement error instead of a blanket rejection.
    internal let FallthroughNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0168",
        DiagnosticSeverity.Error,
        "'fallthrough' must be the last statement of a 'switch' case body."
    )

    internal let FallthroughInFinalArm DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0533",
        DiagnosticSeverity.Error,
        "'fallthrough' cannot be used in the final arm of a 'switch' statement."
    )
    internal let FallthroughTargetHasBindings DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0534",
        DiagnosticSeverity.Error,
        "'fallthrough' cannot target a 'switch' arm whose pattern declares bindings or that has a 'when' guard — the jump would skip their assignment."
    )

    // Issue #3501 (!! reduction): a user-written `!!` whose operand is
    // already non-nullable (statically, or through smart-cast narrowing) is
    // a no-op — surfaced as a warning so authors (and the cs2gs polish
    // pass, which strips exactly these spans) can drop the noise. GS0535 is
    // taken by the #3510 retired-delegate-spelling diagnostic.
    internal let RedundantNullAssertion DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0536",
        DiagnosticSeverity.Warning,
        "Redundant '!!': the value is already non-null here."
    )

    internal let DuplicateSwitchDefault DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0169",
        DiagnosticSeverity.Error,
        "A 'switch' statement can only have one 'default' arm."
    )
    internal let SwitchCaseValueNotConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0170",
        DiagnosticSeverity.Error,
        "Switch case value must be a constant expression."
    )
    internal let SwitchCaseTypeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0171",
        DiagnosticSeverity.Error,
        "Switch case value of type '{0}' is incompatible with switch expression of type '{1}'."
    )
    internal let PropertyPatternRequiresStructOrClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0172",
        DiagnosticSeverity.Error,
        "Property pattern requires a struct or class value, not '{0}'."
    )
    internal let UndefinedFieldOnType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0173",
        DiagnosticSeverity.Error,
        "Type '{0}' does not define a readable instance field or property named '{1}'."
    )
    internal let RelationalPatternOperatorUndefined DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0174",
        DiagnosticSeverity.Error,
        "Relational pattern operator '{0}' is not defined for type '{1}'."
    )
    internal let ListPatternRequiresArrayOrSlice DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0175",
        DiagnosticSeverity.Error,
        "List pattern requires an array or slice value, not '{0}'."
    )
    internal let SwitchExpressionMissingDefault DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0176",
        DiagnosticSeverity.Error,
        "Switch expression must have a 'default' arm."
    )
    internal let SwitchExpressionNotExhaustive DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0177",
        DiagnosticSeverity.Error,
        "Switch expression on {0} is not exhaustive: missing {1}."
    )
    internal let SwitchStatementNotExhaustive DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0178",
        DiagnosticSeverity.Error,
        "Switch statement on {0} is not exhaustive: missing {1}."
    )
    internal let SwitchExpressionArmTypeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0179",
        DiagnosticSeverity.Error,
        "All switch-expression arms must produce the same type; expected '{0}' but arm produces '{1}'."
    )
    internal let AccessibilityModifierNotAllowedHere DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0180",
        DiagnosticSeverity.Error,
        "Accessibility modifier '{0}' is not allowed here. It is only valid on top-level 'func', 'type', 'var', 'let' and 'const' declarations."
    )
    internal let BaseClassNotOpen DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0181",
        DiagnosticSeverity.Error,
        "Class '{0}' is not open; declare 'open class {1}' to allow subclassing."
    )
    internal let MissingOverride DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0182",
        DiagnosticSeverity.Error,
        "Method '{0}.{1}' is overridable; add 'override' to redefine it."
    )
    internal let NoBaseMethodToOverride DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0183",
        DiagnosticSeverity.Error,
        "Method '{0}' is marked 'override' but no matching open base method was found."
    )
    internal let OverrideOfSealedMethod DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0184",
        DiagnosticSeverity.Error,
        "Method '{0}' cannot override the base method because the base method is not open."
    )
    internal let OverrideSignatureMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0185",
        DiagnosticSeverity.Error,
        "Override of method '{0}' must match the base method's parameter types and return type."
    )
    internal let InterfaceMethodHasBody DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0186",
        DiagnosticSeverity.Error,
        "Interface method '{0}' may not have a body in this version of GSharp."
    )
    internal let InterfaceMethodNotImplemented DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0187",
        DiagnosticSeverity.Error,
        "{0} '{1}' does not implement interface method '{2}.{3}'."
    )
    internal let SealedInterfaceImplementorOutsidePackage DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0188",
        DiagnosticSeverity.Error,
        "{0} '{1}' cannot implement sealed interface '{2}' from a different package ('{3}')."
    )
    internal let AsyncFunctionTypeClauseHasExplicitTaskReturn DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0189",
        DiagnosticSeverity.Error,
        "The return type of an 'async func(...)' type clause is implicitly wrapped in 'Task'; do not write '{0}' explicitly."
    )
    internal let UnterminatedCharLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0191",
        DiagnosticSeverity.Error,
        "Unterminated character literal."
    )
    internal let EmptyCharLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0192",
        DiagnosticSeverity.Error,
        "Empty character literal; a character literal must contain exactly one code unit or escape."
    )
    internal let MultiCharCharLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0193",
        DiagnosticSeverity.Error,
        "Character literal contains more than one code unit; use a string literal instead."
    )
    internal let InvalidCharEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0194",
        DiagnosticSeverity.Error,
        "Unrecognised escape sequence '\\{0}' in character literal."
    )
    internal let InvalidUnicodeEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0195",
        DiagnosticSeverity.Error,
        "Malformed Unicode escape in character literal."
    )
    internal let AnnotationExpected DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0196",
        DiagnosticSeverity.Error,
        "Annotation name expected after '@'."
    )
    internal let AnnotationTargetInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0197",
        DiagnosticSeverity.Error,
        "Annotation target '{0}' is not a recognized use-site kind. Expected one of: field, param, return, type, method, property, event, module, assembly, genericparam."
    )
    internal let AttributeTypeNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0198",
        DiagnosticSeverity.Error,
        "Attribute type '{0}' could not be found. Looked up both '{1}' and '{2}Attribute'."
    )
    internal let AmbiguousAttributeName DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0199",
        DiagnosticSeverity.Error,
        "Attribute name '{0}' is ambiguous between '{1}' and '{2}Attribute'. Qualify the name to disambiguate."
    )
    internal let NotAnAttributeType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0200",
        DiagnosticSeverity.Error,
        "Type '{0}' is not an attribute class (it does not derive from System.Attribute)."
    )
    internal let AttributeTargetInvalidForPosition DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0201",
        DiagnosticSeverity.Error,
        "Attribute target '{0}' is not valid on {1}."
    )
    internal let AttributeArgumentNotConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0202",
        DiagnosticSeverity.Error,
        "Attribute arguments must be compile-time constants (primitive, string, typeof, enum, or 1-D array thereof)."
    )
    internal let AttributeClassExplicitBase DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0203",
        DiagnosticSeverity.Error,
        "Class is tagged @Attribute and cannot also declare an explicit base class '{0}'. The @Attribute sugar implies ': System.Attribute'."
    )
    internal let ObsoleteUse DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0204",
        DiagnosticSeverity.Warning,
        "'{0}' is obsolete{1}."
    )
    internal let AttributeReservedForCompiler DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0205",
        DiagnosticSeverity.Error,
        "Attribute '{0}' is reserved for compiler synthesis and cannot be written in source."
    )
    internal let AnnotationsNotAllowedOnStatement DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0206",
        DiagnosticSeverity.Error,
        "Annotations are only allowed on variable declarations (var/let/const), not on this statement."
    )
    internal let EnumeratorCancellationWrongType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0207",
        DiagnosticSeverity.Error,
        "Parameter '{0}' is annotated '@EnumeratorCancellation' but has type '{1}'; only 'System.Threading.CancellationToken' parameters can carry this annotation."
    )
    internal let EnumeratorCancellationNotAsyncSequence DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0208",
        DiagnosticSeverity.Error,
        "Parameter '{0}' is annotated '@EnumeratorCancellation' but its enclosing function is not an async sequence (does not return 'IAsyncEnumerable[T]')."
    )
    internal let AttributeUsageInvalidTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0209",
        DiagnosticSeverity.Error,
        "Attribute '{0}' is not valid on {1}; its [AttributeUsage] permits only: {2}."
    )
    internal let AttributeUsageDuplicate DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0210",
        DiagnosticSeverity.Error,
        "Duplicate attribute '{0}'; this attribute type does not allow multiple applications (AllowMultiple = false)."
    )
    internal let DllImportNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0211",
        DiagnosticSeverity.Error,
        "Attribute '{0}' is reserved; use '@DllImport(\"library\")' on a function with a ';' body instead."
    )
    internal let ConditionalMethodMustReturnVoid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0212",
        DiagnosticSeverity.Error,
        "Function '{0}' is marked '@Conditional' but does not return 'void'; conditional methods must return 'void' because calls may be elided at the call site."
    )
    internal let BaseConstructorArgumentsWithoutBase DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0213",
        DiagnosticSeverity.Error,
        "A base-constructor argument list requires an explicit base class."
    )
    internal let NoMatchingBaseConstructor DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0214",
        DiagnosticSeverity.Error,
        "Class '{0}' has no accessible constructor that takes {1} argument(s)."
    )
    internal let PrimaryAndExplicitConstructors DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0215",
        DiagnosticSeverity.Error,
        "Class '{0}' cannot declare both a primary constructor and an explicit 'init' constructor."
    )
    internal let MultipleConstructorsUnsupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0216",
        DiagnosticSeverity.Error,
        "Class '{0}' declares multiple 'init' constructors; only a single explicit constructor is supported."
    )
    internal let CannotConvertMethodGroup DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0218",
        DiagnosticSeverity.Error,
        "Cannot convert method group '{0}' to '{1}'. No overload matches the target delegate signature."
    )
    internal let ByRefLikeEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0219",
        DiagnosticSeverity.Error,
        "By-ref-like type '{0}' is a `ref struct` and cannot {1}."
    )
    internal let InvalidInterpolationAlignment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0220",
        DiagnosticSeverity.Error,
        "Invalid interpolation alignment '{0}' (must be a constant integer)."
    )
    internal let InterpolatedStringHandlerArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0221",
        DiagnosticSeverity.Error,
        "Cannot use the interpolated-string-handler argument: {0}."
    )
    internal let UnterminatedInterpolationHole DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0222",
        DiagnosticSeverity.Error,
        "Unterminated interpolation hole; expected a closing '}}'."
    )
    internal let EmptyInterpolationHole DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0223",
        DiagnosticSeverity.Error,
        "Empty interpolation hole; expected an expression between '$${{' and '}}'."
    )
    internal let EmptyInterpolationFormat DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0224",
        DiagnosticSeverity.Error,
        "Empty format specifier; expected a format string after ':'."
    )
    internal let NewlineInInterpolatedStringLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0225",
        DiagnosticSeverity.Error,
        "Newline in the literal portion of an interpolated string; only '$${{ … }}' holes may span lines."
    )
    internal let CannotAssignReadOnlySpanElement DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0226",
        DiagnosticSeverity.Error,
        "Cannot assign through a read-only span element ('{0}' is read-only)."
    )
    internal let FloatingDocumentationComment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0227",
        DiagnosticSeverity.Warning,
        "Documentation comment is not attached to a declaration."
    )
    internal let MissingDocumentation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0228",
        DiagnosticSeverity.Warning,
        "Missing documentation comment on public member '{0}'."
    )
    internal let DocParamMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0229",
        DiagnosticSeverity.Warning,
        "Documentation @param '{0}' does not match any parameter of '{1}'."
    )
    internal let UnsupportedDocumentationMarkdown DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0230",
        DiagnosticSeverity.Warning,
        "Unsupported documentation Markdown: {0}. Use ```xmldoc for complex XML-doc constructs."
    )
    internal let UnknownDocumentationTag DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0231",
        DiagnosticSeverity.Warning,
        "Unknown documentation tag '{0}'. Valid tags are: @param, @typeparam, @returns, @remarks, @value, @exception, @seealso."
    )
    internal let DataStructSynthesizedMemberConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0232",
        DiagnosticSeverity.Error,
        "Data {0} '{1}' synthesizes member '{2}'; it cannot be declared explicitly."
    )
    internal let DelegateDeclarationRequiresFunc DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0233",
        DiagnosticSeverity.Error,
        "Named delegate declaration requires 'func(...)' after 'delegate' (e.g. 'type Name = delegate func(sender Object, e EventArgs)')."
    )
    internal let RefKindMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0235",
        DiagnosticSeverity.Error,
        "Argument {0} (parameter '{1}') passes with ref-kind '{2}' but the parameter is declared '{3}'."
    )
    internal let OutDeclarationOutsideOutArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0236",
        DiagnosticSeverity.Error,
        "An inline 'out var', 'out let', or 'out _' declaration is only allowed as an argument at an 'out' parameter position."
    )
    internal let CannotAssignToInParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0237",
        DiagnosticSeverity.Error,
        "'in' parameter '{0}' is read-only; remove the 'in' modifier on the declaration if mutation is intended."
    )
    internal let OutParameterNotAssigned DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0238",
        DiagnosticSeverity.Error,
        "Out parameter '{0}' must be definitely assigned on every path before the function returns."
    )
    internal let VariableNotAssignedBeforeRef DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0239",
        DiagnosticSeverity.Error,
        "Variable '{0}' is not definitely assigned before being passed by 'ref'."
    )
    internal let OverrideRefKindMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0240",
        DiagnosticSeverity.Error,
        "Override of '{0}' must match the base parameter ref-kind on '{1}': base is '{2}', this declaration is '{3}'."
    )
    internal let RefKindOnVariadicParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0241",
        DiagnosticSeverity.Error,
        "'ref'/'out'/'in' is not a legal modifier on a variadic parameter '{0}'."
    )

    // GS0242 (InArgumentMissingInModifier) retired by issue #4400: an argument
    // written without `in` at an `in` parameter is passed by readonly
    // reference, as in C# (the lvalue's own address, or a spilled temp's).
    // internal static readonly DiagnosticDescriptor InArgumentMissingInModifier = new("GS0242", DiagnosticSeverity.Error, "Argument {0} (parameter '{1}') is an 'in' parameter but the call does not use the 'in' modifier; pass 'in <lvalue>' or change the parameter to by-value.");
    internal let PointerTypeCannotBeParameterType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0243",
        DiagnosticSeverity.Error,
        "Managed-pointer type '*{0}' is not a legal parameter type; use 'ref {1} {2}', 'out {3} {4}', or 'in {5} {6}' instead."
    )

    internal let PositionalArgumentAfterNamedArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0244",
        DiagnosticSeverity.Error,
        "Positional argument cannot follow an out-of-position named argument."
    )
    internal let DuplicateNamedArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0245",
        DiagnosticSeverity.Error,
        "Named argument '{0}' specified more than once."
    )
    internal let NamedArgumentParameterNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0246",
        DiagnosticSeverity.Error,
        "Named argument '{0}' does not match any parameter of '{1}'."
    )
    internal let NamedArgumentAlsoSpecifiedPositionally DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0247",
        DiagnosticSeverity.Error,
        "Named argument '{0}' specifies a value for parameter '{1}' which was already given a positional value."
    )
    internal let RefReturnRequiresReturnType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0248",
        DiagnosticSeverity.Error,
        "A 'ref' return modifier requires an explicit return type clause (e.g. 'ref int32')."
    )
    internal let RefReturnOnAsyncOrIterator DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0249",
        DiagnosticSeverity.Error,
        "'ref' return is not legal on an {0} function; the state-machine rewriter cannot hoist a managed pointer."
    )
    internal let RefReturnOfByRefType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0250",
        DiagnosticSeverity.Error,
        "'ref' return modifier is redundant when the declared return type is already a managed pointer ('*T'); write 'ref T' instead."
    )
    internal let RefReturnInNonRefReturningFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0251",
        DiagnosticSeverity.Error,
        "'return ref' is not allowed in '{0}' because its declaration does not specify a 'ref' return type."
    )
    internal let RefReturnRequiredOnRefReturningFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0252",
        DiagnosticSeverity.Error,
        "Function '{0}' returns by reference; use 'return ref <lvalue>' instead of a plain 'return'."
    )
    internal let RefReturnRequiresLvalue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0253",
        DiagnosticSeverity.Error,
        "The operand of 'return ref' must be an lvalue (variable, field, array element, or '*p')."
    )
    internal let RefReturnEscapesLocalScope DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0254",
        DiagnosticSeverity.Error,
        "Cannot return a managed pointer to function-local storage or through a scoped parameter; the reference would escape its permitted scope."
    )
    internal let OverrideReturnRefKindMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0255",
        DiagnosticSeverity.Error,
        "Override of '{0}' must match the base return ref-kind: base returns {1}, this declaration returns {2}."
    )
    internal let RefLocalRhsMustBeLvalue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0256",
        DiagnosticSeverity.Error,
        "The right-hand side of a ref-aliasing local must be an lvalue (a variable, field/property, indexer access, or '*p' dereference); '{0}' is not assignable."
    )
    internal let RefLocalRhsHasNarrowerEscapeScope DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0257",
        DiagnosticSeverity.Error,
        "Cannot bind ref-aliasing local '{0}' to a value whose ref-safe-to-escape scope is narrower than the local's scope; the alias would outlive its referent."
    )
    internal let RefLocalCannotBeDeclaredHere DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0258",
        DiagnosticSeverity.Error,
        "Ref-aliasing local '{0}' cannot be declared as {1}; managed pointers cannot be stored across this boundary."
    )
    internal let ConditionalRefArgumentOutsideRefContext DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0259",
        DiagnosticSeverity.Error,
        "Conditional lvalue expression (`cond ? a : b`) is only legal as the payload of a 'ref'/'out'/'in' argument modifier or as the operand of '&'."
    )
    internal let ConditionalRefArgumentBranchTypeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0260",
        DiagnosticSeverity.Error,
        "Both branches of a conditional ref-argument must produce lvalues of the same type, but the true branch is '{0}' and the false branch is '{1}'."
    )
    internal let InlineDeclarationInConditionalRefBranch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0261",
        DiagnosticSeverity.Error,
        "An 'out var'/'out let'/'out _' inline declaration cannot appear inside a branch of a conditional ref-argument (the new local would only conditionally exist). Declare the local before the call instead."
    )
    internal let ConditionalRefArgumentInnerModifierMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0262",
        DiagnosticSeverity.Error,
        "Inner ref-kind modifier '{0}' on a conditional ref-argument branch must match the outer modifier '{1}'."
    )
    internal let ConditionalNoCommonResultType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0263",
        DiagnosticSeverity.Error,
        "Conditional expression branches have no common result type — the true branch is '{0}' and the false branch is '{1}'. Add an explicit conversion to align the two arms."
    )
    internal let DuplicateOverloadSignature DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0264",
        DiagnosticSeverity.Error,
        "An overload of '{0}' with signature '{1}' is already declared. Two overloads must differ by parameter types or ref-kinds."
    )
    internal let InvalidOptionalParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0265",
        DiagnosticSeverity.Error,
        "Optional parameter '{0}' is invalid: {1}"
    )
    internal let NoApplicableOverload DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0267",
        DiagnosticSeverity.Error,
        "No overload of '{0}' is applicable to the given argument list."
    )
    internal let UndefinedNestedType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0268",
        DiagnosticSeverity.Error,
        "Type '{0}' does not contain a nested type named '{1}'."
    )
    internal let InvalidStringEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0269",
        DiagnosticSeverity.Error,
        "Unrecognised escape sequence '\\{0}' in string literal."
    )
    internal let AsRequiresReferenceOrNullableType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0270",
        DiagnosticSeverity.Error,
        "The 'as' operator requires the target type to be a reference type or a nullable value type, but '{0}' is a non-nullable value type. Use 'as {1}?' instead."
    )
    internal let AwaitUsingOutsideAsyncFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0271",
        DiagnosticSeverity.Error,
        "'await using let' can only be used inside an 'async func'."
    )
    internal let TypeNotAsyncDisposable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0272",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot be used in an 'await using' statement because it does not provide a public DisposeAsync() method returning ValueTask."
    )
    internal let UseNilInsteadOfNull DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0273",
        DiagnosticSeverity.Error,
        "'null' is not a literal in G#. Did you mean 'nil'?"
    )
    internal let NilNotAssignableToNonNullableParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0274",
        DiagnosticSeverity.Error,
        "'nil' cannot be assigned to parameter '{0}' of non-nullable type '{1}'; consider changing the parameter type to '{2}?'."
    )
    internal let ValueTaskDirectGetResult DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0275",
        DiagnosticSeverity.Warning,
        "Calling '.GetAwaiter().GetResult()' directly on a ValueTask/ValueTask<T> is unsafe due to its single-await semantics. Convert to Task first via '.AsTask()' (e.g. 'v.AsTask().GetAwaiter().GetResult()')."
    )
    internal let IfExpressionMissingElse DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0276",
        DiagnosticSeverity.Error,
        "An if-expression in value position must have an 'else' branch so that all code paths produce a value."
    )
    internal let BlockExpressionMissingTrailingExpression DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0277",
        DiagnosticSeverity.Error,
        "A block expression in value position must end with a value-producing expression."
    )
    internal let ConvenienceInitMustDelegate DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0278",
        DiagnosticSeverity.Error,
        "Convenience initializer on class '{0}' must delegate to another initializer via 'init(args)' before any other statement."
    )
    internal let ConvenienceInitMayNotCallBase DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0279",
        DiagnosticSeverity.Error,
        "Convenience initializer on class '{0}' may not declare ': base(args)'; chain to another initializer with 'init(args)' instead."
    )
    internal let InitDelegationOutsideCtor DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0280",
        DiagnosticSeverity.Error,
        "'init(args)' constructor self-delegation is only valid inside a class constructor body."
    )
    internal let InitDelegationFromDesignated DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0281",
        DiagnosticSeverity.Error,
        "Designated initializer on class '{0}' may not delegate to a sibling 'init(args)' overload; use ': base(args)' (or omit it) to chain to the base class."
    )
    internal let InitDelegationRecursive DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0282",
        DiagnosticSeverity.Error,
        "Convenience initializer on class '{0}' may not delegate to itself; choose a different 'init(args)' overload."
    )
    internal let InitDelegationNoMatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0283",
        DiagnosticSeverity.Error,
        "No applicable 'init(...)' overload on class '{0}' matches the arguments of this 'init(args)' self-delegation."
    )
    internal let InitDuplicatesPrimaryCtor DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0284",
        DiagnosticSeverity.Error,
        "'init({0})' on type '{1}' duplicates the synthesized primary-constructor overload; remove either the primary-constructor parameter list or this 'init' declaration."
    )
    internal let TopLevelStatementsInLibrary DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0285",
        DiagnosticSeverity.Error,
        "Top-level statements are not allowed in a library project. Set <OutputType>Exe</OutputType> on the project, or move the statements into an explicit `func Main()`."
    )
    internal let TopLevelStatementsMustBeContiguous DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0286",
        DiagnosticSeverity.Warning,
        "Top-level statements should form a single contiguous block within a file — interleaving them with type or function declarations is hard to read."
    )
    internal let TopLevelReturnShapeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0287",
        DiagnosticSeverity.Error,
        "Top-level statements mix bare `return;` and `return <expr>;`. Choose one return shape so the synthesized entry point has a single return type."
    )
    internal let FieldDeclarationRequiresVarOrLet DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0288",
        DiagnosticSeverity.Error,
        "Field declarations require a 'var' (mutable), 'let' (read-only), or 'const' (compile-time constant) keyword."
    )
    internal let DeinitOnNonClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0289",
        DiagnosticSeverity.Error,
        "'deinit' is only valid on a class type — {0} is a {1}."
    )
    internal let DuplicateDeinit DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0290",
        DiagnosticSeverity.Error,
        "{0} declares more than one 'deinit'; only the first declaration emits a finalizer."
    )
    internal let DeinitMayNotDeclareParameters DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0291",
        DiagnosticSeverity.Error,
        "'deinit' may not declare parameters — the CLR invokes the destructor with no arguments."
    )
    internal let DeinitMayNotDeclareReturnType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0292",
        DiagnosticSeverity.Error,
        "'deinit' may not declare a return type — the CLR finalizer always returns void."
    )
    internal let UnknownLoopLabel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0293",
        DiagnosticSeverity.Error,
        "No enclosing loop is labeled '{0}' (in '{1} {2}')."
    )
    internal let LabelShadowsEnclosingLoop DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0295",
        DiagnosticSeverity.Warning,
        "Label '{0}' shadows an enclosing loop label of the same name; the inner label wins for nested 'break'/'continue'."
    )
    internal let IfLetInitializerMustBeNullable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0296",
        DiagnosticSeverity.Error,
        "The right-hand side of an 'if let'/'guard let'/'while let' binding '{0}' must be of nullable type, but its type is '{1}'. Use a plain 'let {2} = …' if no nullability strip is needed."
    )
    internal let GuardLetElseMustExit DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0297",
        DiagnosticSeverity.Error,
        "The else block of 'guard let' must unconditionally exit the enclosing scope (return, throw, break, or continue)."
    )
    internal let NullCoalescingAssignmentTargetNotNullable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0298",
        DiagnosticSeverity.Error,
        "The left-hand side of '??=' must be of nullable type, but its type is '{0}'. Either declare the target as '{1}?' or use a plain assignment."
    )
    internal let NullCoalescingAssignmentInvalidTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0299",
        DiagnosticSeverity.Error,
        "The left-hand side of '??=' must be assignable: a variable, parameter, field, property, or indexer."
    )
    internal let NullConditionalIndexReceiverNotNullable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0300",
        DiagnosticSeverity.Warning,
        "The receiver of '?[...]' is of non-nullable type '{0}'. Use '[...]' instead."
    )
    internal let NullConditionalIndexAssignmentTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0301",
        DiagnosticSeverity.Error,
        "The null-conditional index access '?[...]' cannot appear on the left-hand side of an assignment. Guard the receiver explicitly (e.g. 'if a != nil {{ a[i] = v }}') or use '[...]' when the receiver is known to be non-nil."
    )
    internal let SwitchExpressionArmArrowDeprecated DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0302",
        DiagnosticSeverity.Warning,
        "'->' in a switch-expression arm is deprecated; use ':' instead."
    )
    internal let FunctionTypeClauseFuncKeywordDeprecated DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0303",
        DiagnosticSeverity.Warning,
        "'func(...)' as a type clause is deprecated; use the arrow form '(...) -> R' instead. The managed function-pointer form '*func(...) R' is a distinct construct and is not deprecated."
    )
    internal let LambdaBindingTypeCannotBeInferred DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0304",
        DiagnosticSeverity.Error,
        "Cannot infer the type of lambda parameter '{0}'. The parameter has no explicit type and no target type is available; either add a type (e.g. '({1} int32) -> ...') or declare the binding with an explicit function type (e.g. 'let f (int32) -> R = ...')."
    )
    internal let ColonEqualsRemoved DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0305",
        DiagnosticSeverity.Error,
        "':=' short variable declaration has been removed; use 'let' (immutable) or 'var' (mutable) instead (e.g. '{0}')."
    )
    internal let OldTypeDeclarationFormRemoved DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0306",
        DiagnosticSeverity.Error,
        "The 'type Name <kind> ...' declaration head has been removed; use the kind keyword first (e.g. '{0}')."
    )
    internal let RecordKeywordRemoved DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0307",
        DiagnosticSeverity.Error,
        "The 'record' keyword has been removed; use 'data class {0}' (reference equality-bearing) or 'data struct {1}' (value equality-bearing) instead."
    )
    internal let InlineOnlyValidOnStruct DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0308",
        DiagnosticSeverity.Error,
        "'inline' is only valid on 'struct'; use 'inline struct Name(field T)' for a newtype wrapper."
    )
    internal let OpenOnlyValidOnClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0309",
        DiagnosticSeverity.Error,
        "'open' is only valid on 'class'; '{0}' cannot be marked 'open'."
    )
    internal let SealedOnlyValidOnClassOrInterface DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0310",
        DiagnosticSeverity.Error,
        "'sealed' is only valid on 'class' or 'interface'; '{0}' cannot be marked 'sealed'."
    )
    internal let DataAndInlineCannotCombine DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0311",
        DiagnosticSeverity.Error,
        "'data' and 'inline' cannot be combined; choose one."
    )
    internal let OpenAndSealedCannotCombine DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0312",
        DiagnosticSeverity.Error,
        "'open' and 'sealed' cannot be combined on the same declaration."
    )
    internal let SealedHierarchyMissingCase DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0313",
        DiagnosticSeverity.Warning,
        "Switch over sealed hierarchy '{0}' is missing a case for '{1}'."
    )

    // GS0314 (ReceiverClauseOnOwnedType) retired by ADR-0182: it warned
    // about an owned-type receiver clause carrying the same meaning as the
    // in-body form; ADR-0182 removes that meaning entirely (the receiver
    // clause is now always an extension), so there is nothing left to warn
    // about.
    // internal static readonly DiagnosticDescriptor ReceiverClauseOnOwnedType = new("GS0314", DiagnosticSeverity.Warning, "Receiver-clause methods are reserved for types this package does not own; declare '{0}' as a member of '{1}' instead (ADR-0079).");
    // GS0316 (GoExtensionsImportRequired) retired by ADR-0174 D13: channel syntax is the language, not a gated flavor.
    // internal static readonly DiagnosticDescriptor GoExtensionsImportRequired = new("GS0316", DiagnosticSeverity.Error, "'{0}' is provided by 'Gsharp.Extensions.Go'. Add 'import Gsharp.Extensions.Go' or use 'scope' + 'async'/'await' instead (ADR-0082).");
    // GS0317 (GoBuiltinRequiresImport) retired by ADR-0174 D13: `len`/`cap`/`append`/`delete` are gone (GS0566 names the member replacement), so there is no import gate to miss.
    internal let ConflictingInterfaceDefaults DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0318",
        DiagnosticSeverity.Error,
        "{0} '{1}' inherits conflicting default implementations of method '{2}' from interfaces '{3}' and '{4}'; declare an override on '{5}' to disambiguate."
    )

    internal let InterfaceDefaultRemoved DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0319",
        DiagnosticSeverity.Error,
        "{0} '{1}' relied on a default implementation of '{2}.{3}' that has been removed; declare an explicit override on '{4}'."
    )
    internal let InterfaceAbstractMethodHasNoDefault DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0320",
        DiagnosticSeverity.Error,
        "{0} '{1}' does not implement abstract interface method '{2}.{3}', and the interface provides no default body."
    )
    internal let InterfaceMethodModifierDeferred DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0321",
        DiagnosticSeverity.Error,
        "Modifier '{0}' on interface method '{1}' is not supported in this version of GSharp."
    )
    internal let DllImportMissingLibraryName DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0322",
        DiagnosticSeverity.Error,
        "'@DllImport' requires a non-empty string library name as the first positional argument."
    )
    internal let PInvokeUnsupportedMarshallingType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0323",
        DiagnosticSeverity.Error,
        "Type '{0}' is not supported for P/Invoke marshalling{1}."
    )
    internal let PInvokeMustNotHaveBody DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0324",
        DiagnosticSeverity.Error,
        "P/Invoke function '{0}' must not have a body; replace the '{{ ... }}' block with ';'."
    )
    internal let SemicolonBodyRequiresDllImport DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0325",
        DiagnosticSeverity.Error,
        "Function '{0}' has no body; only functions annotated with '@DllImport', '@LibraryImport', or '@UnsafeAccessor' may use a ';' body marker."
    )
    internal let DllImportInvalidFunctionShape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0326",
        DiagnosticSeverity.Error,
        "'@{0}' is not valid on '{1}': {2}."
    )
    internal let DllImportInvalidCharSet DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0327",
        DiagnosticSeverity.Error,
        "CharSet value '{0}' is not a valid 'CharSet' member (expected 'None', 'Ansi', 'Unicode', or 'Auto')."
    )
    internal let DllImportInvalidCallingConvention DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0328",
        DiagnosticSeverity.Error,
        "CallingConvention value '{0}' is not a valid 'CallingConvention' member (expected 'Winapi', 'Cdecl', 'StdCall', 'ThisCall', or 'FastCall')."
    )
    internal let DllImportInvalidEntryPoint DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0329",
        DiagnosticSeverity.Error,
        "'@DllImport.EntryPoint' must be a non-empty string literal."
    )
    internal let InterfaceSharedMemberMustBeFunc DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0330",
        DiagnosticSeverity.Error,
        "Only 'func', 'prop', 'var', 'let', and 'const' members are allowed inside the 'shared' block of interface '{0}'; 'init' blocks and other members are not supported."
    )
    internal let StaticVirtualInterfaceMethodNotImplemented DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0331",
        DiagnosticSeverity.Error,
        "{0} '{1}' does not implement static-virtual interface method '{2}.{3}', and the interface provides no default body."
    )
    internal let NonStaticMemberForStaticVirtualSlot DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0332",
        DiagnosticSeverity.Error,
        "{0} '{1}' declares instance method '{2}' but interface '{3}.{4}' is static-virtual; declare it inside a 'shared {{ ... }}' block."
    )
    internal let StaticVirtualMemberNotFoundOnTypeParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0333",
        DiagnosticSeverity.Error,
        "Constrained static access '{1}' on type parameter '{0}' must name a static-virtual member declared by an interface constraint."
    )
    internal let PrivateInterfaceMemberNotAccessible DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0334",
        DiagnosticSeverity.Error,
        "Cannot access private interface member '{0}.{1}' from outside the interface declaration."
    )
    internal let PrivateInterfaceMemberRequiresBody DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0335",
        DiagnosticSeverity.Error,
        "Private interface method '{0}' must have a body."
    )
    internal let ImplementerOverridesPrivateInterfaceMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0336",
        DiagnosticSeverity.Error,
        "'{0}.{1}' clashes with private interface helper '{2}.{3}'; private interface helpers are invisible to implementers and cannot be overridden or satisfied. Rename '{4}' on '{5}'."
    )
    internal let PrivateInterfaceMemberKindNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0337",
        DiagnosticSeverity.Error,
        "'private' is not supported on interface {0} '{1}'; only interface methods may be 'private'."
    )
    internal let BaseInterfaceCallTypeDoesNotImplementInterface DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0338",
        DiagnosticSeverity.Error,
        "'base[{0}]' is not valid here: enclosing type '{1}' does not implement interface '{2}'. Use 'base[IFoo]' only inside an instance member of a type that lists 'IFoo' in its base-type list."
    )
    internal let BaseInterfaceCallMemberNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0339",
        DiagnosticSeverity.Error,
        "Interface '{0}' does not declare a member named '{1}'."
    )
    internal let BaseInterfaceCallMemberIsAbstract DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0340",
        DiagnosticSeverity.Error,
        "Interface member '{0}.{1}' is abstract and has no default body to delegate to via 'base[{2}]'. Implement the method directly or delegate to a different interface that supplies a default."
    )
    internal let BaseInterfaceCallTargetsPrivateHelper DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0341",
        DiagnosticSeverity.Error,
        "'base[{0}].{1}' cannot target the private interface helper '{2}.{3}'; private helpers are invisible to implementers."
    )
    internal let PInvokeMixedDllAndLibraryImport DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0342",
        DiagnosticSeverity.Error,
        "Function '{0}' carries both '@DllImport' and '@LibraryImport'; the two P/Invoke attribute shapes are mutually exclusive — choose one."
    )
    internal let LibraryImportInvalidStringMarshalling DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0343",
        DiagnosticSeverity.Error,
        "StringMarshalling value '{0}' is not a valid 'StringMarshalling' member (expected 'Utf8', 'Utf16', or 'Custom')."
    )
    internal let LibraryImportRequiresStringMarshalling DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0344",
        DiagnosticSeverity.Error,
        "'@LibraryImport' function '{0}' uses a 'string' parameter or return type but does not specify 'StringMarshalling'; pass 'StringMarshalling: StringMarshalling.Utf8' (or 'Utf16')."
    )
    internal let StructLayoutInvalidLayoutKind DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0346",
        DiagnosticSeverity.Error,
        "'@StructLayout(LayoutKind.{0})' is not supported; use 'LayoutKind.Auto', 'LayoutKind.Sequential', or 'LayoutKind.Explicit'."
    )
    internal let FieldOffsetRequiredOnExplicitLayout DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0347",
        DiagnosticSeverity.Error,
        "Field '{0}' of explicit-layout type '{1}' must declare an '@FieldOffset(N)'."
    )
    internal let FieldOffsetInvalidOnNonExplicitLayout DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0348",
        DiagnosticSeverity.Error,
        "'@FieldOffset' on field '{0}' of type '{1}' is only valid when the declaring type is declared with '@StructLayout(LayoutKind.Explicit)'."
    )
    internal let PInvokeNonBlittableType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0349",
        DiagnosticSeverity.Error,
        "Type '{0}' does not have a supported P/Invoke layout: {1}."
    )
    internal let PInvokeIgnoredFieldMarshalAs DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0710",
        DiagnosticSeverity.Warning,
        "DisableRuntimeMarshalling ignores the MarshalAs descriptor on field '{1}' of '{0}'."
    )
    internal let FieldOffsetInvalidValue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0350",
        DiagnosticSeverity.Error,
        "'@FieldOffset' requires a non-negative 'int32' constant; got '{0}'."
    )
    internal let PInvokeClassReturnNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0351",
        DiagnosticSeverity.Error,
        "Class type '{0}' is not supported as a P/Invoke return value; only struct values (or 'nint' for opaque handles) are permitted."
    )
    internal let PInvokeNonBlittableByRefPointee DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0352",
        DiagnosticSeverity.Error,
        "'ref'/'out'/'in' parameter '{0}' {1}"
    )
    internal let PInvokeDelegateMissingUnmanagedFunctionPointer DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0353",
        DiagnosticSeverity.Error,
        "Delegate-typed P/Invoke parameter '{0}' of type '{1}' requires the delegate declaration to be annotated with '@UnmanagedFunctionPointer(CallingConvention.Cdecl)' (or a matching calling convention). Without that attribute the runtime cannot produce a stable function-pointer thunk."
    )
    internal let FunctionPointerUnknownCallingConvention DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0354",
        DiagnosticSeverity.Error,
        "Unknown calling convention '{0}' on an 'unmanaged' function-pointer type clause: no 'System.Runtime.CompilerServices.CallConv{0}' type is available in the compilation's references. Use one of the legacy conventions (Cdecl, Stdcall, Thiscall, Fastcall) or a name with a matching CallConv type."
    )
    internal let PInvokeDelegateReturnNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0355",
        DiagnosticSeverity.Error,
        "Returning a managed delegate '{0}' from a P/Invoke declaration is not supported. Declare the return as 'unmanaged[CC] (...) -> R' (a raw function pointer) or 'nint' and wrap manually with 'Marshal.GetDelegateForFunctionPointer'."
    )

    // GS0356 (raw function-pointer clause missing its calling-convention
    // slot) retired by ADR-0095 v2 / issue #3611: bare `unmanaged (T) -> R`
    // is now the platform-default unmanaged convention. The id is tracked as
    // Retired in DiagnosticIdUniquenessTests so it is never reused.
    internal let MarshalAsUnsupportedUnmanagedType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0357",
        DiagnosticSeverity.Error,
        "'@MarshalAs' UnmanagedType '{0}' is not in the v1 supported set. Use one of: LPStr, LPWStr, LPUTF8Str, BStr, LPArray, SafeArray, I1, U1, I2, U2, I4, U4, I8, U8, Bool, VariantBool, SysInt, SysUInt, Struct, ByValTStr, ByValArray."
    )

    internal let MarshalAsIncompatibleType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0358",
        DiagnosticSeverity.Error,
        "'@MarshalAs(UnmanagedType.{0})' is not valid on parameter '{1}' of type '{2}'."
    )
    internal let MarshalAsMissingRequiredArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0359",
        DiagnosticSeverity.Error,
        "'@MarshalAs(UnmanagedType.{0})' on parameter '{1}' requires the '{2}' named argument."
    )
    internal let MarshalAsRejected DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0360",
        DiagnosticSeverity.Error,
        "'@MarshalAs' on parameter '{0}' is not supported: {1}."
    )
    internal let TypeParameterConstraintConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0361",
        DiagnosticSeverity.Error,
        "Type parameter '{0}' carries the mutually exclusive constraints '{1}' and '{2}'."
    )
    internal let ContextualTypeRequired DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0362",
        DiagnosticSeverity.Error,
        "{0}"
    )
    internal let ParamsKeywordNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0363",
        DiagnosticSeverity.Error,
        "The C# 'params' keyword is not supported in G#. Use the canonical variadic spelling 'name ...T' (Go-style); inside the function body the parameter has type '[]T'."
    )
    internal let MultipleVariadicParameters DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0364",
        DiagnosticSeverity.Error,
        "At most one variadic parameter is allowed in a signature; '{0}' is the second."
    )
    internal let VariadicParameterMustBeSlice DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0365",
        DiagnosticSeverity.Error,
        "A variadic parameter slot in an anonymous function-type clause must use the slice form '[]T'; got '{0}'."
    )
    internal let LegacyMapTypeClauseSyntax DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0366",
        DiagnosticSeverity.Error,
        "The 'map[K]V' type-clause spelling has been removed; use 'map[{0},{1}]' instead."
    )
    internal let YieldInsideTryWithCatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0367",
        DiagnosticSeverity.Error,
        "'yield' cannot appear inside a 'try' block that has a 'catch' clause; only 'try'/'finally' is supported around 'yield'."
    )
    internal let InterfaceMethodMissingSemicolon DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0368",
        DiagnosticSeverity.Error,
        "Interface method '{0}' has no body and must be terminated with ';'; a bodyless 'func' uses ';' as its no-body marker, mirroring P/Invoke."
    )
    internal let TypeNotCollectionInitializable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0369",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot be initialized with a collection initializer because it has no accessible 'Add' method or settable indexer."
    )
    internal let IndexerRequiresParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0370",
        DiagnosticSeverity.Error,
        "An indexer member must declare at least one parameter, e.g. 'prop this[i int32] T {{ … }}'."
    )
    internal let IndexerRequiresAccessorBody DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0371",
        DiagnosticSeverity.Error,
        "An indexer member must declare a 'get' and/or 'set' accessor with a body; there is no auto-indexer form."
    )
    internal let InitOnlyPropertyAssignment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0372",
        DiagnosticSeverity.Error,
        "Init-only property '{0}' can only be assigned during object initialization (in a constructor, an object initializer, or an 'init' accessor)."
    )
    internal let PropertyHasBothSetAndInit DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0373",
        DiagnosticSeverity.Error,
        "Property '{0}' cannot declare both a 'set' and an 'init' accessor."
    )
    internal let InitAccessorOnStaticProperty DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0374",
        DiagnosticSeverity.Error,
        "Static property '{0}' cannot declare an 'init' accessor; 'init' is only valid on instance properties."
    )
    internal let ConstFieldRequiresInitializer DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0375",
        DiagnosticSeverity.Error,
        "Const field '{0}' must have a compile-time constant initializer (e.g. 'const {1} T = value')."
    )
    internal let ConstFieldInitializerNotConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0376",
        DiagnosticSeverity.Error,
        "The initializer for const field '{0}' must be a compile-time constant expression."
    )
    internal let FieldInitializerCannotReferenceInstanceMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0377",
        DiagnosticSeverity.Error,
        "A field initializer cannot reference the instance member or constructor parameter '{0}' (field initializers run before the constructor body, so 'this' is not available). Assign it in an 'init(...)' constructor instead."
    )
    internal let ClassInheritsFromItself DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0378",
        DiagnosticSeverity.Error,
        "Class '{0}' cannot inherit from itself."
    )
    internal let ProtectedMemberInaccessible DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0379",
        DiagnosticSeverity.Error,
        "'{0}.{1}' is inaccessible due to its protection level: a 'protected' member is only accessible within '{2}' and types derived from it, and an instance member only through a receiver of the accessing type or a type derived from it."
    )
    internal let ProtectedRequiresOpenType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0380",
        DiagnosticSeverity.Error,
        "'protected' is only allowed on members of an 'open class' (a type that can be inherited). Mark the enclosing class 'open', or use a different accessibility."
    )
    internal let ClassInheritanceCycle DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0381",
        DiagnosticSeverity.Error,
        "Class '{0}' is part of an inheritance cycle."
    )
    internal let StructCannotHaveBaseClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0382",
        DiagnosticSeverity.Error,
        "Struct '{0}' cannot declare base type '{1}'; a struct may only implement interfaces."
    )
    internal let BaseClassCallHasNoBaseClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0383",
        DiagnosticSeverity.Error,
        "'base' is not valid here: '{0}' must be an instance member of a class that has a base class to use 'base.Member(...)'."
    )
    internal let BaseClassCallMemberNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0384",
        DiagnosticSeverity.Error,
        "Base class '{0}' does not declare an accessible method named '{1}' to call via 'base'."
    )
    internal let BaseClassCallSelectorNotBaseClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0385",
        DiagnosticSeverity.Error,
        "'base[{0}]' is not valid: '{1}' is not a base class of '{2}'. Use the immediate base class name, or the plain 'base.Member(...)' form."
    )
    internal let CannotInstantiateAbstractType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0386",
        DiagnosticSeverity.Error,
        "Cannot create an instance of the abstract type '{0}'."
    )
    internal let AbstractMemberNotImplemented DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0387",
        DiagnosticSeverity.Error,
        "'{0}' does not implement inherited abstract member '{1}.{2}'."
    )
    internal let AbstractMethodRequiresOpenClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0388",
        DiagnosticSeverity.Error,
        "Abstract method '{0}' must be declared 'open' inside an 'open class'; '{1}' is not open or the method omits 'open'."
    )
    internal let ConstructedTypeParameterRequiresNewConstraint DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0389",
        DiagnosticSeverity.Error,
        "Cannot construct '{0}()' because type parameter '{1}' has no 'init()' constraint; add an 'init()' constraint (e.g. '[{2} init()]') to allow construction."
    )
    internal let PatternVariableNotAllowedUnderOrNot DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0390",
        DiagnosticSeverity.Error,
        "A pattern variable ('{0}') may not be declared under an 'or' or 'not' pattern; it would not be definitely assigned. Use '_' instead."
    )
    internal let InterfaceCannotHaveClassBase DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0391",
        DiagnosticSeverity.Error,
        "Interface '{0}' cannot declare base type '{1}'; an interface may only extend other interfaces."
    )
    internal let TypeNotSliceable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0392",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot be sliced with a range ('..') expression."
    )
    internal let ConversionOperatorRequiresSingleParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0393",
        DiagnosticSeverity.Error,
        "A user-defined '{0}' conversion operator must take exactly one by-value parameter (the source operand)."
    )
    internal let ConversionOperatorMustInvolveEnclosingType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0394",
        DiagnosticSeverity.Error,
        "A user-defined conversion operator must convert to or from a user type declared in the same package, and its source and target types must differ."
    )
    internal let DuplicateConversionOperator DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0395",
        DiagnosticSeverity.Error,
        "Duplicate user-defined conversion operator: a conversion from '{0}' to '{1}' is already declared on this type."
    )
    internal let DefaultStaticInterfacePropertyNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0396",
        DiagnosticSeverity.Error,
        "Static interface property '{0}.{1}' may not have an accessor body; default-bodied static interface properties are not supported in this release — declare an abstract slot ('prop {2} T;' or '{{ get; }}') instead."
    )
    internal let StaticVirtualInterfacePropertyNotImplemented DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0397",
        DiagnosticSeverity.Error,
        "Type '{0}' does not implement static-virtual interface property '{1}.{2}' ({3})."
    )
    internal let UnmanagedPointerIllegalPointee DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0398",
        DiagnosticSeverity.Error,
        "Unmanaged pointer to '{0}' is not supported; the pointee must be a blittable primitive, a blittable value struct, or another pointer."
    )
    internal let StackAllocElementTypeNotBlittable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0399",
        DiagnosticSeverity.Error,
        "'stackalloc' element type '{0}' must be a blittable/unmanaged type (a primitive or pointer); managed types are not supported."
    )
    internal let FixedRequiresUnsafeContext DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0400",
        DiagnosticSeverity.Error,
        "A 'fixed' statement requires an 'unsafe' context (it binds a raw unmanaged pointer into the pinned buffer); place it inside an 'unsafe func', 'unsafe {{ … }}' block, or 'unsafe' type."
    )
    internal let FixedSourceNotPinnable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0401",
        DiagnosticSeverity.Error,
        "A 'fixed' statement cannot pin a value of type '{0}'; the source must be a managed array ('[]T'), a 'string', a span-like type with a public 'ref T GetPinnableReference()' (e.g. 'System.Span[T]'/'System.ReadOnlySpan[T]'), or a fixed-size buffer field of a variable, and the pointer's element type must match the buffer's."
    )
    internal let InvalidIncrementDecrementTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0402",
        DiagnosticSeverity.Error,
        "The operand of '{0}' must be writable storage or a writable ref-returning call."
    )
    internal let VoidPointerOperationNotAllowed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0403",
        DiagnosticSeverity.Error,
        "Cannot {0} a void pointer '*void'; it has no element type. Cast it to a typed pointer first (e.g. '*int32(p)')."
    )
    internal let UnmanagedPointerOutsideUnsafe DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0404",
        DiagnosticSeverity.Error,
        "A managed function-pointer type '*func(...) R' requires an 'unsafe' context; place it inside an 'unsafe func', 'unsafe {{ … }}' block, or 'unsafe' type."
    )
    internal let FunctionPointerAddressOfMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0405",
        DiagnosticSeverity.Error,
        "Cannot take the address of this method as a function pointer: {0}."
    )
    internal let FixedBufferRequiresUnsafeContext DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0406",
        DiagnosticSeverity.Error,
        "A fixed-size buffer field 'fixed name [N]T' requires an 'unsafe' context; declare it inside an 'unsafe struct'."
    )
    internal let FixedBufferInvalidShape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0407",
        DiagnosticSeverity.Error,
        "Fixed-size buffer field '{0}' must have a fixed-length array element type '[N]T' (e.g. 'fixed {1} [8]int32')."
    )
    internal let FixedBufferInvalidLength DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0408",
        DiagnosticSeverity.Error,
        "Fixed-size buffer field '{0}' must have a positive length; '{1}' is not allowed."
    )
    internal let FixedBufferElementTypeNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0409",
        DiagnosticSeverity.Error,
        "Fixed-size buffer element type '{0}' is not supported; use a blittable primitive (bool, int8…int64, uint8…uint64, char, float32, float64)."
    )

    // GS0410 (leading from-end marker in a standalone range) retired by
    // ADR-0187 / issue #4350: prefix `^x` is now a first-class System.Index
    // expression everywhere, so `^a..^b` is valid. The id is tracked as
    // Retired in DiagnosticIdUniquenessTests so it is never reused.
    internal let StackAllocCountInferredWithoutInitializer DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0411",
        DiagnosticSeverity.Error,
        "A count-inferred 'stackalloc []T' requires a brace-delimited initializer to determine its length (e.g. 'stackalloc []int32{{1, 2, 3}}'); supply an initializer or spell the count explicitly ('stackalloc [n]T')."
    )

    internal let StackAllocInitializerLengthMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0412",
        DiagnosticSeverity.Error,
        "A 'stackalloc [{0}]T{{…}}' initializer must supply exactly {1} element(s), but {2} were given; the explicit count and the initializer length must match."
    )
    internal let BaseClassCallAbstractMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0413",
        DiagnosticSeverity.Error,
        "Cannot call the abstract base member '{0}.{1}' via 'base'; it has no base implementation to delegate to."
    )
    internal let AmbiguousImportedStaticMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0414",
        DiagnosticSeverity.Error,
        "Reference to '{0}' is ambiguous between members of two or more imported types; qualify it with the owning type name."
    )
    internal let SizeOfRequiresUnmanagedType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0415",
        DiagnosticSeverity.Error,
        "'sizeof' operand '{0}' must be an unmanaged type — a blittable primitive, an enum, a pointer, a blittable value struct, or a type parameter constrained 'unmanaged'."
    )
    internal let MultipleSlicePatternsInListPattern DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0416",
        DiagnosticSeverity.Error,
        "A list pattern may contain at most one slice subpattern ('..')."
    )
    internal let NestingTooDeep DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0417",
        DiagnosticSeverity.Error,
        "The code is nested too deeply for the compiler to parse; simplify or flatten the nesting."
    )
    internal let UsingRequiresSingleVariableDeclaration DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0418",
        DiagnosticSeverity.Error,
        "A 'using' statement requires a single variable declaration ('let'/'var'/'const name = …'); tuple or named deconstruction is not supported here."
    )
    internal let NameOfRequiresNameReference DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0420",
        DiagnosticSeverity.Error,
        "The argument to 'nameof' must be a name reference: an identifier, member access, or type."
    )
    internal let OpenMemberInNonOpenClass DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0421",
        DiagnosticSeverity.Error,
        "Member '{0}' is marked 'open' but the enclosing class is not open."
    )
    internal let RefKindOnAsyncOrIterator DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0422",
        DiagnosticSeverity.Error,
        "Ref-kind parameter '{0}' cannot appear on a {1} function."
    )
    internal let TypeNotIterable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0423",
        DiagnosticSeverity.Error,
        "Type '{0}' does not implement a usable 'GetEnumerator()' method and cannot be iterated with 'for ... in'."
    )
    internal let RefKindOnPrimaryCtorParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0424",
        DiagnosticSeverity.Error,
        "'ref'/'out'/'in' is not a legal modifier on the primary-constructor parameter '{0}'; primary-ctor parameters materialize fields, and the CLR cannot store a managed pointer in a field. Move the constructor to an 'init(...)' body if a by-reference parameter is required."
    )
    internal let CapturedCallHasByRefArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0460",
        DiagnosticSeverity.Error,
        "'{0}' cannot capture a call with 'ref', 'out', or 'in' arguments."
    )
    internal let LockTargetMustBeReferenceType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0461",
        DiagnosticSeverity.Error,
        "'{0}' is not a reference type as required by the 'lock' statement."
    )
    internal let GenericLocalFunctionMustBeLetBoundLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0462",
        DiagnosticSeverity.Error,
        "Generic local function '{0}' must be declared with 'let {1}[...] = func (...) ... {{ ... }}'."
    )
    internal let GenericLocalFunctionCannotCapture DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0463",
        DiagnosticSeverity.Error,
        "Generic local function '{0}' cannot capture variables from the enclosing scope."
    )
    internal let AssemblyAnnotationArgumentNotStringLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0465",
        DiagnosticSeverity.Error,
        "'@assembly:InternalsVisibleTo(...)' requires exactly one string literal argument naming the friend assembly."
    )
    internal let NamedArgumentsNotSupportedOnUserAttribute DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0466",
        DiagnosticSeverity.Error,
        "Named argument '{0}' is not supported on user-defined attribute '{1}': named arguments on same-compilation attribute types are not yet implemented. Use a constructor argument instead."
    )
    internal let EnumMemberValueNotConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0467",
        DiagnosticSeverity.Error,
        "Enum member '{0}.{1}' explicit value must be a constant int32 expression (literals, +, -, |, &, ^, <<, >>, unary +/-/~, or a reference to an already-declared sibling member)."
    )
    internal let LocalFunctionCannotReferenceEnclosingTypeParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0468",
        DiagnosticSeverity.Error,
        "Local function '{0}' cannot reference '{1}', a type parameter of an enclosing method or class. A generic local function is emitted as its own generic method, and a local function that captures no outer variables is emitted as a top-level method; neither can close over an enclosing type parameter."
    )
    internal let UndefinedGotoLabel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0469",
        DiagnosticSeverity.Error,
        "The label '{0}' does not exist in the current context."
    )
    internal let DuplicateGotoLabel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0470",
        DiagnosticSeverity.Error,
        "The label '{0}' is already defined in this function."
    )
    internal let AmbiguousImportedType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0471",
        DiagnosticSeverity.Error,
        "Type '{0}' is ambiguous between two or more imported namespaces; qualify the reference to disambiguate."
    )
    internal let PrivateMemberInaccessible DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0472",
        DiagnosticSeverity.Error,
        "'{0}.{1}' is inaccessible due to its protection level: a 'private' member is only accessible within '{2}'."
    )
    internal let ExpressionTreeUnsupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0473",
        DiagnosticSeverity.Error,
        "An expression-tree lambda may not contain {0}."
    )
    internal let ExpressionTreeTargetMustBeDelegate DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0474",
        DiagnosticSeverity.Error,
        "Cannot convert a lambda expression to '{0}' because expression-tree targets must be 'System.Linq.Expressions.Expression[TDelegate]' where 'TDelegate' is a delegate type."
    )
    internal let PartialModifierMissing DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0475",
        DiagnosticSeverity.Error,
        "Missing 'partial' modifier on declaration of type '{0}'; another partial declaration of this type exists."
    )
    internal let PartialKindMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0476",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' must all be the same aggregate kind ('class', 'struct', or 'interface')."
    )
    internal let PartialAccessibilityConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0477",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' have conflicting accessibility modifiers."
    )
    internal let PartialOpenSealedConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0478",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' have conflicting 'open'/'sealed' modifiers."
    )
    internal let PartialModifierMustMatchAllParts DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0479",
        DiagnosticSeverity.Error,
        "The '{0}' modifier must appear on every partial declaration of '{1}'."
    )
    internal let PartialTypeParameterMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0480",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' must have identical type parameter lists (including names and constraints)."
    )
    internal let PartialBaseClauseConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0481",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' have conflicting base clauses; only one part may supply base-constructor arguments and any repeated base class must match."
    )
    internal let PartialMultiplePrimaryConstructors DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0482",
        DiagnosticSeverity.Error,
        "Only one partial declaration of '{0}' may declare a primary constructor."
    )
    internal let PartialMultipleDeinit DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0483",
        DiagnosticSeverity.Error,
        "Partial declarations of '{0}' declare more than one 'deinit'."
    )
    internal let PartialNotValidOnKind DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0484",
        DiagnosticSeverity.Error,
        "'partial' is not valid on '{0}'; only 'class', 'struct', and 'interface' declarations can be partial."
    )
    internal let InitDeinitNotAllowedInAnonymousObject DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0485",
        DiagnosticSeverity.Error,
        "'{0}' is not allowed in an anonymous object; anonymous objects support fields, methods, and events only."
    )
    internal let InferredFieldTypeNotAllowedInRichAnonymousObject DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0486",
        DiagnosticSeverity.Error,
        "field '{0}' needs an explicit type here; type inference is only available in an anonymous object without a base type, method, or event."
    )
    internal let IncompatibleDataToStringOverride DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0487",
        DiagnosticSeverity.Error,
        "Data {0} '{1}' declares 'ToString' with an incompatible shape; a data {2} may only override ToString as 'public ToString() string' (no parameters, not static, not generic, not async, returning 'string')."
    )
    internal let StructuralProjectionFailure DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0490",
        DiagnosticSeverity.Error,
        "Cannot project type '{0}' to '{1}': {2}"
    )
    internal let ExplicitInterfaceClauseTypeNotInterface DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0492",
        DiagnosticSeverity.Error,
        "'{0}' is not an interface; the explicit-interface qualifier clause on '{1}' must reference an interface type."
    )
    internal let ExplicitInterfaceClauseNotImplemented DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0493",
        DiagnosticSeverity.Error,
        "'{0}' does not implement interface '{1}'; the explicit-interface qualifier clause on '{2}' requires an implemented interface."
    )
    internal let ExplicitInterfaceClauseMemberNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0494",
        DiagnosticSeverity.Error,
        "'{0}' has no member '{1}' matching this declaration's signature/accessor shape."
    )
    internal let DuplicateExplicitInterfaceImplementation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0495",
        DiagnosticSeverity.Error,
        "'{0}.{1}' is already explicitly implemented elsewhere in this type."
    )
    internal let AmbiguousSourceType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0496",
        DiagnosticSeverity.Error,
        "Type '{0}' is ambiguous between two or more imported packages that each declare a same-named type; qualify the reference with its package name to disambiguate."
    )
    internal let AsyncIteratorFunctionLiteralNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0497",
        DiagnosticSeverity.Error,
        "Async iterator function literals returning '{0}' are not supported; declare a named async iterator function and reference it instead."
    )
    internal let GotoIntoExceptionHandler DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0498",
        DiagnosticSeverity.Error,
        "A goto cannot enter a catch or finally handler at label '{0}'."
    )
    internal let FieldAssignmentThroughStructTemporary DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0499",
        DiagnosticSeverity.Error,
        "Cannot modify '{0}' through a struct value of type '{1}' because it is not writable storage."
    )
    internal let InvalidCompoundAssignmentOperatorShape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0500",
        DiagnosticSeverity.Error,
        "Compound assignment operator '{0}' must be an instance method taking exactly one parameter and returning no value; it mutates the receiver in place."
    )
    internal let AmbiguousImportedMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0501",
        DiagnosticSeverity.Error,
        "Imported type '{0}' contains multiple public parameterless members named '{1}'; metadata lookup is ambiguous."
    )
    internal let InterfacePropertySetterKindMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0502",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot use {1} '{2}' to implement interface property '{3}.{4}' because the member uses accessor '{5}' but the interface requires '{6}'; {7}"
    )
    internal let NullableDelegateReceiverInvocation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0503",
        DiagnosticSeverity.Error,
        "Nullable delegate receiver '{0}' may be nil. {1}"
    )
    internal let InterfacePropertyTypeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0504",
        DiagnosticSeverity.Error,
        "Type '{0}' cannot use property '{1}' to implement interface property '{2}.{3}': expected type '{4}', actual type '{5}'."
    )
    internal let UnconstrainedNullableIteratorCall DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0505",
        DiagnosticSeverity.Error,
        "Call to nullable iterator '{0}' cannot select a CLR representation because type parameter '{1}' is not constrained to 'struct' or a reference type. Add a 'struct', 'class', or base-class constraint to '{1}'."
    )
    internal let FixedStatementCannotSuspend DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0506",
        DiagnosticSeverity.Error,
        "'{0}' cannot appear inside a 'fixed' statement because a pinned region cannot cross an await or yield suspension point."
    )
    internal let FixedBufferAlreadyFixed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0507",
        DiagnosticSeverity.Error,
        "A 'fixed' statement cannot pin fixed-size buffer '{0}': it is reached through a variable that is already fixed (a local, a by-value parameter, or a pointer dereference) and cannot move; use the buffer expression itself as a '*T' pointer instead of pinning it."
    )
    internal let UnconstrainedNullableSequenceElement DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0508",
        DiagnosticSeverity.Error,
        "Nullable sequence element type '{0}?' is not supported because '{0}' is not constrained to 'struct' or a reference type."
    )
    internal let ExplicitLayoutReferenceStorageInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0518",
        DiagnosticSeverity.Error,
        "Explicit-layout type '{0}' has invalid storage for reference-typed field '{1}': {2}; the CLR rejects incorrectly aligned references and reference/non-reference overlap."
    )
    internal let ByRefLikeInterpolationUnsupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0519",
        DiagnosticSeverity.Error,
        "By-ref-like value of type '{0}' has no usable parameterless ToString method and cannot be used in an interpolated string on emitted execution paths."
    )
    internal let ChannelRequiresInitializer DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0520",
        DiagnosticSeverity.Error,
        "Channel-typed declaration '{0}' requires an explicit initializer — an auto-created channel has no sensible default (buffer size, ownership); initialize with '{1}()' (rendezvous) or '{1}(capacity)', or declare the slot as '{1}?' if the channel is genuinely optional."
    )
    internal let PointerGenericTypeArgument DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0521",
        DiagnosticSeverity.Error,
        "Pointer and function-pointer types cannot be used as generic type arguments."
    )
    internal let ChannelLocalUsedBeforeAssignment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0522",
        DiagnosticSeverity.Error,
        "Channel-typed local '{0}' may be used before it is assigned — a path can reach this use without a preceding assignment, and a bare 'chan T' slot has no zero value; assign it on every path first, e.g. '{0} = make({1})' or '{0} = make({1}, capacity)'."
    )
    internal let NilComparisonAlwaysConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0523",
        DiagnosticSeverity.Warning,
        "Comparison of non-nullable '{0}' with 'nil' is always {1} — a bare (non-'?') collection-typed value can never be nil; remove the dead comparison or declare the operand as '({0})?'."
    )
    internal let AssignmentArgumentWasNamedArgumentSpelling DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0524",
        DiagnosticSeverity.Warning,
        "Argument '{0} = …' is an assignment to '{0}', not a named argument — the '=' named-argument separator was retired. Write '{0}: value' for a named argument, or '({0} = value)' to assign deliberately."
    )
    internal let PatternBindingNotAllowedInIsExpression DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0525",
        DiagnosticSeverity.Error,
        "Pattern binding '{0}' uses the switch spelling 'name is Type', which is not allowed in an 'is' expression; write the designation after the type ('is Type {0}') to introduce a pattern variable, or use 'if let' / 'guard let' / 'while let'."
    )
    internal let InvalidMultiAssignmentTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0526",
        DiagnosticSeverity.Error,
        "Multi-assignment target must be a writable variable, field, property, array element, indexer, or pointer dereference."
    )
    internal let RectangularArrayIndexRankMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0527",
        DiagnosticSeverity.Error,
        "Rectangular array rank is {0}, but {1} index expression(s) were supplied."
    )
    internal let RectangularArrayRankTooLarge DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0528",
        DiagnosticSeverity.Error,
        "Rectangular array rank {0} exceeds CLR maximum rank 32."
    )
    internal let RectangularArrayInitializerRequiresConstantDimensions DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0529",
        DiagnosticSeverity.Error,
        "Rectangular array initializer dimensions must be non-negative int32 constants."
    )
    internal let RectangularArrayInitializerLengthMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0530",
        DiagnosticSeverity.Error,
        "Rectangular array initializer requires {0} element(s), but {1} were supplied."
    )
    internal let ConstructorInitializerCannotReferenceInstanceMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0531",
        DiagnosticSeverity.Error,
        "Constructor initializer arguments cannot reference instance member '{0}' before the delegated or base constructor has run."
    )
    internal let PatternVariableNotDefinitelyAssigned DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0532",
        DiagnosticSeverity.Error,
        "Pattern variable '{0}' is not definitely assigned here; it is only usable where its pattern is known to have matched — the right operand of '&&' (or of '||' after a negated test), the branches selected by the condition, and the statements after an 'if' whose other branch always exits."
    )

    // Issue #3510: named delegate declarations moved to the standalone
    // `delegate Name(params) R;` form; the ADR-0059 `type … = delegate func`
    // spelling reports this migration error (with recovery). GS0533/GS0534
    // are taken by the #3501-A3 fallthrough diagnostics.
    internal let RetiredDelegateDeclarationForm DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0535",
        DiagnosticSeverity.Error,
        "The 'type {0} = delegate func(...)' spelling is retired. Declare the delegate as 'delegate {0}(parameters) ReturnType;' (trailing semicolon required; omit the return type for void)."
    )

    internal let GenericOperatorNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0537",
        DiagnosticSeverity.Error,
        "Operator '{0}' cannot declare method type parameters; put generic parameters on the containing type instead."
    )
    internal let ConstNativeIntegerNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0538",
        DiagnosticSeverity.Error,
        "Constant '{0}' cannot use native-width type '{1}' when emitted as a field because CLR constant metadata has no native-width representation; use 'int64'/'uint64' or an immutable runtime 'let' binding."
    )
    internal let TupleEqualityArityMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0539",
        DiagnosticSeverity.Error,
        "Tuple equality requires operands of equal arity: '{0}' has arity {1} but '{2}' has arity {3}."
    )

    // ADR-0172: named tuple elements.
    internal let DuplicateTupleElementName DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0540",
        DiagnosticSeverity.Error,
        "Tuple element name '{0}' is used more than once."
    )

    internal let TupleElementNameMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0541",
        DiagnosticSeverity.Warning,
        "Tuple element name '{0}' is ignored because the target type names this position '{1}'."
    )
    internal let ReservedTupleElementName DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0542",
        DiagnosticSeverity.Error,
        "Tuple element name '{0}' is reserved{1}."
    )
    internal let TupleElementNameOutsideTuple DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0543",
        DiagnosticSeverity.Error,
        "An element name is only valid inside a tuple of two or more elements; a parenthesized single element is grouping."
    )
    internal let VariadicCarrierElementNotConstructible DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0544",
        DiagnosticSeverity.Error,
        "Variadic carrier '{0}' cannot be constructed over element type '{1}' at this call site; use an array carrier ('...T') or pass the collection directly."
    )
    internal let InterpolatedStringHandlerUnavailable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0545",
        DiagnosticSeverity.Error,
        "Interpolated strings require '{0}', which the referenced target framework does not provide. Reference a framework that declares it, or build the string explicitly."
    )
    internal let TargetFrameworkMemberUnavailable DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0546",
        DiagnosticSeverity.Error,
        "This construct lowers onto '{0}', which the referenced target framework does not provide. Reference a framework or package that declares it."
    )

    // ADR-0174: goroutines and channels, wave 2 (GS0548–GS0568).
    internal let RendezvousChannelConstructed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0548",
        DiagnosticSeverity.Warning,
        "'chan[{0}]()' constructs a rendezvous channel (capacity 0): a send completes only when a receiver takes the value. Pass a capacity for a buffered channel, or use 'Chan.Unbounded[{0}]()' if an unbounded buffer was intended."
    )

    internal let SendOnReceiveOnlyChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0549",
        DiagnosticSeverity.Error,
        "Cannot send on the receive-only channel type '{0}'; only a 'chan[T]' or 'out chan[T]' handle can send."
    )
    internal let ReceiveFromSendOnlyChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0550",
        DiagnosticSeverity.Error,
        "Cannot receive from the send-only channel type '{0}'; only a 'chan[T]' or 'in chan[T]' handle can receive."
    )
    internal let ChannelBindingTargetCount DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0554",
        DiagnosticSeverity.Error,
        "'{0}' binds exactly {1}, not {2}: a channel receive yields the element and an 'ok' flag."
    )
    internal let SuspendingCallBlocks DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0558",
        DiagnosticSeverity.Warning,
        "'{0}' is a suspending function; called from a function that neither suspends nor is 'async', it blocks the calling thread until it completes. Make the caller a 'suspend func' or an 'async func', or accept the block at a root such as the entry point."
    )
    internal let BatchOnRendezvousChannel DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0562",
        DiagnosticSeverity.Warning,
        "'{0}' is a rendezvous channel (capacity 0), so a batch operation on it degenerates to that many sequential transfers; give it a capacity to make batching pay."
    )
    internal let AsyncLetOutsideScope DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0551",
        DiagnosticSeverity.Error,
        "'async let' starts a child of the enclosing 'scope', and there is none here; put it inside a 'scope' block."
    )
    internal let AsyncLetNeverAwaited DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0559",
        DiagnosticSeverity.Warning,
        "'{0}' is never awaited, so its work is started and then cancelled at the end of the scope."
    )
    internal let AsyncLetReadWithoutAwait DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0569",
        DiagnosticSeverity.Error,
        "'{0}' is an 'async let' binding; read it with 'await {0}' so the suspension is visible."
    )
    internal let SelectArmGuardIsNotBoolean DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0556",
        DiagnosticSeverity.Error,
        "A select arm's 'when' guard must be a 'bool'; '{0}' is not."
    )
    internal let SelectCancelledArmNeedsContext DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0557",
        DiagnosticSeverity.Error,
        "'case cancelled' observes the ambient context, and there is none here; put the select inside a 'scope', or take a 'ctx Context' parameter."
    )
    internal let SelectChannelSentAndReceived DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0564",
        DiagnosticSeverity.Warning,
        "'{0}' is both sent to and received from by this select, so it can complete by talking to itself."
    )
    internal let WhileLetOverChannelNeedsReceive DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0555",
        DiagnosticSeverity.Error,
        "'while let {0} = {1}' binds the channel itself; receive from it with 'while let {0} = <-{1}' to loop until the channel is closed."
    )
    internal let RetiredBuiltin DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0566",
        DiagnosticSeverity.Error,
        "'{0}' has been retired; {1}"
    )
    internal let LegacyChanTypeClauseSyntax DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0567",
        DiagnosticSeverity.Error,
        "The 'chan T' type-clause spelling has been removed; use 'chan[{0}]' instead."
    )
    internal let AmbiguousImportedTypeReference DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0547",
        DiagnosticSeverity.Error,
        "Type '{0}' is ambiguous between imported '{1}' and imported '{2}'; it would bind '{3}' only because that import comes first. Spell the name qualified, or add an 'import Alias = Namespace.Type', to say which one you mean."
    )

    // ADR-0176 / issue #3897: `rethrow` emits ILOpCode.Rethrow, which the CLR
    // only accepts lexically inside a catch handler, and not inside a `finally`
    // nested between the rethrow and that handler (ECMA-335 III.4.24).
    internal let RethrowOutsideCatchHandler DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0570",
        DiagnosticSeverity.Error,
        "'rethrow' can only appear inside a 'catch' handler — there is no exception being handled here. Use 'throw <expr>' to raise a new exception."
    )

    internal let RethrowInsideNestedFinally DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0571",
        DiagnosticSeverity.Error,
        "'rethrow' cannot appear in a 'finally' clause nested inside the enclosing 'catch' handler — the CLR has left the handler by then. Move the 'rethrow' into the 'catch' body, or 'throw' a captured exception instead."
    )

    // ADR-0177 / issue #3897: a `when` filter is emitted as a CLR filter region,
    // which runs in the exception system's first pass. The CLR forbids
    // suspending there (C# spells the same rule CS7094), and a filter is not a
    // handler, so unreachable-clause analysis follows C#'s CS0160.
    internal let AwaitInsideCatchFilter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0572",
        DiagnosticSeverity.Error,
        "Cannot 'await' inside a 'catch' filter: the filter runs in the CLR's first exception pass, which cannot suspend. Move the awaited work into the 'catch' body."
    )

    internal let UnreachableCatchClause DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0573",
        DiagnosticSeverity.Error,
        "This 'catch' clause is unreachable: an earlier clause catches '{0}', which already covers '{1}'. Reorder the clauses so the more specific one comes first, or give this one a 'when' filter."
    )

    // C# spells the same rule CS0155. G# and C# throw only exceptions, but IL can
    // throw any object. By default, the handlers of C# and G# assemblies get such
    // an object in a RuntimeWrappedException (WrapNonExceptionThrows), so only a
    // clause of that type or of a base of it catches it.
    internal let CatchTypeNotException DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0706",
        DiagnosticSeverity.Error,
        "The type '{0}' of this 'catch' clause is not an exception. Catch 'System.Exception' or a type that derives from it."
    )

    // ADR-0174 D4 / issue #3954: `await` makes the awaiting function
    // suspending, which changes its emitted signature — so it is only legal
    // where inference is allowed to do that. At a boundary the author must say
    // which coloring the fixed signature has.
    internal let AwaitAtSuspensionBoundary DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0574",
        DiagnosticSeverity.Error,
        "'await' makes '{0}' suspending, but its signature is fixed — inference stops at an entry point, an 'open'/'override'/interface member, an accessor, a constructor, an operator, an iterator, a function literal, and an 'unsafe' or 'fixed' body. Move the awaited work into a 'suspend func' (implicitly awaited, 'R') or an 'async func' (an observable 'Task[R]') and call that from here; where the form allows it, declaring this one that way works too."
    )

    internal let AwaitInsideGoOperand DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0576",
        DiagnosticSeverity.Error,
        "Cannot 'await' inside a 'go' operand: the spawn takes the call, and an await nested in its arguments has no place to suspend. Bind the awaited value to a local first, then 'go' the call that uses it."
    )
    internal let AwaitInsideLockBody DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0575",
        DiagnosticSeverity.Error,
        "Cannot 'await' in the body of a 'lock' statement: the monitor is thread-affine and reentrant, so a continuation that resumes on another thread would exit a lock it does not hold. Move the awaited work outside the 'lock' (C# spells the same rule CS1996)."
    )
    internal let ExplicitInterfaceMemberNotOnTypeSurface DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0577",
        DiagnosticSeverity.Error,
        "Type '{0}' has no member '{1}' of its own. '{1}' is declared by the interface '{2}', which '{0}' implements explicitly, so it is not part of the type's own surface. Reach it through an interface-typed receiver instead."
    )

    // Issue #3879 (ADR-0060 amendment): `ref`-returning properties and indexers
    // are restricted to the COMPUTED, read-only forms. Both rules below are
    // declaration-shape rules, reported where the property is bound.
    internal let RefPropertyRequiresComputedGetter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0578",
        DiagnosticSeverity.Error,
        "Property '{0}' cannot return by reference here: a 'ref' return needs a concrete getter with a body to name the storage it aliases. An auto-property's getter only copies out of its backing field, and an abstract or interface slot names no storage at all. Write 'prop {0} ref T {{ get {{ return ref <lvalue> }} }}' or 'prop {0} ref T -> <lvalue>' on a class, struct, or shared block."
    )

    internal let RefPropertyCannotHaveSetter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0579",
        DiagnosticSeverity.Error,
        "Property '{0}' returns by reference, so it cannot declare a '{1}' accessor: a caller writes through the returned reference instead of calling a setter. Drop the '{1}' accessor, or drop the 'ref' from the declaration."
    )

    // Issue #4037: an OPEN instantiation of a constrained generic. The type
    // argument is the enclosing declaration's own type parameter, so the
    // question is not "does this argument satisfy the bound" (GS0152) but
    // "does this parameter's own constraint set IMPLY the bound". C# spells
    // this CS0314 — measured against csc, which reports it at every open
    // position: a base clause, a field type, a local type, an interface list
    // entry and a return type.
    internal let TypeParameterDoesNotForwardConstraint DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0580",
        DiagnosticSeverity.Error,
        "Type parameter '{0}' does not carry the '{2}' constraint that type parameter '{1}' requires, so this instantiation is not valid for every '{0}'. Forward the constraint onto the declaration of '{0}' (C# spells the same rule CS0314)."
    )

    // Issue #4043: a type parameter may be constrained by ANOTHER type
    // parameter (`[TBase, TDerived TBase]`, C#'s `where TDerived : TBase`), so
    // the chain of such bounds must be acyclic. C# spells the same rule CS0454.
    internal let CircularConstraintDependency DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0581",
        DiagnosticSeverity.Error,
        "Circular constraint dependency involving '{0}' and '{1}'. A type parameter cannot, directly or through a chain of type-parameter constraints, be constrained by itself."
    )

    internal let MethodGroupRequiresTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0582",
        DiagnosticSeverity.Error,
        "The {0} '{1}' cannot be used as a value without a target delegate type. Invoke it with '(...)' or convert it to a delegate."
    )
    internal let AttributeConstructorNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0583",
        DiagnosticSeverity.Error,
        "Attribute '{0}' has no constructor that accepts the argument list ({1}). Change the arguments to match one of its constructors (C# spells the same rule CS1729 and CS1503)."
    )
    internal let AttributeConstructorParameterTypeNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0584",
        DiagnosticSeverity.Error,
        "Constructor parameter '{0}' of user-defined attribute '{1}' has type '{2}', which is not a valid attribute parameter type. An attribute constructor parameter must be a primitive, string, System.Type, object, an enum, or a 1-D array thereof (C# spells the same rule CS0181, and reports it on the attribute's declaration rather than on each use)."
    )

    // Issue #4143: the declaration-time analogue of GS0584 / C#'s CS0181.
    // GS0584 is emit's backstop for the same defect ("no candidate
    // constructor projects" once every parameter type is inspected); this
    // fires earlier, once, on the attribute class's own declaration — before
    // any use exists to blame — the same predicate GS0202 uses for argument
    // types (DeclarationBinder.IsValidAttributeParameterType).
    internal let AttributeConstructorParameterInvalidType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0585",
        DiagnosticSeverity.Error,
        "Attribute constructor parameter '{0}' has type '{1}', which is not a valid attribute parameter type. An attribute constructor parameter must be a primitive, string, System.Type, object, an enum, or a 1-D array thereof (C# spells the same rule CS0181)."
    )

    internal let GenericLocalFunctionUnsupportedOwner DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0586",
        DiagnosticSeverity.Error,
        "Generic local function '{0}' requires lexical owner '{1}', whose direct generic-local hosting is not supported. Use a named member or move the helper to a supported non-generic class/struct/interface or top-level context."
    )

    // ADR-0182 / issue #4240: the explicit-extension marker ADR-0165 added
    // (`func extension (r T) M(...)`) is retired — every receiver clause is
    // unconditionally an extension now, so the marker is redundant.
    internal let RetiredExplicitExtensionReceiverModifier DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0587",
        DiagnosticSeverity.Error,
        "The 'extension' keyword before a receiver clause is retired; every receiver clause now declares an extension. Remove 'extension'."
    )

    // Issue #4219 (umbrella remainder): a `ref`-returning function literal
    // (`func (...) ref T { ... }`) is only supported as the direct
    // callable identity of a `let name = func (...) ref T { ... }` local
    // function declaration, reusing the named-function ref-return machinery
    // (issue #4224). Converting it to a delegate/function-type VALUE would
    // need a return-ref-aware synthesized delegate (SynthesizedRefDelegateCache,
    // TypeDefEmitter's Invoke encoding, etc.) — explicitly deferred, not
    // attempted here; see the #4219 PR notes for the full remaining surface.
    internal let RefReturningFunctionLiteralRequiresDirectLocalFunction DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0588",
        DiagnosticSeverity.Error,
        "A 'ref'-returning function cannot be converted to a delegate or function-type value; call it directly instead. A ref-returning function-LITERAL is only supported as 'let name = func (...) ref T {{ ... }}', a directly-callable local function."
    )

    // ADR-0184 / issue #376: the CS8170 analogue. A struct instance member's
    // `this` is implicitly `scoped ref` (its REF-safe-context is the method
    // body), so a reference into the receiver's own instance state would
    // dangle once the caller's copy dies. `@UnscopedRef` is the opt-out.
    // Reported instead of the generic GS0254 whenever the returned reference
    // is rooted at the receiver, because the remedy is receiver-specific.
    internal let UnscopedRefRequiredForInstanceState DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0589",
        DiagnosticSeverity.Error,
        "A struct member cannot return a reference to its own instance state; 'this' is implicitly 'scoped'. Mark the member '@UnscopedRef' (import System.Diagnostics.CodeAnalysis) to allow it."
    )

    // ADR-0184 / issue #376: `@UnscopedRef` only means something on a struct
    // instance member. One descriptor with a free-text reason, following the
    // GS0360 (@MarshalAs) / GS9306 (@ExtensionOwner) convention for "one
    // attribute, many shape rejections".
    internal let UnscopedRefInvalidTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0590",
        DiagnosticSeverity.Error,
        "'@UnscopedRef' {0}."
    )

    // ADR-0184 amendment (caller side) / the CS8156 analogue. The emitter
    // defensively COPIES a value-type receiver into a function-local temp
    // whenever the receiver is a read-only reference and the called member is
    // not itself a `readonly` member — which, since G# has no `readonly func`,
    // is every native G# member. A reference the member returns into its own
    // receiver storage therefore aliases that temp, not the caller's storage.
    // Reported instead of the generic GS0254 because the copy is invisible in
    // the user's source and needs a receiver-specific remedy — the same
    // reasoning that gave GS0589 its own identity in this ADR.
    internal let RefReturnThroughDefensivelyCopiedReceiver DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0591",
        DiagnosticSeverity.Error,
        "Cannot return a reference obtained through a read-only receiver (an 'in' parameter, a 'ref readonly' alias, or a 'ref readonly' result): the receiver is defensively copied into function-local storage before the call, so the returned reference would point into that copy. Use a 'ref' parameter or alias, or return the value instead."
    )

    // ADR-0185: a tuple-destructuring arrow-lambda parameter's pattern
    // `(name1 T1, name2 T2, ...)` binds a tuple-typed argument — and G# has
    // no 1-tuples (the same reason ParseTupleTypeClause treats a lone
    // parenthesized `(T)` as grouping rather than a 1-tuple type). Reported
    // at bind time rather than parse time: the pattern is syntactically
    // well-formed with one element, it just cannot correspond to any real
    // tuple-typed argument.
    internal let DestructuringParameterRequiresAtLeastTwoElements DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0592",
        DiagnosticSeverity.Error,
        "A tuple-destructuring parameter pattern requires at least two elements, but got {0}."
    )

    // ADR-0192 / issue #4301: partial methods. Originally allocated at
    // GS0600-GS0604 (skipping GS0593-GS0596, already claimed on the in-flight
    // native-@GeneratedRegex branch, PR #4326). Renumbered to GS0607-GS0611
    // after rebasing onto main, which had independently landed the native-
    // slice/managed-reference diagnostics (ADR-0189/0190) at GS0600-GS0604 in
    // the meantime — an additive collision git's rebase did not flag.
    internal let PartialModifierNotValidHere DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0607",
        DiagnosticSeverity.Error,
        "'partial' is not valid here; only a 'func' member of a 'partial class' or 'partial struct' (including a 'data class' or 'data struct') may be partial."
    )

    internal let PartialMethodRequiresPartialType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0608",
        DiagnosticSeverity.Error,
        "Partial method '{0}' must be declared inside a 'partial class' or 'partial struct' (including a 'data class' or 'data struct')."
    )
    internal let PartialMethodHasNoImplementation DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0609",
        DiagnosticSeverity.Error,
        "Partial method '{0}' has no implementing part; every partial method declared in G# must be implemented by exactly one part with a body.{1}"
    )
    internal let PartialMethodPartCount DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0610",
        DiagnosticSeverity.Error,
        "Partial method '{0}' must have exactly one signature-only declaring part and one implementing part with a body, but found {1} declaring part(s) and {2} implementing part(s)."
    )
    internal let PartialMethodPartsDisagree DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0611",
        DiagnosticSeverity.Error,
        "Partial declarations of method '{0}' disagree on {1}."
    )

    // Issue #4422: a by-reference argument whose storage type differs from the
    // parameter type only in reference nullability (the C# CS8620/CS8601
    // analogue). The storage location is shared, so the mismatch is reported
    // in the direction a nil can flow through it.
    internal let ByRefArgumentNullabilityMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0612",
        DiagnosticSeverity.Warning,
        "The storage passed to {0} parameter '{1}' has type '{2}', which differs from the parameter type '{3}' in nullability: {4}."
    )

    internal let AttributeNamedArgumentNotFound DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0613",
        DiagnosticSeverity.Error,
        "Named attribute argument '{0}' does not select a constructor parameter or writable public property or field of attribute '{1}'."
    )
    internal let AttributeNamedArgumentTypeMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0614",
        DiagnosticSeverity.Error,
        "Named attribute argument '{0}' of type '{1}' is not assignable to member type '{2}'."
    )
    internal let AttributeNamedMemberInvalidType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0615",
        DiagnosticSeverity.Error,
        "Named attribute member '{0}' has type '{1}', which cannot be encoded in a custom-attribute blob."
    )
    internal let AttributeConstructorArgumentAfterMemberAssignment DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0616",
        DiagnosticSeverity.Error,
        "Attribute constructor arguments must precede property and field assignments."
    )
    internal let SharedClassCannotDeclare DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0617",
        DiagnosticSeverity.Error,
        "Shared class '{0}' cannot declare {1}: every member of a shared class is shared, and it has no instance constructor, finalizer or nested 'shared' block."
    )
    internal let SharedClassModifierConflict DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0618",
        DiagnosticSeverity.Error,
        "'shared' cannot be combined with '{0}': a shared class is neither inheritable nor instantiable."
    )
    internal let SharedClassCannotHaveBaseTypes DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0619",
        DiagnosticSeverity.Error,
        "Shared class '{0}' cannot declare a base class or implement interfaces."
    )
    internal let InvalidAbstractProperty DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0620",
        DiagnosticSeverity.Error,
        "Abstract property '{0}' requires an abstract class, a non-private bodyless accessor list, and no 'open' or explicit-interface modifier."
    )
    internal let PositionalPropertyReplacementRequiresGetter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0621",
        DiagnosticSeverity.Error,
        "Property '{0}' replaces a positional data member and must have a getter so the positional value remains readable."
    )
    internal let PositionalInitializerAfterCompositeElement DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0622",
        DiagnosticSeverity.Error,
        "Positional member '{0}' cannot follow a braced or content initializer because its constructor argument would be evaluated out of source order. Move positional members before composite elements."
    )
    internal let IncompatibleDataPrintMembers DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0623",
        DiagnosticSeverity.Error,
        "Data {0} '{1}' declares 'PrintMembers' with an incompatible shape; it must be an instance method taking one 'StringBuilder' and returning 'bool' with {2} accessibility, not generic, not async or suspending and not by-reference, and marked 'override' exactly when the type has an inherited slot."
    )
    internal let IfLetGuardSplitsInitializer DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0624",
        DiagnosticSeverity.Error,
        "The '&&' after binding '{0}' starts the 'if let' guard, so the initializer ends before it and has type '{1}'. Parenthesize the entire initializer to make the boundary explicit: 'if let {0} = (…)'."
    )
    internal let LetBindingLogicalOr DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0626",
        DiagnosticSeverity.Error,
        "A top-level '||' cannot follow a 'let' binding: only '&&' introduces a guard. If the '||' belongs to the initializer, parenthesize the initializer."
    )
    internal let CannotTakeAddressOfNonLvalue DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9001",
        DiagnosticSeverity.Error,
        "Cannot take address of '{0}': expression is not an lvalue."
    )
    internal let ArgumentMustBePassedByRef DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9002",
        DiagnosticSeverity.Error,
        "Argument {0} to '{1}' must be passed by reference (`&`)."
    )
    internal let VariableNotDefinitelyAssignedForRef DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9003",
        DiagnosticSeverity.Error,
        "Variable '{0}' must be definitely assigned before being passed by `ref`."
    )
    internal let ByRefCannotEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9004",
        DiagnosticSeverity.Error,
        "By-ref value cannot escape: {0}."
    )
    internal let CannotTakeAddressOfConstant DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9005",
        DiagnosticSeverity.Error,
        "Cannot take address of constant '{0}'."
    )
    internal let PointerTypeCannotBeFieldType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9006",
        DiagnosticSeverity.Error,
        "Pointer type '{0}' cannot be used as a field type."
    )
    internal let DuplicateSharedBlock DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9007",
        DiagnosticSeverity.Error,
        "A type may contain at most one 'shared' block."
    )
    internal let FixedPointerCannotEscape DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9008",
        DiagnosticSeverity.Error,
        "Unmanaged pointer '{0}' from a `fixed` statement cannot be captured by a closure; the pin is released when the enclosing `fixed` block exits."
    )
    internal let ReadOnlyArgumentForWritableRef DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9009",
        DiagnosticSeverity.Error,
        "Argument {0} to '{1}' refers to readonly storage and cannot be passed to a writable '{2}' parameter."
    )

    // Issue #4259: a `ref`/`out`/`in` parameter of the enclosing function cannot be
    // captured by a closure — the closure may outlive the caller's argument, and
    // there is no CLR mechanism to keep a managed pointer alive in a heap-allocated
    // display class. Distinct from a `ref`/`var ref` LOCAL alias capture — a separate
    // ParameterSymbol-free capture kind rejected by its own GS9011 (issue #4271).
    internal let RefParameterCannotBeCaptured DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9010",
        DiagnosticSeverity.Error,
        "'{1}' parameter '{0}' cannot be captured by a closure; the closure may outlive the caller's argument."
    )

    // Issue #4271: a `ref`/`var ref` LOCAL alias captured by a closure — the sibling
    // gap #4259/GS9010 deliberately left open (that check matches only ParameterSymbol).
    // A ref-alias local's slot holds a managed pointer; boxing it into a shared heap
    // cell (the mechanism that gives ordinary captured locals write-through semantics)
    // would corrupt the aliasing, so CaptureBoxingRewriter.IsBoxable refuses it and the
    // capture silently falls back to a by-value snapshot instead. Rejected outright,
    // mirroring C#'s CS8175 for the same shape.
    internal let RefLocalAliasCannotBeCaptured DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9011",
        DiagnosticSeverity.Error,
        "Ref-aliasing local '{0}' cannot be captured by a closure; the closure may outlive the storage it aliases."
    )

    // Issue #7344: a closure or method group copies a struct receiver, so a write through it is lost.
    internal let StructReceiverCopyWrite DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9012",
        DiagnosticSeverity.Error,
        "This closure or method group works on a copy of the struct receiver, so the change is lost. Write outside the closure, or change a local copy."
    )

    internal let AnalyzerThrewException DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9300",
        DiagnosticSeverity.Warning,
        "Analyzer '{0}' threw an exception of type '{1}' and was disabled for the remainder of the compilation: {2}"
    )
    internal let AnalyzerAssemblyLoadFailure DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9301",
        DiagnosticSeverity.Error,
        "Analyzer assembly '{0}' could not be used: {1}"
    )
    internal let AnalyzerExceededTimeBudget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9302",
        DiagnosticSeverity.Info,
        "Analyzer '{0}' exceeded its time budget ({1} ms) and was disabled for subsequent runs in this host."
    )
    internal let AnalyzerCoreVersionMismatch DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9303",
        DiagnosticSeverity.Warning,
        "Analyzer assembly '{0}' was built against GSharp.Core '{1}' but the host is '{2}'; loading anyway."
    )
    internal let AnalyzerUnsupportedDiagnosticId DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9304",
        DiagnosticSeverity.Warning,
        "Analyzer '{0}' reported diagnostic '{1}', which is not declared in its SupportedDiagnostics; the diagnostic was suppressed."
    )
    internal let SuppressDiagnosticInvalidId DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9305",
        DiagnosticSeverity.Error,
        "'@SuppressDiagnostic' takes one or more constant string diagnostic identifiers (for example \"GSA0005\"); '{0}' is not one."
    )
    internal let ExtensionOwnerInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9306",
        DiagnosticSeverity.Error,
        "'@ExtensionOwner' {0}."
    )
    internal let NullabilityScopeAnnotationInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9307",
        DiagnosticSeverity.Error,
        "'{0}' {1}."
    )
    internal let CodeFixProviderFailure DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9308",
        DiagnosticSeverity.Warning,
        "Code-fix provider '{0}' failed on diagnostic {1} and gives no fix: {2}"
    )
    internal let ScopedSymbolInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9309",
        DiagnosticSeverity.Error,
        "Invalid scoped symbol annotation: {0}."
    )
    internal let ConditionalInclusionInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9310",
        DiagnosticSeverity.Error,
        "Invalid conditional inclusion: {0}."
    )
    internal let DefinedExpressionInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9311",
        DiagnosticSeverity.Error,
        "'@defined' requires exactly one literal string containing a valid symbol name."
    )
    internal let InvalidConditionalSymbolName DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9312",
        DiagnosticSeverity.Error,
        "Invalid conditional symbol name '{0}'."
    )
    internal let ObliviousMetadataAnnotationInvalid DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9313",
        DiagnosticSeverity.Error,
        "'@ObliviousMetadata' {0}."
    )
    internal let SourceGeneratorExecutionFailure DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9996",
        DiagnosticSeverity.Error,
        "Source generator execution failed: {0}"
    )
    internal let ByteStringRuntime DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0627",
        DiagnosticSeverity.Error,
        "Byte strings require a matching Gsharp.Runtime.Values runtime providing immutable ByteString support."
    )
    internal let InvalidByteStringLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0628",
        DiagnosticSeverity.Error,
        "Invalid byte-string literal: {0}"
    )
    internal let NativeProtocol DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0629",
        DiagnosticSeverity.Error,
        "Native protocol contract: {0}."
    )
    internal let FixedArrayContract DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0630",
        DiagnosticSeverity.Error,
        "Fixed-array ABI contract: {0}."
    )
    internal let NativeSpanType DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0631",
        DiagnosticSeverity.Error,
        "Native CLR span type: {0}."
    )
    internal let InvalidUtf8StringLiteral DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0632",
        DiagnosticSeverity.Error,
        "Invalid UTF-8 span literal: {0}"
    )
    internal let RefOrOutOnIndexerParameter DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0633",
        DiagnosticSeverity.Error,
        "'{0}' is not a legal modifier on indexer parameter '{1}'; only 'in' is allowed on indexer parameters."
    )
    internal let ExecutableWithoutEntryPoint DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0634",
        DiagnosticSeverity.Error,
        "The program has no entry point. Declare 'func Main()', write top-level statements, or set <OutputType>Library</OutputType>.{0}"
    )
    internal let ConstantFloatingConversionOutOfRange DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0635",
        DiagnosticSeverity.Error,
        "Constant value '{0}' cannot be converted to '{1}' because it is NaN or out of range. Use 'unchecked(...)' to convert it with saturation."
    )
    internal let GotoIntoNestedBlock DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0636",
        DiagnosticSeverity.Error,
        "A goto cannot enter a nested block at label '{0}'."
    )
    internal let CannotConvertViaAs DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0637",
        DiagnosticSeverity.Error,
        "Cannot convert type '{0}' to '{1}' via a reference conversion, boxing conversion, unboxing conversion, wrapping conversion, or null type conversion.{2}"
    )
    internal let MovableFixedBufferRequiresFixed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0638",
        DiagnosticSeverity.Error,
        "Cannot take the pointer value of fixed-size buffer '{0}' because its containing storage is movable and not pinned; pin it with a 'fixed' statement or index an element directly ('{0}[i]') (C# spells the same rule CS1666)."
    )
    internal let DeclarationDependencyTooDeep DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0639",
        DiagnosticSeverity.Error,
        "Not enough execution stack to bind declaration dependencies; reduce the attribute dependency chain."
    )
    internal let PropertyInitializerNotSupported DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0640",
        DiagnosticSeverity.Error,
        "Property initializers are not supported. Declare a field ('var {0} T = value') or assign the property in 'init'."
    )
    internal let NullableTypeParameterRequiresKind DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0641",
        DiagnosticSeverity.Error,
        "Cannot use '{0}?' because '{0}' has no proven reference-type or non-nullable value-type kind. Add a class, class?, struct, or unmanaged constraint, or a sufficient reference-class bound. To accept an already nullable type argument, use bare '{0}'."
    )
    internal let InvalidConstructorInitializerTarget DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0642",
        DiagnosticSeverity.Error,
        "Only 'base' is valid after ':' in a constructor initializer. For same-class chaining, use 'convenience init() {{ init(args) }}'."
    )
    internal let TypeArgumentsOnNonGeneric DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0643",
        DiagnosticSeverity.Error,
        "'{0}' is not generic and cannot be used with type arguments."
    )
    internal let UnsupportedCompilerFeatureRequired DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0644",
        DiagnosticSeverity.Error,
        "'{0}' is not supported by the language because it requires compiler feature '{1}'."
    )
    internal let RuntimeAsyncUnsupportedByTargetFramework DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0645",
        DiagnosticSeverity.Error,
        "Runtime Async emission ('/runtime-async+') is not supported by the target framework because its core libraries do not provide 'System.Runtime.CompilerServices.AsyncHelpers' and 'MethodImplOptions.Async' (0x2000). Target '.NET 11' or newer, or disable '/runtime-async+'."
    )
    internal let MethodImplAsyncNotAllowed DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0646",
        DiagnosticSeverity.Error,
        "'MethodImplOptions.Async' (0x2000) cannot be applied manually with '@MethodImpl'; only the compiler's Runtime Async emitter may set this flag."
    )
    internal let MissingAssemblyReference DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0647",
        DiagnosticSeverity.Error,
        "The type '{0}' is defined in an assembly that is not referenced. You must add a reference to assembly '{1}'."
    )
    internal let InvalidUnmanagedCallersOnlyDeclaration DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0648",
        DiagnosticSeverity.Error,
        "Invalid '@UnmanagedCallersOnly' declaration: {0}."
    )
    internal let RequiredMemberNotInitialized DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0651",
        DiagnosticSeverity.Error,
        "Required member '{0}' must be set in the object initializer or by a constructor marked 'SetsRequiredMembers'."
    )
    // ECMA-335 III.3.47: `localloc` is not valid in a filter, catch, finally
    // or fault block (C# spells the same rule CS0255).
    internal let StackAllocInExceptionHandler DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0701",
        DiagnosticSeverity.Error,
        "'stackalloc' cannot be used in a 'catch' filter, a 'catch' body or a 'finally' body. Move the allocation out of the handler."
    )
    internal let ReservedUnderscore DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0703",
        DiagnosticSeverity.Error,
        "'_' is reserved for discards. Use '$$_' to spell the identifier."
    )
    internal let EmptyStatementBlock DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0702",
        DiagnosticSeverity.Warning,
        "Empty '{0}' block. Add the missing code, or a comment that says why nothing is done."
    )
    internal let InvalidInterfaceEventAccessors DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0699",
        DiagnosticSeverity.Error,
        "Interface event '{0}' must not have an explicit interface qualifier, and an accessor list must contain exactly one 'add' and one 'remove', each with a body."
    )
    internal let MissingImportedZeroConstructor DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0704",
        DiagnosticSeverity.Error,
        "Cannot supply a zero value for imported struct '{0}': collection field '{1}' requires a compiler-generated zero constructor. Use 'var x = {0}{{}}' when the struct has no 'init()' of its own, or initialize it explicitly. If the library was built with an older compiler, rebuild it."
    )
    internal let MutationOfLetReceiver DiagnosticDescriptor = DiagnosticDescriptor(
        "GS0707",
        DiagnosticSeverity.Warning,
        "Member '{0}' {1} its receiver. {2} Use 'var' to keep changes."
    )
    internal let FatalCompilerIOError DiagnosticDescriptor = DiagnosticDescriptor(
        "GS9997",
        DiagnosticSeverity.Error,
        "Fatal compiler I/O error: {0}"
    )
}
