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

function Get-LockingProcesses([string]$Path) {
    if (-not $Path -or -not (Test-Path $Path)) { return @() }
    if (-not ("MajesticTabRestartManager" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class MajesticTabRestartManager {
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, IntPtr rgApplications, uint nServices, string[] rgsServiceNames);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, out uint lpdwRebootReasons);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint pSessionHandle);

    [StructLayout(LayoutKind.Sequential)]
    private struct RM_UNIQUE_PROCESS {
        public int dwProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RM_PROCESS_INFO {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string strServiceShortName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    public static string[] GetLockingProcesses(string path) {
        uint handle;
        if (RmStartSession(out handle, 0, Guid.NewGuid().ToString()) != 0) return Array.Empty<string>();
        try {
            if (RmRegisterResources(handle, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return Array.Empty<string>();
            uint needed = 0, count = 0, reasons = 0;
            int res = RmGetList(handle, out needed, ref count, null, out reasons);
            if (res != 234 || needed == 0) return Array.Empty<string>();
            var infos = new RM_PROCESS_INFO[needed];
            count = needed;
            if (RmGetList(handle, out needed, ref count, infos, out reasons) != 0) return Array.Empty<string>();
            var result = new List<string>((int)count);
            for (int i = 0; i < count; i++) {
                result.Add(string.Format("{0} (PID {1})", infos[i].strAppName, infos[i].Process.dwProcessId));
            }
            return result.ToArray();
        } finally {
            RmEndSession(handle);
        }
    }
}
"@
    }
    return @([MajesticTabRestartManager]::GetLockingProcesses($Path))
}

function Wait-UntilUnlocked([string]$Path, [int]$TimeoutSeconds = 5) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ($true) {
        $locks = @(Get-LockingProcesses $Path)
        if ($locks.Count -eq 0) { return }
        if ((Get-Date) -ge $deadline) {
            throw "MajesticTab executable is still in use by: $($locks -join ', ')"
        }
        Start-Sleep -Milliseconds 200
    }
}

$running = @(Get-Process majestictab -ErrorAction SilentlyContinue)
if ($running) {
    Write-Host "Closing MajesticTab..."
    # With Keep running when closed on, closing the window only hides it, so ask the app to quit.
    # A copy from before --quit shows its window instead and is stopped below
    $runningExe = Get-InstalledExe
    if ($runningExe -and (Test-Path $runningExe)) { Start-Process $runningExe -ArgumentList "--quit" }
    $running | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(15)
    $stopErrors = @()
    while ($remaining = @(Get-Process majestictab -ErrorAction SilentlyContinue)) {
        if ((Get-Date) -ge $deadline) {
            $left = $remaining | ForEach-Object { "PID $($_.Id) $($_.Path)" }
            throw "MajesticTab is still running after attempting to close it: $($left -join ', '). $($stopErrors -join ' ')"
        }
        $remaining | Stop-Process -Force -ErrorAction SilentlyContinue -ErrorVariable stopErrors
        Start-Sleep -Milliseconds 500
    }
}

$installedExe = Get-InstalledExe
if ($installedExe) {
    Wait-UntilUnlocked $installedExe 5
}

Write-Host "Installing $($installer.Name)..."
$setup = Start-Process $installer.FullName -ArgumentList "/S" -Wait -PassThru
if ($setup.ExitCode -eq 2 -and $installedExe) {
    Start-Sleep -Seconds 1
    Wait-UntilUnlocked $installedExe 5
    $setup = Start-Process $installer.FullName -ArgumentList "/S" -Wait -PassThru
}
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
