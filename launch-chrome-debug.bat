@echo off
echo ========================================================
echo   Launching Chrome with Remote Debugging for AI Brain
echo ========================================================
echo.

:: Check if Chrome is already running
tasklist /FI "IMAGENAME eq chrome.exe" 2>NUL | find /I /N "chrome.exe">NUL
if "%ERRORLEVEL%"=="0" (
    echo [!] Chrome is currently running.
    echo     To enable remote debugging, all Chrome windows must close once.
    echo.
    set /p CONFIRM="Close running Chrome windows now? (Y/N): "
    if /I "%CONFIRM%"=="Y" (
        echo Closing Chrome...
        taskkill /F /IM chrome.exe >NUL 2>&1
        timeout /t 2 >NUL
    ) else (
        echo Aborted. Please close Chrome manually and re-run this script.
        pause
        exit /b 1
    )
)

echo Starting Google Chrome with AI Brain Autonomous Extension...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --load-extension="C:\Projects\bk\extension" "https://claude.ai"

echo Waiting for Chrome DevTools port to activate...
timeout /t 3 >NUL

if exist "%LOCALAPPDATA%\Google\Chrome\User Data\DevToolsActivePort" (
    echo.
    echo [OK] Chrome Remote Debugging is ACTIVE!
    echo      Antigravity can now drive Claude Web Free automatically.
) else (
    echo.
    echo [!] Chrome started, but DevToolsActivePort was not detected immediately.
    echo     Please make sure Chrome stays open.
)

echo.
pause
