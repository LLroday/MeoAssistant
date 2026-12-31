; Custom NSIS hooks for MeoAssistant (妙妙助手)
; Replaces electron-builder's default CHECK_APP_RUNNING with a strict path-scoped,
; multi-root (target + old HKCU/HKLM), file-lock-verified cleanup routine:
;   1) Cleans final $INSTDIR AND every registered old installation directory before uninstallOldVersion;
;   2) Covers normal installs, silent upgrades, elevated per-machine inner instances (interactive + silent),
;      and post-elevation uninstaller runs (via customUnInstall so silent machine-wide uninstalls elevate first);
;   3) Interactive upgrades preflight in check_only mode and ask confirmation before closing running app processes
;      so unsaved flow edits are not silently discarded;
;   4) Never self-elevates user-writable temp scripts and never runs unrestricted image-name termination;
;   5) Detects elevated MeoAssistant processes or external locks via Win32 CreateFileW(DELETE) + Restart Manager.

!macro _MEO_READ_LOCK_REPORT _OUTREG _TAG
  StrCpy ${_OUTREG} ""
  IfFileExists "$PLUGINSDIR\meo-lock-report.txt" 0 meo_rep_done_${_TAG}
    ClearErrors
    FileOpen $R4 "$PLUGINSDIR\meo-lock-report.txt" r
    IfErrors meo_rep_done_${_TAG}
    StrCpy $R5 0
    ${Do}
      IntOp $R5 $R5 + 1
      ${If} $R5 > 8
        ${ExitDo}
      ${EndIf}
      FileReadUTF16LE $R4 $R3
      IfErrors meo_rep_eof_${_TAG}
      StrCpy ${_OUTREG} "${_OUTREG}$R3"
    ${Loop}
    meo_rep_eof_${_TAG}:
    FileClose $R4
  meo_rep_done_${_TAG}:
  ${If} "${_OUTREG}" == ""
    StrCpy ${_OUTREG} "占用路径：$INSTDIR"
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
!macro _MEO_RESOLVE_OLD_DIR _ROOT_KEY _OUT_REG _TAG
  StrCpy ${_OUT_REG} ""
  ReadRegStr ${_OUT_REG} ${_ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} "${_OUT_REG}" == ""
    StrCpy $R3 ""
    ReadRegStr $R3 ${_ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${If} "$R3" == ""
      !ifdef UNINSTALL_REGISTRY_KEY_2
        ReadRegStr $R3 ${_ROOT_KEY} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
      !endif
    ${EndIf}
    ${If} "$R3" != ""
      Push $R3
      Call GetInQuotes
      Pop $R3
      ${If} "$R3" != ""
        Push $R3
        Call GetFileParent
        Pop ${_OUT_REG}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
!endif

!macro _MEO_CLOSE_RUNNING_DIRS _DIRS_EXPR _TAG
  StrCpy $R1 "${_DIRS_EXPR}"
  ${If} "$R1" != ""
    InitPluginsDir
    File /oname=$PLUGINSDIR\close-running.ps1 "${PROJECT_DIR}\build\close-running.ps1"

    ${Do}
      Delete "$PLUGINSDIR\meo-lock-report.txt"
      DetailPrint "正在检查运行中的妙妙助手与后台组件..."

      ; Interactive runs preflight in check_only mode so users get a confirmation
      ; prompt before closing a running desktop session (preserving unsaved work).
      ${IfNot} ${Silent}
        nsExec::Exec /TIMEOUT=20000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-running.ps1" -InstallDirs "$R1|" -ReportFile "$PLUGINSDIR\meo-lock-report.txt" -Mode check_only -WaitMs 500 -MaxDurationMs 15000`
        Pop $R0

        ${If} $R0 == 0
          ${ExitDo}
        ${EndIf}

        ${If} $R0 == 1
          !insertmacro _MEO_READ_LOCK_REPORT $R2 "${_TAG}_pre"
          MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "检测到妙妙助手或关联后台组件正在运行：$\r$\n$\r$\n$R2$\r$\n$\r$\n请先保存正在编辑的流程或配置，然后点击「确定」自动关闭上述进程并继续；点击「取消」中止。" /SD IDCANCEL IDOK meo_confirm_${_TAG}
          SetErrorLevel 2
          Quit
          meo_confirm_${_TAG}:
          Delete "$PLUGINSDIR\meo-lock-report.txt"
          DetailPrint "正在关闭运行中的妙妙助手与后台组件..."
          nsExec::Exec /TIMEOUT=20000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-running.ps1" -InstallDirs "$R1|" -ReportFile "$PLUGINSDIR\meo-lock-report.txt" -Mode check_and_kill -WaitMs 3000 -MaxDurationMs 15000`
          Pop $R0
        ${EndIf}
      ${Else}
        ; Trailing '|' ensures a trailing backslash on any directory path can never escape the closing quote.
        nsExec::Exec /TIMEOUT=20000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-running.ps1" -InstallDirs "$R1|" -ReportFile "$PLUGINSDIR\meo-lock-report.txt" -Mode check_and_kill -WaitMs 3000 -MaxDurationMs 15000`
        Pop $R0
      ${EndIf}

      ${If} $R0 == 0
        ${ExitDo}
      ${EndIf}

      ${If} $R0 == "error"
      ${OrIf} $R0 == "timeout"
        ${If} ${Silent}
          Abort "妙妙助手安装前进程检查失败（$R0），静默更新已中止。"
        ${EndIf}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "妙妙助手安装前进程与文件占用检查未能完成（状态：$R0）。$\r$\n$\r$\n请先手动确认已退出妙妙助手（右键右下角系统托盘图标 → 退出妙妙助手，以及已连接妙妙 MCP 的外部客户端），然后点击「重试」；或点击「取消」中止安装。" /SD IDCANCEL IDRETRY meo_retry_${_TAG}
        SetErrorLevel 2
        Quit
      ${EndIf}

      !insertmacro _MEO_READ_LOCK_REPORT $R2 "${_TAG}_a"

      ${If} $R0 == 2
        ${If} ${Silent}
          Abort "妙妙助手正以管理员身份运行或目录需要管理员权限，静默更新已中止：$R2"
        ${EndIf}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "检测到妙妙助手（或后台组件）正以管理员身份运行，或旧安装目录需要管理员权限：$\r$\n$\r$\n$R2$\r$\n$\r$\n请选择以下任一方式后继续：$\r$\n1. 手动关闭：右键右下角系统托盘图标（含 ^ 折叠区）→ 点击「退出妙妙助手」（仅点窗口 × 只会最小化到托盘），然后点击「重试」$\r$\n2. 自动关闭：点击「取消」，然后右键本安装包 → 选择「以管理员身份运行」" /SD IDCANCEL IDRETRY meo_retry_${_TAG}
        SetErrorLevel 2
        Quit
      ${EndIf}

      ${If} ${Silent}
        Abort "妙妙助手安装目录被占用，静默更新已中止：$R2"
      ${EndIf}

      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "妙妙助手安装目录仍有进程或文件被占用，暂时无法覆盖：$\r$\n$\r$\n$R2$\r$\n$\r$\n请按以下步骤处理后点击「重试」：$\r$\n1. 右键右下角系统托盘图标（含 ^ 折叠区）→ 点击「退出妙妙助手」（仅点窗口 × 只会最小化到托盘）$\r$\n2. 若外部 AI 工具已连接妙妙 MCP，请先关闭对应客户端或断开 MCP$\r$\n3. 若旧版以管理员身份运行，请点击「取消」后右键安装包「以管理员身份运行」" /SD IDCANCEL IDRETRY meo_retry_${_TAG}
      SetErrorLevel 2
      Quit
      meo_retry_${_TAG}:
    ${Loop}
  ${EndIf}
!macroend

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R7
    Push $R8
    !insertmacro _MEO_RESOLVE_OLD_DIR HKCU $R7 "chk_cu"
    StrCpy $R8 ""
    ${If} $installMode == "all"
      !insertmacro _MEO_RESOLVE_OLD_DIR HKLM $R8 "chk_lm"
    ${EndIf}
    !insertmacro _MEO_CLOSE_RUNNING_DIRS "$INSTDIR|$R7|$R8" "chk"
    Pop $R8
    Pop $R7
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  !endif
  ; In BUILD_UNINSTALLER, un.onInit calls un.checkAppRunning BEFORE initMultiUser elevates
  ; silent machine-wide uninstalls (/allusers /S). Cleanup runs in customUnInstall instead,
  ; after elevation and final $INSTDIR resolution, immediately before file removal.
!macroend

!ifdef BUILD_UNINSTALLER
!macro customUnInstall
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  !insertmacro _MEO_CLOSE_RUNNING_DIRS "$INSTDIR" "uninst"
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend
!endif

!ifndef BUILD_UNINSTALLER
; Interactive elevated per-machine inner instances skip installSection's CHECK_APP_RUNNING.
; Run cleanup AFTER install mode and directory selection (normalizing $INSTDIR identically to instFilesPre)
; and immediately advance to MUI_PAGE_INSTFILES via Abort so no extra page is shown.
!macro customPageAfterChangeDir
  Page custom MeoInnerPreInstallCleanup

  Function MeoInnerPreInstallCleanup
    ${If} ${UAC_IsInnerInstance}
      Push $0
      Push $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      Push $R8
      StrCpy $R6 "$INSTDIR"
      !ifdef allowToChangeInstallationDirectory
        ${StrContains} $0 "${APP_FILENAME}" $R6
        ${If} $0 == ""
          StrCpy $R6 "$R6\${APP_FILENAME}"
        ${EndIf}
      !endif
      !insertmacro _MEO_RESOLVE_OLD_DIR HKLM $R7 "inui_lm"
      !insertmacro _MEO_RESOLVE_OLD_DIR HKCU $R8 "inui_cu"
      !insertmacro _MEO_CLOSE_RUNNING_DIRS "$R6|$R7|$R8" "inner_ui"
      Pop $R8
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      Pop $0
    ${EndIf}
    Abort
  FunctionEnd
!macroend

; Silent elevated per-machine inner instances skip all UI pages (including customPageAfterChangeDir)
; and also skip installSection's CHECK_APP_RUNNING. Clean all target and old roots during init.
!macro customInit
  ${If} ${UAC_IsInnerInstance}
  ${AndIf} ${Silent}
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R7
    Push $R8
    !insertmacro _MEO_RESOLVE_OLD_DIR HKLM $R7 "ins_lm"
    !insertmacro _MEO_RESOLVE_OLD_DIR HKCU $R8 "ins_cu"
    !insertmacro _MEO_CLOSE_RUNNING_DIRS "$INSTDIR|$R7|$R8" "inner_s"
    Pop $R8
    Pop $R7
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend
!endif
