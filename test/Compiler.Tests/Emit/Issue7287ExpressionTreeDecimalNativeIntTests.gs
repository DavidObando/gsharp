// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Xunit

class Issue7287ExpressionTreeDecimalNativeIntTests {
    @Fact
    func TreesConvertThroughThe64BitInteger() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

func Overflows(convert () -> void) {
    try {
        convert()
        Console.WriteLine("no overflow")
    } catch (e OverflowException) {
        Console.WriteLine("overflow")
    }
}

func Main() {
    let signed Expression[Func[nint, decimal]] = (x nint) -> decimal(x)
    let unsigned Expression[Func[nuint, decimal]] = (x nuint) -> decimal(x)
    let toSigned Expression[Func[decimal, nint]] = (d decimal) -> nint(d)
    let toUnsigned Expression[Func[decimal, nuint]] = (d decimal) -> nuint(d)
    let checkedSigned Expression[Func[decimal, nint]] = (d decimal) -> checked(nint(d))
    let operand Expression[Func[nint, decimal, decimal]] = (x nint, d decimal) -> d + x
    Console.WriteLine(signed.Body)
    Console.WriteLine(unsigned.Body)
    Console.WriteLine(toSigned.Body)
    Console.WriteLine(toUnsigned.Body)
    Console.WriteLine(checkedSigned.Body)
    Console.WriteLine(signed.Compile()(nint(-42)))
    Console.WriteLine(unsigned.Compile()(nuint(18446744073709551615UL)))
    let fraction = decimal(-129) / decimal(10)
    Console.WriteLine(toSigned.Compile()(fraction))
    Console.WriteLine(toUnsigned.Compile()(-fraction))
    Console.WriteLine(checkedSigned.Compile()(fraction))
    Console.WriteLine(operand.Compile()(nint(2), fraction))
    Overflows(() -> { toSigned.Compile()(decimal(9223372036854775807L) + decimal(1)) })
    Overflows(() -> { toUnsigned.Compile()(decimal(-1)) })

    let liftedSigned Expression[Func[nint?, decimal?]] = (x nint?) -> decimal?(x)
    let liftedUnsigned Expression[Func[nuint?, decimal?]] = (x nuint?) -> decimal?(x)
    let widened Expression[Func[nint, decimal?]] = (x nint) -> decimal?(x)
    let unwrapped Expression[Func[nint?, decimal]] = (x nint?) -> decimal(x)
    let liftedToSigned Expression[Func[decimal?, nint?]] = (d decimal?) -> nint?(d)
    let liftedToUnsigned Expression[Func[decimal?, nuint?]] = (d decimal?) -> nuint?(d)
    let widenedToSigned Expression[Func[decimal, nint?]] = (d decimal) -> nint?(d)
    let unwrappedToSigned Expression[Func[decimal?, nint]] = (d decimal?) -> nint(d)
    Console.WriteLine(liftedSigned.Compile()(nint(7)))
    Console.WriteLine(liftedSigned.Compile()(nil) == nil)
    Console.WriteLine(liftedUnsigned.Compile()(nuint(8)))
    Console.WriteLine(liftedUnsigned.Compile()(nil) == nil)
    Console.WriteLine(widened.Compile()(nint(9)))
    Console.WriteLine(unwrapped.Compile()(nint(10)))
    Console.WriteLine(liftedToSigned.Compile()(fraction))
    Console.WriteLine(liftedToSigned.Compile()(nil) == nil)
    Console.WriteLine(liftedToUnsigned.Compile()(-fraction))
    Console.WriteLine(liftedToUnsigned.Compile()(nil) == nil)
    Console.WriteLine(widenedToSigned.Compile()(fraction))
    Console.WriteLine(unwrappedToSigned.Compile()(fraction))
}
`, "ExpressionTreeDecimalNativeInt", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "Convert(Convert(x, Int64), Decimal)\n" +
                "Convert(Convert(x, UInt64), Decimal)\n" +
                "Convert(Convert(d, Int64), IntPtr)\n" +
                "Convert(Convert(d, UInt64), UIntPtr)\n" +
                "Convert(Convert(d, Int64), IntPtr)\n" +
                "-42\n18446744073709551615\n-12\n12\n-12\n-10.9\noverflow\noverflow\n" +
                "7\nTrue\n8\nTrue\n9\n10\n-12\nTrue\n12\nTrue\n-12\n-12\n",
            fixture.Run(program)
        )
    }
}
