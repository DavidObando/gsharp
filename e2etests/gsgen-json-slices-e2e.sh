#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT
cd "$SCRATCH"
export NUGET_PACKAGES="$SCRATCH/packages"
cat > NuGet.config <<CONFIG
<configuration><packageSources><clear /><add key="local" value="$ROOT/out/bin/Release/nupkgs" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>
CONFIG
cat > JsonSlices.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>
PROJECT
cat > Program.gs <<'SOURCE'
package App

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization

class Item {
    prop Label string
}

class Result {
    prop Values []float64
    prop Items []Item
    prop Nested [][]int32
    prop OptionalValues []int32?
    prop MaybeItems []?Item
    prop OptionalElements []Item?
}

@JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)
@JsonSerializable(typeof(Result))
@JsonSerializable(typeof(Dictionary[string, List[int32]]), TypeInfoPropertyName: "NestedDictionary")
@JsonSerializable(typeof(slice[int32]), TypeInfoPropertyName: "NativeSlice")
partial class ResultContext : JsonSerializerContext {}

func Main() {
    let result = Result{
        Values: []float64{1.5},
        Items: []Item{Item{Label: "i"}},
        Nested: [][]int32{[]int32{2, 3}},
        OptionalValues: []int32?{nil, 4},
        MaybeItems: nil,
        OptionalElements: []Item?{nil, Item{Label: "j"}}
    }
    let typeInfo = ResultContext.Default.Result
    let json = JsonSerializer.Serialize(result, typeInfo)
    Console.WriteLine(json)
    let restored = JsonSerializer.Deserialize(json, typeInfo)!!
    Console.WriteLine(JsonSerializer.Serialize(restored, typeInfo))

    let nestedInfo = ResultContext.Default.NestedDictionary
    let dictionary = JsonSerializer.Deserialize("{\"x\":[1,2]}", nestedInfo)!!
    Console.WriteLine(JsonSerializer.Serialize(dictionary, nestedInfo))
    Console.WriteLine(JsonSerializer.Serialize(slice[int32]{1, 2}, ResultContext.Default.NativeSlice))
}
SOURCE

build=$(dotnet build JsonSlices.gsproj -c Release -v:q 2>&1) || { printf '%s\n' "$build"; exit 1; }
if [[ "$build" == *SYSLIB1225* || "$build" == *CS8785* ]]; then
    printf '%s\n' "$build"
    exit 1
fi
output=$(dotnet run --project JsonSlices.gsproj -c Release --no-build --no-restore)
expected='{"values":[1.5],"items":[{"label":"i"}],"nested":[[2,3]],"optionalValues":[null,4],"maybeItems":null,"optionalElements":[null,{"label":"j"}]}'
[[ "$output" == "$expected"$'\n'"$expected"$'\n''{"x":[1,2]}'$'\n''[1,2]' ]] || { printf 'Unexpected JSON output:\n%s\n' "$output"; exit 1; }
echo 'Generated JSON context round-tripped slice properties and a nested generic dictionary, and wrote a native slice.'
