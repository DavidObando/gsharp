// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import System
import Xunit

open class Issue7039QualifiedOwnerTests {
    @Fact
    func OrdinaryMemberNamesDoNotAcquireReceivers() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Threading.Tasks;
public sealed class Demo {
    string Path => "p";
    string Encoding => "e";
    string Task => "t";
    string Version => "v";
    string Stream => "s";
    string Exception => "x";
    string Trace => "r";
    string Array => "a";
    public static string Run() => new Demo().Read();
    string Read() => Path + Encoding + Task + Version + Stream + Exception + Trace + Array;
}
`, expectedOutput: "petvsxra")
        Assert.DoesNotContain("this.", printed, StringComparison.Ordinal)
    }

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
