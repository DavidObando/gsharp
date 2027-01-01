#!/usr/bin/env bash
# ASP.NET Request Delegate Generator end to end (#6605, #7306): gsgen projects
# G# MapGet calls, RDG optional and required parameters round-trip, and NativeAOT has no warnings.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) RID=osx-arm64 ;;
    Darwin-x86_64) RID=osx-x64 ;;
    Linux-x86_64) RID=linux-x64 ;;
    Linux-aarch64|Linux-arm64) RID=linux-arm64 ;;
    *) echo "SKIP: no NativeAOT RID for $(uname -s)-$(uname -m)"; exit 0 ;;
esac

SCRATCH="$ROOT/out/artifacts/gsgen-rdg-aot-$$"
[[ ! -e "$SCRATCH" ]] || { echo "Scratch directory already exists: $SCRATCH"; exit 1; }
mkdir -p "$SCRATCH"
SERVER_PID=""
cleanup() {
    [[ -z "$SERVER_PID" ]] || kill "$SERVER_PID" 2>/dev/null || true
    rm -rf "$SCRATCH"
}
trap cleanup EXIT
cd "$SCRATCH"
printf '<Project />\n' > Directory.Build.props
printf '<Project />\n' > Directory.Build.targets
cat > NuGet.config <<CONFIG
<?xml version="1.0" encoding="utf-8"?>
<configuration><packageSources><clear /><add key="local" value="$ROOT/out/bin/Release/nupkgs" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>
CONFIG
cat > Rdg.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>Exe</OutputType><EnableRequestDelegateGenerator>true</EnableRequestDelegateGenerator></PropertyGroup><ItemGroup><FrameworkReference Include="Microsoft.AspNetCore.App" /></ItemGroup></Project>
PROJECT
cat > Program.gs <<'SOURCE'
import System
import Microsoft.AspNetCore.Builder
import Microsoft.AspNetCore.Http
import Microsoft.AspNetCore.Http.Json
import Microsoft.Extensions.DependencyInjection
import System.Text.Json.Serialization
import System.Threading.Tasks

class Todo {
    prop Title string? { get; set; }
}

class PassFilter : IEndpointFilter {
    func InvokeAsync(context EndpointFilterInvocationContext, next EndpointFilterDelegate) ValueTask[object?] ->
    next(context)
}

@JsonSerializable(typeof(Todo))
partial class TodoContext : JsonSerializerContext {}

func Main(args []string) {
    let builder = WebApplication.CreateSlimBuilder(args)
    let _ = builder.Services.ConfigureHttpJsonOptions(
        (options JsonOptions) -> options.SerializerOptions.TypeInfoResolverChain.Insert(0, TodoContext.Default))
    let app = builder.Build()
    let health Func[string] = () -> "ok"
    let _ = app.MapGet("/health", health)
    let echo Func[int32, string] = (id int32) -> "id=" + id.ToString()
    let _ = app.MapGet("/items/{id}", echo)
    let optionalString Func[string?, string] = (filter string?) -> "filter=" + (filter ?? "<none>")
    let _ = app.MapGet("/optional/string", optionalString)
    let optionalInt Func[int32?, string] = (limit int32?) ->
        "limit=" + (limit?.ToString() ?? "<none>")
    let _ = app.MapGet("/optional/int", optionalInt)
    // An endpoint filter selects the other generated request path.
    let filtered = app.MapGet("/filtered/string", optionalString)
    let _ = filtered.AddEndpointFilter(PassFilter())
    let requiredString Func[string, string] = (name string) -> "name=" + name
    let _ = app.MapGet("/required/string", requiredString)
    let requiredBody Func[Todo, string] = (todo Todo) -> "title=" + (todo.Title ?? "<none>")
    let _ = app.MapPost("/required/body", requiredBody)
    app.Run()
}
SOURCE

fail() { printf '%s\n' "$@"; exit 1; }

build=$(dotnet build Rdg.gsproj -c Release -v:q 2>&1) || fail "$build"
for code in GS9203 GS0649 GS0650 IL2026 IL3050; do
    [[ "$build" != *"$code"* ]] || fail "$build" "Unexpected $code in build output."
done
MANIFEST=obj/Release/net11.0/gsgen/gsgen.manifest
[[ -s "$MANIFEST" ]] || fail "Expected a non-empty $MANIFEST."
grep -rqs "InterceptsLocation" obj/Release/net11.0/gsgen || fail "The Request Delegate Generator did not intercept MapGet."

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'; }

