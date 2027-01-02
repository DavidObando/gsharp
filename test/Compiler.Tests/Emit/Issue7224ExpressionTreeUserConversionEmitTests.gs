// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import ExpressionsLambdaExpression = System.Linq.Expressions.LambdaExpression
import ExpressionsUnaryExpression = System.Linq.Expressions.UnaryExpression
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Text
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import System
import System.IO
import System.Linq
import System.Linq.Expressions
import System.Reflection
import System.Runtime.Loader
import Xunit

/// Issue #7224: a user conversion in an expression tree is a Convert node with its operator method.
open class Issue7224ExpressionTreeUserConversionEmitTests {
    @Theory
    @InlineData("Implicit", "op_Implicit")
    @InlineData("Explicit", "op_Explicit")
    @InlineData("Lifted", "op_Implicit")
    @InlineData("GenericOwner", "op_Implicit")
    func UserConversion_IsAConvertNodeWithTheSelectedOperator(caseName string, operatorName string) {
        let source = `package Issue7224
import System
import System.Linq.Expressions

struct Amount(Value int32) {
}

func operator implicit(value Amount) int32 -> value.Value
func operator explicit(value Amount) string -> value.Value.ToString()

struct Box[T] {
    var Value T

    shared {
        func operator implicit(value Box[T]) T -> value.Value
    }
}

func Implicit() Expression[Func[Amount, int32]] {
    return (value Amount) -> value
}

func Explicit() Expression[Func[Amount, string]] {
    return (value Amount) -> string(value)
}

func Lifted() Expression[Func[Amount, int32?]] {
    return (value Amount) -> value
}

func GenericOwner() Expression[Func[Box[string], string]] {
    return (value Box[string]) -> value
}`
        let (assembly, loadContext) = CompileToAssembly(source, caseName)
        try {
            let programType = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
            let factory = programType.GetMethod(
                caseName,
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
            )!!
            let lambda = Assert.IsAssignableFrom[ExpressionsLambdaExpression](factory.Invoke(nil, nil))
            var body = Assert.IsAssignableFrom[ExpressionsUnaryExpression](lambda.Body)
            if caseName == "Lifted" {
                // The outer node lifts the result of the operator.
                Assert.Equal(typeof(int32?), body.Type)
                body = Assert.IsAssignableFrom[ExpressionsUnaryExpression](body.Operand)
            }
            Assert.Equal(ExpressionType.Convert, body.NodeType)
            Assert.Equal(operatorName, body.Method?.Name)
            Assert.NotNull(lambda.Compile())
        } finally {
            loadContext.Unload()
        }
    }

    shared {
        private func CompileToAssembly(source string, caseName string)(
            Assembly Assembly,
            LoadContext AssemblyLoadContext
        ) {
            let outputDirectory = Path.Combine(
                AppContext.BaseDirectory,
                "Issue7224ExpressionTreeUserConversionEmitTests"
            )
            Directory.CreateDirectory(outputDirectory)
            let assemblyPath = Path.Combine(outputDirectory, caseName + ".dll")
            let compilation = GsCompilation(GsSyntaxTree.Parse(SourceText.From(source))){IsLibrary = true}
            {
                using let peStream = File.Create(assemblyPath)
                let result = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: caseName)
                Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            }
            IlVerifier.Verify(assemblyPath)
            let loadContext = AssemblyLoadContext(caseName, isCollectible: true)
            return (loadContext.LoadFromStream(MemoryStream(File.ReadAllBytes(assemblyPath))), loadContext)
        }
    }
}
