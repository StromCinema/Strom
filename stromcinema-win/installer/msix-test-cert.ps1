# Makes a test certificate so the test package (npm run dist:store-test) can be installed on this PC before it goes to
# the Store. Run once, in cmd as administrator:
#   powershell -ExecutionPolicy Bypass -File installer\msix-test-cert.ps1
# The Store package itself needs no certificate: Microsoft signs it. Never upload or commit the .pfx file.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $PSScriptRoot 'test-cert'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$pfx = Join-Path $dir 'strom-test.pfx'
$cer = Join-Path $dir 'strom-test.cer'
$password = ConvertTo-SecureString -String 'strom-test' -Force -AsPlainText

$cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=Strom Test' -KeyUsage DigitalSignature -FriendlyName 'Strom test package' `
  -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddYears(3) `
  -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $password | Out-Null
Export-Certificate -Cert $cert -FilePath $cer | Out-Null
# Windows only installs a package whose certificate it trusts
Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\TrustedPeople' | Out-Null
Write-Host "Test certificate ready: $pfx"
Write-Host 'Now:  npm.cmd run dist:store-test'
