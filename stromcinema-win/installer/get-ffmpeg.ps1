# Downloads a current FFmpeg build for Windows (BtbN, GPL, 64-bit) and dovi_tool, and puts ffmpeg.exe, ffprobe.exe,
# dovi_tool.exe and the licences in vendor\ffmpeg – where the installer takes them from.
#   powershell -ExecutionPolicy Bypass -File installer\get-ffmpeg.ps1
$ErrorActionPreference = 'Stop'
$root   = Split-Path -Parent $PSScriptRoot
$dest   = Join-Path $root 'vendor\ffmpeg'
$url    = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
$zip    = Join-Path $env:TEMP 'strom-ffmpeg.zip'
$unpack = Join-Path $env:TEMP 'strom-ffmpeg'

Write-Host "Downloading $url ..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

if (Test-Path $unpack) { Remove-Item $unpack -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $unpack
$bin = Get-ChildItem -Path $unpack -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
if (-not $bin) { throw 'ffmpeg.exe was not found in the download.' }
$top = Split-Path -Parent $bin.DirectoryName

New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $bin.DirectoryName 'ffmpeg.exe')  $dest -Force
Copy-Item (Join-Path $bin.DirectoryName 'ffprobe.exe') $dest -Force
if (Test-Path (Join-Path $top 'LICENSE.txt')) { Copy-Item (Join-Path $top 'LICENSE.txt') (Join-Path $dest 'LICENSE-ffmpeg.txt') -Force }

Remove-Item $zip -Force
Remove-Item $unpack -Recurse -Force
& (Join-Path $dest 'ffmpeg.exe') -hide_banner -version | Select-Object -First 1

# dovi_tool (quietvoid, MIT licence): Dolby Vision profile 7 -> 8.1 for LG TVs. It goes next to ffmpeg.exe, where Strøm
# looks for it. The newest release is asked from GitHub; if that fails, a known version is used.
$doviZip    = Join-Path $env:TEMP 'strom-dovi.zip'
$doviUnpack = Join-Path $env:TEMP 'strom-dovi'
$doviUrl    = 'https://github.com/quietvoid/dovi_tool/releases/download/2.3.4/dovi_tool-2.3.4-x86_64-pc-windows-msvc.zip'
try {
  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/quietvoid/dovi_tool/releases/latest' -UseBasicParsing
  $asset = $rel.assets | Where-Object { $_.name -like '*x86_64-pc-windows-msvc.zip' } | Select-Object -First 1
  if ($asset) { $doviUrl = $asset.browser_download_url }
} catch { Write-Host 'GitHub did not answer; using dovi_tool 2.3.4.' }
Write-Host "Downloading $doviUrl ..."
Invoke-WebRequest -Uri $doviUrl -OutFile $doviZip -UseBasicParsing
if (Test-Path $doviUnpack) { Remove-Item $doviUnpack -Recurse -Force }
Expand-Archive -Path $doviZip -DestinationPath $doviUnpack
$dovi = Get-ChildItem -Path $doviUnpack -Recurse -Filter 'dovi_tool.exe' | Select-Object -First 1
if (-not $dovi) { throw 'dovi_tool.exe was not found in the download.' }
Copy-Item $dovi.FullName $dest -Force
$doviLicence = Get-ChildItem -Path $doviUnpack -Recurse -Filter 'LICENSE*' | Select-Object -First 1
if ($doviLicence) { Copy-Item $doviLicence.FullName (Join-Path $dest 'LICENSE-dovi_tool.txt') -Force }
Remove-Item $doviZip -Force
Remove-Item $doviUnpack -Recurse -Force
& (Join-Path $dest 'dovi_tool.exe') --version

Write-Host "Done: $dest"
