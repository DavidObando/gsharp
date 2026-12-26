package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Globalization
import System.IO
import System.Security.Cryptography
import System.Runtime.CompilerServices
import System.Text

/// Source identities shared by gsgen and the compiler. See ADR-0235.
internal shared class InvocationInterception {
    const AttributeName string = "System.Runtime.CompilerServices.InterceptsLocationAttribute"
    private let identities ConditionalWeakTable[SourceText, string] = ConditionalWeakTable[SourceText, string]()

    func CallSyntax(syntax SyntaxNode?) CallExpressionSyntax? {
        if syntax is AccessorExpressionSyntax accessor {
            return CallSyntax(accessor.RightPart)
        }
        return syntax as CallExpressionSyntax
    }

    func Key(syntax SyntaxNode?) string? {
        let call = CallSyntax(syntax)
        if call == nil {
            return nil
        }
        let text = call.SyntaxTree.Text
        let identity = identities.GetValue(
            text,
            (source SourceText) -> {
                let hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(source.ToString())))
                let path = Convert.ToBase64String(Encoding.UTF8.GetBytes(Path.GetFileName(source.FileName)))
                return "$hash:$path"
            }
        )
        return "gsharp-v1:$identity:${call.Identifier.Span.Start.ToString(CultureInfo.InvariantCulture)}"
    }
}

/// The bound call-site key and the interceptor selected for its use-site diagnostics.
internal data struct InterceptionUseSite(Key string, Target FunctionSymbol?) { }

/// The interceptor and attribute that name one location, or nil members when more than one does.
internal data struct InterceptorMapping(Function FunctionSymbol?, Attribute BoundAttribute?) { }
