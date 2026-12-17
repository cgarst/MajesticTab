@echo off
rem Builds the release Android APK (arm64 only), signed with the release key named in .env at the repo root (ANDROID_KEYSTORE_FILE,
rem ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS; build-tauri.mjs loads them), and installs it on a device over adb, USB
rem or wireless. The APK is also left in dist\. For the debug build use build-android-userdebug.bat.
rem
rem   build\build-android-release.bat                    build, install and start the app
rem   build\build-android-release.bat --no-run           build and install only
rem   build\build-android-release.bat --no-install       build the APK only
rem   build\build-android-release.bat --no-build         install the APK already in dist\ without rebuilding
rem   build\build-android-release.bat --serial=<device>  which device, when adb lists more than one (never guessed: a TV counts)
rem   build\build-android-release.bat --replace          if the installed app is signed with another key, uninstall it first. THIS
rem                                                 DELETES THE APP'S DATA on the device, so it is never done without the flag
rem
rem Needs node, the Android SDK and NDK, and a JDK (see build\AGENTS.md).
setlocal enableextensions

set "ROOT=%~dp0.."
set "APP_ID=net.zathu.majestictab"
set "APK=%ROOT%\dist\MajesticTab-android.apk"
set "LOCK=%ROOT%\build\tauri\src-tauri\Cargo.lock"
set BUILD=1
set INSTALL=1
set RUN=1
set REPLACE=0
set "SERIAL="

:args
if "%~1"=="" goto args_done
if "%~1"=="--no-build" (set BUILD=0& shift & goto args)
if "%~1"=="--no-install" (set INSTALL=0& set RUN=0& shift & goto args)
if "%~1"=="--no-run" (set RUN=0& shift & goto args)
if "%~1"=="--replace" (set REPLACE=1& shift & goto args)
rem cmd splits --serial=NAME at the equals sign, so the name arrives as the next argument
if "%~1"=="--serial" (
    if "%~2"=="" goto usage
    set "SERIAL=%~2"
    shift & shift
    goto args
)
:usage
echo Unknown option %~1. The options are listed at the top of %~f0. 1>&2
exit /b 2
:args_done

rem Without a keystore build-tauri.mjs makes a debug build instead, so a missing one is refused here
if "%BUILD%"=="0" goto sdk
if defined ANDROID_KEYSTORE_FILE goto sdk
findstr /r /c:"^ANDROID_KEYSTORE_FILE=." "%ROOT%\.env" >nul 2>&1 || (echo ANDROID_KEYSTORE_FILE is not set in .env or the environment. 1>&2& exit /b 1)

:sdk
rem The Android SDK: the environment's, else where Android Studio puts it
if not defined ANDROID_HOME if defined ANDROID_SDK_ROOT set "ANDROID_HOME=%ANDROID_SDK_ROOT%"
if not defined ANDROID_HOME if exist "%LOCALAPPDATA%\Android\Sdk\platform-tools" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
set "ADB=adb"
if exist "%ANDROID_HOME%\platform-tools\adb.exe" set "ADB=%ANDROID_HOME%\platform-tools\adb.exe"

rem The device is settled before the long build, so a missing one is said at once
if "%INSTALL%"=="0" goto build
"%ADB%" version >nul 2>&1 || (echo adb was not found: install the Android platform tools. 1>&2& exit /b 1)
set COUNT=0
set FOUND=0
set "ONLY="
for /f "skip=1 tokens=1,2" %%a in ('call "%ADB%" devices') do if "%%b"=="device" (
    set /a COUNT+=1
    set "ONLY=%%a"
    if "%%a"=="%SERIAL%" set FOUND=1
)
if defined SERIAL goto named
if "%COUNT%"=="0" (
    echo No device is connected and authorised. Plug one in with USB debugging on, or use wireless debugging ^(adb pair, then adb connect^). 1>&2
    "%ADB%" devices 1>&2
    exit /b 1
)
if not "%COUNT%"=="1" (
    echo More than one device is connected. Pick one with --serial=: 1>&2
    "%ADB%" devices 1>&2
    exit /b 1
)
set "SERIAL=%ONLY%"
goto chosen
:named
if "%FOUND%"=="0" (echo %SERIAL% is not connected and authorised. 1>&2& exit /b 1)
:chosen
for /f "delims=" %%m in ('call "%ADB%" -s "%SERIAL%" shell getprop ro.product.model') do echo Device: %%m ^(%SERIAL%^)

:build
if "%BUILD%"=="0" goto install
rem An Android build rewrites the dependencies for its platform: build-tauri.mjs restores Cargo.toml, and the lock file
rem is put back here, whether or not the build succeeds
set "SAVED=%TEMP%\majestictab-cargo-lock-%RANDOM%"
copy /y "%LOCK%" "%SAVED%" >nul || exit /b 1
pushd "%ROOT%"
node build\build-tauri.mjs android --arm64
set BUILT=%ERRORLEVEL%
popd
copy /y "%SAVED%" "%LOCK%" >nul
del "%SAVED%"
if not "%BUILT%"=="0" (echo The build failed. 1>&2& exit /b 1)

:install
if not exist "%APK%" (echo There is no dist\MajesticTab-android.apk. Run without --no-build. 1>&2& exit /b 1)
if "%INSTALL%"=="0" (echo Built %APK%& exit /b 0)

echo Installing...
set "OUT=%TEMP%\majestictab-adb-install-%RANDOM%.txt"
"%ADB%" -s "%SERIAL%" install -r "%APK%" >"%OUT%" 2>&1
if not errorlevel 1 goto installed
findstr /c:"INSTALL_FAILED_UPDATE_INCOMPATIBLE" /c:"signatures do not match" "%OUT%" >nul
if errorlevel 1 (type "%OUT%" 1>&2& del "%OUT%"& exit /b 1)
if not "%REPLACE%"=="1" (
    echo The installed %APP_ID% is signed with another key, so Android will not update it. 1>&2
    echo Run again with --no-build --replace to uninstall it first. That DELETES the app's data on the device: 1>&2
    echo back up anything that is only there ^(Settings ^> Backup^) before you do. 1>&2
    del "%OUT%"
    exit /b 1
)
echo Uninstalling %APP_ID% ^(its data goes with it^)...
"%ADB%" -s "%SERIAL%" uninstall %APP_ID% || (del "%OUT%"& exit /b 1)
"%ADB%" -s "%SERIAL%" install "%APK%" || (del "%OUT%"& exit /b 1)

:installed
del "%OUT%" 2>nul
echo Installed the release build of %APP_ID%.
if "%RUN%"=="1" "%ADB%" -s "%SERIAL%" shell monkey -p %APP_ID% -c android.intent.category.LAUNCHER 1 >nul 2>&1
exit /b 0
