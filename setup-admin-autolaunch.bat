@echo off
setlocal
cd /d "%~dp0"
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting one-time Administrator approval to register MeoAssistant_Elevated task...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "LAUNCHER=%ROOT%\scripts\launch-elevated-hidden.vbs"

> "%LAUNCHER%" echo Set sh = CreateObject("WScript.Shell")
>> "%LAUNCHER%" echo sh.CurrentDirectory = "%ROOT%"
>> "%LAUNCHER%" echo sh.Run "cmd.exe /c npm start", 0, False

schtasks /Create /F /TN "MeoAssistant_Elevated" /TR "wscript.exe \"%LAUNCHER%\"" /SC ONLOGON /RL HIGHEST /IT
if %errorlevel% neq 0 (
  echo Failed to create scheduled task.
  pause
  exit /b 1
)

echo.
echo [OK] Registered Windows Scheduled Task "MeoAssistant_Elevated" (Run with Highest Privileges).
echo From now on, MeoAssistant starts elevated automatically at logon, or anytime via:
echo   schtasks /Run /TN "MeoAssistant_Elevated"
echo Starting MeoAssistant elevated now...
schtasks /Run /TN "MeoAssistant_Elevated"
timeout /t 2 >nul
