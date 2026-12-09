#!/usr/bin/env bash
# Issue #3668, stage 2 of the sharded self-migration gate: validate ONE shard's
# apps against the already-migrated tree produced by
# run-cs2gs-selfmig-migrate.sh.
#
# Usage: run-cs2gs-selfmig-validate.sh <shard-name> <app-id> [<app-id> ...]
#
# Compile, ILVerify and test-parity are independent per app — that is the axis
# this shards on. The DISCOVERED app set stays the whole repository (identical
# --exclude/--passthrough list): `cs2gs validate --app` narrows what is
# executed, never what exists.
#
# Inputs (from the migrate artifact, unpacked under $SELFMIG_GATE_ROOT):
#   migrated/               the migrated tree
#   runs/<runId>/           per-app validation-context.json manifests
#   migrate-run-dir.txt     the manifest run directory
# Outputs under $SELFMIG_GATE_ROOT/shard-<name>/:
#   shard-run.json          this shard's partial run result (named distinctly from
#                           the inner runs/<runId>/run.json so the gate's merge
#                           cannot pick up the same result twice)
#   polished.tar.gz         the .gs files stage 2's `!!` polish pass rewrote
set -euo pipefail

if (( $# < 2 )); then
  echo "usage: $0 <shard-name> <app-id> [<app-id> ...]" >&2
  exit 2
fi

shard_name=$1
shift

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=build/selfmig-common.sh
source "$repo_root/build/selfmig-common.sh"
work_root=${SELFMIG_GATE_ROOT:-"${TMPDIR:-/tmp}/gsharp-cs2gs-selfmig"}
work_root=$(cd "$work_root" && pwd -P)
migrated_dir="$work_root/migrated"
manifest_run_dir=$(cat "$work_root/migrate-run-dir.txt")
shard_out="$work_root/shard-$shard_name"

if [[ ! -d "$migrated_dir" ]]; then
  echo "self-migration shard $shard_name: no migrated tree at $migrated_dir." >&2
  exit 1
fi

# The migrate artifact records absolute paths from the migrate runner; on a
# fresh runner the run directory lands at the same absolute location, but be
# explicit rather than trusting that.
if [[ ! -d "$manifest_run_dir" ]]; then
  manifest_run_dir=$(find "$work_root/runs" -maxdepth 2 -name run.json | sort | tail -1)
  manifest_run_dir=${manifest_run_dir%/run.json}
fi

rm -rf "$shard_out"
mkdir -p "$shard_out"

selfmig_build_prerequisites
selfmig_stage_corpus_sdk "$migrated_dir"

# Snapshot the tree so stage 2's `!!` polish rewrites can be shipped back to
# the gate job as a delta (see run-cs2gs-selfmig-gate.sh).
selfmig_hash_tree "$migrated_dir" > "$shard_out/pre.sha256"

app_args=()
for app in "$@"; do
  app_args+=(--app "$app")
done

# Capture on this runner. Different hosted images can have different targeting
# packs, which change MemberData rows even when both use the same SDK (#5443).
# A failed capture leaves no oracle; validation then fails closed for that app.
set +e
dotnet "$repo_root/out/bin/Release/Cs2Gs.Cli/cs2gs.dll" capture-test-oracle \
  --corpus "$selfmig_source_root" \
  --out "$shard_out/csharp-tests" \
  --manifests "$manifest_run_dir" \
  --config Release \
  "${selfmig_project_filters[@]}" \
  "${app_args[@]}" \
  2>&1 | tee "$shard_out/capture-test-oracle.log"
capture_exit=${PIPESTATUS[0]}
set -e
if (( capture_exit != 0 )); then
  echo "self-migration shard $shard_name: C# oracle capture failed (exit $capture_exit); validation will report missing oracles."
fi

# Issue #3721: the moment validation starts, so the per-app durations below can
# attribute the first app's cost. Captured after the prerequisite build so it
# measures validation, not the setup every shard pays equally.
validate_started=$(date +%s)

set +e
selfmig_with_corpus_runtime dotnet "$repo_root/out/bin/Release/Cs2Gs.Cli/cs2gs.dll" validate \
  --corpus "$selfmig_source_root" \
  --migrated "$migrated_dir" \
  --artifacts "$shard_out/runs" \
  --manifests "$manifest_run_dir" \
  --config Release \
  --csharp-test-oracle "$shard_out/csharp-tests" \
  --test-allowlist "$repo_root/tools/cs2gs/selfmig-test-allowlist.json" \
  --test-name-baseline "$repo_root/tools/cs2gs/selfmig-test-name-baseline.json" \
  "${selfmig_project_filters[@]}" \
  "${app_args[@]}" \
  | tee "$shard_out/validate.log"
validate_exit=${PIPESTATUS[0]}
set -e

# Exit 1 means "apps failed a stage", which is exactly what the gate job is
# there to judge; only exit 2 (tool error) fails the shard job itself.
if (( validate_exit >= 2 )); then
  echo "self-migration shard $shard_name: cs2gs validate errored (exit $validate_exit)." >&2
  exit "$validate_exit"
fi

shard_run_json=$(find "$shard_out/runs" -maxdepth 2 -name run.json | sort | tail -1)
if [[ -z "$shard_run_json" ]]; then
  echo "self-migration shard $shard_name: no run.json produced." >&2
  exit 1
fi
cp "$shard_run_json" "$shard_out/shard-run.json"

# Issue #3721: what each app in this shard actually cost, so the next run's
# matrix generator can balance on observation instead of on a structural proxy.
# Advisory data — never fail the shard over it.
if ! python3 "$repo_root/build/derive-selfmig-app-durations.py" \
  --runs "$shard_out/runs" \
  --manifests "$manifest_run_dir" \
  --started "$validate_started" > "$shard_out/shard-costs.json"; then
  echo "self-migration shard $shard_name: could not derive per-app durations." >&2
  echo '{}' > "$shard_out/shard-costs.json"
fi

selfmig_hash_tree "$migrated_dir" > "$shard_out/post.sha256"

# Files whose hash changed (or that appeared) during validation — i.e. what the
# polish pass rewrote. Almost always a small handful.
awk 'NR==FNR { before[$2] = $1; next } (!($2 in before)) || before[$2] != $1 { print $2 }' \
  "$shard_out/pre.sha256" "$shard_out/post.sha256" > "$shard_out/polished.txt"
polished_count=$(wc -l < "$shard_out/polished.txt" | tr -d ' ')
echo "self-migration shard $shard_name: $polished_count .gs file(s) rewritten by the polish pass."
if (( polished_count > 0 )); then
  tar -czf "$shard_out/polished.tar.gz" -C "$migrated_dir" -T "$shard_out/polished.txt"
fi

green=$(jq '[.apps[] | select(.succeeded)] | length' "$shard_out/shard-run.json")
total=$(jq '.apps | length' "$shard_out/shard-run.json")
echo "self-migration shard $shard_name: $green/$total apps green."
