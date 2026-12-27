# Downloads your TailwindPlus components to the place where the TailwindPlus MCP
# server looks for them. Run it again to update them.
#
#   irm https://richardkmichael.github.io/tailwindplus-downloader/install.ps1 | iex
#
# The downloader asks for your TailwindPlus login and sends it only to TailwindPlus.
# It runs with Bun, which is downloaded to a temporary folder and removed afterwards.

# A script block, so the settings below do not stay in the user's PowerShell session.
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell downloads very slowly while it shows progress.
  $ProgressPreference = 'SilentlyContinue'

  $bunVersion = '1.4.2'
  $ref = if ($env:TAILWINDPLUS_DOWNLOADER_REF) { $env:TAILWINDPLUS_DOWNLOADER_REF } else { 'latest' }
  # A 32-bit PowerShell reports the system's processor in the second variable.
  $processor = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  # The baseline build also runs on older Intel and AMD processors.
  $build = if ($processor -eq 'ARM64') { 'bun-windows-aarch64' } else { 'bun-windows-x64-baseline' }

  $data = Join-Path $env:LOCALAPPDATA 'mcp-tailwindplus'
  $temporary = Join-Path ([IO.Path]::GetTempPath()) "tailwindplus-$([guid]::NewGuid())"
  $saved = @{}
  foreach ($name in 'TEMP', 'TMP', 'BUN_INSTALL', 'BUN_INSTALL_CACHE_DIR', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH') {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
  }

  New-Item -ItemType Directory -Force $temporary, $data | Out-Null
  Push-Location $data
  try {
    Write-Host 'Preparing the downloader...'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $zip = Join-Path $temporary 'bun.zip'
    Invoke-WebRequest -UseBasicParsing -OutFile $zip "https://github.com/oven-sh/bun/releases/download/bun-v$bunVersion/$build.zip"
    Expand-Archive $zip $temporary

    $env:TEMP = $env:TMP = $temporary
    $env:BUN_INSTALL = Join-Path $temporary 'bun'
    $env:BUN_INSTALL_CACHE_DIR = Join-Path $temporary 'cache'
    $env:BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0'
    # The session is saved in the current folder too, so an update may not need a login.
    & (Join-Path $temporary "$build\bun.exe") x --bun "github:richardkmichael/tailwindplus-downloader#$ref" --output=components.new.json --overwrite --no-save-credentials
    if ($LASTEXITCODE -ne 0) { throw "The download failed (exit code $LASTEXITCODE)." }
    # Replace the previous file only after a complete download.
    Move-Item -Force components.new.json components.json

    Write-Host "`nYour components are ready: $(Join-Path $data 'components.json')"
  }
  finally {
    Pop-Location
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $temporary
  }
}
