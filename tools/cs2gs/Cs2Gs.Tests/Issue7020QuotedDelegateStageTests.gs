// <copyright file="Issue7020QuotedDelegateStageTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import Cs2Gs.Translator
import System
import System.IO
import System.Threading.Tasks
import Xunit

/// The `CS2GS-QUOTED-DELEGATE` warning must reach a migration run, not only
/// the translation context: the Translate stage drops unlisted warnings.
open class Issue7020QuotedDelegateStageTests {
    @Fact
    async func TranslateStage_QuotedDelegateWarning_IsForwardedAndTheAppPasses() {
        let scratch = Path.Combine(
            AppContext.BaseDirectory,
            "pipeline-tests",
            "quoted-delegate",
            Guid.NewGuid().ToString("N")
        )
        let projectDir = Path.Combine(scratch, "source")
        let outRoot = Path.Combine(scratch, "out")
        Directory.CreateDirectory(projectDir)
        Directory.CreateDirectory(outRoot)
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let projectPath = Path.Combine(projectDir, "Quoted.csproj")
        File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Library</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
</Project>
`)
        File.WriteAllText(Path.Combine(projectDir, "Quoted.cs"), `
using System;
using System.Linq;
using System.Linq.Expressions;

public static class Quoted
{
    public static Expression<Func<int[], bool>> Make() => xs => xs.Any(x => x > 0);
}`)
        let compiler string? = LocalFunctionHoistTranslationTests.FindCompiler()
        Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
        let options = PipelineOptions{GscPath: compiler!!, OutputRoot: outRoot}
        let pipeline = MigrationPipeline(options, []IMigrationStage{TranslateStage()})
        let app = CorpusApp("test/QuotedDelegateWarning", projectPath, TargetKind.Library)
        let result = await pipeline.RunAsync([]CorpusApp{app})
        let appResult = Assert.Single(result.Apps)
        Assert.True(appResult.Succeeded, appResult.FailureCategory)
        let translateLog = File.ReadAllText(
            Assert.Single(Directory.GetFiles(outRoot, "translate.log", SearchOption.AllDirectories))
        )
        Assert.Contains(CSharpToGSharpTranslator.QuotedDelegateDiagnosticId, translateLog)
    }
}
