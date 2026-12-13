; Custom NSIS hooks for MeoAssistant (妙妙助手)
; Ensures background native helpers are closed cleanly before upgrading or uninstalling
; so NSIS never hits Windows file-lock errors on native/*.exe.

!macro customInit
  nsExec::ExecToLog 'taskkill /IM winhelper.exe /F /T'
  nsExec::ExecToLog 'taskkill /IM meo-vision-pro.exe /F /T'
  nsExec::ExecToLog 'taskkill /IM meo-childsession-host.exe /F /T'
  Sleep 300
!macroend

!macro customUnInit
  nsExec::ExecToLog 'taskkill /IM winhelper.exe /F /T'
  nsExec::ExecToLog 'taskkill /IM meo-vision-pro.exe /F /T'
  nsExec::ExecToLog 'taskkill /IM meo-childsession-host.exe /F /T'
  Sleep 300
!macroend
