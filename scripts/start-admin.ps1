$ErrorActionPreference = 'SilentlyContinue'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', $MyInvocation.MyCommand.Path
  )
  exit 0
}

# Elevated: cleanly stop any existing MeoAssistant instance on port 8737
$lines = netstat -ano | Select-String ':8737 ' | Select-String 'LISTENING'
foreach ($line in $lines) {
  $parts = ($line.ToString().Trim() -split '\s+')
  $pidStr = $parts[$parts.Length - 1]
  if ($pidStr -match '^\d+$' -and [int]$pidStr -gt 0) {
    taskkill /PID $pidStr /T /F | Out-Null
  }
}
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 1200

# Launch MeoAssistant directly from this elevated token (no hidden vbs/cmd downgrade)
$root = Split-Path -Parent $PSScriptRoot
$electronExe = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (Test-Path $electronExe) {
  Start-Process -FilePath $electronExe -ArgumentList '.' -WorkingDirectory $root
} else {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c npm start' -WorkingDirectory $root -WindowStyle Hidden
}
