package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Globalization
import System.IO
import System.Security.Cryptography
import System.Text

/// Source identities shared by gsgen and the compiler. See ADR-0234.
internal shared class InvocationInterception {
    const AttributeName string = "System.Runtime.CompilerServices.InterceptsLocationAttribute"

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
        let hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text.ToString())))
        let path = Convert.ToBase64String(Encoding.UTF8.GetBytes(Path.GetFileName(text.FileName)))
        return "gsharp-v1:$hash:${call.Identifier.Span.Start.ToString(CultureInfo.InvariantCulture)}:$path"
    }
}
