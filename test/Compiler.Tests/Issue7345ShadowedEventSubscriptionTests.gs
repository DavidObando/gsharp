// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import System.Text.RegularExpressions
import Xunit

class Issue7345ShadowedEventSubscriptionTests {
    @Fact
    func LocalShadowsInstanceEvent() {
        Check(`class C {
    event Changed Action
    func Local() {
        var Changed Action? = () -> Console.Write("local;")
        let h Action = () -> Console.Write("added;")
        Changed += h
        Changed?.Invoke()
        Changed -= h
        Changed?.Invoke()
        this.Fire()
    }
    func Fire() {
        Changed?.Invoke()
        Console.Write("|")
    }
}
C().Local()
`, "local;added;local;|")
    }

    @Fact
    func LocalShadowsStaticEvent() {
        Check(`class C {
    shared {
        event Changed Action
        func Fire() {
            Changed?.Invoke()
            Console.Write("|")
        }
    }
    func Run() {
        var Changed Action = () -> Console.Write("local;")
        Changed += () -> Console.Write("added;")
        Changed()
        Console.Write("/")
        C.Fire()
    }
}
C().Run()
`, "local;added;/|")
    }

    @Theory
    @InlineData("event Changed Action")
    @InlineData("shared { event Changed Action }")
    func ParameterShadowsEvent_IsAReadOnlyAssignment(member string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(
            "import System\nclass C {\n    " +
                member +
                "\n    func Run(Changed Action) {\n        Changed += () -> { }\n    }\n}\n",
            "shadow",
            false
        )
        Assert.Equal(1, code)
        Assert.Matches(Regex("shadow\\.gs\\(5,\\d+,5,\\d+\\): error GS0127"), diagnostics)
    }

    shared {
        private func Check(body string, expected string) {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let (code, diagnostics) = fixture.TryCompile("import System\n" + body, "shadow", true)
            Assert.True(code == 0, diagnostics)
            let path = Path.Combine(fixture.Directory, "shadow.dll")
            IlVerifier.Verify(path)
            Assert.Equal(expected, fixture.Run(path))
        }
    }
}
