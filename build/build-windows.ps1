# Builds the Windows installer (the same build as `node build/build-tauri.mjs windows`), installs it over the copy of
# MajesticTab on this computer and starts it. The installer is also left in dist/.
#
#   build\build-windows.ps1         build, install and start the app
#   build\build-windows.ps1 --dev   (alias --debug) with the web inspector, debug bridge (port 9555) and CDP (port 9333) on.
#                                   Same app identifier, so it installs over the normal one and keeps its data
#   other options (--arm64, --channel=<id>, ...) go to build-tauri.mjs
$ErrorActionPreference = "Stop"

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if ((Test-Path $cargoBin) -and ($env:PATH -notlike "*$cargoBin*")) {
    $env:PATH = "$cargoBin;$env:PATH"
}

$rootDir = Split-Path $PSScriptRoot -Parent
$buildArgs = @($args | ForEach-Object { if ($_ -in "--dev", "--debug") { "--debug-tools" } else { $_ } })

# The updater public key, as in build-macos.sh, so this build can verify signed in-app updates.
if (-not $env:TAURI_UPDATER_PUBKEY) {
    $pubkeyFile = Join-Path $env:USERPROFILE ".tauri\majestictab-updater.key.pub"
    if (Test-Path $pubkeyFile) {
        $env:TAURI_UPDATER_PUBKEY = (Get-Content $pubkeyFile -Raw).Trim()
    } else {
        $env:TAURI_UPDATER_PUBKEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEVDRUZEMURFMUExRTI4MzUKUldRMUtCNGEzdEh2N0hhVmg3UXVEYzY5ZGNyWlBvc3pHempXR2djQWdYN1JUSmd3TEt0K2QvVzQK"
    }
}

$started = Get-Date
node (Join-Path $PSScriptRoot "build-tauri.mjs") windows @buildArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Only an installer from this run: dist/ keeps those of earlier versions
$installer = Get-ChildItem (Join-Path $rootDir "dist") -Filter "MajesticTab*-setup.exe" |
    Where-Object { $_.LastWriteTime -ge $started } |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) { throw "The build left no new installer in $rootDir\dist" }

$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MajesticTab"
function Get-InstalledExe {
    $location = (Get-ItemProperty $uninstallKey -ErrorAction SilentlyContinue).InstallLocation
    if ($location) { Join-Path $location.Trim('"') "majestictab.exe" }
}

$running = @(Get-Process majestictab -ErrorAction SilentlyContinue)
if ($running) {
    Write-Host "Closing MajesticTab..."
    $running | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }
    $running | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
    $remaining = @(Get-Process majestictab -ErrorAction SilentlyContinue)
    if ($remaining) {
        $remaining | Stop-Process -Force -ErrorAction SilentlyContinue
        $remaining | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
    }
    if (Get-Process majestictab -ErrorAction SilentlyContinue) {
        throw "MajesticTab is still running after attempting to close it"
    }
}

Write-Host "Installing $($installer.Name)..."
$setup = Start-Process $installer.FullName -ArgumentList "/S" -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "The installer failed with exit code $($setup.ExitCode)" }

$exe = Get-InstalledExe
if (-not $exe -or -not (Test-Path $exe)) { throw "MajesticTab was not found after installing" }
Write-Host "Installed to $(Split-Path $exe -Parent)"
$isDev = $buildArgs -contains "--debug-tools"
if ($isDev) {
    $prevWebView2Args = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
    if (-not $prevWebView2Args) {
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9333"
    } elseif ($prevWebView2Args -notmatch "--remote-debugging-port=") {
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "$prevWebView2Args --remote-debugging-port=9333"
    }
    try {
        Start-Process $exe
    } finally {
        if ($null -eq $prevWebView2Args) {
            Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
        } else {
            $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $prevWebView2Args
        }
    }
} else {
    Start-Process $exe
}
