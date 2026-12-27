// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

open class Issue7039QualifiedOwnerTests {
    @Fact
    func QualifiedTypeAndBarePropertyBindToTheirCSharpSymbols() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using Lib.Messages;
public sealed class Fake {
    public string Password => "wrong";
}
public sealed class Session {
    public Fake AuthenticationMethods { get; } = new Fake();
    public string Pick() => Lib.Messages.AuthenticationMethods.Password;
    public string PickGlobal() => global::Lib.Messages.AuthenticationMethods.Password;
    public string PickMember() => AuthenticationMethods.Password;
}
public static class Demo {
    public static string Run() {
        var s = new Session();
        return s.Pick() + ":" + s.PickGlobal() + ":" + s.PickMember();
    }
}
`, library: `
namespace Lib.Messages;
public static class AuthenticationMethods {
    public const string Password = "password";
}
`, expectedOutput: "password:password:wrong")
    }
}
