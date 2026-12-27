param(
    [string]$Version = "0.1.2",
    [string]$OutDir = "release"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$exe = Join-Path $root "target\release\cluedocs.exe"
$installer = Join-Path $root "target\release\bundle\nsis\ClueDocs_${Version}_x64-setup.exe"
$out = Join-Path $root $OutDir
$portableName = "ClueDocs-$Version-portable"
$stage = Join-Path $out $portableName
$portableZip = Join-Path $out "ClueDocs_${Version}_x64-portable.zip"
$installerOut = Join-Path $out "ClueDocs_${Version}_x64-setup.exe"

foreach ($required in @(
    $exe,
    $installer,
    (Join-Path $root "src-tauri\resources\pdfium\pdfium.dll"),
    (Join-Path $root "LICENSE"),
    (Join-Path $root "THIRD_PARTY_NOTICES.md"),
    (Join-Path $root "docs\DEPENDENCY_INVENTORY.md")
)) {
    if (-not (Test-Path $required)) {
        throw "Required release input is missing: $required"
    }
}

New-Item -ItemType Directory -Force -Path $out | Out-Null
if (Test-Path $stage) {
    Remove-Item -Recurse -Force $stage
}
New-Item -ItemType Directory -Force -Path (Join-Path $stage "licenses\pdfium") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stage "docs") | Out-Null

Copy-Item $exe (Join-Path $stage "ClueDocs.exe")
Copy-Item (Join-Path $root "src-tauri\resources\pdfium\pdfium.dll") (Join-Path $stage "pdfium.dll")
Copy-Item (Join-Path $root "LICENSE") (Join-Path $stage "LICENSE")
Copy-Item (Join-Path $root "THIRD_PARTY_NOTICES.md") (Join-Path $stage "THIRD_PARTY_NOTICES.md")
Copy-Item (Join-Path $root "docs\DEPENDENCY_INVENTORY.md") (Join-Path $stage "docs\DEPENDENCY_INVENTORY.md")
Copy-Item (Join-Path $root "src-tauri\resources\pdfium\LICENSE") (Join-Path $stage "licenses\pdfium\LICENSE")
Copy-Item (Join-Path $root "src-tauri\resources\pdfium\VERSION") (Join-Path $stage "licenses\pdfium\VERSION")
Copy-Item (Join-Path $root "src-tauri\resources\pdfium\licenses\*") (Join-Path $stage "licenses\pdfium")

@"
This marker enables portable mode for ClueDocs $Version.
ClueDocs keeps its SQLite database, extracted text, logs, and WebView2 profile
in the ClueDocsData folder beside this file.
"@ | Set-Content -Encoding UTF8 (Join-Path $stage "ClueDocs.portable")

@"
ClueDocs $Version - Portable (Windows x64)
=========================================

Run ClueDocs.exe. Keep pdfium.dll, licenses, and ClueDocs.portable beside it.

Portable data
  This build stores its local data in .\ClueDocsData (SQLite index, extracted
  text, logs, and WebView2 profile). Move the whole folder to move your data.
  Original documents are never modified.

Requirements
  Windows 10/11 x64 and Microsoft Edge WebView2 Runtime. No installer or
  administrator rights are required.

Note
  This build is not code-signed yet; Windows SmartScreen may warn on first run.
  ClueDocs is MIT-licensed. Third-party notices and PDFium licences are included.
"@ | Set-Content -Encoding UTF8 (Join-Path $stage "README.txt")

if (Test-Path $portableZip) {
    Remove-Item -Force $portableZip
}
Compress-Archive -Path $stage -DestinationPath $portableZip -CompressionLevel Optimal
Remove-Item -Recurse -Force $stage
Copy-Item $installer $installerOut -Force

$hashLines = @()
foreach ($asset in @($installerOut, $portableZip)) {
    $hash = (Get-FileHash -Algorithm SHA256 $asset).Hash.ToLowerInvariant()
    $hashLines += "$hash  $(Split-Path -Leaf $asset)"
}
$hashLines | Set-Content -Encoding ASCII (Join-Path $out "SHA256SUMS.txt")

Write-Output "Packaged release $Version in $out"
Get-ChildItem $out -File | Sort-Object Name | ForEach-Object {
    Write-Output ("{0}  {1}" -f $_.Name, $_.Length)
}
