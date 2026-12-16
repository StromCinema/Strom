# Downloads a current FFmpeg build for Windows (BtbN, GPL, 64-bit) and puts ffmpeg.exe, ffprobe.exe and the
# licence in vendor\ffmpeg – where the installer takes them from.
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
Write-Host "Done: $dest"
