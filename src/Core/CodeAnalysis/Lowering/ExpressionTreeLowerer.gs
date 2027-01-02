// <copyright file="ExpressionTreeLowerer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Lowering

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Reflection
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import ReflectionBinder = System.Reflection.Binder
import GSharp.Core.CodeAnalysis
import LanguageBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import System.Linq
import System.Linq.Expressions

/// Issue #2130: lowers lambda-to-`Expression<TDelegate>`
/// conversions into ordinary bound calls to
/// `System.Linq.Expressions.Expression` factory methods.
internal class ExpressionTreeLowerer : NestedFunctionBodyRewriter {
    private var counter int32
    private let mapClrType((Type) -> Type)?

    private init(mapClrType((Type) -> Type)?) {
        this.mapClrType = mapClrType
    }

    protected override func RewriteConversionExpression(node BoundConversionExpression) BoundExpression {
        if IsTreeConversion(node) && node.Expression is BoundFunctionLiteralExpression literal {
            return this.BuildExpressionTreeValue(node.Syntax, literal, node.Type)
        }
        return base.RewriteConversionExpression(node)
    }

    private func BuildExpressionTreeValue(
        syntax SyntaxNode?,
        literal BoundFunctionLiteralExpression,
        targetType TypeSymbol
    ) BoundExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let parameterMap = Dictionary[VariableSymbol, LocalVariableSymbol]()
        for parameter in literal.Function.Parameters {
            let local = LocalVariableSymbol(
                "<>exprParam${this.counter++}",
                isReadOnly: true,
                ParameterExpressionTypeSymbol
            )
            let initializer = BoundClrStaticCallExpression(
                syntax,
                ExpressionParameterMethod,
                ParameterExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    CreateTypeOf(parameter.Type),
                    BoundLiteralExpression(nil, parameter.Name, TypeSymbol.String)
                )
            )
            statements.Add(BoundVariableDeclaration(syntax, local, initializer))
            parameterMap[parameter] = local
        }
        let bodySource = ExtractLambdaBodyExpression(literal.Body)
        let body = this.TranslateExpression(StripImplicitWidening(bodySource), parameterMap)
        let lambda = BoundClrStaticCallExpression(
            syntax,
            ExpressionLambdaMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(LambdaExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                CreateTypeOf(
                    if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out var delegateType) {
                        delegateType
                    } else {
                        TypeSymbol.Error
                    }
                ),
                UpcastToExpression(body),
                BuildParameterArray(
                    literal.Function.Parameters.Select((parameter ParameterSymbol) -> parameterMap[parameter])
                )
            )
        )
        let cast = BoundConversionExpression(syntax, targetType, lambda)
        return BoundBlockExpression(syntax, statements.ToImmutable(), cast)
    }

    private func TranslateExpression(
        expression BoundExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if expression is BoundCallOperationExpression{IsElidedConditionalCall: true} {
            return this.TranslateExpression(BoundDefaultExpression(expression.Syntax, TypeSymbol.Void), parameterMap)
        }
        switch expression {
            case literal is BoundLiteralExpression {
                return BuildLiteralExpressionNode(literal)
            }
            case default_ is BoundDefaultExpression {
                // As C# does, a `default` value is a typed constant. No constant can hold `void` or a ref struct.
                if default_.Type != TypeSymbol.Void && !TypeSymbol.IsByRefLike(default_.Type) {
                    return BuildRuntimeConstant(default_, default_.Type)
                }
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionDefaultMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(DefaultExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](CreateTypeOf(default_.Type))
                )
            }
            case typeOf is BoundTypeOfExpression {
                return BuildRuntimeConstant(typeOf, SystemTypeSymbol)
            }
            case variable is BoundVariableExpression {
                if parameterMap.TryGetValue(variable.Variable, out var parameterLocal) {
                    return WrapNarrowingConversionIfNeeded(
                        BoundVariableExpression(expression.Syntax, parameterLocal),
                        variable.Variable.Type,
                        variable.NarrowedType
                    )
                }
                return WrapNarrowingConversionIfNeeded(
                    BuildCapturedVariableRead(variable),
                    variable.Variable.Type,
                    variable.NarrowedType
                )
            }
            case field is BoundFieldAccessExpression {
                return BuildFieldAccessExpression(field, parameterMap)
            }
            case property is BoundPropertyAccessExpression {
                return BuildPropertyAccessExpression(property, parameterMap)
            }
            case clrProperty is BoundClrPropertyAccessExpression {
                return BuildClrPropertyAccessExpression(clrProperty, parameterMap)
            }
            case index is BoundIndexExpression {
                if index.Target.Type is MapTypeSymbol mapType {
                    return this.BuildMapIndexExpression(index, mapType.KeyType, mapType.ValueType, parameterMap)
                }
                if index.Target.Type == TypeSymbol.String {
                    return BuildImportedInstanceCallExpression(
                        BoundImportedInstanceCallExpression(
                            index.Syntax,
                            index.Target,
                            StringCharsGetter,
                            index.Type,
                            ImmutableArray.Create(index.Index)
                        ),
                        parameterMap
                    )
                }
                if index.Indices.Length > 1 {
                    return BoundClrStaticCallExpression(
                        expression.Syntax,
                        ExpressionArrayAccessMethod,
                        TypeSymbol.FromClrTypeWithoutNullability(
                            typeof(IndexExpression),
                            NullabilityFreeReason.TypeLiteral
                        ),
                        ImmutableArray.Create[BoundExpression](
                            UpcastToExpression(this.TranslateExpression(index.Target, parameterMap)),
                            BuildExpressionArray(
                                index.Indices.Select((i BoundExpression) -> this.TranslateExpression(i, parameterMap))
                            )
                        )
                    )
                }
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionArrayIndexMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(BinaryExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(this.TranslateExpression(index.Target, parameterMap)),
                        UpcastToExpression(this.TranslateExpression(index.Index, parameterMap))
                    )
                )
            }
            case clrIndex is BoundClrIndexExpression {
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionIndexerPropertyMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(IndexExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(this.TranslateExpression(clrIndex.Target, parameterMap)),
                        BoundLiteralExpression(nil, clrIndex.Indexer.Name, TypeSymbol.String),
                        BuildExpressionArray(
                            TranslateArguments(
                                clrIndex.Arguments,
                                Enumerable
                                    .Range(0, clrIndex.Arguments.Length)
                                    .Select(
                                        (index int32) -> MemberLookup
                                            .GetIndexerParameterTypeSymbol(
                                                clrIndex.ConstrainedInterfaceType ?? clrIndex.Target.Type,
                                                clrIndex.Indexer,
                                                index
                                            )
                                            .StripToBareShape()
                                    )
                                    .ToImmutableArray(),
                                parameterMap
                            )
                        )
                    )
                )
            }
            case unary is BoundUnaryExpression {
                return BuildUnaryExpression(unary, parameterMap)
            }
            case binary is BoundBinaryExpression {
                return BuildBinaryExpression(binary, parameterMap)
            }
            case conditional is BoundConditionalExpression {
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionConditionMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(ConditionalExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(this.TranslateExpression(conditional.Condition, parameterMap)),
                        UpcastToExpression(this.TranslateExpression(conditional.WhenTrue, parameterMap)),
                        UpcastToExpression(this.TranslateExpression(conditional.WhenFalse, parameterMap))
                    )
                )
            }
            case isExpression is BoundIsExpression {
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionTypeIsMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(TypeBinaryExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(this.TranslateExpression(isExpression.Expression, parameterMap)),
                        CreateTypeOf(
                            Invariant.Required(
                                isExpression.TargetType,
                                "a simple is-expression has a target type",
                                expression: "isExpression.TargetType"
                            )
                        )
                    )
                )
            }
            case asExpression is BoundAsExpression {
                return BoundClrStaticCallExpression(
                    expression.Syntax,
                    ExpressionTypeAsMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(UnaryExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(this.TranslateExpression(asExpression.Expression, parameterMap)),
                        CreateTypeOf(asExpression.TargetType)
                    )
                )
            }
            case array is BoundArrayCreationExpression {
                return BuildArrayCreationExpression(array, parameterMap)
            }
            case ctor is BoundConstructorCallExpression {
                return BuildUserConstructorExpression(ctor, parameterMap)
            }
            case clrCtor is BoundClrConstructorCallExpression {
                return BuildClrConstructorExpression(clrCtor, parameterMap)
            }
            case conversion is BoundConversionExpression {
                return BuildConversionExpression(conversion, parameterMap)
            }
            case importedInstance is BoundImportedInstanceCallExpression {
                return BuildImportedInstanceCallExpression(importedInstance, parameterMap)
            }
            case importedCall is BoundImportedCallExpression {
                return BuildImportedStaticCallExpression(importedCall, parameterMap)
            }
            case clrStaticCall is BoundClrStaticCallExpression {
                return BuildClrStaticMethodCallExpression(clrStaticCall, parameterMap)
            }
            case userInstanceCall is BoundUserInstanceCallExpression {
                return BuildUserInstanceCallExpression(userInstanceCall, parameterMap)
            }
            case userStaticCall is BoundCallExpression {
                return BuildUserStaticCallExpression(userStaticCall, parameterMap)
            }
            case clrBinary is BoundClrBinaryOperatorExpression {
                return BuildClrBinaryOperatorExpression(clrBinary, parameterMap)
            }
            case clrUnary is BoundClrUnaryOperatorExpression {
                return BuildClrUnaryOperatorExpression(clrUnary, parameterMap)
            }
            case userConversion is BoundClrConversionCallExpression {
                return BuildUserDefinedConversionExpression(userConversion, parameterMap)
            }
            case nestedDelegateLiteral is BoundFunctionLiteralExpression {
                return BuildRuntimeConstant(nestedDelegateLiteral, nestedDelegateLiteral.Type)
            }
            case structLiteral is BoundStructLiteralExpression {
                return this.BuildStructLiteralExpression(structLiteral, parameterMap)
            }
            case block is BoundBlockExpression when BoundStructLiteralExpression.IsStagedConstruction(block) {
                return this.BuildStagedConstructionExpression(block, parameterMap)
            }
            case block is BoundBlockExpression when this.TryBuildObjectInitializerExpression(
                block,
                parameterMap,
                out var objectInitializer
            ) {
                return objectInitializer
            }
            default {
                throw NotSupportedException("Unsupported expression-tree lowering node: ${expression.Kind}.")
            }
        }
    }

    private func BuildLiteralExpressionNode(literal BoundLiteralExpression) BoundExpression {
        if literal.Value == nil && literal.Type == TypeSymbol.Null {
            return BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionConstantUntypedMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(ConstantExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, nil, TypeSymbol.Null))
            )
        }
        return BuildRuntimeConstant(literal, literal.Type)
    }

    private func BuildRuntimeConstant(runtimeValue BoundExpression, runtimeType TypeSymbol) BoundExpression {
        return BoundClrStaticCallExpression(
            runtimeValue.Syntax,
            ExpressionConstantMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(ConstantExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                if runtimeValue is BoundLiteralExpression{Value: nil} {
                    runtimeValue
                } else {
                    BoundConversionExpression(nil, ObjectTypeSymbol, this.RewriteExpression(runtimeValue))
                },
                CreateTypeOf(runtimeType)
            )
        )
    }

    private func BuildCapturedVariableRead(variable BoundVariableExpression) BoundExpression {
        // Capture boxing already rewrites mutable locals to field reads. Globals keep their static field.
        if variable.Variable is GlobalVariableSymbol{IsReadOnly: false} global {
            return BoundClrStaticCallExpression(
                variable.Syntax,
                ExpressionFieldInfoMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    BoundLiteralExpression(nil, nil, TypeSymbol.Null),
                    BoundLiteralExpression(nil, global, ReflectionFieldInfoTypeSymbol)
                )
            )
        }
        return BuildRuntimeConstant(
            if variable.NarrowedType == nil {
                variable
            } else {
                BoundVariableExpression(variable.Syntax, variable.Variable)
            },
            if variable.Variable is ParameterSymbol{IsReceiverParameter: true} {
                this.GetConstructedReceiverType(variable.Variable.Type)
            } else {
                variable.Variable.Type
            }
        )
    }

    private func GetConstructedReceiverType(type TypeSymbol) TypeSymbol {
        if type is not StructSymbol receiver {
            return type
        }
        let enclosing = if receiver.EnclosingTypeArguments.IsDefaultOrEmpty {
            ImmutableArray[TypeSymbol].CastUp(StructSymbol.CollectEnclosingTypeParameters(receiver))
        } else {
            receiver.EnclosingTypeArguments
        }
        let arguments = if receiver.TypeArguments.IsDefaultOrEmpty {
            ImmutableArray[TypeSymbol].CastUp(receiver.DeclaredTypeParameters)
        } else {
            receiver.TypeArguments
        }
        return StructSymbol.ConstructNestedGeneric(receiver, enclosing, arguments, this.mapClrType) ?? receiver
    }

    private func BuildMapIndexExpression(
        index BoundIndexExpression,
        keyType TypeSymbol,
        valueType TypeSymbol,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let value = LocalVariableSymbol("<>exprMap${this.counter++}", isReadOnly: true, ParameterExpressionTypeSymbol)
        let localRead = BoundVariableExpression(index.Syntax, value)
        let declaration = BoundVariableDeclaration(
            index.Syntax,
            value,
            BoundClrStaticCallExpression(
                index.Syntax,
                ExpressionParameterMethod,
                ParameterExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    CreateTypeOf(valueType),
                    BoundLiteralExpression(nil, value.Name, TypeSymbol.String)
                )
            )
        )
        // Dictionary.Item would throw on a miss. Match the native map's TryGetValue read.
        let lookup = BoundClrStaticCallExpression(
            index.Syntax,
            ExpressionCallByNameMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(this.TranslateExpression(index.Target, parameterMap)),
                BoundLiteralExpression(nil, "TryGetValue", TypeSymbol.String),
                BoundLiteralExpression(nil, nil, TypeSymbol.Null),
                BuildExpressionArray(
                    ImmutableArray.Create[BoundExpression](
                        this.TranslateArgument(index.Index, keyType, parameterMap),
                        localRead
                    )
                )
            )
        )
        let body = if valueType == TypeSymbol.String {
            ImmutableArray.Create[BoundExpression](
                BoundClrStaticCallExpression(
                    index.Syntax,
                    ExpressionConditionMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(lookup),
                        UpcastToExpression(localRead),
                        UpcastToExpression(
                            BuildLiteralExpressionNode(
                                BoundLiteralExpression(index.Syntax, string.Empty, TypeSymbol.String)
                            )
                        )
                    )
                )
            )
        } else {
            ImmutableArray.Create[BoundExpression](lookup, localRead)
        }
        return BoundBlockExpression(
            index.Syntax,
            ImmutableArray.Create[BoundStatement](declaration),
            BoundClrStaticCallExpression(
                index.Syntax,
                ExpressionBlockMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BuildParameterArray(ImmutableArray.Create(value)),
                    BuildExpressionArray(body)
                )
            )
        )
    }

    private func BuildFieldAccessExpression(
        field BoundFieldAccessExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if field.Field.IsConst {
            return BuildLiteralExpressionNode(
                BoundLiteralExpression(field.Syntax, field.Field.ConstantValue, field.Type)
            )
        }
        let access = BoundClrStaticCallExpression(
            field.Syntax,
            ExpressionFieldInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                if field.Receiver is {} receiver {
                    UpcastToExpression(this.TranslateExpression(receiver, parameterMap))
                } else {
                    cast[BoundExpression](BoundLiteralExpression(nil, nil, TypeSymbol.Null))
                },
                BoundLiteralExpression(nil, field, ReflectionFieldInfoTypeSymbol)
            )
        )
        return WrapNarrowingConversionIfNeeded(access, GetEffectiveFieldType(field), field.NarrowedType)
    }

    private func BuildPropertyAccessExpression(
        property BoundPropertyAccessExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let access = BoundClrStaticCallExpression(
            property.Syntax,
            ExpressionPropertyInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                if property.Receiver == nil {
                    cast[BoundExpression](BoundLiteralExpression(nil, nil, TypeSymbol.Null))
                } else {
                    UpcastToExpression(this.TranslateExpression(property.Receiver, parameterMap))
                },
                BuildUserPropertyInfoLookup(
                    this.GetConstructedReceiverType(
                        Invariant.Required(
                            property.InterfaceType as TypeSymbol ?? property.StructType ?? property.Receiver?.Type,
                            "a bound property read carries its declaring or receiver construction",
                            expression: "property.InterfaceType as TypeSymbol ?? property.StructType ?? property.Receiver?.Type"
                        )
                    ),
                    property.Property
                )
            )
        )
        return WrapNarrowingConversionIfNeeded(access, GetEffectivePropertyType(property), property.NarrowedType)
    }

    private func BuildClrPropertyAccessExpression(
        property BoundClrPropertyAccessExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let isField = property.Member is FieldInfo
        let access = BoundClrStaticCallExpression(
            property.Syntax,
            if isField { ExpressionFieldInfoMethod } else { ExpressionPropertyAccessorMethod },
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                if property.Receiver == nil {
                    cast[BoundExpression](BoundLiteralExpression(nil, nil, TypeSymbol.Null))
                } else {
                    UpcastToExpression(this.TranslateExpression(property.Receiver, parameterMap))
                },
                BoundLiteralExpression(
                    nil,
                    property,
                    if isField { ReflectionFieldInfoTypeSymbol } else { ReflectionMethodInfoTypeSymbol }
                )
            )
        )
        return WrapNarrowingConversionIfNeeded(access, property.EffectiveDeclaredType, property.NarrowedType)
    }

    private func BuildUnaryExpression(
        unary BoundUnaryExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let operand = UpcastToExpression(this.TranslateExpression(unary.Operand, parameterMap))
        // Issue #5400 / #4974: a synthesized nullable extraction (explicit
        // conversion or smart-cast narrowing unwrap) remains a conversion in
        // expression trees.
        if unary.IsConversionUnwrap || unary.IsNarrowingUnwrap {
            return BoundClrStaticCallExpression(
                unary.Syntax,
                ExpressionConvertMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](operand, CreateTypeOf(unary.Type))
            )
        }
        // Issue #3349: a reference-type null-assertion is pure static annotation
        // — the CLR has no distinct `T?`, so there is nothing to emit. Erase it
        // and hand the operand's own tree through unchanged.
        // `ExpressionTreeRestrictionValidator` has already rejected the two
        // cases that are NOT pure annotation — the nullable VALUE-type case
        // (GS0473), which is a real conversion, and ADR-0186's platform
        // operand, whose assertion lowers to a real runtime check — so
        // anything reaching here is safe to drop.
        if unary.Op.Kind == BoundUnaryOperatorKind.NullAssertion {
            return operand
        }
        if (unary.Op.Kind == BoundUnaryOperatorKind.Negation || unary.Op.Kind == BoundUnaryOperatorKind.Identity) &&
            TryGetSubI4TreePromotion(unary.Type, out var promotedType) {
            let operationName = if unary.Op.Kind == BoundUnaryOperatorKind.Identity {
                "UnaryPlus"
            } else if unary.IsChecked {
                "NegateChecked"
            } else {
                "Negate"
            }
            let operation = BoundClrStaticCallExpression(
                unary.Syntax,
                GetRequiredMethod(typeof(Expression), operationName, typeof(Expression)),
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    BuildTreeNumericConversion(unary.Syntax, operand, promotedType, isChecked: unary.IsChecked)
                )
            )
            return BuildTreeNumericConversion(unary.Syntax, operation, unary.Type, isChecked: unary.IsChecked)
        }
        let method = switch unary.Op.Kind {
            case BoundUnaryOperatorKind.Identity: GetRequiredMethod(typeof(Expression), "UnaryPlus", typeof(Expression))
            case BoundUnaryOperatorKind.Negation: GetRequiredMethod(
                typeof(Expression),
                if unary.IsChecked && IsCheckedArithmeticTreeType(unary.Type) { "NegateChecked" } else { "Negate" },
                typeof(Expression)
            )
            case BoundUnaryOperatorKind.LogicalNegation: GetRequiredMethod(
                typeof(Expression),
                "Not",
                typeof(Expression)
            )
            case BoundUnaryOperatorKind.OnesComplement: GetRequiredMethod(typeof(Expression), "Not", typeof(Expression))
            default: throw NotSupportedException(
                "Unsupported unary operator '${unary.Op.Kind}' in expression-tree lowering."
            )
        }
        return BoundClrStaticCallExpression(
            unary.Syntax,
            method,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create(operand)
        )
    }

    private func BuildBinaryExpression(
        binary BoundBinaryExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if TryGetSubI4TreePromotion(binary.Type, out var promotedType) {
            let operationName string? = switch binary.Op.Kind {
                case BoundBinaryOperatorKind.Sum: if binary.IsChecked { "AddChecked" } else { "Add" }
                case BoundBinaryOperatorKind.Difference: if binary.IsChecked { "SubtractChecked" } else { "Subtract" }
                case BoundBinaryOperatorKind.Product: if binary.IsChecked { "MultiplyChecked" } else { "Multiply" }
                case BoundBinaryOperatorKind.Quotient: "Divide"
                case BoundBinaryOperatorKind.Remainder: "Modulo"
                default: nil
            }
            if operationName != nil {
                let operation = BoundClrStaticCallExpression(
                    binary.Syntax,
                    GetRequiredMethod(typeof(Expression), operationName, typeof(Expression), typeof(Expression)),
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(BinaryExpression),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        BuildTreeNumericConversion(
                            binary.Syntax,
                            this.TranslateExpression(binary.Left, parameterMap),
                            promotedType,
                            isChecked: binary.IsChecked
                        ),
                        BuildTreeNumericConversion(
                            binary.Syntax,
                            this.TranslateExpression(binary.Right, parameterMap),
                            promotedType,
                            isChecked: binary.IsChecked
                        )
                    )
                )
                return BuildTreeNumericConversion(binary.Syntax, operation, binary.Type, isChecked: binary.IsChecked)
            }
        }
        if binary.Op.Kind == BoundBinaryOperatorKind.BitClear {
            let left = UpcastToExpression(this.TranslateExpression(binary.Left, parameterMap))
            let rightNot = BoundClrStaticCallExpression(
                binary.Syntax,
                GetRequiredMethod(typeof(Expression), "Not", typeof(Expression)),
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create(UpcastToExpression(this.TranslateExpression(binary.Right, parameterMap)))
            )
            return BoundClrStaticCallExpression(
                binary.Syntax,
                GetRequiredMethod(typeof(Expression), "And", typeof(Expression), typeof(Expression)),
                TypeSymbol.FromClrTypeWithoutNullability(typeof(BinaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create(left, UpcastToExpression(rightNot))
            )
        }

        // Box a type parameter that is not known to be a reference type.
        // A closed value type cannot compare directly with an object-typed null constant.
        let left = if (
            binary.Op.Kind == BoundBinaryOperatorKind.Equals || binary.Op.Kind == BoundBinaryOperatorKind.NotEquals
        ) &&
            binary.Left.Type is TypeParameterSymbol &&
            NullabilityImportRule.ClassifyArgument(binary.Left.Type) != TypeArgumentKind.Reference &&
            binary.Right.Type == TypeSymbol.Null {
            cast[BoundExpression](BoundConversionExpression(binary.Left.Syntax, ObjectTypeSymbol, binary.Left))
        } else {
            binary.Left
        }
        let leftExpr = UpcastToExpression(this.TranslateExpression(left, parameterMap))
        let rightExpr = UpcastToExpression(this.TranslateExpression(binary.Right, parameterMap))
        // Issue #7309: these widths have their own checked factories. Sub-int32 types are promoted above.
        let isOverflowChecked = binary.IsChecked && IsCheckedArithmeticTreeType(binary.Type)
        let method = switch binary.Op.Kind {
            case BoundBinaryOperatorKind.Sum when binary.Type == TypeSymbol.String: GetRequiredMethod(
                typeof(Expression),
                "Add",
                typeof(Expression),
                typeof(Expression),
                typeof(MethodInfo)
            )
            case BoundBinaryOperatorKind.Sum: GetRequiredMethod(
                typeof(Expression),
                if isOverflowChecked { "AddChecked" } else { "Add" },
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Difference: GetRequiredMethod(
                typeof(Expression),
                if isOverflowChecked { "SubtractChecked" } else { "Subtract" },
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Product: GetRequiredMethod(
                typeof(Expression),
                if isOverflowChecked { "MultiplyChecked" } else { "Multiply" },
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Quotient: GetRequiredMethod(
                typeof(Expression),
                "Divide",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Remainder: GetRequiredMethod(
                typeof(Expression),
                "Modulo",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.ShiftLeft: GetRequiredMethod(
                typeof(Expression),
                "LeftShift",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.ShiftRight: GetRequiredMethod(
                typeof(Expression),
                "RightShift",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.BitwiseAnd: GetRequiredMethod(
                typeof(Expression),
                "And",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.BitwiseOr: GetRequiredMethod(
                typeof(Expression),
                "Or",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.BitwiseXor: GetRequiredMethod(
                typeof(Expression),
                "ExclusiveOr",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Equals: GetRequiredMethod(
                typeof(Expression),
                "Equal",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.NotEquals: GetRequiredMethod(
                typeof(Expression),
                "NotEqual",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Less: GetRequiredMethod(
                typeof(Expression),
                "LessThan",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.LessOrEquals: GetRequiredMethod(
                typeof(Expression),
                "LessThanOrEqual",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.Greater: GetRequiredMethod(
                typeof(Expression),
                "GreaterThan",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.GreaterOrEquals: GetRequiredMethod(
                typeof(Expression),
                "GreaterThanOrEqual",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.LogicalAnd: GetRequiredMethod(
                typeof(Expression),
                "AndAlso",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.LogicalOr: GetRequiredMethod(
                typeof(Expression),
                "OrElse",
                typeof(Expression),
                typeof(Expression)
            )
            case BoundBinaryOperatorKind.NullCoalesce: ExpressionCoalesceMethod
            default: throw NotSupportedException(
                "Unsupported binary operator '${binary.Op.Kind}' in expression-tree lowering."
            )
        }
        if binary.Op.Kind == BoundBinaryOperatorKind.Sum && binary.Type == TypeSymbol.String {
            let concat = GetRequiredMethod(typeof(string), "Concat", typeof(string), typeof(string))
            return BoundClrStaticCallExpression(
                binary.Syntax,
                method,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(BinaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](leftExpr, rightExpr, BuildMethodInfoConstant(concat))
            )
        }
        return BoundClrStaticCallExpression(
            binary.Syntax,
            method,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(BinaryExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create(leftExpr, rightExpr)
        )
    }

    // Expression factories do not implement G# arithmetic at every sub-int32 width.
    private func TryGetSubI4TreePromotion(type TypeSymbol, out promoted TypeSymbol) bool {
        let isLifted = type.TryGetStatedNullableUnderlying(out var underlying)
        let valueType = underlying ?? type
        promoted = if isLifted { NullableLifting.WrapValueTypeNullable(TypeSymbol.Int32) } else { TypeSymbol.Int32 }
        return valueType == TypeSymbol.Int8 ||
            valueType == TypeSymbol.UInt8 ||
            valueType == TypeSymbol.Int16 ||
            valueType == TypeSymbol.UInt16 ||
            valueType == TypeSymbol.Char
    }

    // Native integers are not here. `Expression.AddChecked` finds no operator for them.
    private func IsCheckedArithmeticTreeType(type TypeSymbol) bool {
        type.TryGetStatedNullableUnderlying(out var underlying)
        let valueType = underlying ?? type
        return valueType == TypeSymbol.Int32 ||
            valueType == TypeSymbol.UInt32 ||
            valueType == TypeSymbol.Int64 ||
            valueType == TypeSymbol.UInt64
    }

    // Issue #7309: as C# does, use `ConvertChecked` for a conversion to an integer, `char` or enum from a
    // different numeric type. C# uses `Convert` for native integers and `decimal`, also in `checked`.
    private func IsOverflowCheckableConversion(source TypeSymbol, target TypeSymbol) bool {
        source.TryGetStatedNullableUnderlying(out var sourceUnderlying)
        let from = sourceUnderlying ?? source
        target.TryGetStatedNullableUnderlying(out var targetUnderlying)
        let to = targetUnderlying ?? target
        if from == to {
            return false
        }
        let fromStorage = EnumOperatorTable.GetUnderlyingType(from) ?? from
        let toStorage = EnumOperatorTable.GetUnderlyingType(to) ?? to
        let isFromNumeric = IsCheckedArithmeticTreeType(fromStorage) ||
            TryGetSubI4TreePromotion(fromStorage, out _) ||
            fromStorage == TypeSymbol.Float32 ||
            fromStorage == TypeSymbol.Float64
        return isFromNumeric && (IsCheckedArithmeticTreeType(toStorage) || TryGetSubI4TreePromotion(toStorage, out _))
    }

    private func BuildTreeNumericConversion(
        syntax SyntaxNode?,
        operand BoundExpression,
        target TypeSymbol,
        isChecked bool = false
    ) BoundExpression {
        let method = if isChecked {
            GetRequiredMethod(typeof(Expression), "ConvertChecked", typeof(Expression), typeof(Type))
        } else {
            ExpressionConvertMethod
        }
        return BoundClrStaticCallExpression(
            syntax,
            method,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](UpcastToExpression(operand), CreateTypeOf(target))
        )
    }

    private func BuildArrayCreationExpression(
        array BoundArrayCreationExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if !array.DimensionExpressions.IsDefaultOrEmpty {
            return BoundClrStaticCallExpression(
                array.Syntax,
                ExpressionNewArrayBoundsMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(NewArrayExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    CreateTypeOf(array.ElementType),
                    BuildExpressionArray(
                        array.DimensionExpressions.Select(
                            (dimension BoundExpression) -> this.TranslateExpression(dimension, parameterMap)
                        )
                    )
                )
            )
        }
        let elements = List[BoundExpression](array.Elements.Length)
        for element in array.Elements {
            elements.Add(this.TranslateExpression(StripImplicitWidening(element), parameterMap))
        }
        return BoundClrStaticCallExpression(
            array.Syntax,
            ExpressionNewArrayInitMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(NewArrayExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](CreateTypeOf(array.ElementType), BuildExpressionArray(elements))
        )
    }

    private func BuildStructLiteralExpression(
        structLiteral BoundStructLiteralExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if structLiteral.CopySource is {} copySource {
            return if structLiteral.StructType.IsClass {
                cast[BoundExpression](
                    BoundClrStaticCallExpression(
                        structLiteral.Syntax,
                        ExpressionCallInstanceMethodInfoMethod,
                        TypeSymbol.FromClrTypeWithoutNullability(
                            typeof(MethodCallExpression),
                            NullabilityFreeReason.TypeLiteral
                        ),
                        ImmutableArray.Create[BoundExpression](
                            UpcastToExpression(this.TranslateExpression(copySource, parameterMap)),
                            BuildUserFunctionMethodInfoLookup(
                                structLiteral.Syntax,
                                structLiteral.StructType.DataClassCloneMethod,
                                structLiteral.StructType,
                                BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                            ),
                            BuildExpressionArray(ImmutableArray[BoundExpression].Empty)
                        )
                    )
                )
            } else {
                this.TranslateExpression(copySource, parameterMap)
            }
        }
        if structLiteral.CallsPrimaryConstructor || structLiteral.CallsDataConstructor {
            let arguments = ImmutableArray.CreateBuilder[BoundExpression]()
            let consumed = HashSet[BoundFieldInitializer]()
            let parameters = if structLiteral.CallsPrimaryConstructor {
                structLiteral.StructType.PrimaryConstructorParameters
            } else {
                ImmutableArray[ParameterSymbol].Empty
            }
            for parameter in parameters {
                let initializer = Invariant.Required(
                    structLiteral.GetPrimaryArgument(parameter.Name),
                    "primary literal arguments, including defaults, are prepared during binding",
                    expression: "structLiteral.GetPrimaryArgument(parameter.Name)"
                )
                consumed.Add(initializer)
                arguments.Add(initializer.Value)
            }
            let construction = this.BuildUserConstructorExpression(
                BoundConstructorCallExpression(structLiteral.Syntax, structLiteral.StructType, arguments.ToImmutable()),
                parameterMap
            )
            let bindings = ImmutableArray.CreateBuilder[BoundExpression]()
            for initializer in structLiteral.Initializers {
                if consumed.Contains(initializer) {
                    continue
                }
                let member = if initializer.Property != nil {
                    BuildUserPropertyInfoLookup(structLiteral.StructType, initializer.Property)
                } else {
                    BuildUserFieldInfoLookup(
                        initializer.FieldDeclaringType ?? structLiteral.StructType,
                        initializer.MemberName
                    )
                }
                bindings.Add(
                    BoundClrStaticCallExpression(
                        structLiteral.Syntax,
                        ExpressionBindMethod,
                        TypeSymbol.FromClrTypeWithoutNullability(
                            typeof(MemberAssignment),
                            NullabilityFreeReason.TypeLiteral
                        ),
                        ImmutableArray.Create(
                            member,
                            UpcastToExpression(
                                this.TranslateExpression(StripImplicitWidening(initializer.Value), parameterMap)
                            )
                        )
                    )
                )
            }
            return if bindings.Count == 0 {
                construction
            } else {
                cast[BoundExpression](
                    BoundClrStaticCallExpression(
                        structLiteral.Syntax,
                        ExpressionMemberInitMethod,
                        TypeSymbol.FromClrTypeWithoutNullability(
                            typeof(MemberInitExpression),
                            NullabilityFreeReason.TypeLiteral
                        ),
                        ImmutableArray.Create(construction, BuildMemberBindingArray(bindings))
                    )
                )
            }
        }
        return this.BuildOwningStructLiteralExpression(structLiteral, parameterMap)
    }

    private func BuildStagedConstructionExpression(
        block BoundBlockExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if block.Expression is BoundStructLiteralExpression{CallsPrimaryConstructor: true} literal &&
            literal.StructType is {IsData: true, IsClass: true} {
            let parameters = literal.StructType.PrimaryConstructorParameters
            if parameters.Length == block.Statements.Length && parameters.Length == literal.Initializers.Length {
                let args = ImmutableArray.CreateBuilder[BoundExpression](parameters.Length)
                for var i = 0; i < parameters.Length; i++ {
                    let declaration = cast[BoundVariableDeclaration](block.Statements[i])
                    if literal.GetPrimaryArgument(parameters[i].Name)?.Value is not BoundVariableExpression read ||
                        read.Variable != declaration.Variable ||
                        declaration.Initializer == nil ||
                        IsTreeConversion(declaration.Initializer) {
                        break
                    }
                    args.Add(declaration.Initializer)
                }
                // Inline only when constructor order preserves source evaluation order.
                if args.Count == parameters.Length {
                    return this.BuildUserConstructorExpression(
                        BoundConstructorCallExpression(literal.Syntax, literal.StructType, args.MoveToImmutable()),
                        parameterMap
                    )
                }
            }
        }
        let locals = Dictionary[VariableSymbol, LocalVariableSymbol](parameterMap)
        let factoryStatements = ImmutableArray.CreateBuilder[BoundStatement]()
        let variables = ImmutableArray.CreateBuilder[LocalVariableSymbol]()
        let expressions = ImmutableArray.CreateBuilder[BoundExpression]()
        for declaration BoundVariableDeclaration in block.Statements {
            this.AddDeferredCapture(declaration, locals, variables, factoryStatements, expressions)
        }
        expressions.Add(this.TranslateExpression(block.Expression, locals))
        let tree = BoundClrStaticCallExpression(
            nil,
            ExpressionBlockMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(BlockExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create(BuildParameterArray(variables), BuildExpressionArray(expressions))
        )
        return BoundBlockExpression(nil, factoryStatements.ToImmutable(), tree)
    }

    private func AddDeferredCapture(
        capture BoundVariableDeclaration,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol],
        locals ImmutableArray[LocalVariableSymbol].Builder,
        declarations ImmutableArray[BoundStatement].Builder,
        expressions ImmutableArray[BoundExpression].Builder
    ) {
        let local = LocalVariableSymbol("<>exprParam${this.counter++}", isReadOnly: true, ParameterExpressionTypeSymbol)
        let parameter = BoundClrStaticCallExpression(
            capture.Syntax,
            ExpressionParameterMethod,
            ParameterExpressionTypeSymbol,
            ImmutableArray.Create[BoundExpression](
                CreateTypeOf(capture.Variable.Type),
                BoundLiteralExpression(nil, capture.Variable.Name, TypeSymbol.String)
            )
        )
        declarations.Add(BoundVariableDeclaration(capture.Syntax, local, parameter))
        locals.Add(local)
        expressions.Add(
            BoundClrStaticCallExpression(
                capture.Syntax,
                ExpressionAssignMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    UpcastToExpression(BoundVariableExpression(capture.Syntax, local)),
                    UpcastToExpression(
                        this.TranslateArgument(
                            Invariant.Required(
                                capture.Initializer,
                                "a deferred capture has an initializer",
                                expression: "capture.Initializer"
                            ),
                            capture.Variable.Type,
                            parameterMap
                        )
                    )
                )
            )
        )
        parameterMap[capture.Variable] = local
    }

    private func BuildOwningStructLiteralExpression(
        literal BoundStructLiteralExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let markerCount = literal.StructType.LiteralInitializerMarkerCount
        if !literal.StructType.IsClass &&
            (
                if literal.IsZeroInitialization {
                    !literal.StructType.UsesOwningZeroInitializerConstructor
                } else {
                    literal.StructType.HasExplicitParameterlessLiteralConstructor &&
                        literal.StructType.InstanceFieldInitializers.IsEmpty &&
                        !literal.Initializers.Any(
                            (initializer BoundFieldInitializer) -> initializer.Field?.IsReadOnly == true
                        ) &&
                        !literal
                            .StructType
                            .Fields
                            .All(
                                (field FieldSymbol) -> literal.Initializers.Any(
                                    (initializer BoundFieldInitializer) -> initializer.Field == field
                                )
                            )
                }
            ) {
            return this.BuildZeroStorageStructLiteralExpression(literal, parameterMap)
        }
        var construction BoundExpression
        if markerCount == 0 {
            construction = BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionNewTypeMethod,
                NewExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](CreateTypeOf(literal.Type))
            )
        } else {
            // Literal-only initializers have an assembly-only Boolean marker
            // signature distinct from every authored constructor.
            let constructor = BoundImportedInstanceCallExpression(
                literal.Syntax,
                CreateTypeOf(literal.Type),
                TypeGetConstructorWithBindingFlagsMethod,
                ReflectionConstructorInfoTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BuildBindingFlagsConstant(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic),
                    BoundLiteralExpression(nil, nil, TypeSymbol.Null),
                    BuildTypeArray(Enumerable.Repeat(TypeSymbol.Bool, markerCount)),
                    BoundLiteralExpression(nil, nil, TypeSymbol.Null)
                )
            )
            let markers = Enumerable
                .Range(0, markerCount)
                .Select(
                    (_ int32) -> this.TranslateExpression(
                        BoundLiteralExpression(nil, false, TypeSymbol.Bool),
                        parameterMap
                    )
                )
            construction = BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionNewCtorMethod,
                NewExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](constructor, BuildExpressionArray(markers))
            )
        }
        if literal.Initializers.IsDefaultOrEmpty {
            return construction
        }
        let bindings = ImmutableArray.CreateBuilder[BoundExpression](literal.Initializers.Length)
        for initializer in literal.Initializers {
            if literal.IsZeroInitialization &&
                literal.StructType.ValueStructDefaultCtorIsZeroInitialization &&
                markerCount > 0 &&
                initializer.Field is {} zeroField &&
                MagicCollectionZeroValue.TrySynthesizeInTypeZeroField(
                    literal.Syntax,
                    literal.StructType,
                    zeroField
                ) != nil {
                continue
            }
            let member = if initializer.Field != nil {
                BuildUserFieldInfoLookup(initializer.FieldDeclaringType ?? literal.StructType, initializer.Field.Name)
            } else {
                BuildUserPropertyInfoLookup(
                    literal.StructType,
                    Invariant.Required(
                        initializer.Property,
                        "a literal initializer has a field or property",
                        expression: "initializer.Property"
                    )
                )
            }
            bindings.Add(
                BoundClrStaticCallExpression(
                    literal.Syntax,
                    ExpressionBindMethod,
                    TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(MemberAssignment),
                        NullabilityFreeReason.TypeLiteral
                    ),
                    ImmutableArray.Create[BoundExpression](
                        member,
                        UpcastToExpression(
                            this.TranslateExpression(StripImplicitWidening(initializer.Value), parameterMap)
                        )
                    )
                )
            )
        }
        return BoundClrStaticCallExpression(
            literal.Syntax,
            ExpressionMemberInitMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberInitExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](construction, BuildMemberBindingArray(bindings))
        )
    }

    private func BuildZeroStorageStructLiteralExpression(
        literal BoundStructLiteralExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let defaultValue = BoundClrStaticCallExpression(
            literal.Syntax,
            ExpressionDefaultMethod,
            ExpressionTypeSymbol,
            ImmutableArray.Create[BoundExpression](CreateTypeOf(literal.Type))
        )
        if literal.Initializers.IsDefaultOrEmpty {
            return defaultValue
        }
        let local = LocalVariableSymbol("<>zero${this.counter++}", isReadOnly: true, ParameterExpressionTypeSymbol)
        let declaration = BoundVariableDeclaration(
            literal.Syntax,
            local,
            BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionParameterMethod,
                ParameterExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    CreateTypeOf(literal.Type),
                    BoundLiteralExpression(nil, string.Empty, TypeSymbol.String)
                )
            )
        )
        let localRead = BoundVariableExpression(literal.Syntax, local)
        let expressions = ImmutableArray.CreateBuilder[BoundExpression](literal.Initializers.Length + 2)
        expressions.Add(
            BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionAssignMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](UpcastToExpression(localRead), defaultValue)
            )
        )
        for initializer in literal.Initializers {
            let member BoundExpression = if initializer.Field is {} initField {
                BoundClrStaticCallExpression(
                    literal.Syntax,
                    ExpressionFieldInstanceMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(localRead),
                        BoundLiteralExpression(nil, initField.Name, TypeSymbol.String)
                    )
                )
            } else {
                BoundClrStaticCallExpression(
                    literal.Syntax,
                    ExpressionPropertyInfoMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(localRead),
                        BuildUserPropertyInfoLookup(
                            literal.StructType,
                            Invariant.Required(
                                initializer.Property,
                                "a literal initializer has a field or property",
                                expression: "initializer.Property"
                            )
                        )
                    )
                )
            }
            expressions.Add(
                BoundClrStaticCallExpression(
                    literal.Syntax,
                    ExpressionAssignMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(member),
                        UpcastToExpression(
                            this.TranslateExpression(StripImplicitWidening(initializer.Value), parameterMap)
                        )
                    )
                )
            )
        }
        expressions.Add(localRead)
        return BoundBlockExpression(
            literal.Syntax,
            ImmutableArray.Create[BoundStatement](declaration),
            BoundClrStaticCallExpression(
                literal.Syntax,
                ExpressionBlockMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BuildParameterArray(ImmutableArray.Create(local)),
                    BuildExpressionArray(expressions)
                )
            )
        )
    }

    private func BuildUserConstructorExpression(
        constructor BoundConstructorCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let importedConstructor = if constructor.StructType.UsesConstructorOwnedDataConstruction {
            constructor.StructType.GetDataConstructionConstructor()
        } else {
            nil
        }
        let isImportedAggregate = MetadataTypeSymbolQueries.IsImportedAggregate(constructor.StructType)
        if isImportedAggregate && importedConstructor == nil && constructor.Arguments.IsDefaultOrEmpty {
            return BoundClrStaticCallExpression(
                constructor.Syntax,
                ExpressionNewTypeMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(NewExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](CreateTypeOf(constructor.StructType))
            )
        }
        let ctorInfo = if !isImportedAggregate || importedConstructor != nil {
            cast[BoundExpression](
                BoundLiteralExpression(constructor.Syntax, constructor, ReflectionConstructorInfoTypeSymbol)
            )
        } else {
            BoundImportedInstanceCallExpression(
                constructor.Syntax,
                CreateTypeOf(constructor.StructType),
                TypeGetConstructorMethod,
                ReflectionConstructorInfoTypeSymbol,
                ImmutableArray.Create[BoundExpression](BuildTypeArray(GetArgumentTypes(constructor.Arguments)))
            )
        }
        if HasAnonymousConstructorMembers(constructor) {
            let membersArray = BuildMemberInfoArray(
                constructor.StructType,
                constructor.StructType.PrimaryConstructorParameters
            )
            return BoundClrStaticCallExpression(
                constructor.Syntax,
                ExpressionNewCtorMembersMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(NewExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    ctorInfo,
                    BuildExpressionArray(
                        TranslateArguments(constructor.Arguments, GetArgumentTypes(constructor.Arguments), parameterMap)
                    ),
                    membersArray
                )
            )
        }
        return BoundClrStaticCallExpression(
            constructor.Syntax,
            ExpressionNewCtorMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(NewExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                ctorInfo,
                BuildExpressionArray(
                    TranslateArguments(constructor.Arguments, GetArgumentTypes(constructor.Arguments), parameterMap)
                )
            )
        )
    }

    // Named records do not carry NewExpression.Members. cs2gs marks its named
    // stand-ins for C# anonymous types with a generated-code identifier.
    private func HasAnonymousConstructorMembers(constructor BoundConstructorCallExpression) bool {
        let type = constructor.StructType
        let definition = type.Definition ?? type
        return definition.HasAnonymousConstructorMembers ||
            (
                constructor.SelectedConstructor == nil &&
                    definition.IsClass &&
                    definition.IsData &&
                    definition.HasPrimaryConstructor &&
                    type.PrimaryConstructorParameters.Length == constructor.Arguments.Length &&
                    definition
                        .GetAttributes()
                        .Any(
                            (attribute BoundAttribute) -> MetadataTypeSymbolQueries.HasFullName(
                                attribute.AttributeType,
                                "System.CodeDom.Compiler.GeneratedCodeAttribute"
                            ) &&
                                attribute.GetConstructorArgument(0, "tool")?.Value is "cs2gs:anonymous-type"
                        ) &&
                    type.PrimaryConstructorParameters.All(
                        (parameter ParameterSymbol) -> BoundStructLiteralExpression.GetPrimaryMember(
                            type,
                            parameter.Name
                        ) is PropertySymbol{HasGetter: true} property &&
                            property.Type == parameter.Type
                    )
            )
    }

    private func BuildClrConstructorExpression(
        constructor BoundClrConstructorCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let ctorInfo = BoundLiteralExpression(constructor.Syntax, constructor, ReflectionConstructorInfoTypeSymbol)
        return BoundClrStaticCallExpression(
            constructor.Syntax,
            ExpressionNewCtorMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(NewExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                ctorInfo,
                BuildExpressionArray(
                    TranslateArguments(constructor.Arguments, GetArgumentTypes(constructor.Arguments), parameterMap)
                )
            )
        )
    }

    private func BuildConversionExpression(
        conversion BoundConversionExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        if conversion.Expression is BoundFunctionLiteralExpression nestedLiteral &&
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(conversion.Type, out _) {
            return this.BuildExpressionTreeValue(conversion.Syntax, nestedLiteral, conversion.Type)
        }
        if conversion.Expression is BoundFunctionLiteralExpression ||
            conversion.Expression is BoundMethodGroupExpression ||
            conversion.Expression is BoundClrMethodGroupExpression {
            return BuildRuntimeConstant(conversion, conversion.Type)
        }
        // Issue #5767 (ADR-0219): `Expression.Convert` of a constant floating-point value out of range gives a
        // different value on each runtime. The tree contains the folded value, as the emitted body does.
        if ConstantExpressionEvaluator.TryFoldFloatingConstantConversionToLiteral(conversion, out var folded) {
            return this.TranslateExpression(folded, parameterMap)
        }
        // Issue #7284: a null value that a conversion types is a constant of the target type, as in C#.
        if IsNullConstant(conversion) {
            return BuildRuntimeConstant(BoundLiteralExpression(nil, nil, TypeSymbol.Null), conversion.Type)
        }
        // A change of nullability annotation only is not a node of the tree.
        if !conversion.IsAuthored &&
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(conversion.Expression.Type, conversion.Type) {
            return this.TranslateExpression(conversion.Expression, parameterMap)
        }
        var operand = this.TranslateExpression(conversion.Expression, parameterMap)
        var source = conversion.Expression.Type
        if TryGetDecimalNativeCarrier(source, conversion.Type, out var carrier) {
            operand = BuildTreeNumericConversion(conversion.Syntax, operand, carrier)
            source = carrier
        }
        return BuildTreeNumericConversion(
            conversion.Syntax,
            operand,
            conversion.Type,
            isChecked: conversion.IsChecked && IsOverflowCheckableConversion(source, conversion.Type)
        )
    }

    // Issue #7287: `Expression.Convert` finds no operator between a native integer and `decimal`. As C# does,
    // convert through the 64-bit integer of the same signedness.
    private func TryGetDecimalNativeCarrier(source TypeSymbol, target TypeSymbol, out carrier TypeSymbol) bool {
        let isLifted = source.TryGetStatedNullableUnderlying(out var sourceUnderlying)
        let from = sourceUnderlying ?? source
        target.TryGetStatedNullableUnderlying(out var targetUnderlying)
        let to = targetUnderlying ?? target
        let native = if to == TypeSymbol.Decimal { from } else if from == TypeSymbol.Decimal { to } else { nil }
        let wide = if native == TypeSymbol.NUInt { TypeSymbol.UInt64 } else { TypeSymbol.Int64 }
        carrier = if isLifted { NullableLifting.WrapValueTypeNullable(wide) } else { wide }
        return native == TypeSymbol.NInt || native == TypeSymbol.NUInt
    }

    private func BuildUserDefinedConversionExpression(
        conversion BoundClrConversionCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        var methodInfo BoundExpression
        if conversion.Method != nil {
            methodInfo = BuildConversionMethodInfoConstant(conversion)
        } else {
            let function = conversion.Function ??
                throw NotSupportedException("A same-compilation expression-tree conversion requires a function symbol.")
            methodInfo = BuildUserFunctionMethodInfoLookup(
                conversion.Syntax,
                function,
                conversion.FunctionOwnerType,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
            )
        }
        if conversion.IsLifted && ReturnsValueTypeNullable(conversion) {
            return this.BuildLiftedNullableReturnConversionExpression(conversion, methodInfo, parameterMap)
        }
        let unaryExpressionType = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(UnaryExpression),
            NullabilityFreeReason.TypeLiteral
        )
        let conversionTarget = if !conversion.IsLifted &&
            conversion.Type.TryGetValueNullableUnderlying(out var targetUnderlying) &&
            !ReturnsValueTypeNullable(conversion) {
            targetUnderlying
        } else {
            conversion.Type
        }
        let converted BoundExpression = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionConvertWithMethodMethod,
            unaryExpressionType,
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(this.TranslateExpression(conversion.Source, parameterMap)),
                CreateTypeOf(conversionTarget),
                methodInfo
            )
        )
        return if object.ReferenceEquals(conversionTarget, conversion.Type) {
            converted
        } else {
            cast[BoundExpression](
                BoundClrStaticCallExpression(
                    conversion.Syntax,
                    ExpressionConvertMethod,
                    unaryExpressionType,
                    ImmutableArray.Create[BoundExpression](UpcastToExpression(converted), CreateTypeOf(conversion.Type))
                )
            )
        }
    }

    private func BuildLiftedNullableReturnConversionExpression(
        conversion BoundClrConversionCallExpression,
        methodInfo BoundExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let local = LocalVariableSymbol("<>lift${this.counter++}", isReadOnly: true, ParameterExpressionTypeSymbol)
        let declaration = BoundVariableDeclaration(
            conversion.Syntax,
            local,
            BoundClrStaticCallExpression(
                conversion.Syntax,
                ExpressionParameterMethod,
                ParameterExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    CreateTypeOf(conversion.Source.Type),
                    BoundLiteralExpression(nil, string.Empty, TypeSymbol.String)
                )
            )
        )
        let localRead = BoundVariableExpression(conversion.Syntax, local)
        let assign = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionAssignMethod,
            ExpressionTypeSymbol,
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(localRead),
                UpcastToExpression(this.TranslateExpression(conversion.Source, parameterMap))
            )
        )
        let memberExpressionType = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(MemberExpression),
            NullabilityFreeReason.TypeLiteral
        )
        let hasValue = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionPropertyInstanceMethod,
            memberExpressionType,
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(localRead),
                BoundLiteralExpression(nil, "HasValue", TypeSymbol.String)
            )
        )
        let unwrappedValue = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionPropertyInstanceMethod,
            memberExpressionType,
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(localRead),
                BoundLiteralExpression(nil, "Value", TypeSymbol.String)
            )
        )
        let convertedValue = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionConvertWithMethodMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(unwrappedValue),
                CreateTypeOf(conversion.Type),
                methodInfo
            )
        )
        let defaultResult = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionDefaultMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(DefaultExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](CreateTypeOf(conversion.Type))
        )
        let condition = BoundClrStaticCallExpression(
            conversion.Syntax,
            ExpressionConditionMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(ConditionalExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(hasValue),
                UpcastToExpression(convertedValue),
                UpcastToExpression(defaultResult)
            )
        )
        return BoundBlockExpression(
            conversion.Syntax,
            ImmutableArray.Create[BoundStatement](declaration),
            BoundClrStaticCallExpression(
                conversion.Syntax,
                ExpressionBlockMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BuildParameterArray(ImmutableArray.Create(local)),
                    BuildExpressionArray(ImmutableArray.Create[BoundExpression](assign, condition))
                )
            )
        )
    }

    private func BuildImportedInstanceCallExpression(
        call BoundImportedInstanceCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        return BoundClrStaticCallExpression(
            call.Syntax,
            ExpressionCallInstanceMethodInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(this.TranslateExpression(call.Receiver, parameterMap)),
                BoundLiteralExpression(nil, call, ReflectionMethodInfoTypeSymbol),
                BuildExpressionArray(
                    TranslateClrCallArguments(
                        call.Arguments,
                        call.Method,
                        call.ConstrainedInterfaceType ?? call.Receiver.Type,
                        call.TypeArgumentSymbols,
                        parameterMap
                    )
                )
            )
        )
    }

    private func BuildImportedStaticCallExpression(
        call BoundImportedCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        return BoundClrStaticCallExpression(
            call.Syntax,
            ExpressionCallStaticMethodInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                BoundLiteralExpression(nil, call, ReflectionMethodInfoTypeSymbol),
                BuildExpressionArray(
                    TranslateClrCallArguments(
                        call.Arguments,
                        call.Function.Method,
                        call.StaticContainerType ?? TypeSymbol.Error,
                        call.TypeArgumentSymbols,
                        parameterMap
                    )
                )
            )
        )
    }

    private func BuildClrStaticMethodCallExpression(
        call BoundClrStaticCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        return BoundClrStaticCallExpression(
            call.Syntax,
            ExpressionCallStaticMethodInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                BuildMethodInfoConstant(call.Method),
                BuildExpressionArray(TranslateArguments(call.Arguments, call.Method.GetParameters(), parameterMap))
            )
        )
    }

    private func BuildUserInstanceCallExpression(
        call BoundUserInstanceCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        return BoundClrStaticCallExpression(
            call.Syntax,
            ExpressionCallInstanceMethodInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(this.TranslateExpression(call.Receiver, parameterMap)),
                BoundLiteralExpression(nil, call, ReflectionMethodInfoTypeSymbol),
                BuildExpressionArray(
                    TranslateArguments(
                        call.Arguments,
                        GetCallableParameterTypes(
                            call.Method,
                            call.ConstrainedInterfaceType ?? call.Receiver.Type,
                            call.MethodTypeArguments,
                            this.mapClrType,
                            if call.Method.ExplicitReceiverParameter == nil { 0 } else { 1 }
                        ),
                        parameterMap
                    )
                )
            )
        )
    }

    private func BuildUserStaticCallExpression(
        call BoundCallExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let method = BoundLiteralExpression(nil, call, ReflectionMethodInfoTypeSymbol)
        if call.IsUserConversion {
            return BoundClrStaticCallExpression(
                call.Syntax,
                ExpressionConvertWithMethodMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    UpcastToExpression(this.TranslateExpression(call.Arguments.Single(), parameterMap)),
                    CreateTypeOf(call.Type),
                    method
                )
            )
        }
        return BoundClrStaticCallExpression(
            call.Syntax,
            ExpressionCallStaticMethodInfoMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MethodCallExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                method,
                BuildExpressionArray(
                    TranslateArguments(
                        call.Arguments,
                        GetCallableParameterTypes(
                            call.Function,
                            call.StaticGenericInterfaceOwnerType as TypeSymbol ??
                                call.StaticGenericOwnerType ??
                                call.Function.StaticOwnerType,
                            call.MethodTypeArguments,
                            this.mapClrType,
                            if call.Function.ExplicitReceiverParameter == nil { 0 } else { 1 }
                        ),
                        parameterMap
                    )
                )
            )
        )
    }

    private func BuildClrBinaryOperatorExpression(
        expression BoundClrBinaryOperatorExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let methodName = switch expression.OperatorKind {
            case SyntaxKind.PlusToken: "Add"
            case SyntaxKind.MinusToken: "Subtract"
            case SyntaxKind.StarToken: "Multiply"
            case SyntaxKind.SlashToken: "Divide"
            case SyntaxKind.PercentToken: "Modulo"
            case SyntaxKind.EqualsEqualsToken: "Equal"
            case SyntaxKind.BangEqualsToken: "NotEqual"
            case SyntaxKind.LessToken: "LessThan"
            case SyntaxKind.LessOrEqualsToken: "LessThanOrEqual"
            case SyntaxKind.GreaterToken: "GreaterThan"
            case SyntaxKind.GreaterOrEqualsToken: "GreaterThanOrEqual"
            case SyntaxKind.AmpersandToken: "And"
            case SyntaxKind.PipeToken: "Or"
            case SyntaxKind.HatToken: "ExclusiveOr"
            case SyntaxKind.ShiftLeftToken: "LeftShift"
            case SyntaxKind.ShiftRightToken: "RightShift"
            case SyntaxKind.AmpersandAmpersandToken: "AndAlso"
            case SyntaxKind.PipePipeToken: "OrElse"
            default: throw NotSupportedException("Unsupported CLR binary operator token '${expression.OperatorKind}'.")
        }
        let leftExpr = UpcastToExpression(this.TranslateExpression(expression.Left, parameterMap))
        let rightExpr = UpcastToExpression(this.TranslateExpression(expression.Right, parameterMap))
        let resultType = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(BinaryExpression),
            NullabilityFreeReason.TypeLiteral
        )
        // Issue #2398: same-compilation operators have no MethodInfo until the
        // emitted declaring type exists. Resolve it at runtime from the exact
        // closed owner and substituted parameter signature.
        let operatorMethod = if expression.Method != nil {
            BuildMethodInfoConstant(expression.Method)
        } else {
            BuildUserOperatorMethodInfoLookup(expression)
        }
        // Issue #2373: unlike the arithmetic/bitwise/shift/logical factories,
        // the six relational/equality factories do NOT expose a 3-arg
        // (Expression, Expression, MethodInfo) overload — only a 4-arg
        // (Expression, Expression, bool liftToNull, MethodInfo) overload
        // exists. Roslyn itself always passes `liftToNull: false` for C#'s
        // built-in and user-defined `==`/`!=`/`<`/`<=`/`>`/`>=` operators
        // (confirmed empirically): `IsLifted` becomes true automatically
        // from nullable operand types, but the *result* of a comparison is
        // never itself a nullable/lifted bool, so `liftToNull` is always
        // `false` here, both for nullable and non-nullable operands.
        if ComparisonFactoryMethodNames.Contains(methodName) {
            let comparisonFactory = GetRequiredMethod(
                typeof(Expression),
                methodName,
                typeof(Expression),
                typeof(Expression),
                typeof(bool),
                typeof(MethodInfo)
            )
            return BoundClrStaticCallExpression(
                expression.Syntax,
                comparisonFactory,
                resultType,
                ImmutableArray.Create[BoundExpression](
                    leftExpr,
                    rightExpr,
                    BoundLiteralExpression(nil, false, TypeSymbol.Bool),
                    operatorMethod
                )
            )
        }
        let factory = GetRequiredMethod(
            typeof(Expression),
            methodName,
            typeof(Expression),
            typeof(Expression),
            typeof(MethodInfo)
        )
        return BoundClrStaticCallExpression(
            expression.Syntax,
            factory,
            resultType,
            ImmutableArray.Create[BoundExpression](leftExpr, rightExpr, operatorMethod)
        )
    }

    private func BuildClrUnaryOperatorExpression(
        expression BoundClrUnaryOperatorExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let methodName = switch expression.OperatorKind {
            case SyntaxKind.PlusToken: "UnaryPlus"
            case SyntaxKind.MinusToken: "Negate"
            case SyntaxKind.BangToken: "Not"
            case SyntaxKind.TildeToken: "Not"
            default: throw NotSupportedException("Unsupported CLR unary operator token '${expression.OperatorKind}'.")
        }
        let factory = GetRequiredMethod(typeof(Expression), methodName, typeof(Expression), typeof(MethodInfo))
        return BoundClrStaticCallExpression(
            expression.Syntax,
            factory,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                UpcastToExpression(this.TranslateExpression(expression.Operand, parameterMap)),
                BuildMethodInfoConstant(expression.Method)
            )
        )
    }

    private func TryBuildObjectInitializerExpression(
        block BoundBlockExpression,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol],
        @NotNullWhen(true) out expression BoundExpression?
    ) bool {
        expression = nil
        if !TryMatchObjectInitializer(
            block,
            out var tempVariable,
            out var initializer,
            out var statements,
            out var captures
        ) {
            return false
        }
        if !captures.IsDefaultOrEmpty {
            // Spilled inputs are tree locals, not values evaluated while building
            // the tree. Their assignments retain lexical order on every invocation.
            let scopedMap = Dictionary[VariableSymbol, LocalVariableSymbol](parameterMap)
            let locals = ImmutableArray.CreateBuilder[LocalVariableSymbol](captures.Length)
            let declarations = ImmutableArray.CreateBuilder[BoundStatement](captures.Length)
            let expressions = ImmutableArray.CreateBuilder[BoundExpression](captures.Length + 1)
            for capture in captures {
                this.AddDeferredCapture(capture, scopedMap, locals, declarations, expressions)
            }
            let construction = BoundBlockExpression(
                block.Syntax,
                block.Statements.RemoveRange(0, captures.Length),
                block.Expression
            )
            if !this.TryBuildObjectInitializerExpression(construction, scopedMap, out var result) {
                return false
            }
            expressions.Add(result)
            expression = BoundBlockExpression(
                block.Syntax,
                declarations.MoveToImmutable(),
                BoundClrStaticCallExpression(
                    block.Syntax,
                    ExpressionBlockMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        BuildParameterArray(locals),
                        BuildExpressionArray(expressions)
                    )
                )
            )
            return true
        }
        let translatedInitializer = this.TranslateExpression(initializer, parameterMap)
        if statements.Length == 0 {
            expression = translatedInitializer
            return true
        }
        if translatedInitializer.Type != NewExpressionTypeSymbol {
            return this.TryBuildSequentialObjectInitializer(
                block,
                tempVariable,
                translatedInitializer,
                statements,
                parameterMap,
                out expression
            )
        }
        let bindings = ImmutableArray.CreateBuilder[BoundExpression](statements.Length)
        for statement in statements {
            if statement is not BoundExpressionStatement expressionStatement ||
                !this.TryBuildMemberBinding(
                    expressionStatement.Expression,
                    tempVariable,
                    parameterMap,
                    out var binding
                ) {
                return this.TryBuildSequentialObjectInitializer(
                    block,
                    tempVariable,
                    translatedInitializer,
                    statements,
                    parameterMap,
                    out expression
                )
            }
            bindings.Add(binding)
        }
        expression = BoundClrStaticCallExpression(
            block.Syntax,
            ExpressionMemberInitMethod,
            TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberInitExpression), NullabilityFreeReason.TypeLiteral),
            ImmutableArray.Create[BoundExpression](
                if translatedInitializer.Type == NewExpressionTypeSymbol {
                    translatedInitializer
                } else {
                    cast[BoundExpression](
                        BoundConversionExpression(nil, NewExpressionTypeSymbol, translatedInitializer)
                    )
                },
                BuildMemberBindingArray(bindings)
            )
        )
        return true
    }

    private func TryBuildSequentialObjectInitializer(
        block BoundBlockExpression,
        receiver VariableSymbol,
        initializer BoundExpression,
        statements ImmutableArray[BoundStatement],
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol],
        @NotNullWhen(true) out expression BoundExpression?
    ) bool {
        expression = nil
        let local = LocalVariableSymbol("<>exprParam${this.counter++}", isReadOnly: true, ParameterExpressionTypeSymbol)
        let variable = BoundVariableExpression(block.Syntax, local)
        let parameter = BoundClrStaticCallExpression(
            block.Syntax,
            ExpressionParameterMethod,
            ParameterExpressionTypeSymbol,
            ImmutableArray.Create[BoundExpression](
                CreateTypeOf(receiver.Type),
                BoundLiteralExpression(nil, receiver.Name, TypeSymbol.String)
            )
        )
        let scopedMap = Dictionary[VariableSymbol, LocalVariableSymbol](parameterMap){[receiver] = local}
        let receivers = HashSet[VariableSymbol](){receiver}
        let locals = ImmutableArray.CreateBuilder[LocalVariableSymbol]()
        locals.Add(local)
        let declarations = ImmutableArray.CreateBuilder[BoundStatement]()
        declarations.Add(BoundVariableDeclaration(block.Syntax, local, parameter))
        let expressions = ImmutableArray.CreateBuilder[BoundExpression](statements.Length + 2)
        expressions.Add(
            BoundClrStaticCallExpression(
                block.Syntax,
                ExpressionAssignMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](UpcastToExpression(variable), UpcastToExpression(initializer))
            )
        )
        for statement in statements {
            if statement is not BoundExpressionStatement update {
                return false
            }
            var assignment = update.Expression
            while assignment is BoundBlockExpression spilled {
                for statementInSpill in spilled.Statements {
                    if !(statementInSpill is BoundVariableDeclaration{Initializer: {} capturedValue} capture) ||
                        capture.Syntax is VariableDeclarationSyntax {
                        return false
                    }
                    // The spiller can capture the initializer receiver before a value.
                    // Retain that alias without accepting updates to unrelated receivers.
                    if ReferencesReceiver(capturedValue, receivers) {
                        receivers.Add(capture.Variable)
                    }
                    this.AddDeferredCapture(capture, scopedMap, locals, declarations, expressions)
                }
                assignment = spilled.Expression
            }
            let target BoundExpression? = switch assignment {
                case field is BoundFieldAssignmentExpression when field.Receiver != nil &&
                    receivers.Contains(field.Receiver) ||
                    ReferencesReceiver(field.ReceiverExpression, receivers): this.BuildFieldAccessExpression(
                        BoundFieldAccessExpression(
                            field.Syntax,
                            field.ReceiverExpression ??
                                BoundVariableExpression(field.Syntax, field.Receiver ?? receiver),
                            BoundNodeForm.DeclaringType(field),
                            field.Field
                        ),
                        scopedMap
                    )
                case property is BoundPropertyAssignmentExpression when ReferencesReceiver(
                    property.Receiver,
                    receivers
                ): this
                    .BuildPropertyAccessExpression(
                        BoundPropertyAccessExpression(
                            property.Syntax,
                            property.Receiver,
                            property.StructType,
                            property.Property
                        ),
                        scopedMap
                    )
                case clrProperty is BoundClrPropertyAssignmentExpression when ReferencesReceiver(
                    clrProperty.Receiver,
                    receivers
                ): this
                    .BuildClrPropertyAccessExpression(
                        BoundClrPropertyAccessExpression(
                            clrProperty.Syntax,
                            clrProperty.Receiver,
                            clrProperty.Member,
                            clrProperty.Type
                        ),
                        scopedMap
                    )
                default: default(BoundExpression?)
            }
            let value BoundExpression? = switch assignment {
                case field is BoundFieldAssignmentExpression: field.Value
                case property is BoundPropertyAssignmentExpression: property.Value
                case clrProperty is BoundClrPropertyAssignmentExpression: clrProperty.Value
                default: default(BoundExpression?)
            }
            if target == nil || value == nil {
                return false
            }
            expressions.Add(
                BoundClrStaticCallExpression(
                    update.Syntax,
                    ExpressionAssignMethod,
                    ExpressionTypeSymbol,
                    ImmutableArray.Create[BoundExpression](
                        UpcastToExpression(target),
                        UpcastToExpression(this.TranslateExpression(value, scopedMap))
                    )
                )
            )
        }
        expressions.Add(variable)
        expression = BoundBlockExpression(
            block.Syntax,
            declarations.ToImmutable(),
            BoundClrStaticCallExpression(
                block.Syntax,
                ExpressionBlockMethod,
                ExpressionTypeSymbol,
                ImmutableArray.Create[BoundExpression](BuildParameterArray(locals), BuildExpressionArray(expressions))
            )
        )
        return true
    }

    private func TryBuildMemberBinding(
        expression BoundExpression,
        receiver VariableSymbol,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol],
        @NotNullWhen(true) out binding BoundExpression?
    ) bool {
        binding = switch expression {
            case field is BoundFieldAssignmentExpression when ReferencesReceiver(
                field,
                receiver
            ): BoundClrStaticCallExpression(
                field.Syntax,
                ExpressionBindMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberAssignment), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    BuildUserFieldInfoLookup(BoundNodeForm.DeclaringType(field), field.Field.Name),
                    UpcastToExpression(this.TranslateExpression(StripImplicitWidening(field.Value), parameterMap))
                )
            )
            case property is BoundPropertyAssignmentExpression when ReferencesReceiver(
                property.Receiver,
                receiver
            ): BoundClrStaticCallExpression(
                property.Syntax,
                ExpressionBindMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(MemberAssignment), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](
                    BuildUserPropertyInfoLookup(
                        Invariant.Required(
                            property.StructType ?? property.Receiver?.Type,
                            "a property assignment has an expression-tree owner type",
                            expression: "property.StructType ?? property.Receiver?.Type"
                        ),
                        property.Property
                    ),
                    UpcastToExpression(this.TranslateExpression(StripImplicitWidening(property.Value), parameterMap))
                )
            )
            default: default(BoundClrStaticCallExpression?)
        }
        return binding != nil
    }

    private func TranslateArguments(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) ImmutableArray[BoundExpression] {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        for var i = 0; i < arguments.Length; i++ {
            let expectedType = if i < parameters.Length {
                ClrNullability.GetParameterTypeSymbol(parameters[i]).StripToBareShape()
            } else {
                default(TypeSymbol?)
            }

            builder.Add(this.TranslateArgument(arguments[i], expectedType, parameterMap))
        }
        return builder.MoveToImmutable()
    }

    private func TranslateArguments(
        arguments ImmutableArray[BoundExpression],
        parameterTypes ImmutableArray[TypeSymbol],
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) ImmutableArray[BoundExpression] {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        for var i = 0; i < arguments.Length; i++ {
            let expectedType = if i < parameterTypes.Length { parameterTypes[i] } else { default(TypeSymbol?) }
            builder.Add(this.TranslateArgument(arguments[i], expectedType, parameterMap))
        }
        return builder.MoveToImmutable()
    }

    private func TranslateClrCallArguments(
        arguments ImmutableArray[BoundExpression],
        method MethodInfo,
        owner TypeSymbol,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) ImmutableArray[BoundExpression] {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        for var i = 0; i < arguments.Length; i++ {
            let parameterType = MemberLookup.GetClrMethodParameterTypeSymbol(owner, method, i, methodTypeArguments)
            builder.Add(this.TranslateArgument(arguments[i], parameterType.StripToBareShape(), parameterMap))
        }
        return builder.MoveToImmutable()
    }

    private func TranslateArgument(
        argument BoundExpression,
        expectedType TypeSymbol?,
        parameterMap Dictionary[VariableSymbol, LocalVariableSymbol]
    ) BoundExpression {
        let argument = StripImplicitWidening(argument)
        let expectedType = if IsTreeConversion(argument) { argument.Type } else { expectedType }
        if expectedType != nil &&
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(expectedType, out _) &&
            (
                argument is BoundFunctionLiteralExpression ||
                    argument is BoundConversionExpression &&
                    argument.Expression is BoundFunctionLiteralExpression
            ) {
            let lambda = if argument is BoundFunctionLiteralExpression directLambda {
                directLambda
            } else {
                cast[BoundFunctionLiteralExpression]((cast[BoundConversionExpression](argument)).Expression)
            }
            let nested = this.BuildExpressionTreeValue(argument.Syntax, lambda, expectedType)
            return BoundClrStaticCallExpression(
                argument.Syntax,
                ExpressionQuoteMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create(UpcastToExpression(nested))
            )
        }
        if expectedType != nil &&
            IsDelegateLike(expectedType) &&
            (
                argument is BoundFunctionLiteralExpression ||
                    argument is BoundConversionExpression &&
                    (
                        argument.Expression is BoundFunctionLiteralExpression ||
                            argument.Expression is BoundMethodGroupExpression ||
                            argument.Expression is BoundClrMethodGroupExpression
                    ) ||
                    argument is BoundMethodGroupExpression ||
                    argument is BoundClrMethodGroupExpression
            ) {
            let converted = if argument.Type == expectedType {
                argument
            } else {
                cast[BoundExpression](BoundConversionExpression(argument.Syntax, expectedType, argument))
            }
            return BuildRuntimeConstant(converted, expectedType)
        }
        if expectedType != nil && argument.Type == TypeSymbol.Null && argument is BoundLiteralExpression {
            return BuildRuntimeConstant(argument, expectedType)
        }
        let translated = this.TranslateExpression(argument, parameterMap)
        if expectedType != nil &&
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(argument.Type, expectedType) &&
            !Conversion.IsRepresentationPreservingImplicit(argument.Type, expectedType) {
            let conversion = Conversion.Classify(argument.Type, expectedType)
            if conversion.IsImplicit && !conversion.IsStructuralProjection {
                return WrapNarrowingConversionIfNeeded(translated, argument.Type, expectedType)
            }
        }
        return translated
    }

    shared {
        // Issue #7284: a factory takes an operand that is assignable to its slot. As C# does, omit an implicit
        // widening there: an argument, an array element, a member value and a lambda body.
        private func StripImplicitWidening(node BoundExpression) BoundExpression {
            var current = node
            while current is BoundConversionExpression{IsAuthored: false} conversion &&
                conversion.Expression.Type != TypeSymbol.Null &&
                conversion.Expression is not BoundFunctionLiteralExpression &&
                conversion.Expression is not BoundMethodGroupExpression &&
                conversion.Expression is not BoundClrMethodGroupExpression &&
                !IsNullConstant(conversion) &&
                Conversion.IsRepresentationPreservingImplicit(conversion.Expression.Type, conversion.Type) {
                current = conversion.Expression
            }
            return current
        }

        private func IsNullConstant(conversion BoundConversionExpression) bool -> switch conversion.Expression {
            case literal is BoundLiteralExpression: literal.Value == nil && literal.Type == TypeSymbol.Null
            case value is BoundDefaultExpression:
            Conversion.IsNullDefault(value.Type) &&
                Conversion.IsRepresentationPreservingImplicit(value.Type, conversion.Type)
            case inner is BoundConversionExpression:
            IsNullConstant(inner) && Conversion.IsRepresentationPreservingImplicit(inner.Type, conversion.Type)
            default: false
        }

        internal func IsTreeConversion(node BoundExpression?) bool -> node is BoundConversionExpression{
            Expression: BoundFunctionLiteralExpression
        } conversion &&
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(conversion.Type, out _)

        private let SystemTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(Type),
            NullabilityFreeReason.TypeLiteral
        )
        private let ObjectTypeSymbol TypeSymbol = TypeSymbol.Object
        private let BindingFlagsTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(BindingFlags),
            NullabilityFreeReason.TypeLiteral
        )
        private let ReflectionConstructorInfoTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(ConstructorInfo),
            NullabilityFreeReason.TypeLiteral
        )
        private let ReflectionFieldInfoTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(FieldInfo),
            NullabilityFreeReason.TypeLiteral
        )
        private let ReflectionMethodInfoTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(MethodInfo),
            NullabilityFreeReason.TypeLiteral
        )
        private let ReflectionPropertyInfoTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(PropertyInfo),
            NullabilityFreeReason.TypeLiteral
        )
        private let ReflectionMemberInfoTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(MemberInfo),
            NullabilityFreeReason.TypeLiteral
        )
        private let ExpressionTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(Expression),
            NullabilityFreeReason.TypeLiteral
        )
        private let MemberBindingTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(MemberBinding),
            NullabilityFreeReason.TypeLiteral
        )
        private let NewExpressionTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(NewExpression),
            NullabilityFreeReason.TypeLiteral
        )
        private let ParameterExpressionTypeSymbol TypeSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(ParameterExpression),
            NullabilityFreeReason.TypeLiteral
        )
        private let ExpressionParameterMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Parameter",
            typeof(Type),
            typeof(string)
        )
        private let ExpressionConstantMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Constant",
            typeof(object),
            typeof(Type)
        )
        private let ExpressionConstantUntypedMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Constant",
            typeof(object)
        )
        private let ExpressionFieldInstanceMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Field",
            typeof(Expression),
            typeof(string)
        )
        private let ExpressionFieldInfoMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Field",
            typeof(Expression),
            typeof(FieldInfo)
        )
        private let ExpressionPropertyInstanceMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Property",
            typeof(Expression),
            typeof(string)
        )
        private let ExpressionPropertyInfoMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Property",
            typeof(Expression),
            typeof(PropertyInfo)
        )
        private let ExpressionPropertyAccessorMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Property",
            typeof(Expression),
            typeof(MethodInfo)
        )
        private let ExpressionIndexerPropertyMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Property",
            typeof(Expression),
            typeof(string),
            typeof([]Expression)
        )
        private let StringCharsGetter MethodInfo = GetRequiredMethod(typeof(string), "get_Chars", typeof(int32))
        private let ExpressionCallByNameMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Call",
            typeof(Expression),
            typeof(string),
            typeof([]Type),
            typeof([]Expression)
        )

        private let ExpressionCallInstanceMethodInfoMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Call",
            typeof(Expression),
            typeof(MethodInfo),
            typeof([]Expression)
        )
        private let ExpressionCallStaticMethodInfoMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Call",
            typeof(MethodInfo),
            typeof([]Expression)
        )
        private let ExpressionLambdaMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Lambda",
            typeof(Type),
            typeof(Expression),
            typeof([]ParameterExpression)
        )
        private let ExpressionQuoteMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Quote",
            typeof(Expression)
        )
        private let ExpressionConvertMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Convert",
            typeof(Expression),
            typeof(Type)
        )
        private let ExpressionConvertWithMethodMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Convert",
            typeof(Expression),
            typeof(Type),
            typeof(MethodInfo)
        )
        private let ExpressionTypeAsMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "TypeAs",
            typeof(Expression),
            typeof(Type)
        )
        private let ExpressionTypeIsMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "TypeIs",
            typeof(Expression),
            typeof(Type)
        )
        private let ExpressionConditionMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Condition",
            typeof(Expression),
            typeof(Expression),
            typeof(Expression)
        )
        private let ExpressionCoalesceMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Coalesce",
            typeof(Expression),
            typeof(Expression)
        )
        private let ExpressionNewTypeMethod MethodInfo = GetRequiredMethod(typeof(Expression), "New", typeof(Type))
        private let ExpressionNewCtorMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "New",
            typeof(ConstructorInfo),
            typeof([]Expression)
        )
        private let ExpressionNewCtorMembersMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "New",
            typeof(ConstructorInfo),
            typeof(IEnumerable[Expression]),
            typeof(IEnumerable[MemberInfo])
        )
        private let ExpressionMemberInitMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "MemberInit",
            typeof(NewExpression),
            typeof([]MemberBinding)
        )
        private let ExpressionBindMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Bind",
            typeof(MemberInfo),
            typeof(Expression)
        )
        private let ExpressionAssignMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Assign",
            typeof(Expression),
            typeof(Expression)
        )
        private let ExpressionBlockMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "Block",
            typeof(IEnumerable[ParameterExpression]),
            typeof(IEnumerable[Expression])
        )
        private let ExpressionNewArrayInitMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "NewArrayInit",
            typeof(Type),
            typeof([]Expression)
        )
        private let ExpressionNewArrayBoundsMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "NewArrayBounds",
            typeof(Type),
            typeof([]Expression)
        )
        private let ExpressionArrayIndexMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "ArrayIndex",
            typeof(Expression),
            typeof(Expression)
        )
        private let ExpressionArrayAccessMethod MethodInfo = GetRequiredMethod(
            typeof(Expression),
            "ArrayAccess",
            typeof(Expression),
            typeof([]Expression)
        )
        private let ExpressionDefaultMethod MethodInfo = GetRequiredMethod(typeof(Expression), "Default", typeof(Type))
        private let TypeGetConstructorMethod MethodInfo = GetRequiredMethod(
            typeof(Type),
            "GetConstructor",
            typeof([]Type)
        )
        private let TypeGetConstructorWithBindingFlagsMethod MethodInfo = GetRequiredMethod(
            typeof(Type),
            "GetConstructor",
            typeof(BindingFlags),
            typeof(ReflectionBinder),
            typeof([]Type),
            typeof([]ParameterModifier)
        )
        private let TypeGetFieldMethod MethodInfo = GetRequiredMethod(
            typeof(Type),
            "GetField",
            typeof(string),
            typeof(BindingFlags)
        )
        private let TypeGetMethodByParameterTypesMethod MethodInfo = GetRequiredMethod(
            typeof(Type),
            "GetMethod",
            typeof(string),
            typeof(BindingFlags),
            typeof(ReflectionBinder),
            typeof([]Type),
            typeof([]ParameterModifier)
        )
        private let TypeGetPropertyMethod MethodInfo = GetRequiredMethod(
            typeof(Type),
            "GetProperty",
            typeof(string),
            typeof(BindingFlags)
        )

        // Issue #2373: unlike the arithmetic/bitwise/shift/logical factories,
        // System.Linq.Expressions.Expression's six relational/equality factories
        // (Equal/NotEqual/LessThan/LessThanOrEqual/GreaterThan/GreaterThanOrEqual)
        // do NOT expose a 3-arg (Expression, Expression, MethodInfo) overload —
        // only a 4-arg (Expression, Expression, bool liftToNull, MethodInfo)
        // overload exists. See BuildClrBinaryOperatorExpression.
        private let ComparisonFactoryMethodNames HashSet[string] = HashSet[string](StringComparer.Ordinal){
            "Equal",
            "NotEqual",
            "LessThan",
            "LessThanOrEqual",
            "GreaterThan",
            "GreaterThanOrEqual"
        }

        func Lower(program BoundProgram, mapClrType((Type) -> Type)? = nil) BoundProgram {
            let lowerer = ExpressionTreeLowerer(mapClrType)
            var changed = false
            var functions ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder? = nil
            // Issue #4663: deterministic order, never identity-hash order.
            for pair in BoundProgramOrder.Functions(program) {
                let newBody = cast[BoundBlockStatement](lowerer.RewriteStatement(pair.Value))
                if !object.ReferenceEquals(newBody, pair.Value) {
                    functions ??= program.Functions.ToBuilder()
                    functions[pair.Key] = newBody
                    changed = true
                }
            }
            let statement = cast[BoundBlockStatement](lowerer.RewriteStatement(program.Statement))
            changed |= !object.ReferenceEquals(statement, program.Statement)
            var initializers ImmutableDictionary[(Owner Symbol, Static bool), BoundInitializationPlan].Builder? = nil
            // Issue #4663: deterministic order, never identity-hash order.
            for pair in BoundProgramOrder.Initializers(program) {
                let rewritten = pair.Value.Rewrite(lowerer.RewriteExpression, lowerer.RewriteStatement)
                if !object.ReferenceEquals(rewritten, pair.Value) {
                    initializers ??= program.Initializers.ToBuilder()
                    initializers[pair.Key] = rewritten
                    changed = true
                }
            }
            if !changed {
                return program
            }
            return BoundProgram(
                program.EntryPointPackage,
                program.Packages,
                program.Diagnostics,
                functions?.ToImmutable() ?? program.Functions,
                program.EntryPoint,
                statement,
                program.Structs,
                program.Interfaces,
                program.Enums,
                program.Globals,
                program.Delegates
            ){
                Initializers = initializers?.ToImmutable() ?? program.Initializers,
                Imports = program.Imports,
                FriendAssemblies = program.FriendAssemblies,
                AssemblyAttributes = program.AssemblyAttributes,
                ModuleAttributes = program.ModuleAttributes,
                ConsumerAssemblyName = program.ConsumerAssemblyName,
                HasExplicitConsumerAssemblyName = program.HasExplicitConsumerAssemblyName,
                NativeProtocols = program.NativeProtocols
            }
        }

        private func BuildMethodInfoConstant(method MethodInfo) BoundExpression -> BoundLiteralExpression(
            nil,
            method,
            ReflectionMethodInfoTypeSymbol
        )

        private func BuildConversionMethodInfoConstant(conversion BoundClrConversionCallExpression) BoundExpression {
            let method = Invariant.Required(
                conversion.Method,
                "an imported conversion carries a CLR method",
                expression: "conversion.Method"
            )
            let source = UnwrapConversionOwnerType(conversion.Source.Type)
            let target = UnwrapConversionOwnerType(conversion.Type)
            return if method.DeclaringType is {IsGenericTypeDefinition: true} ||
                ConversionClassifier.NeedsSymbolicConversion(source) ||
                ConversionClassifier.NeedsSymbolicConversion(target) {
                BoundLiteralExpression(nil, conversion, ReflectionMethodInfoTypeSymbol)
            } else {
                BuildMethodInfoConstant(method)
            }
        }

        private func UnwrapConversionOwnerType(type TypeSymbol) TypeSymbol -> type
            .UnwrapAnyNullabilityAndAnnotation()
            .StripReferenceNullability(deep: false)

        private func ReturnsValueTypeNullable(
            conversion BoundClrConversionCallExpression
        ) bool -> MethodBodyEmitter.ReturnsValueTypeNullable(conversion)

        private func BuildUserOperatorMethodInfoLookup(expression BoundClrBinaryOperatorExpression) BoundExpression {
            let function = expression.Function ??
                throw NotSupportedException("A same-compilation expression-tree operator requires a function symbol.")
            return BuildUserFunctionMethodInfoLookup(
                expression.Syntax,
                function,
                expression.FunctionOwnerType,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
            )
        }

        private func BuildUserFunctionMethodInfoLookup(
            syntax SyntaxNode?,
            function FunctionSymbol,
            functionOwnerType StructSymbol?,
            flags BindingFlags
        ) BoundExpression {
            let ownerType = functionOwnerType ??
                function.StaticOwnerType as StructSymbol ??
                throw NotSupportedException("Function '${function.Name}' has no same-compilation declaring type.")
            let parameterTypes = ImmutableArray.CreateBuilder[TypeSymbol](function.Parameters.Length)
            for parameter in function.Parameters {
                parameterTypes.Add(ownerType.SubstituteMemberType(parameter.Type)!!)
            }
            return BoundImportedInstanceCallExpression(
                syntax,
                CreateTypeOf(ownerType),
                TypeGetMethodByParameterTypesMethod,
                ReflectionMethodInfoTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BoundLiteralExpression(nil, function.Name, TypeSymbol.String),
                    BuildBindingFlagsConstant(flags),
                    BoundLiteralExpression(nil, nil, TypeSymbol.Null),
                    BuildTypeArray(parameterTypes.MoveToImmutable()),
                    BoundLiteralExpression(nil, nil, TypeSymbol.Null)
                )
            )
        }

        private func BuildUserFieldInfoLookup(ownerType TypeSymbol, memberName string) BoundExpression {
            return BoundImportedInstanceCallExpression(
                nil,
                CreateTypeOf(ownerType),
                TypeGetFieldMethod,
                ReflectionFieldInfoTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BoundLiteralExpression(nil, memberName, TypeSymbol.String),
                    BuildBindingFlagsConstant(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                )
            )
        }

        private func BuildUserPropertyInfoLookup(receiverType TypeSymbol, property PropertySymbol) BoundExpression {
            TypeMemberModel.TryGetPropertyWithOwner(
                receiverType,
                property,
                out var effectiveProperty,
                out var ownerType
            )
            return BoundImportedInstanceCallExpression(
                nil,
                CreateTypeOf(
                    Invariant.Required(ownerType, "the bound property owner was found", expression: "ownerType")
                ),
                TypeGetPropertyMethod,
                ReflectionPropertyInfoTypeSymbol,
                ImmutableArray.Create[BoundExpression](
                    BoundLiteralExpression(
                        nil,
                        Invariant
                            .Required(
                                effectiveProperty,
                                "the bound property was found",
                                expression: "effectiveProperty"
                            )
                            .Name,
                        TypeSymbol.String
                    ),
                    BuildBindingFlagsConstant(
                        BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
                    )
                )
            )
        }

        private func CreateTypeOf(type TypeSymbol) BoundExpression -> BoundTypeOfExpression(nil, type, SystemTypeSymbol)

        private func WrapNarrowingConversionIfNeeded(
            expression BoundExpression,
            declaredType TypeSymbol,
            narrowedType TypeSymbol?
        ) BoundExpression {
            if narrowedType == nil ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(declaredType, narrowedType) {
                return expression
            }
            return BoundClrStaticCallExpression(
                expression.Syntax,
                ExpressionConvertMethod,
                TypeSymbol.FromClrTypeWithoutNullability(typeof(UnaryExpression), NullabilityFreeReason.TypeLiteral),
                ImmutableArray.Create[BoundExpression](UpcastToExpression(expression), CreateTypeOf(narrowedType))
            )
        }

        private func GetEffectiveFieldType(access BoundFieldAccessExpression) TypeSymbol -> access.SubstitutedType ??
            (
                if access.StructType is StructSymbol owner {
                    owner.SubstituteMemberType(access.Field.Type)!!
                } else {
                    access.Field.Type
                }
            )

        private func GetEffectivePropertyType(
            access BoundPropertyAccessExpression
        ) TypeSymbol -> access.SubstitutedType ??
            (
                if access.StructType is StructSymbol owner {
                    owner.SubstituteMemberType(access.Property.Type)!!
                } else {
                    access.Property.Type
                }
            )

        private func UpcastToExpression(
            expression BoundExpression
        ) BoundExpression -> if expression.Type == ExpressionTypeSymbol {
            expression
        } else {
            cast[BoundExpression](BoundConversionExpression(nil, ExpressionTypeSymbol, expression))
        }

        private func BuildTypeArray(types IEnumerable[TypeSymbol]) BoundExpression {
            let elements = ImmutableArray.CreateBuilder[BoundExpression]()
            for type in types {
                elements.Add(CreateTypeOf(type))
            }
            return BoundArrayCreationExpression(
                nil,
                ArrayTypeSymbol.Get(SystemTypeSymbol, elements.Count),
                elements.ToImmutable()
            )
        }

        // Rubber-duck follow-up to issue #2224: builds the `MemberInfo[]` array
        // for the 3-arg `Expression.New(ctor, args, members)` overload, one
        // PropertyInfo lookup per primary-ctor parameter (in argument order).
        private func BuildMemberInfoArray(
            ownerType TypeSymbol,
            parameters ImmutableArray[ParameterSymbol]
        ) BoundExpression {
            let elements = ImmutableArray.CreateBuilder[BoundExpression]()
            for parameter in parameters {
                elements.Add(
                    BuildUserPropertyInfoLookup(
                        ownerType,
                        Invariant.Required(
                            BoundStructLiteralExpression.GetPrimaryMember(
                                Invariant.Required(
                                    ownerType as StructSymbol,
                                    "anonymous constructor members belong to a source aggregate",
                                    expression: "ownerType as StructSymbol"
                                ),
                                parameter.Name
                            ) as PropertySymbol,
                            "anonymous constructor members are actual own properties",
                            expression: `BoundStructLiteralExpression.GetPrimaryMember(
                        Invariant.Required(ownerType as StructSymbol, "anonymous constructor members belong to a source aggregate"),
                        parameter.Name) as PropertySymbol`
                        )
                    )
                )
            }
            return BoundArrayCreationExpression(
                nil,
                ArrayTypeSymbol.Get(ReflectionMemberInfoTypeSymbol, elements.Count),
                elements.ToImmutable()
            )
        }

        private func BuildExpressionArray(expressions IEnumerable[BoundExpression]) BoundExpression {
            let elements = ImmutableArray.CreateBuilder[BoundExpression]()
            for expression in expressions {
                elements.Add(UpcastToExpression(expression))
            }
            return BoundArrayCreationExpression(
                nil,
                ArrayTypeSymbol.Get(ExpressionTypeSymbol, elements.Count),
                elements.ToImmutable()
            )
        }

        private func BuildParameterArray(parameters IEnumerable[LocalVariableSymbol]) BoundExpression {
            let elements = ImmutableArray.CreateBuilder[BoundExpression]()
            for parameter in parameters {
                elements.Add(BoundVariableExpression(nil, parameter))
            }
            return BoundArrayCreationExpression(
                nil,
                ArrayTypeSymbol.Get(ParameterExpressionTypeSymbol, elements.Count),
                elements.ToImmutable()
            )
        }

        private func BuildMemberBindingArray(bindings IEnumerable[BoundExpression]) BoundExpression {
            let elements = ImmutableArray.CreateBuilder[BoundExpression]()
            for binding in bindings {
                elements.Add(
                    if binding.Type == MemberBindingTypeSymbol {
                        binding
                    } else {
                        cast[BoundExpression](BoundConversionExpression(nil, MemberBindingTypeSymbol, binding))
                    }
                )
            }
            return BoundArrayCreationExpression(
                nil,
                ArrayTypeSymbol.Get(MemberBindingTypeSymbol, elements.Count),
                elements.ToImmutable()
            )
        }

        private func BuildBindingFlagsConstant(flags BindingFlags) BoundExpression -> BoundConversionExpression(
            nil,
            BindingFlagsTypeSymbol,
            BoundLiteralExpression(nil, int32(flags), TypeSymbol.Int32)
        )

        private func GetArgumentTypes(arguments ImmutableArray[BoundExpression]) ImmutableArray[TypeSymbol] {
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](arguments.Length)
            for argument in arguments {
                builder.Add(argument.Type)
            }
            return builder.MoveToImmutable()
        }

        internal func GetCallableParameterTypes(
            function FunctionSymbol,
            owner TypeSymbol?,
            methodTypeArguments ImmutableArray[TypeSymbol],
            mapClrType((Type) -> Type)?,
            parameterOffset int32
        ) ImmutableArray[TypeSymbol] {
            let substitution = (
                if owner != nil { OverloadResolver.TryBuildReceiverSubstitution(owner) } else { nil }
            ) ??
                Dictionary[TypeParameterSymbol, TypeSymbol]()
            OverloadResolver.SeedFixedOwnerTypeParameters(owner, substitution)
            if !methodTypeArguments.IsDefaultOrEmpty {
                for var index = 0;
                    index < methodTypeArguments.Length && index < function.TypeParameters.Length;
                    index++ {
                    substitution[function.TypeParameters[index]] = methodTypeArguments[index]
                }
            }
            let types = ImmutableArray.CreateBuilder[TypeSymbol](function.Parameters.Length - parameterOffset)
            for var index = parameterOffset; index < function.Parameters.Length; index++ {
                types.Add(LanguageBinder.SubstituteType(function.Parameters[index].Type, substitution, mapClrType))
            }
            return types.MoveToImmutable()
        }

        private func ExtractLambdaBodyExpression(body BoundBlockStatement) BoundExpression {
            var candidate BoundExpression? = nil
            for statement in body.Statements {
                switch statement {
                    case BoundReturnStatement{Expression: not nil} ret {
                        return ret.Expression!!
                    }
                    case exprStmt is BoundExpressionStatement {
                        candidate = exprStmt.Expression
                    }
                }
            }
            return candidate ??
                throw NotSupportedException(
                    "Expression-tree lambda body did not contain a supported trailing expression."
                )
        }

        private func TryMatchObjectInitializer(
            block BoundBlockExpression,
            @NotNullWhen(true) out receiver VariableSymbol?,
            @NotNullWhen(true) out initializer BoundExpression?,
            out statements ImmutableArray[BoundStatement],
            out captures ImmutableArray[BoundVariableDeclaration]
        ) bool {
            receiver = nil
            initializer = nil
            statements = default(ImmutableArray[BoundStatement])
            captures = default(ImmutableArray[BoundVariableDeclaration])
            if block.Expression is not BoundVariableExpression result {
                return false
            }
            let leading = ImmutableArray.CreateBuilder[BoundVariableDeclaration]()
            for var index = 0; index < block.Statements.Length; index++ {
                if block.Statements[index] is not BoundVariableDeclaration{Initializer: not nil} declaration {
                    return false
                }
                if object.ReferenceEquals(declaration.Variable, result.Variable) {
                    receiver = declaration.Variable
                    initializer = declaration.Initializer
                    statements = block.Statements.RemoveRange(0, index + 1)
                    captures = leading.ToImmutable()
                    return true
                }
                leading.Add(declaration)
            }
            return false
        }

        private func ReferencesReceiver(
            expression BoundExpression?,
            receiver VariableSymbol
        ) bool -> expression is BoundVariableExpression variable &&
            object.ReferenceEquals(variable.Variable, receiver)

        private func ReferencesReceiver(
            expression BoundExpression?,
            receivers HashSet[VariableSymbol]
        ) bool -> expression is BoundVariableExpression variable &&
            receivers.Contains(variable.Variable)

        private func ReferencesReceiver(
            assignment BoundFieldAssignmentExpression,
            receiver VariableSymbol
        ) bool -> object.ReferenceEquals(assignment.Receiver, receiver) ||
            ReferencesReceiver(assignment.ReceiverExpression, receiver)

        private func IsDelegateLike(type TypeSymbol) bool -> MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
            type,
            out _
        )

        private func GetRequiredMethod(type Type, name string, parameterTypes ...Type) MethodInfo -> type.GetMethod(
            name,
            parameterTypes
        ) ??
            throw InvalidOperationException("Required method '${type.FullName}.$name' is not available.")
    }
}
