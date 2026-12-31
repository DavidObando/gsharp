// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import Xunit

class Issue7100OwnTypeDelegateJoinTests {
    @Theory
    @InlineData("l ?? g")
    @InlineData("l == nil ? g : l")
    @InlineData("if l == nil { g } else { l }")
    func InferredJoinUsesOwnResultType(stringExpression string) {
        let source = `package P
open class Local {}
func Pick(l Func[Local]?, g Func[object]) object {
    let f = ` + stringExpression + `
    return f()
}
Console.WriteLine(Pick(nil, () -> "fallback"))
Console.WriteLine(Pick(() -> Local(), () -> "fallback") is Local)`
        Issue5392ConstructedInterfaceMethodDriverTests.CompileVerifyAndRun(source, "fallback\nTrue\n", "7100")
    }

    @Theory
    @InlineData("l ?? g")
    @InlineData("Accept(l ?? g)")
    func JoinInFuncObjectReturnAndArgumentPositions(body string) {
        let source = `package P
open class Local {}
func Accept(f Func[object]) Func[object] -> f
func Pick(l Func[Local]?, g Func[object]) Func[object] -> ` + body + `
Console.WriteLine(Pick(nil, () -> "fallback")())
Console.WriteLine(Pick(() -> Local(), () -> "fallback")() is Local)`
        Issue5392ConstructedInterfaceMethodDriverTests.CompileVerifyAndRun(source, "fallback\nTrue\n", "7100")
    }

    @Fact
    func ClassConstrainedResultJoinsWithObject() {
        const source = `package P
open class Local {}
func Pick[U class](l Func[U]?, g Func[object]) object {
    let f = l ?? g
    return f()
}
Console.WriteLine(Pick[Local](nil, () -> "fallback"))
Console.WriteLine(Pick[Local](() -> Local(), () -> "fallback") is Local)`
        Issue5392ConstructedInterfaceMethodDriverTests.CompileVerifyAndRun(source, "fallback\nTrue\n", "7100")
    }
}
