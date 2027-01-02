// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Xunit

class Issue7309ExpressionTreeCheckedArithmeticTests {
    @Fact
    func TreesHaveTheNodesOfCSharp() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

enum Color { Red, Green }

func Dump(e Expression) {
    if e is UnaryExpression unary {
        Console.Write("${unary.NodeType}<${Name(unary.Type)}>(")
        Dump(unary.Operand)
        Console.Write(")")
    } else if e is BinaryExpression binary {
        Console.Write("${binary.NodeType}(")
        Dump(binary.Left)
        Console.Write(",")
        Dump(binary.Right)
        Console.Write(")")
    } else {
        Console.Write(e)
    }
}

func Name(type Type) string -> if Nullable.GetUnderlyingType(type) == nil { type.Name } else { Nullable.GetUnderlyingType(type)!!.Name + "?" }

func Show(e LambdaExpression) {
    Dump(e.Body)
    Console.WriteLine()
}

func Main() {
    let add Expression[Func[int32, int32, int32]] = (a int32, b int32) -> checked(a + b)
    let subtract Expression[Func[int64, int64, int64]] = (a int64, b int64) -> checked(a - b)
    let multiply Expression[Func[uint32, uint32, uint32]] = (a uint32, b uint32) -> checked(a * b)
    let lifted Expression[Func[uint64?, uint64?, uint64?]] = (a uint64?, b uint64?) -> checked(a + b)
    let negate Expression[Func[int32, int32]] = (a int32) -> checked(-a)
    let liftedNegate Expression[Func[int64?, int64?]] = (a int64?) -> checked(-a)
    let mixed Expression[Func[int32, int32, int32]] = (a int32, b int32) -> checked(unchecked(a * b) + a)
    let plain Expression[Func[int32, int32, int32]] = (a int32, b int32) -> unchecked(a + b)
    let narrow Expression[Func[int32, uint8]] = (a int32) -> checked(uint8(a))
    let widen Expression[Func[int32, int64]] = (a int32) -> checked(int64(a))
    let liftedNarrow Expression[Func[int32?, uint8?]] = (a int32?) -> checked(uint8?(a))
    let truncate Expression[Func[float64, int32]] = (a float64) -> checked(int32(a))
    let toFloat Expression[Func[int64, float32]] = (a int64) -> checked(float32(a))
    let fromEnum Expression[Func[Color, int32]] = (a Color) -> checked(int32(a))
    let toEnum Expression[Func[int32, Color]] = (a int32) -> checked(Color(a))
    let toNative Expression[Func[int64, nint]] = (a int64) -> checked(nint(a))
    let toDecimal Expression[Func[int32, decimal]] = (a int32) -> checked(decimal(a))
    let floats Expression[Func[float64, float64, float64]] = (a float64, b float64) -> checked(a + b)
    let addChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a + b)
    let subtractChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a - b)
    let multiplyChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a * b)
    let widenLifted Expression[Func[int32, int64?]] = (a int32) -> checked(int64?(a))
    Show(addChar)
    Show(subtractChar)
    Show(multiplyChar)
    Show(widenLifted)
    Show(add)
    Show(subtract)
    Show(multiply)
    Show(lifted)
    Show(negate)
    Show(liftedNegate)
    Show(mixed)
    Show(plain)
    Show(narrow)
    Show(widen)
    Show(liftedNarrow)
    Show(truncate)
    Show(toFloat)
    Show(fromEnum)
    Show(toEnum)
    Show(toNative)
    Show(toDecimal)
    Show(floats)
}
`, "ExpressionTreeCheckedNodes", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "AddChecked(ConvertChecked<Int32>(a),ConvertChecked<Int32>(b))\n" +
                "SubtractChecked(ConvertChecked<Int32>(a),ConvertChecked<Int32>(b))\n" +
                "MultiplyChecked(ConvertChecked<Int32>(a),ConvertChecked<Int32>(b))\n" +
                "ConvertChecked<Int64?>(a)\n" +
                "AddChecked(a,b)\n" +
                "SubtractChecked(a,b)\n" +
                "MultiplyChecked(a,b)\n" +
                "AddChecked(a,b)\n" +
                "NegateChecked<Int32>(a)\n" +
                "NegateChecked<Int64?>(a)\n" +
                "AddChecked(Multiply(a,b),a)\n" +
                "Add(a,b)\n" +
                "ConvertChecked<Byte>(a)\n" +
                "ConvertChecked<Int64>(a)\n" +
                "ConvertChecked<Byte?>(a)\n" +
                "ConvertChecked<Int32>(a)\n" +
                "Convert<Single>(a)\n" +
                "ConvertChecked<Int32>(a)\n" +
                "ConvertChecked<Color>(a)\n" +
                "Convert<IntPtr>(a)\n" +
                "Convert<Decimal>(a)\n" +
                "Add(a,b)\n",
            fixture.Run(program)
        )
    }

    @Fact
    func CheckedTreesThrowOnOverflow() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

func Print(value () -> int64) {
    try {
        Console.WriteLine(value())
    } catch (e OverflowException) {
        Console.WriteLine("overflow")
    }
}

func Main() {
    let add Expression[Func[int32, int32, int32]] = (a int32, b int32) -> checked(a + b)
    let subtract Expression[Func[uint32, uint32, uint32]] = (a uint32, b uint32) -> checked(a - b)
    let multiply Expression[Func[int64, int64, int64]] = (a int64, b int64) -> checked(a * b)
    let unsigned Expression[Func[uint64, uint64, uint64]] = (a uint64, b uint64) -> checked(a + b)
    let negate Expression[Func[int32, int32]] = (a int32) -> checked(-a)
    let narrow Expression[Func[int32, uint8]] = (a int32) -> checked(uint8(a))
    let character Expression[Func[int32, char]] = (a int32) -> checked(char(a))
    let wrapped Expression[Func[int32, int32, int32]] = (a int32, b int32) -> checked(unchecked(a + b) - 1)
    let addChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a + b)
    let subtractChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a - b)
    let multiplyChar Expression[Func[char, char, int32]] = (a char, b char) -> checked(a * b)
    Print(() -> int64(addChar.Compile()(char(65535), char(1))))
    Print(() -> int64(subtractChar.Compile()(char(0), char(1))))
    Print(() -> int64(multiplyChar.Compile()(char(65535), char(65535))))
    Print(() -> int64(add.Compile()(Int32.MaxValue, 1)))
    Print(() -> int64(add.Compile()(40, 2)))
    Print(() -> int64(subtract.Compile()(uint32(0), uint32(1))))
    Print(() -> multiply.Compile()(Int64.MaxValue, int64(2)))
    Print(() -> int64(unsigned.Compile()(UInt64.MaxValue, uint64(1))))
    Print(() -> int64(negate.Compile()(Int32.MinValue)))
    Print(() -> int64(narrow.Compile()(300)))
    Print(() -> int64(int32(character.Compile()(-1))))
    Print(() -> int64(wrapped.Compile()(Int32.MaxValue, 3)))
}
`, "ExpressionTreeCheckedOverflow", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "65536\n-1\noverflow\noverflow\n42\noverflow\noverflow\noverflow\noverflow\noverflow\noverflow\n-2147483647\n",
            fixture.Run(program)
        )
    }
}
