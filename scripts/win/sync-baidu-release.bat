@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0..\.."
echo ============================================================
echo   MeoAssistant Baidu Netdisk Release Sync (BaiduPCS-Go)
echo ============================================================
echo.
node "%~dp0..\sync-baidu-release.mjs" %*
echo.
popd
pause
