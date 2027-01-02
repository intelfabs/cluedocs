# ClueDocs v0.4.1 preview/source-flow performance probe runner (specialist C).
#
# Builds and runs crates/cluedocs-core/examples/cluedocs_v041_perf.rs against an
# isolated scratch root (fixtures + CLUEDOCS_DATA_DIR live outside the repo,
# under $Root) and writes the JSON report to docs/performance/v0.4.1/<Label>.json.
# No user documents are read and the report contains only counts, digests and
# timings (no absolute paths).
param(
    [ValidateSet("before", "after")][string]$Label = "after",
    [string]$Root = (Join-Path $env:TEMP "cluedocs_v041_perf"),
    [int]$Reps = 9,
    [int]$StageReps = 2,
    [switch]$SkipBuild
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$out = Join-Path $repo "docs/performance/v0.4.1/$Label.json"
if (-not $SkipBuild) {
    cargo build --release --manifest-path (Join-Path $repo "Cargo.toml") -p cluedocs-core --example cluedocs_v041_perf
    if ($LASTEXITCODE -ne 0) { throw "probe build failed" }
}
$exe = Join-Path $repo "target/release/examples/cluedocs_v041_perf.exe"
& $exe --root $Root --out $out --label $Label --reps $Reps --stage-reps $StageReps > $null
if ($LASTEXITCODE -ne 0) { throw "probe failed with exit code $LASTEXITCODE" }
Write-Output "wrote $out"
