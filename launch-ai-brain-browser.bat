@echo off
setlocal
set "PROFILE_DIR=C:\Projects\bk\.chrome-profiles\ai-brain-worker"
set "BRAIN_EXT=C:\Projects\bk\extension"
set "CS_DIST=C:\Projects\claudeswitch\dist"
set "EXT_LIST=%BRAIN_EXT%"
if exist "%CS_DIST%\manifest.json" (
  set "EXT_LIST=%BRAIN_EXT%,%CS_DIST%"
)

if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%"

set "CHROME_EXE=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_EXE%" (
  set "CHROME_EXE=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
)

start "" "%CHROME_EXE%" ^
  --user-data-dir="%PROFILE_DIR%" ^
  --no-first-run ^
  --no-default-browser-check ^
  --disable-backgrounding-occluded-windows ^
  --disable-features=CalculateNativeWinOcclusion ^
  --load-extension="%EXT_LIST%" ^
  "https://claude.ai/new" "https://gemini.google.com/app"

echo Started isolated AI Brain Chrome profile at %PROFILE_DIR%
echo Tip: Sign into secondary/worker accounts here and turn Auto-Consultation OFF in your personal Chrome window.