# Starts "$@" on a free port and checks both endpoints.
check_server() {
    local port log
    port=$(free_port)
    log="$SCRATCH/server-$port.log"
    ASPNETCORE_URLS="http://127.0.0.1:$port" "$@" >"$log" 2>&1 &
    SERVER_PID=$!
    local health=""
    for _ in $(seq 1 100); do
        health=$(curl -fsS "http://127.0.0.1:$port/health" 2>/dev/null) && break
        kill -0 "$SERVER_PID" 2>/dev/null || fail "Server exited early:" "$(cat "$log")"
        sleep 0.2
    done
    local item missing_string present_string missing_int present_int
    item=$(curl -fsS "http://127.0.0.1:$port/items/42" 2>/dev/null || true)
    missing_string=$(curl -fsS "http://127.0.0.1:$port/optional/string" 2>/dev/null || true)
    present_string=$(curl -fsS "http://127.0.0.1:$port/optional/string?filter=x" 2>/dev/null || true)
    missing_int=$(curl -fsS "http://127.0.0.1:$port/optional/int" 2>/dev/null || true)
    present_int=$(curl -fsS "http://127.0.0.1:$port/optional/int?limit=3" 2>/dev/null || true)
    local missing_required present_required body empty_body missing_filtered
    missing_filtered=$(curl -fsS "http://127.0.0.1:$port/filtered/string" 2>/dev/null || true)
    missing_required=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/required/string" || true)
    present_required=$(curl -fsS "http://127.0.0.1:$port/required/string?name=x" 2>/dev/null || true)
    body=$(curl -fsS -H 'Content-Type: application/json' -d '{"title":"t"}' "http://127.0.0.1:$port/required/body" 2>/dev/null || true)
    empty_body=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$port/required/body" || true)
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
    [[ "$health" == ok ]] || fail "Expected /health to return ok, got: $health" "$(cat "$log")"
    [[ "$item" == id=42 ]] || fail "Expected /items/42 to return id=42, got: $item" "$(cat "$log")"
    [[ "$missing_string" == "filter=<none>" ]] ||
        fail "Expected omitted string query to return filter=<none>, got: $missing_string" "$(cat "$log")"
    [[ "$present_string" == "filter=x" ]] ||
        fail "Expected string query to return filter=x, got: $present_string" "$(cat "$log")"
    [[ "$missing_int" == "limit=<none>" ]] ||
        fail "Expected omitted integer query to return limit=<none>, got: $missing_int" "$(cat "$log")"
    [[ "$present_int" == "limit=3" ]] ||
        fail "Expected integer query to return limit=3, got: $present_int" "$(cat "$log")"
    [[ "$missing_filtered" == "filter=<none>" ]] ||
        fail "Expected filtered omitted query to return filter=<none>, got: $missing_filtered" "$(cat "$log")"
    [[ "$missing_required" == 400 ]] ||
        fail "Expected omitted required query to return 400, got: $missing_required" "$(cat "$log")"
    [[ "$present_required" == "name=x" ]] ||
        fail "Expected required query to return name=x, got: $present_required" "$(cat "$log")"
    [[ "$body" == "title=t" ]] || fail "Expected JSON body to return title=t, got: $body" "$(cat "$log")"
    [[ "$empty_body" == 400 ]] || fail "Expected empty body to return 400, got: $empty_body" "$(cat "$log")"
}

check_server dotnet bin/Release/net11.0/Rdg.dll

if [[ "${GSHARP_E2E_JIT_ONLY:-}" == "1" ]]; then
    printf '%s\n' 'Request Delegate Generator JIT server answered optional and required parameter cases.'
    exit 0
fi

publish=$(dotnet publish Rdg.gsproj -c Release -r "$RID" -p:PublishAot=true -o "$SCRATCH/aot" 2>&1) || fail "$publish"
for code in IL2026 IL3050; do
    [[ "$publish" != *"$code"* ]] || fail "$publish" "NativeAOT publish reported $code."
done
[[ -x "$SCRATCH/aot/Rdg" ]] || fail "$publish" "NativeAOT executable missing."
check_server "$SCRATCH/aot/Rdg"

printf '%s\n' 'Request Delegate Generator intercepted G# MapGet calls; JIT and NativeAOT servers answered optional and required parameters without IL2026/IL3050.'
