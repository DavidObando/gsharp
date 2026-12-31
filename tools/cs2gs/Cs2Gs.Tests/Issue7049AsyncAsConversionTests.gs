// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import System
import Xunit

open class Issue7049AsyncAsConversionTests {
    @Fact
    func NonNullAsUpcastKeepsImportedTaskResultAndDowncastCanFail() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Threading.Tasks;
using Lib;
public sealed class Success : Message { }
public static class Demo {
    public static string Run() {
        var respond = async (int x) => {
            await Task.Yield();
            return new Success() as Message;
        };
        var ra = new RequestArgs();
        ra.ResponseTask = respond(1);
        object candidate = new object();
        return ra.ResponseTask.GetAwaiter().GetResult().GetType().Name + ":" +
            (candidate as Message == null);
    }
}
`, library: `
using System.Threading.Tasks;
namespace Lib;
public abstract class Message { }
public class RequestArgs { public Task<Message>? ResponseTask { get; set; } }
`, expectedOutput: "Success:True")
        Assert.Contains("cast[Message](Success())", printed, StringComparison.Ordinal)
        Assert.Contains("candidate as Message", printed, StringComparison.Ordinal)
    }
}
