// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6628 / PR #6820 review: the ilverify reference resolver picks the newest installed
/// `Microsoft.NETCore.App` framework or targeting pack for the target major version. An ordinal path
/// sort put `11.0.9` above `11.0.10`, which verified against the wrong framework.
class Issue6628IlVerifierFrameworkOrderTests {
    @Fact
    func ByDescendingFrameworkVersion_OrdersNumerically() {
        let ordered = IlVerifier.ByDescendingFrameworkVersion(
            []string{"/d/11.0.9", "/d/11.0.10", "/d/11.0.2", "/d/11.1.0"}
        )
        Assert.Equal([]string{"/d/11.1.0", "/d/11.0.10", "/d/11.0.9", "/d/11.0.2"}, ordered.ToArray())
    }

    @Fact
    func ByDescendingFrameworkVersion_PrefersAReleaseOverItsPrereleaseAndDropsNonVersions() {
        let ordered = IlVerifier.ByDescendingFrameworkVersion(
            []string{"/d/11.0.0-rc.2", "/d/not-a-version", "/d/11.0.0", "/d/11.0.0-rc.1"}
        )
        Assert.Equal([]string{"/d/11.0.0", "/d/11.0.0-rc.1", "/d/11.0.0-rc.2"}, ordered.ToArray())
    }
}
