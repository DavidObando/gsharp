// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Xunit

class Issue7296ExpressionTreeSmallIntegerArithmeticTests {
    @Fact
    func OperatorsPromoteAndNarrowTheResult() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

func Print(value () -> int32) {
    try {
        Console.WriteLine(value())
    } catch (e OverflowException) {
        Console.WriteLine("overflow")
    }
}

func Main() {
    let addInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> a + b
    Print(() -> int32(addInt8.Compile()(int8(127), int8(1))))
    Print(() -> int32(addInt8.Compile()(int8(17), int8(5))))
    let addCheckedInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> checked(a + b)
    Print(() -> int32(addCheckedInt8.Compile()(int8(127), int8(1))))
    Print(() -> int32(addCheckedInt8.Compile()(int8(17), int8(5))))
    let subtractInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> a - b
    Print(() -> int32(subtractInt8.Compile()(int8(-128), int8(1))))
    Print(() -> int32(subtractInt8.Compile()(int8(17), int8(5))))
    let subtractCheckedInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> checked(a - b)
    Print(() -> int32(subtractCheckedInt8.Compile()(int8(-128), int8(1))))
    Print(() -> int32(subtractCheckedInt8.Compile()(int8(17), int8(5))))
    let multiplyInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> a * b
    Print(() -> int32(multiplyInt8.Compile()(int8(127), int8(3))))
    Print(() -> int32(multiplyInt8.Compile()(int8(17), int8(5))))
    let multiplyCheckedInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> checked(a * b)
    Print(() -> int32(multiplyCheckedInt8.Compile()(int8(127), int8(3))))
    Print(() -> int32(multiplyCheckedInt8.Compile()(int8(17), int8(5))))
    let divideInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> a / b
    Print(() -> int32(divideInt8.Compile()(int8(-128), int8(-1))))
    Print(() -> int32(divideInt8.Compile()(int8(17), int8(5))))
    let divideCheckedInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> checked(a / b)
    Print(() -> int32(divideCheckedInt8.Compile()(int8(-128), int8(-1))))
    Print(() -> int32(divideCheckedInt8.Compile()(int8(17), int8(5))))
    let moduloInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> a % b
    Print(() -> int32(moduloInt8.Compile()(int8(-128), int8(-1))))
    Print(() -> int32(moduloInt8.Compile()(int8(17), int8(5))))
    let moduloCheckedInt8 Expression[Func[int8, int8, int8]] = (a int8, b int8) -> checked(a % b)
    Print(() -> int32(moduloCheckedInt8.Compile()(int8(-128), int8(-1))))
    Print(() -> int32(moduloCheckedInt8.Compile()(int8(17), int8(5))))
    let negateInt8 Expression[Func[int8, int8]] = (a int8) -> -a
    let negateCheckedInt8 Expression[Func[int8, int8]] = (a int8) -> checked(-a)
    Print(() -> int32(negateInt8.Compile()(int8(-128))))
    Print(() -> int32(negateCheckedInt8.Compile()(int8(-128))))
    Print(() -> int32(negateCheckedInt8.Compile()(int8(5))))
    let plusInt8 Expression[Func[int8, int8]] = (a int8) -> +a
    Print(() -> int32(plusInt8.Compile()(int8(9))))
    let addUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a + b
    Print(() -> int32(addUint8.Compile()(uint8(255), uint8(1))))
    Print(() -> int32(addUint8.Compile()(uint8(17), uint8(5))))
    let addCheckedUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> checked(a + b)
    Print(() -> int32(addCheckedUint8.Compile()(uint8(255), uint8(1))))
    Print(() -> int32(addCheckedUint8.Compile()(uint8(17), uint8(5))))
    let subtractUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a - b
    Print(() -> int32(subtractUint8.Compile()(uint8(0), uint8(1))))
    Print(() -> int32(subtractUint8.Compile()(uint8(17), uint8(5))))
    let subtractCheckedUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> checked(a - b)
    Print(() -> int32(subtractCheckedUint8.Compile()(uint8(0), uint8(1))))
    Print(() -> int32(subtractCheckedUint8.Compile()(uint8(17), uint8(5))))
    let multiplyUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a * b
    Print(() -> int32(multiplyUint8.Compile()(uint8(255), uint8(3))))
    Print(() -> int32(multiplyUint8.Compile()(uint8(17), uint8(5))))
    let multiplyCheckedUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> checked(a * b)
    Print(() -> int32(multiplyCheckedUint8.Compile()(uint8(255), uint8(3))))
    Print(() -> int32(multiplyCheckedUint8.Compile()(uint8(17), uint8(5))))
    let divideUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a / b
    Print(() -> int32(divideUint8.Compile()(uint8(255), uint8(2))))
    Print(() -> int32(divideUint8.Compile()(uint8(17), uint8(5))))
    let divideCheckedUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> checked(a / b)
    Print(() -> int32(divideCheckedUint8.Compile()(uint8(255), uint8(2))))
    Print(() -> int32(divideCheckedUint8.Compile()(uint8(17), uint8(5))))
    let moduloUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a % b
    Print(() -> int32(moduloUint8.Compile()(uint8(255), uint8(7))))
    Print(() -> int32(moduloUint8.Compile()(uint8(17), uint8(5))))
    let moduloCheckedUint8 Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> checked(a % b)
    Print(() -> int32(moduloCheckedUint8.Compile()(uint8(255), uint8(7))))
    Print(() -> int32(moduloCheckedUint8.Compile()(uint8(17), uint8(5))))
    let plusUint8 Expression[Func[uint8, uint8]] = (a uint8) -> +a
    Print(() -> int32(plusUint8.Compile()(uint8(9))))
    let addInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> a + b
    Print(() -> int32(addInt16.Compile()(int16(32767), int16(1))))
    Print(() -> int32(addInt16.Compile()(int16(17), int16(5))))
    let addCheckedInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a + b)
    Print(() -> int32(addCheckedInt16.Compile()(int16(32767), int16(1))))
    Print(() -> int32(addCheckedInt16.Compile()(int16(17), int16(5))))
    let subtractInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> a - b
    Print(() -> int32(subtractInt16.Compile()(int16(-32768), int16(1))))
    Print(() -> int32(subtractInt16.Compile()(int16(17), int16(5))))
    let subtractCheckedInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a - b)
    Print(() -> int32(subtractCheckedInt16.Compile()(int16(-32768), int16(1))))
    Print(() -> int32(subtractCheckedInt16.Compile()(int16(17), int16(5))))
    let multiplyInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> a * b
    Print(() -> int32(multiplyInt16.Compile()(int16(32767), int16(3))))
    Print(() -> int32(multiplyInt16.Compile()(int16(17), int16(5))))
    let multiplyCheckedInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a * b)
    Print(() -> int32(multiplyCheckedInt16.Compile()(int16(32767), int16(3))))
    Print(() -> int32(multiplyCheckedInt16.Compile()(int16(17), int16(5))))
    let divideInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> a / b
    Print(() -> int32(divideInt16.Compile()(int16(-32768), int16(-1))))
    Print(() -> int32(divideInt16.Compile()(int16(17), int16(5))))
    let divideCheckedInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a / b)
    Print(() -> int32(divideCheckedInt16.Compile()(int16(-32768), int16(-1))))
    Print(() -> int32(divideCheckedInt16.Compile()(int16(17), int16(5))))
    let moduloInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> a % b
    Print(() -> int32(moduloInt16.Compile()(int16(-32768), int16(-1))))
    Print(() -> int32(moduloInt16.Compile()(int16(17), int16(5))))
    let moduloCheckedInt16 Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a % b)
    Print(() -> int32(moduloCheckedInt16.Compile()(int16(-32768), int16(-1))))
    Print(() -> int32(moduloCheckedInt16.Compile()(int16(17), int16(5))))
    let negateInt16 Expression[Func[int16, int16]] = (a int16) -> -a
    let negateCheckedInt16 Expression[Func[int16, int16]] = (a int16) -> checked(-a)
    Print(() -> int32(negateInt16.Compile()(int16(-32768))))
    Print(() -> int32(negateCheckedInt16.Compile()(int16(-32768))))
    Print(() -> int32(negateCheckedInt16.Compile()(int16(5))))
    let plusInt16 Expression[Func[int16, int16]] = (a int16) -> +a
    Print(() -> int32(plusInt16.Compile()(int16(9))))
    let addUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> a + b
    Print(() -> int32(addUint16.Compile()(uint16(65535), uint16(1))))
    Print(() -> int32(addUint16.Compile()(uint16(17), uint16(5))))
    let addCheckedUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> checked(a + b)
    Print(() -> int32(addCheckedUint16.Compile()(uint16(65535), uint16(1))))
    Print(() -> int32(addCheckedUint16.Compile()(uint16(17), uint16(5))))
    let subtractUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> a - b
    Print(() -> int32(subtractUint16.Compile()(uint16(0), uint16(1))))
    Print(() -> int32(subtractUint16.Compile()(uint16(17), uint16(5))))
    let subtractCheckedUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> checked(a - b)
    Print(() -> int32(subtractCheckedUint16.Compile()(uint16(0), uint16(1))))
    Print(() -> int32(subtractCheckedUint16.Compile()(uint16(17), uint16(5))))
    let multiplyUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> a * b
    Print(() -> int32(multiplyUint16.Compile()(uint16(65535), uint16(3))))
    Print(() -> int32(multiplyUint16.Compile()(uint16(17), uint16(5))))
    let multiplyCheckedUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> checked(a * b)
    Print(() -> int32(multiplyCheckedUint16.Compile()(uint16(65535), uint16(3))))
    Print(() -> int32(multiplyCheckedUint16.Compile()(uint16(17), uint16(5))))
    let divideUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> a / b
    Print(() -> int32(divideUint16.Compile()(uint16(65535), uint16(2))))
    Print(() -> int32(divideUint16.Compile()(uint16(17), uint16(5))))
    let divideCheckedUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> checked(a / b)
    Print(() -> int32(divideCheckedUint16.Compile()(uint16(65535), uint16(2))))
    Print(() -> int32(divideCheckedUint16.Compile()(uint16(17), uint16(5))))
    let moduloUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> a % b
    Print(() -> int32(moduloUint16.Compile()(uint16(65535), uint16(7))))
    Print(() -> int32(moduloUint16.Compile()(uint16(17), uint16(5))))
    let moduloCheckedUint16 Expression[Func[uint16, uint16, uint16]] = (a uint16, b uint16) -> checked(a % b)
    Print(() -> int32(moduloCheckedUint16.Compile()(uint16(65535), uint16(7))))
    Print(() -> int32(moduloCheckedUint16.Compile()(uint16(17), uint16(5))))
    let plusUint16 Expression[Func[uint16, uint16]] = (a uint16) -> +a
    Print(() -> int32(plusUint16.Compile()(uint16(9))))
}
`, "ExpressionTreeSmallIntegers", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "-128\n22\noverflow\n22\n127\n12\noverflow\n12\n125\n85\noverflow\n85\n-128\n3\noverflow\n3\n0\n2\n0\n2\n-128\noverflow\n-5\n9\n0\n22\noverflow\n22\n255\n12\noverflow\n12\n253\n85\noverflow\n85\n127\n3\n127\n3\n3\n2\n3\n2\n9\n-32768\n22\noverflow\n22\n32767\n12\noverflow\n12\n32765\n85\noverflow\n85\n-32768\n3\noverflow\n3\n0\n2\n0\n2\n-32768\noverflow\n-5\n9\n0\n22\noverflow\n22\n65535\n12\noverflow\n12\n65533\n85\noverflow\n85\n32767\n3\n32767\n3\n1\n2\n1\n2\n9\n",
            fixture.Run(program)
        )
    }

    @Fact
    func TreesHaveTheNodesOfCSharp() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

func Dump(e Expression) {
    if e is UnaryExpression unary {
        Console.Write("${unary.NodeType}<${Name(unary.Type)}>(")
        Dump(unary.Operand)
        Console.Write(")")
    } else if e is BinaryExpression binary {
        Console.Write("${binary.NodeType}<${Name(binary.Type)}>(")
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
    let add Expression[Func[uint8, uint8, uint8]] = (a uint8, b uint8) -> a + b
    let remainder Expression[Func[int16, int16, int16]] = (a int16, b int16) -> checked(a % b)
    let negate Expression[Func[int8, int8]] = (a int8) -> -a
    let lifted Expression[Func[uint16?, uint16?, uint16?]] = (a uint16?, b uint16?) -> a * b
    let liftedNegate Expression[Func[int16?, int16?]] = (a int16?) -> -a
    let characters Expression[Func[char, char, char]] = (a char, b char) -> char(a + b)
    Show(add)
    Show(remainder)
    Show(negate)
    Show(lifted)
    Show(liftedNegate)
    Show(characters)
    Console.WriteLine(lifted.Compile()(uint16?(65535), uint16?(2)))
    Console.WriteLine(lifted.Compile()(nil, uint16?(2)) == nil)
    Console.WriteLine(liftedNegate.Compile()(int16?(-32768)))
    Console.WriteLine(liftedNegate.Compile()(nil) == nil)
    Console.WriteLine(int32(characters.Compile()(char(65535), char(2))))
}
`, "ExpressionTreeSmallIntegerNodes", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            "Convert<Byte>(Add<Int32>(Convert<Int32>(a),Convert<Int32>(b)))\n" +
                "ConvertChecked<Int16>(Modulo<Int32>(ConvertChecked<Int32>(a),ConvertChecked<Int32>(b)))\n" +
                "Convert<SByte>(Negate<Int32>(Convert<Int32>(a)))\n" +
                "Convert<UInt16?>(Multiply<Int32?>(Convert<Int32?>(a),Convert<Int32?>(b)))\n" +
                "Convert<Int16?>(Negate<Int32?>(Convert<Int32?>(a)))\n" +
                "Convert<Char>(Add<Int32>(Convert<Int32>(a),Convert<Int32>(b)))\n" +
                "65534\nTrue\n-32768\nTrue\n1\n",
            fixture.Run(program)
        )
    }
}
