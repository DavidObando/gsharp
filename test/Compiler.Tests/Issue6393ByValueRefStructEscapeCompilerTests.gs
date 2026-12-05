// <copyright file="Issue6393ByValueRefStructEscapeCompilerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

/// Issue #6393: end-to-end `gsc /target:library` + strict `dotnet-ilverify 11.0.0` tests
/// for native by-value ref struct return and field/parameter store escape enforcement.
open class Issue6393ByValueRefStructEscapeCompilerTests {
    @Fact
    func Issue6393_Repro_LibraryBuildRejectsWithGS0219AndEmitsNoAssembly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sourcePath = Path.Combine(fixture.Directory, "ReproScopedByValue.gs")
        let outputPath = Path.Combine(fixture.Directory, "ReproScopedByValue.dll")
        File.WriteAllText(sourcePath, `package ReproScopedByValue

func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return if flag { safe } else { other }
}

ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) readonly span[byte] {
        this.Data = next
        return this.Data
    }
}
`)
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(
            "Compiler",
            "gsc.dll",
            []string{"/target:library", "/targetframework:net10.0", "/out:" + outputPath, sourcePath}
        )
        let output = stdout + stderr
        Assert.NotEqual(0, code)
        Assert.Contains("GS0219", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(outputPath))
    }

    @Fact
    func ValidScopedAndCallerSafeByValueRefStructCode_VerifiesStrictlyAndRuns() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package ValidScopedByValue
import System

ref struct Holder {
    var Data readonly span[byte]

    init(next readonly span[byte]) {
        this.Data = next
    }

    func Change(next readonly span[byte]) readonly span[byte] {
        this.Data = next
        return this.Data
    }

    func Inspect(scoped other readonly span[byte]) int32 {
        return this.Data.Length + other.Length
    }
}

func PickSafe(left readonly span[byte], right readonly span[byte], flag bool) readonly span[byte] {
    return if flag { left } else { right }
}

func OverwriteSafe(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    s = safe
    return s
}

func MeasureScoped(safe readonly span[byte], scoped other readonly span[byte]) int32 {
    var scoped h = Holder{ Data: safe }
    h.Data = other
    return h.Data.Length
}

func KeepFirst(safe readonly span[byte], scoped ignored readonly span[byte]) readonly span[byte] {
    let _ = ignored.Length
    return safe
}

func Main() {
    let a = PickSafe(u8"AB", u8"CDEF", false)
    let b = OverwriteSafe(u8"XYZ", u8"12345")
    var h = Holder(a)
    let c = h.Change(b)
    let d = h.Inspect(u8"123456")
    let e = MeasureScoped(a, u8"12")
    let f = KeepFirst(c, u8"9999999")
    Console.WriteLine("${a.Length}:${b.Length}:${c.Length}:${d}:${e}:${f.Length}")
}
`, "ValidScopedByValue", true)
        IlVerifier.Verify(
            assembly,
            ignoredErrorCodes: []string{"ReturnPtrToStack"},
            ignoredErrorScope: "(Holder\\.Change|<Program>\\.(PickSafe|OverwriteSafe|KeepFirst))$$"
        )
        Assert.Equal("4:3:3:9:2:3\n", fixture.Run(assembly))
    }

    @Fact
    func ValidScopedRefStructConsumers_PassStrictRawIlVerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package ValidScopedConsumers
import System

ref struct Holder {
    var Data readonly span[byte]

    init(next readonly span[byte]) {
        this.Data = next
    }

    func Inspect(scoped other readonly span[byte]) int32 {
        return this.Data.Length + other.Length
    }
}

func MeasureLocalMutation(safe readonly span[byte], scoped other readonly span[byte]) int32 {
    var h = Holder{ Data: safe }
    h.Data = other
    return h.Data.Length
}

func MeasureScopedLocal(safe readonly span[byte], scoped other readonly span[byte]) int32 {
    var scoped h = Holder{ Data: safe }
    h.Data = other
    return h.Data.Length
}

func Main() {
    let h = Holder(u8"ABCD")
    Console.WriteLine("${h.Inspect(u8"123")}:${MeasureLocalMutation(u8"A", u8"12345")}:${MeasureScopedLocal(u8"A", u8"12")}")
}
`, "ValidScopedConsumers", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("7:5:2\n", fixture.Run(assembly))
    }
}
