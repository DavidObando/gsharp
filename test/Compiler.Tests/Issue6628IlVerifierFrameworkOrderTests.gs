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
        Assert.Equal([]string{"/d/11.0.0", "/d/11.0.0-rc.2", "/d/11.0.0-rc.1"}, ordered.ToArray())
    }

    @Fact
    func ByDescendingFrameworkVersion_OrdersPrereleasesBySemVerPrecedence() {
        // PR #6820 review: an ordinal label compare put `rc.9` above `rc.10` and `preview` above
        // `rc`, so a stale preview could win over the newest release candidate.
        let ordered = IlVerifier.ByDescendingFrameworkVersion(
            []string{"/d/11.0.0-rc.9", "/d/11.0.0-preview.3", "/d/11.0.0-rc.10", "/d/11.0.0-rc.2"}
        )
        Assert.Equal(
            []string{"/d/11.0.0-rc.10", "/d/11.0.0-rc.9", "/d/11.0.0-rc.2", "/d/11.0.0-preview.3"},
            ordered.ToArray()
        )
    }

    @Fact
    func ByDescendingFrameworkVersion_IgnoresBuildMetadata() {
        // PR #6820 review: build metadata is not part of precedence (SemVer 2.0.0 rule 10). Reading it
        // as part of the version dropped `11.0.1+b` entirely and sorted `rc.10+b` below `rc.9+b`.
        let ordered = IlVerifier.ByDescendingFrameworkVersion(
            []string{"/d/11.0.0-rc.9+b", "/d/11.0.1+b", "/d/11.0.0-rc.10+b", "/d/11.0.0"}
        )
        Assert.Equal([]string{"/d/11.0.1+b", "/d/11.0.0", "/d/11.0.0-rc.10+b", "/d/11.0.0-rc.9+b"}, ordered.ToArray())
    }

    @Theory
    @InlineData("", "rc.1", 1)
    @InlineData("rc.1", "", -1)
    @InlineData("rc.10", "rc.9", 1)
    @InlineData("rc.2", "rc.10", -1)
    @InlineData("rc.1", "rc.1", 0)
    @InlineData("rc", "rc.1", -1)
    @InlineData("rc.1", "rc.alpha", -1)
    @InlineData("preview.3", "rc.1", -1)
    // PR #6820 review: an identifier is numeric only when every character is a digit, and a numeric
    // identifier longer than `int32` must still compare numerically.
    @InlineData("rc.99999999999999999999", "rc.2", 1)
    @InlineData("rc.-1", "rc.1", 1)
    @InlineData("rc. 1", "rc.1", 1)
    func ComparePrereleasePrecedence_FollowsSemVerRule11(left string, right string, expected int32) {
        Assert.Equal(expected, int32.Sign(IlVerifier.ComparePrereleasePrecedence(left, right)))
    }
}
