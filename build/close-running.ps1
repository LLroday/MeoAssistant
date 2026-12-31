param(
  [string]$InstallDir = '',
  [string]$InstallDirs = '',
  [string]$ReportFile = '',
  [ValidateSet('check_and_kill', 'check_only')]
  [string]$Mode = 'check_and_kill',
  [string]$SkipPids = '',
  [int]$WaitMs = 3000,
  [int]$MaxDurationMs = 15000
)

$ErrorActionPreference = 'Stop'

function Write-Report([string[]]$Lines) {
  if ([string]::IsNullOrWhiteSpace($ReportFile)) { return }
  try {
    $dir = Split-Path -Parent $ReportFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $text = ($Lines | Where-Object { $_ -ne $null -and $_ -ne '' }) -join "`r`n"
    $utf16NoBom = New-Object System.Text.UnicodeEncoding($false, $false)
    [System.IO.File]::WriteAllText($ReportFile, $text, $utf16NoBom)
  } catch { }
}

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

$overallDeadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(3000, $MaxDurationMs))

# Collect all candidate installation roots (target + old HKCU/HKLM registrations)
$rawDirs = New-Object 'System.Collections.Generic.List[string]'
if (-not [string]::IsNullOrWhiteSpace($InstallDir)) {
  $rawDirs.Add($InstallDir)
}
if (-not [string]::IsNullOrWhiteSpace($InstallDirs)) {
  foreach ($part in ($InstallDirs -split '\|')) {
    if (-not [string]::IsNullOrWhiteSpace($part)) {
      $rawDirs.Add($part)
    }
  }
}

if ($rawDirs.Count -eq 0) {
  exit 0
}

# Safety guard: refuse drive roots, UNC roots, or top-level system/user profile directories.
# Include ProgramW6432 and CommonProgramW6432 so 32-bit PowerShell protects native x64 Program Files.
$forbiddenSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$forbiddenCandidates = @(
  $env:SystemRoot,
  $env:ProgramFiles,
  ${env:ProgramFiles(x86)},
  $env:ProgramW6432,
  $env:CommonProgramFiles,
  ${env:CommonProgramFiles(x86)},
  $env:CommonProgramW6432,
  $env:ProgramData,
  $env:LOCALAPPDATA,
  $env:APPDATA,
  $env:USERPROFILE,
  $env:PUBLIC,
  $env:TEMP,
  $env:TMP
)
foreach ($fc in $forbiddenCandidates) {
  if ([string]::IsNullOrWhiteSpace($fc)) { continue }
  try {
    $normFc = [System.IO.Path]::GetFullPath($fc).TrimEnd('\', '/')
    [void]$forbiddenSet.Add($normFc)
  } catch { }
}

$roots = New-Object 'System.Collections.Generic.List[object]'
$seenRoots = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

# Product-specific installation root markers (never generic Electron files like resources\app.asar)
$installRootMarkers = @(
  '妙妙助手.exe',
  'Uninstall 妙妙助手.exe',
  'resources\mcp\mcp-server.cjs',
  'resources\native\winhelper.exe',
  'resources\native\visionpro\meo-vision-pro.exe',
  'resources\native\meo-childsession-host.exe',
  'resources\native\ocr-server.ps1'
)

# Exact allowlisted MeoAssistant executable paths (relative to a verified install root)
$allowedRelExes = @(
  '妙妙助手.exe',
  'resources\native\winhelper.exe',
  'resources\native\visionpro\meo-vision-pro.exe',
  'resources\native\meo-childsession-host.exe'
)

# Exact allowlisted bundled script entrypoints (relative to a verified install root)
$allowedNodeScripts = @(
  'resources\mcp\mcp-server.cjs',
  'resources\app\scripts\child-session-agent.js'
)
$allowedPsScripts = @(
  'resources\native\ocr-server.ps1',
  'resources\native\ocr.ps1'
)

# Product executable basenames used ONLY to label path-scoped Restart Manager elevated holders (never killed by name)
$productExeNames = @(
  '妙妙助手.exe',
  'winhelper.exe',
  'meo-vision-pro.exe',
  'meo-childsession-host.exe'
)

foreach ($raw in $rawDirs) {
  $trimmed = $raw.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
  $norm = ''
  try {
    $norm = [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\', '/')
  } catch {
    Write-Report @("无效的安装目录：$trimmed")
    exit 3
  }
  $isDriveRoot = ($norm.Length -lt 4) -or ($norm -match '^[A-Za-z]:$')
  $isUncRoot = ($norm -match '^\\\\[^\\]+\\[^\\]+$')
  if ($isDriveRoot -or $isUncRoot -or $forbiddenSet.Contains($norm)) {
    Write-Report @("安全保护：拒绝扫描系统根目录或顶层目录（$norm）")
    exit 3
  }
  if (-not $seenRoots.Add($norm)) { continue }
  if (-not (Test-Path -LiteralPath $norm -PathType Container)) { continue }

  $hasMarker = $false
  foreach ($m in $installRootMarkers) {
    if (Test-Path -LiteralPath (Join-Path $norm $m) -PathType Leaf) {
      $hasMarker = $true
      break
    }
  }
  if (-not $hasMarker) {
    # Existing folder lacks product-specific MeoAssistant markers: never scan or terminate
    continue
  }

  $allowedExeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($rel in $allowedRelExes) {
    [void]$allowedExeSet.Add((Join-Path $norm $rel))
  }
  $allowedNodeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($rel in $allowedNodeScripts) {
    [void]$allowedNodeSet.Add((Join-Path $norm $rel))
  }
  $allowedPsSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($rel in $allowedPsScripts) {
    [void]$allowedPsSet.Add((Join-Path $norm $rel))
  }

  $roots.Add([pscustomobject]@{
    Path = $norm
    Prefix = $norm + '\'
    AllowedExeSet = $allowedExeSet
    AllowedNodeSet = $allowedNodeSet
    AllowedPsSet = $allowedPsSet
  })
}

if ($roots.Count -eq 0) {
  exit 0
}

function Get-AllWin32Processes {
  try {
    $list = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
    return [pscustomobject]@{ Ok = $true; Procs = $list; Error = '' }
  } catch {
    $err1 = $_.Exception.Message
    try {
      $list = @(Get-WmiObject -Class Win32_Process -ErrorAction Stop)
      return [pscustomobject]@{ Ok = $true; Procs = $list; Error = '' }
    } catch {
      return [pscustomobject]@{ Ok = $false; Procs = @(); Error = "$err1 / $($_.Exception.Message)" }
    }
  }
}

function Get-WmiCreationTicks([object]$Proc) {
  if ($null -eq $Proc -or $null -eq $Proc.CreationDate) { return [long]0 }
  try {
    $cd = $Proc.CreationDate
    if ($cd -is [DateTime]) {
      return $cd.ToUniversalTime().ToFileTimeUtc()
    }
    $s = [string]$cd
    if (-not [string]::IsNullOrWhiteSpace($s)) {
      $dt = [System.Management.ManagementDateTimeConverter]::ToDateTime($s)
      return $dt.ToUniversalTime().ToFileTimeUtc()
    }
  } catch { }
  return [long]0
}

function Build-SkipPidSet([object[]]$AllProcs) {
  $set = @{}
  $set[[int]$PID] = $true
  if (-not [string]::IsNullOrWhiteSpace($SkipPids)) {
    foreach ($tok in ($SkipPids -split '[,;\s]+')) {
      $n = 0
      if ([int]::TryParse($tok, [ref]$n) -and $n -gt 0) {
        $set[$n] = $true
      }
    }
  }
  $parentMap = @{}
  foreach ($p in $AllProcs) {
    $id = [int]$p.ProcessId
    $ppid = [int]$p.ParentProcessId
    if ($id -gt 0) { $parentMap[$id] = $ppid }
  }
  $cur = [int]$PID
  for ($hop = 0; $hop -lt 16; $hop++) {
    if (-not $parentMap.ContainsKey($cur)) { break }
    $parent = [int]$parentMap[$cur]
    if ($parent -le 0 -or $set.ContainsKey($parent)) { break }
    $set[$parent] = $true
    $cur = $parent
  }
  return $set
}

$script:NativeReady = $false
try {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class MeoNativeProbe {
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
  private const uint DELETE_ACCESS = 0x00010000;
  private const uint FILE_SHARE_READ = 0x00000001;
  private const uint FILE_SHARE_WRITE = 0x00000002;
  private const uint FILE_SHARE_DELETE = 0x00000004;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  private const uint PROCESS_TERMINATE = 0x0001;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint STILL_ACTIVE = 259;

  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_SHARING_VIOLATION = 32;
  private const int ERROR_LOCK_VIOLATION = 33;
  private const int ERROR_INVALID_PARAMETER = 87;
  public const int STATUS_TERMINATED = 0;
  public const int STATUS_ALREADY_EXITED = 2;
  public const int STATUS_ACCESS_DENIED = 5;
  public const int STATUS_IDENTITY_MISMATCH = 1168;

  [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string lpCmdLine, out int pNumArgs);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr LocalFree(IntPtr hMem);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateFileW(
    [MarshalAs(UnmanagedType.LPWStr)] string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetProcessTimes(
    IntPtr hProcess,
    out System.Runtime.InteropServices.ComTypes.FILETIME lpCreationTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME lpExitTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME lpKernelTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME lpUserTime
  );

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW")]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool QueryFullProcessImageNameW(
    IntPtr hProcess,
    uint dwFlags,
    StringBuilder lpExeName,
    ref uint lpdwSize
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  public static string[] ParseCommandLine(string cmdLine) {
    if (string.IsNullOrWhiteSpace(cmdLine)) return new string[0];
    int argc = 0;
    IntPtr argv = CommandLineToArgvW(cmdLine, out argc);
    if (argv == IntPtr.Zero || argc <= 0) return new string[0];
    try {
      var res = new string[argc];
      for (int i = 0; i < argc; i++) {
        IntPtr p = Marshal.ReadIntPtr(argv, i * IntPtr.Size);
        res[i] = Marshal.PtrToStringUni(p) ?? "";
      }
      return res;
    } finally {
      LocalFree(argv);
    }
  }

  public static long FileTimeToTicks(System.Runtime.InteropServices.ComTypes.FILETIME ft) {
    return (((long)ft.dwHighDateTime) << 32) | ((uint)ft.dwLowDateTime);
  }

  public sealed class ProcessIdentity {
    public bool Ok;
    public int ErrorCode;
    public long CreationTimeTicks;
    public string ImagePath;
  }

  private static bool ReadIdentityFromHandle(IntPtr h, out long ticks, out string imagePath) {
    ticks = 0;
    imagePath = "";
    System.Runtime.InteropServices.ComTypes.FILETIME c, e, k, u;
    if (!GetProcessTimes(h, out c, out e, out k, out u)) return false;
    ticks = FileTimeToTicks(c);
    var sb = new StringBuilder(1024);
    uint cap = (uint)sb.Capacity;
    if (!QueryFullProcessImageNameW(h, 0, sb, ref cap) || cap == 0) return false;
    imagePath = sb.ToString();
    return ticks > 0 && !string.IsNullOrWhiteSpace(imagePath);
  }

  public static ProcessIdentity QueryProcessIdentity(int pid) {
    if (pid <= 0) {
      return new ProcessIdentity { Ok = false, ErrorCode = ERROR_INVALID_PARAMETER, CreationTimeTicks = 0, ImagePath = "" };
    }
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) {
      return new ProcessIdentity { Ok = false, ErrorCode = Marshal.GetLastWin32Error(), CreationTimeTicks = 0, ImagePath = "" };
    }
    try {
      long ticks;
      string img;
      if (!ReadIdentityFromHandle(h, out ticks, out img)) {
        return new ProcessIdentity { Ok = false, ErrorCode = Marshal.GetLastWin32Error(), CreationTimeTicks = 0, ImagePath = "" };
      }
      return new ProcessIdentity { Ok = true, ErrorCode = 0, CreationTimeTicks = ticks, ImagePath = img };
    } finally {
      CloseHandle(h);
    }
  }

  // Handle-bound verification + termination: verifies CreationTime AND full image path
  // on the exact live kernel handle before calling TerminateProcess on that same handle.
  public static int TerminateProcessIfIdentityMatches(int pid, long expectedTicks, string expectedImagePath) {
    if (pid <= 0 || expectedTicks <= 0 || string.IsNullOrWhiteSpace(expectedImagePath)) {
      return STATUS_IDENTITY_MISMATCH;
    }
    IntPtr h = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_INVALID_PARAMETER) return STATUS_ALREADY_EXITED;
      if (err == ERROR_ACCESS_DENIED) return STATUS_ACCESS_DENIED;
      return err;
    }
    try {
      uint exitCode = 0;
      if (GetExitCodeProcess(h, out exitCode) && exitCode != STILL_ACTIVE) {
        return STATUS_ALREADY_EXITED;
      }
      long curTicks;
      string curImg;
      if (!ReadIdentityFromHandle(h, out curTicks, out curImg)) {
        return STATUS_IDENTITY_MISMATCH;
      }
      if (curTicks != expectedTicks || !string.Equals(curImg, expectedImagePath, StringComparison.OrdinalIgnoreCase)) {
        return STATUS_IDENTITY_MISMATCH;
      }
      if (TerminateProcess(h, 1)) {
        return STATUS_TERMINATED;
      }
      int tErr = Marshal.GetLastWin32Error();
      if (GetExitCodeProcess(h, out exitCode) && exitCode != STILL_ACTIVE) {
        return STATUS_ALREADY_EXITED;
      }
      return tErr == ERROR_ACCESS_DENIED ? STATUS_ACCESS_DENIED : tErr;
    } finally {
      CloseHandle(h);
    }
  }

  private static string ToWin32Path(string path) {
    if (string.IsNullOrEmpty(path)) return path;
    if (path.Length >= 248 && !path.StartsWith(@"\\?\", StringComparison.Ordinal)) {
      if (path.StartsWith(@"\\", StringComparison.Ordinal)) {
        return @"\\?\UNC\" + path.Substring(2);
      }
      return @"\\?\" + path;
    }
    return path;
  }

  public static int ProbeFileDeleteAccess(string path) {
    if (string.IsNullOrWhiteSpace(path)) return 0;
    IntPtr h = CreateFileW(
      ToWin32Path(path),
      DELETE_ACCESS,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL,
      IntPtr.Zero
    );
    if (h != INVALID_HANDLE_VALUE) {
      CloseHandle(h);
      return 0;
    }
    return Marshal.GetLastWin32Error();
  }

  public sealed class DirLockScanResult {
    public string[] LockedFullPaths;
    public string[] LockedRelPaths;
    public string[] AccessDeniedFullPaths;
    public string[] AccessDeniedRelPaths;
    public string[] OtherErrorRelPaths;
    public int ScannedCount;
    public bool Truncated;
  }

  public static DirLockScanResult ScanDirectoryLocks(string root, int maxFiles) {
    var lockedFull = new List<string>();
    var lockedRel = new List<string>();
    var deniedFull = new List<string>();
    var deniedRel = new List<string>();
    var otherRel = new List<string>();
    int scanned = 0;
    bool truncated = false;

    string normRoot = Path.GetFullPath(root).TrimEnd('\\', '/');
    int prefixLen = normRoot.Length + 1;
    try {
      FileAttributes rootAttrs = File.GetAttributes(normRoot);
      if ((rootAttrs & FileAttributes.ReparsePoint) != 0) {
        otherRel.Add(". (安装目录本身为目录联接/符号链接，为防止升级清理越界已中止，请先手动移除)");
        return new DirLockScanResult {
          LockedFullPaths = lockedFull.ToArray(),
          LockedRelPaths = lockedRel.ToArray(),
          AccessDeniedFullPaths = deniedFull.ToArray(),
          AccessDeniedRelPaths = deniedRel.ToArray(),
          OtherErrorRelPaths = otherRel.ToArray(),
          ScannedCount = 0,
          Truncated = false,
        };
      }
    } catch (UnauthorizedAccessException) {
      deniedFull.Add(normRoot);
      deniedRel.Add(".");
      return new DirLockScanResult {
        LockedFullPaths = lockedFull.ToArray(),
        LockedRelPaths = lockedRel.ToArray(),
        AccessDeniedFullPaths = deniedFull.ToArray(),
        AccessDeniedRelPaths = deniedRel.ToArray(),
        OtherErrorRelPaths = otherRel.ToArray(),
        ScannedCount = 0,
        Truncated = false,
      };
    } catch (Exception ex) {
      otherRel.Add(". (" + ex.GetType().Name + ")");
      return new DirLockScanResult {
        LockedFullPaths = lockedFull.ToArray(),
        LockedRelPaths = lockedRel.ToArray(),
        AccessDeniedFullPaths = deniedFull.ToArray(),
        AccessDeniedRelPaths = deniedRel.ToArray(),
        OtherErrorRelPaths = otherRel.ToArray(),
        ScannedCount = 0,
        Truncated = false,
      };
    }
    var stack = new Stack<string>();
    stack.Push(normRoot);

    while (stack.Count > 0) {
      string cur = stack.Pop();
      string[] files;
      try {
        files = Directory.GetFiles(cur);
      } catch (UnauthorizedAccessException) {
        string relDir = cur.Length > prefixLen ? cur.Substring(prefixLen) : ".";
        deniedFull.Add(cur);
        deniedRel.Add(relDir);
        continue;
      } catch (DirectoryNotFoundException) {
        continue;
      } catch (Exception ex) {
        string relDir = cur.Length > prefixLen ? cur.Substring(prefixLen) : ".";
        otherRel.Add(relDir + " (" + ex.GetType().Name + ")");
        continue;
      }

      for (int i = 0; i < files.Length; i++) {
        string fp = files[i];
        string rel = fp.Length > prefixLen ? fp.Substring(prefixLen) : Path.GetFileName(fp);
        string fname = Path.GetFileName(fp);
        if (string.Equals(cur, normRoot, StringComparison.OrdinalIgnoreCase)) {
          if (fname.StartsWith("Uninstall ", StringComparison.OrdinalIgnoreCase) &&
              fname.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) {
            continue;
          }
          if (fname.StartsWith(".meo_write_probe_", StringComparison.OrdinalIgnoreCase) &&
              fname.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)) {
            continue;
          }
        }
        scanned++;
        if (maxFiles > 0 && scanned > maxFiles) {
          truncated = true;
          break;
        }
        int err = ProbeFileDeleteAccess(fp);
        if (err == 0 || err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          continue;
        }
        if (err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION) {
          lockedFull.Add(fp);
          lockedRel.Add(rel);
        } else if (err == ERROR_ACCESS_DENIED) {
          deniedFull.Add(fp);
          deniedRel.Add(rel);
        } else {
          otherRel.Add(rel + " (Win32:" + err + ")");
        }
      }
      if (truncated) break;

      string[] subdirs;
      try {
        subdirs = Directory.GetDirectories(cur);
      } catch (UnauthorizedAccessException) {
        string relDir = cur.Length > prefixLen ? cur.Substring(prefixLen) : ".";
        deniedFull.Add(cur);
        deniedRel.Add(relDir);
        continue;
      } catch (DirectoryNotFoundException) {
        continue;
      } catch (Exception ex) {
        string relDir = cur.Length > prefixLen ? cur.Substring(prefixLen) : ".";
        otherRel.Add(relDir + " (" + ex.GetType().Name + ")");
        continue;
      }

      for (int i = 0; i < subdirs.Length; i++) {
        string sub = subdirs[i];
        try {
          FileAttributes attrs = File.GetAttributes(sub);
          if ((attrs & FileAttributes.ReparsePoint) != 0) {
            // Do not traverse directory junctions/symlinks, AND block automated recursive
            // removal (un.atomicRMDir) so external files linked by a junction can never be moved/deleted.
            string relSub = sub.Length > prefixLen ? sub.Substring(prefixLen) : Path.GetFileName(sub);
            otherRel.Add(relSub + " (检测到目录联接/符号链接，为防止升级清理越界已中止，请先手动移除)");
            continue;
          }
        } catch (UnauthorizedAccessException) {
          string relSub = sub.Length > prefixLen ? sub.Substring(prefixLen) : Path.GetFileName(sub);
          deniedFull.Add(sub);
          deniedRel.Add(relSub);
          continue;
        } catch (DirectoryNotFoundException) {
          continue;
        } catch (Exception ex) {
          string relSub = sub.Length > prefixLen ? sub.Substring(prefixLen) : Path.GetFileName(sub);
          otherRel.Add(relSub + " (" + ex.GetType().Name + ")");
          continue;
        }
        stack.Push(sub);
      }
    }

    return new DirLockScanResult {
      LockedFullPaths = lockedFull.ToArray(),
      LockedRelPaths = lockedRel.ToArray(),
      AccessDeniedFullPaths = deniedFull.ToArray(),
      AccessDeniedRelPaths = deniedRel.ToArray(),
      OtherErrorRelPaths = otherRel.ToArray(),
      ScannedCount = scanned,
      Truncated = truncated,
    };
  }
}

public static class MeoRestartManager {
  private const int ERROR_MORE_DATA = 234;
  private const int CCH_RM_MAX_APP_NAME = 255;
  private const int CCH_RM_MAX_SVC_NAME = 63;

  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }

  public enum RM_APP_TYPE {
    RmUnknownApp = 0,
    RmMainWindow = 1,
    RmOtherWindow = 2,
    RmService = 3,
    RmExplorer = 4,
    RmConsole = 5,
    RmCritical = 1000
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
    public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
    public string strServiceShortName;
    public RM_APP_TYPE ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bRestartable;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);

  [DllImport("rstrtmgr.dll")]
  private static extern int RmEndSession(uint pSessionHandle);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmRegisterResources(
    uint pSessionHandle,
    uint nFiles,
    string[] rgsFilenames,
    uint nApplications,
    [In] RM_UNIQUE_PROCESS[] rgApplications,
    uint nServices,
    string[] rgsServiceNames
  );

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmGetList(
    uint dwSessionHandle,
    out uint pnProcInfoNeeded,
    ref uint pnProcInfo,
    [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
    ref uint lpdwRebootReasons
  );

  public sealed class Holder {
    public int Pid;
    public long StartTimeTicks;
    public string AppName;
  }

  public sealed class RmResult {
    public bool Ok;
    public int ErrorCode;
    public Holder[] Holders;
  }

  public static RmResult GetHolders(string[] files) {
    if (files == null || files.Length == 0) {
      return new RmResult { Ok = true, ErrorCode = 0, Holders = new Holder[0] };
    }
    uint handle = 0;
    var keyBuf = new StringBuilder(64);
    int startRes = RmStartSession(out handle, 0, keyBuf);
    if (startRes != 0) {
      return new RmResult { Ok = false, ErrorCode = startRes, Holders = new Holder[0] };
    }
    try {
      int maxRegister = Math.Min(files.Length, 256);
      const int chunkSize = 64;
      for (int off = 0; off < maxRegister; off += chunkSize) {
        int len = Math.Min(chunkSize, maxRegister - off);
        var chunk = new string[len];
        Array.Copy(files, off, chunk, 0, len);
        int regRes = RmRegisterResources(handle, (uint)len, chunk, 0, null, 0, null);
        if (regRes != 0) {
          return new RmResult { Ok = false, ErrorCode = regRes, Holders = new Holder[0] };
        }
      }

      uint needed = 0;
      uint count = 0;
      uint reasons = 0;
      RM_PROCESS_INFO[] infos = null;
      int res = 0;
      for (int attempt = 0; attempt < 4; attempt++) {
        res = RmGetList(handle, out needed, ref count, infos, ref reasons);
        if (res == 0) break;
        if (res == ERROR_MORE_DATA && needed > 0) {
          uint alloc = needed + 8;
          infos = new RM_PROCESS_INFO[alloc];
          count = alloc;
          continue;
        }
        break;
      }

      if (res != 0) {
        return new RmResult { Ok = false, ErrorCode = res, Holders = new Holder[0] };
      }

      var list = new List<Holder>();
      var seen = new HashSet<string>(StringComparer.Ordinal);
      if (infos != null && count > 0) {
        for (int i = 0; i < count; i++) {
          int pid = infos[i].Process.dwProcessId;
          long ticks = MeoNativeProbe.FileTimeToTicks(infos[i].Process.ProcessStartTime);
          string dedupKey = pid.ToString() + ":" + ticks.ToString();
          if (pid > 0 && seen.Add(dedupKey)) {
            list.Add(new Holder {
              Pid = pid,
              StartTimeTicks = ticks,
              AppName = infos[i].strAppName ?? "",
            });
          }
        }
      }
      return new RmResult { Ok = true, ErrorCode = 0, Holders = list.ToArray() };
    } finally {
      RmEndSession(handle);
    }
  }
}
"@ -ErrorAction Stop
  $script:NativeReady = $true
} catch {
  $script:NativeReady = $false
  $script:NativeLoadError = $_.Exception.Message
}

if (-not $script:NativeReady) {
  Write-Report @("本机锁检测辅助模块初始化失败：$($script:NativeLoadError)")
  exit 3
}

# Strict allowlists for Node.js CLI flags: any unknown switch before the script path fails safe (returns '').
$script:NodeBoolFlagsCaseSensitive = @('-c')
$script:NodeBoolFlagsLower = @(
  '--check', '--no-warnings', '--no-deprecation', '--throw-deprecation',
  '--trace-deprecation', '--trace-warnings', '--trace-uncaught',
  '--preserve-symlinks', '--preserve-symlinks-main',
  '--experimental-modules', '--experimental-vm-modules', '--experimental-fetch',
  '--experimental-require-module', '--experimental-strip-types', '--experimental-transform-types',
  '--enable-source-maps', '--frozen-intrinsics', '--no-addons',
  '--no-extra-info-on-fatal-exception', '--disallow-code-generation-from-strings',
  '--pending-deprecation', '--zero-fill-buffers', '--use-openssl-ca', '--use-bundled-ca',
  '--force-fips', '--enable-fips', '--inspect', '--inspect-brk', '--inspect-wait',
  '--watch', '--test', '--expose-gc', '--no-opt', '--jitless',
  '--no-experimental-fetch', '--no-experimental-websocket', '--no-network-family-autoselection'
)
$script:NodeValueFlagsCaseSensitive = @('-r', '-C')
$script:NodeValueFlagsLower = @(
  '--require', '--import', '--conditions',
  '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
  '--title', '--redirect-warnings', '--diagnostic-dir', '--input-type',
  '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
  '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
  '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
  '--max-old-space-size', '--max-http-header-size',
  '--inspect-publish-uid', '--openssl-config', '--tls-cipher-list',
  '--icu-data-dir', '--dns-result-order', '--watch-path', '--test-name-pattern'
)
$script:NodeInlineValueFlagsLower = @(
  '--require', '--import', '--conditions',
  '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
  '--title', '--redirect-warnings', '--diagnostic-dir', '--input-type',
  '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
  '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
  '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
  '--max-old-space-size', '--max-http-header-size',
  '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port',
  '--inspect-publish-uid', '--openssl-config', '--tls-cipher-list',
  '--icu-data-dir', '--dns-result-order', '--watch-path', '--test-name-pattern',
  '--unhandled-rejections', '--v8-pool-size', '--stack-size'
)
$script:NodeNoScriptFlags = @('-e', '--eval', '-p', '--print', '-i', '--interactive', '-v', '--version', '-h', '--help')

$script:PsBoolFlags = @(
  'nop', 'nopr', 'nopro', 'noprof', 'noprofi', 'noprofil', 'noprofile',
  'noni', 'nonin', 'nonint', 'noninte', 'noninter', 'nonintera', 'noninterac', 'noninteract', 'noninteracti', 'noninteractiv', 'noninteractive',
  'nol', 'nolo', 'nolog', 'nologo', 'sta', 'mta', 'noe', 'noex', 'noexi', 'noexit'
)
$script:PsValueFlags = @(
  'ep', 'ex', 'exe', 'exec', 'execu', 'execut', 'executi', 'executio', 'execution',
  'executionp', 'executionpo', 'executionpol', 'executionpoli', 'executionpolic', 'executionpolicy',
  'w', 'wi', 'win', 'wind', 'windo', 'window', 'windows', 'windowst', 'windowsty', 'windowstyl', 'windowstyle',
  'if', 'inputformat', 'of', 'outputformat', 'psconsolefile', 'v', 'version',
  'configurationname', 'wd', 'workingdirectory'
)
$script:PsInlineCmdFlags = @(
  'c', 'co', 'com', 'comm', 'comma', 'comman', 'command',
  'e', 'ec', 'en', 'enc', 'enco', 'encod', 'encode', 'encoded',
  'encodedc', 'encodedco', 'encodedcom', 'encodedcomm', 'encodedcomma', 'encodedcomman', 'encodedcommand'
)
$script:PsFileFlags = @('f', 'fi', 'fil', 'file')

function Resolve-FullPathSafe([string]$Candidate) {
  if ([string]::IsNullOrWhiteSpace($Candidate)) { return '' }
  $s = $Candidate.Trim().Trim('"').Replace('/', '\')
  if ([string]::IsNullOrWhiteSpace($s)) { return '' }
  try {
    if (-not [System.IO.Path]::IsPathRooted($s)) { return '' }
    return [System.IO.Path]::GetFullPath($s)
  } catch {
    return ''
  }
}

function Get-NodeScriptEntry([string[]]$Argv) {
  if ($null -eq $Argv -or $Argv.Length -lt 2) { return '' }
  $i = 1
  while ($i -lt $Argv.Length) {
    $tok = $Argv[$i]
    # Empty argument ("") in Node executes stdin; never skip it into a subsequent data arg.
    if ([string]::IsNullOrEmpty($tok)) { return '' }
    # '-' reads script from stdin; remaining tokens are script arguments, never entrypoints.
    if ($tok -eq '-') { return '' }
    if ($tok -eq '--') {
      if (($i + 1) -lt $Argv.Length) {
        $nextTok = $Argv[$i + 1]
        if ([string]::IsNullOrEmpty($nextTok) -or $nextTok -eq '-') { return '' }
        return $nextTok
      }
      return ''
    }
    if ($tok.StartsWith('-')) {
      $low = $tok.ToLowerInvariant()
      if ($script:NodeNoScriptFlags -contains $low) { return '' }
      $eqIdx = $tok.IndexOf('=')
      if ($eqIdx -gt 0) {
        $flagName = $low.Substring(0, $eqIdx)
        if ($script:NodeInlineValueFlagsLower -contains $flagName) {
          $i++
          continue
        }
        # Unknown or script-replacing --flag=value (e.g. --run=task, --eval=...) -> fail safe
        return ''
      }
      if (($script:NodeValueFlagsCaseSensitive -ccontains $tok) -or ($script:NodeValueFlagsLower -contains $low)) {
        $i += 2
        continue
      }
      if (($script:NodeBoolFlagsCaseSensitive -ccontains $tok) -or ($script:NodeBoolFlagsLower -contains $low)) {
        $i++
        continue
      }
      # Unknown switch without '=': fail safe rather than guessing whether it takes a value
      return ''
    }
    return $tok
  }
  return ''
}

function Get-PowerShellFileEntry([string[]]$Argv) {
  if ($null -eq $Argv -or $Argv.Length -lt 2) { return '' }
  $i = 1
  while ($i -lt $Argv.Length) {
    $tok = $Argv[$i]
    if ([string]::IsNullOrEmpty($tok)) { return '' }
    if (-not $tok.StartsWith('-') -and -not $tok.StartsWith('/')) {
      # Positional arg before -File in PowerShell is treated as -Command
      return ''
    }
    $opt = $tok.TrimStart('-', '/').ToLowerInvariant()
    if ($script:PsInlineCmdFlags -contains $opt) { return '' }
    if ($script:PsFileFlags -contains $opt) {
      if (($i + 1) -lt $Argv.Length) {
        $nextTok = $Argv[$i + 1]
        if ([string]::IsNullOrEmpty($nextTok) -or $nextTok -eq '-') { return '' }
        return $nextTok
      }
      return ''
    }
    if ($script:PsValueFlags -contains $opt) {
      $i += 2
      continue
    }
    if ($script:PsBoolFlags -contains $opt) {
      $i++
      continue
    }
    # Unknown PowerShell switch before -File: fail safe
    return ''
  }
  return ''
}

function Classify-Process([object]$Proc) {
  if ($null -eq $Proc) { return $null }
  $exeRaw = [string]$Proc.ExecutablePath
  $nameLow = ([string]$Proc.Name).ToLowerInvariant()

  if (-not [string]::IsNullOrWhiteSpace($exeRaw)) {
    $exeNorm = Resolve-FullPathSafe $exeRaw
    if (-not [string]::IsNullOrWhiteSpace($exeNorm)) {
      foreach ($r in $roots) {
        if ($r.AllowedExeSet.Contains($exeNorm)) {
          return [pscustomobject]@{
            Kind = 'path'
            Detail = ''
            Root = $r.Path
            ExpectedImagePath = $exeNorm
          }
        }
      }
    }
  }

  $cmd = [string]$Proc.CommandLine
  if (-not [string]::IsNullOrWhiteSpace($cmd)) {
    if ($nameLow -eq 'node.exe') {
      $argv = [MeoNativeProbe]::ParseCommandLine($cmd)
      $entry = Resolve-FullPathSafe (Get-NodeScriptEntry $argv)
      if (-not [string]::IsNullOrWhiteSpace($entry)) {
        foreach ($r in $roots) {
          if ($r.AllowedNodeSet.Contains($entry)) {
            $detail = if ($entry.EndsWith('mcp-server.cjs', [System.StringComparison]::OrdinalIgnoreCase)) { 'MCP 服务' } else { '关联脚本' }
            return [pscustomobject]@{
              Kind = 'bundled_script'
              Detail = $detail
              Root = $r.Path
              ExpectedImagePath = (Resolve-FullPathSafe $exeRaw)
            }
          }
        }
      }
    } elseif ($nameLow -eq 'powershell.exe' -or $nameLow -eq 'pwsh.exe') {
      $argv = [MeoNativeProbe]::ParseCommandLine($cmd)
      $entry = Resolve-FullPathSafe (Get-PowerShellFileEntry $argv)
      if (-not [string]::IsNullOrWhiteSpace($entry)) {
        foreach ($r in $roots) {
          if ($r.AllowedPsSet.Contains($entry)) {
            return [pscustomobject]@{
              Kind = 'bundled_script'
              Detail = 'OCR 后台'
              Root = $r.Path
              ExpectedImagePath = (Resolve-FullPathSafe $exeRaw)
            }
          }
        }
      }
    }
  }

  return $null
}

function Test-StateClear([object]$State) {
  if ($null -eq $State) { return $false }
  return (
    (-not $State.DiscoveryFailed) -and
    (-not $State.RmFailed) -and
    ($State.Killable.Count -eq 0) -and
    ($State.External.Count -eq 0) -and
    ($State.SuspectedElevated.Count -eq 0) -and
    ($State.LockedFiles.Count -eq 0) -and
    ($State.AccessDeniedFiles.Count -eq 0) -and
    ($State.OtherErrors.Count -eq 0)
  )
}

function Test-HasUnkillableBlockers([object]$State) {
  if ($null -eq $State) { return $true }
  return (
    $State.DiscoveryFailed -or
    $State.RmFailed -or
    $State.UnownedLockedFiles -or
    ($State.External.Count -gt 0) -or
    ($State.SuspectedElevated.Count -gt 0) -or
    ($State.AccessDeniedFiles.Count -gt 0) -or
    ($State.OtherErrors.Count -gt 0)
  )
}

function Try-BuildVerifiedKillable([int]$PidVal, [object]$WmiProc, [object]$Cls, [long]$HintStartTicks) {
  $idInfo = [MeoNativeProbe]::QueryProcessIdentity($PidVal)
  if (-not $idInfo.Ok -or $idInfo.CreationTimeTicks -le 0 -or [string]::IsNullOrWhiteSpace($idInfo.ImagePath)) {
    return [pscustomobject]@{ Ok = $false; AccessDenied = ($idInfo.ErrorCode -eq 5); Item = $null }
  }
  $liveImg = Resolve-FullPathSafe $idInfo.ImagePath
  if ([string]::IsNullOrWhiteSpace($liveImg)) {
    return [pscustomobject]@{ Ok = $false; AccessDenied = $false; Item = $null }
  }
  # Cross-check live kernel image path against classified expectation
  if (-not [string]::IsNullOrWhiteSpace($Cls.ExpectedImagePath)) {
    if (-not [string]::Equals($liveImg, $Cls.ExpectedImagePath, [System.StringComparison]::OrdinalIgnoreCase)) {
      return [pscustomobject]@{ Ok = $false; AccessDenied = $false; Item = $null }
    }
  }
  # Require strict creation-time agreement: exact match against Restart Manager FILETIME hint,
  # OR tight <= 1ms (10,000 ticks) match against WMI microsecond CreationDate (never accept missing timestamp).
  if ($HintStartTicks -gt 0) {
    if ($idInfo.CreationTimeTicks -ne $HintStartTicks) {
      return [pscustomobject]@{ Ok = $false; AccessDenied = $false; Item = $null }
    }
  } else {
    $wmiTicks = Get-WmiCreationTicks $WmiProc
    if ($wmiTicks -le 0) {
      return [pscustomobject]@{ Ok = $false; AccessDenied = $false; Item = $null }
    }
    $deltaTicks = [Math]::Abs($idInfo.CreationTimeTicks - $wmiTicks)
    # WMI CreationDate has 1-microsecond (10-tick) precision vs 100ns FILETIME; 10,000 ticks = 1 ms ceiling.
    if ($deltaTicks -gt [long]10000) {
      return [pscustomobject]@{ Ok = $false; AccessDenied = $false; Item = $null }
    }
  }

  return [pscustomobject]@{
    Ok = $true
    AccessDenied = $false
    Item = [pscustomobject]@{
      Pid = $PidVal
      StartTimeTicks = $idInfo.CreationTimeTicks
      ImagePath = $idInfo.ImagePath
      Name = if ($WmiProc) { [string]$WmiProc.Name } else { [System.IO.Path]::GetFileName($idInfo.ImagePath) }
      Detail = $Cls.Detail
      Kind = $Cls.Kind
      Root = $Cls.Root
    }
  }
}

function Get-BlockingState([hashtable]$SkipSet, [bool]$IsAdmin) {
  $procRes = Get-AllWin32Processes
  if (-not $procRes.Ok) {
    return [pscustomobject]@{
      DiscoveryFailed = $true
      DiscoveryError = $procRes.Error
      RmFailed = $false
      RmError = 0
      UnownedLockedFiles = $false
      HasUnverifiableHolder = $false
      Killable = @()
      External = @()
      SuspectedElevated = @()
      LockedFiles = @()
      AccessDeniedFiles = @()
      OtherErrors = @()
    }
  }

  $allProcs = $procRes.Procs
  $procByPid = @{}
  foreach ($p in $allProcs) {
    $procByPid[[int]$p.ProcessId] = $p
  }

  $killable = New-Object 'System.Collections.Generic.List[object]'
  $killablePids = @{}
  $external = New-Object 'System.Collections.Generic.List[object]'
  $externalPids = @{}
  $suspected = New-Object 'System.Collections.Generic.List[object]'
  $suspectedPids = @{}
  $lockedRelFiles = New-Object 'System.Collections.Generic.List[string]'
  $lockedFullFiles = New-Object 'System.Collections.Generic.List[string]'
  $accessDeniedRelFiles = New-Object 'System.Collections.Generic.List[string]'
  $accessDeniedFullFiles = New-Object 'System.Collections.Generic.List[string]'
  $otherErrors = New-Object 'System.Collections.Generic.List[string]'
  $rmFailed = $false
  $rmError = 0
  $rmCtx = [pscustomobject]@{ HasUnverifiableHolder = $false }

  $tempNs = ([System.IO.Path]::GetTempPath().TrimEnd('\') + '\ns')

  foreach ($p in $allProcs) {
    $id = [int]$p.ProcessId
    if ($id -le 0 -or $SkipSet.ContainsKey($id)) { continue }
    $exe = [string]$p.ExecutablePath
    if (-not [string]::IsNullOrWhiteSpace($exe)) {
      if ($exe.StartsWith($tempNs, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    }

    $cls = Classify-Process $p
    if ($null -ne $cls) {
      $ver = Try-BuildVerifiedKillable $id $p $cls 0
      if ($ver.Ok) {
        $killablePids[$id] = $true
        $killable.Add($ver.Item)
      } elseif ($ver.AccessDenied -and -not $suspectedPids.ContainsKey($id)) {
        $suspectedPids[$id] = $true
        $suspected.Add([pscustomobject]@{
          Pid = $id
          Name = [string]$p.Name
          Reason = 'identity_access_denied'
        })
      }
      continue
    }
  }

  # Scan all installed files across every verified root using Win32 CreateFileW(DELETE, SHARE_ALL)
  $rmLockSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $rmLockList = New-Object 'System.Collections.Generic.List[string]'
  $rmExeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $rmExeList = New-Object 'System.Collections.Generic.List[string]'

  foreach ($r in $roots) {
    $scan = [MeoNativeProbe]::ScanDirectoryLocks($r.Path, 5000)
    foreach ($f in $scan.LockedFullPaths) {
      $lockedFullFiles.Add($f)
      if ($rmLockSet.Add($f)) { $rmLockList.Add($f) }
    }
    foreach ($rel in $scan.LockedRelPaths) {
      $label = if ($roots.Count -gt 1) { (Split-Path -Leaf $r.Path) + '\' + $rel } else { $rel }
      $lockedRelFiles.Add($label)
    }
    foreach ($f in $scan.AccessDeniedFullPaths) {
      $accessDeniedFullFiles.Add($f)
      if ((Test-Path -LiteralPath $f -PathType Leaf) -and $rmLockSet.Add($f)) {
        $rmLockList.Add($f)
      }
    }
    foreach ($rel in $scan.AccessDeniedRelPaths) {
      $label = if ($roots.Count -gt 1) { (Split-Path -Leaf $r.Path) + '\' + $rel } else { $rel }
      $accessDeniedRelFiles.Add($label)
    }
    foreach ($errRel in $scan.OtherErrorRelPaths) {
      $otherErrors.Add($errRel)
    }
    if ($scan.Truncated) {
      $otherErrors.Add("目录文件数超过 5000 上限，无法完整校验：$($r.Path)")
    }
    if ($scan.AccessDeniedRelPaths.Count -gt 0) {
      foreach ($m in $installRootMarkers) {
        $mp = Join-Path $r.Path $m
        if ((Test-Path -LiteralPath $mp -PathType Leaf) -and $rmLockSet.Add($mp)) {
          $rmLockList.Add($mp)
        }
      }
    }
    # Always ask path-scoped Restart Manager about this root's product EXEs:
    # running elevated EXEs allow CreateFileW(DELETE) (SEC_IMAGE) and hide Win32_Process.ExecutablePath,
    # yet Restart Manager returns their exact PIDs strictly scoped to THIS directory.
    foreach ($exeRel in $allowedRelExes) {
      $ep = Join-Path $r.Path $exeRel
      if ((Test-Path -LiteralPath $ep -PathType Leaf) -and (-not $rmLockSet.Contains($ep)) -and $rmExeSet.Add($ep)) {
        $rmExeList.Add($ep)
      }
    }
  }

  $processRmHolders = {
    param([object[]]$Holders, [bool]$FromExeImageProbe, [object]$Ctx)
    foreach ($h in $Holders) {
      $hid = [int]$h.Pid
      if ($hid -le 0 -or $SkipSet.ContainsKey($hid) -or $killablePids.ContainsKey($hid) -or $suspectedPids.ContainsKey($hid)) {
        continue
      }
      $wp = if ($procByPid.ContainsKey($hid)) { $procByPid[$hid] } else { $null }
      $idInfo = [MeoNativeProbe]::QueryProcessIdentity($hid)
      if ($h.StartTimeTicks -gt 0 -and $idInfo.Ok -and $idInfo.CreationTimeTicks -ne $h.StartTimeTicks) {
        # Holder exited and PID was reused before inspection
        continue
      }
      $cls = Classify-Process $wp
      if ($null -ne $cls) {
        $ver = Try-BuildVerifiedKillable $hid $wp $cls $h.StartTimeTicks
        if ($ver.Ok) {
          $killablePids[$hid] = $true
          $killable.Add($ver.Item)
          continue
        }
        if ($ver.AccessDenied) {
          $suspectedPids[$hid] = $true
          $suspected.Add([pscustomobject]@{
            Pid = $hid
            Name = if ($wp -and $wp.Name) { [string]$wp.Name } else { [string]$h.AppName }
            Reason = 'elevated_holder'
          })
          continue
        }
      }
      if (-not $IsAdmin -and ($null -eq $wp -or [string]::IsNullOrWhiteSpace([string]$wp.ExecutablePath))) {
        $wpNameLow = if ($wp) { ([string]$wp.Name).ToLowerInvariant() } else { '' }
        $appNameLow = ([string]$h.AppName).ToLowerInvariant()
        if (($productExeNames -contains $wpNameLow) -or ($productExeNames -contains $appNameLow) -or ($appNameLow -eq '妙妙助手')) {
          $suspectedPids[$hid] = $true
          $suspected.Add([pscustomobject]@{
            Pid = $hid
            Name = if ($wp -and $wp.Name) { [string]$wp.Name } else { [string]$h.AppName }
            Reason = 'elevated_holder'
          })
          continue
        }
        if (-not $FromExeImageProbe) {
          $Ctx.HasUnverifiableHolder = $true
        }
      }
      if ($FromExeImageProbe) {
        continue
      }
      if (-not $externalPids.ContainsKey($hid)) {
        $externalPids[$hid] = $true
        $pname = if ($wp -and $wp.Name) { [string]$wp.Name } elseif ($h.AppName) { [string]$h.AppName } else { "PID $hid" }
        $external.Add([pscustomobject]@{
          Pid = $hid
          Name = $pname
          AppName = [string]$h.AppName
        })
      }
    }
  }

  $unownedLockedFiles = $false
  if ($rmLockList.Count -gt 0) {
    $rmRes = [MeoRestartManager]::GetHolders($rmLockList.ToArray())
    if (-not $rmRes.Ok) {
      $rmFailed = $true
      $rmError = $rmRes.ErrorCode
    } else {
      if ($lockedFullFiles.Count -gt 0 -and ($null -eq $rmRes.Holders -or $rmRes.Holders.Length -eq 0)) {
        $unownedLockedFiles = $true
      }
      & $processRmHolders $rmRes.Holders $false $rmCtx
    }
  }

  if ($rmExeList.Count -gt 0) {
    $rmExeRes = [MeoRestartManager]::GetHolders($rmExeList.ToArray())
    if (-not $rmExeRes.Ok) {
      $rmFailed = $true
      $rmError = $rmExeRes.ErrorCode
    } else {
      & $processRmHolders $rmExeRes.Holders $true $rmCtx
    }
  }

  return [pscustomobject]@{
    DiscoveryFailed = $false
    DiscoveryError = ''
    RmFailed = $rmFailed
    RmError = $rmError
    UnownedLockedFiles = $unownedLockedFiles
    HasUnverifiableHolder = [bool]$rmCtx.HasUnverifiableHolder
    Killable = $killable.ToArray()
    External = $external.ToArray()
    SuspectedElevated = $suspected.ToArray()
    LockedFiles = $lockedRelFiles.ToArray()
    AccessDeniedFiles = $accessDeniedRelFiles.ToArray()
    OtherErrors = $otherErrors.ToArray()
  }
}

function Stop-KillableList([object[]]$Items) {
  $hadAccessDenied = $false
  if (-not $Items -or $Items.Count -eq 0) { return $false }

  # Terminate main app processes first, then native helpers and bundled scripts.
  # Every termination is strictly handle-bound (CreationTime + ImagePath verified on the same live handle).
  $ordered = @($Items | Sort-Object -Property @{ Expression = { if ($_.Name -like '*妙妙助手*') { 0 } else { 1 } } }, Pid)
  foreach ($item in $ordered) {
    if ([DateTime]::UtcNow -ge $overallDeadline) { break }
    $id = [int]$item.Pid
    if ($id -le 0) { continue }
    $status = [MeoNativeProbe]::TerminateProcessIfIdentityMatches($id, [long]$item.StartTimeTicks, [string]$item.ImagePath)
    if ($status -eq [MeoNativeProbe]::STATUS_ACCESS_DENIED) {
      $hadAccessDenied = $true
    }
  }
  return $hadAccessDenied
}

function Wait-UntilClear([hashtable]$SkipSet, [bool]$IsAdmin, [int]$MaxWaitMs) {
  $waitDeadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(250, $MaxWaitMs))
  if ($waitDeadline -gt $overallDeadline) { $waitDeadline = $overallDeadline }
  while ($true) {
    $st = Get-BlockingState $SkipSet $IsAdmin
    if (Test-StateClear $st) {
      return $st
    }
    if ([DateTime]::UtcNow -ge $waitDeadline) {
      return $st
    }
    Start-Sleep -Milliseconds 150
  }
}

function Format-DiagnosticLines([object]$State) {
  $lines = New-Object 'System.Collections.Generic.List[string]'
  if ($State.DiscoveryFailed) {
    $lines.Add("无法枚举系统进程（WMI/CIM 异常）：$($State.DiscoveryError)")
    return @($lines)
  }

  $procParts = New-Object 'System.Collections.Generic.List[string]'
  foreach ($k in $State.Killable) {
    $tag = if ($k.Detail) { " [$($k.Detail)]" } else { '' }
    $procParts.Add("$($k.Name)$tag (PID $($k.Pid))")
  }
  foreach ($s in $State.SuspectedElevated) {
    $procParts.Add("$($s.Name) [高权限/管理员] (PID $($s.Pid))")
  }
  foreach ($e in $State.External) {
    $label = if ($e.AppName -and $e.AppName -ne $e.Name) { "$($e.Name) / $($e.AppName)" } else { $e.Name }
    $procParts.Add("$label (PID $($e.Pid))")
  }
  if ($procParts.Count -gt 0) {
    $shown = ($procParts | Select-Object -First 6) -join '、'
    if ($procParts.Count -gt 6) { $shown += " 等共 $($procParts.Count) 个进程" }
    $lines.Add("占用进程：$shown")
  }
  if ($State.LockedFiles.Count -gt 0) {
    $fShown = ($State.LockedFiles | Select-Object -First 4) -join '、'
    if ($State.LockedFiles.Count -gt 4) { $fShown += " 等共 $($State.LockedFiles.Count) 个文件" }
    $lines.Add("被锁文件：$fShown")
  }
  if ($State.AccessDeniedFiles.Count -gt 0) {
    $aShown = ($State.AccessDeniedFiles | Select-Object -First 3) -join '、'
    if ($State.AccessDeniedFiles.Count -gt 3) { $aShown += " 等共 $($State.AccessDeniedFiles.Count) 项" }
    $lines.Add("权限不足无法覆盖：$aShown")
  }
  if ($State.RmFailed) {
    $lines.Add("Restart Manager 锁排查失败（错误码 $($State.RmError)）")
  }
  if ($State.OtherErrors.Count -gt 0) {
    $oShown = ($State.OtherErrors | Select-Object -First 3) -join '、'
    $lines.Add("其他校验异常：$oShown")
  }
  if ($lines.Count -eq 0) {
    $rootNames = ($roots | ForEach-Object { $_.Path }) -join ' ; '
    $lines.Add("安装目录仍有未释放的文件句柄：$rootNames")
  }
  return @($lines)
}

$initProcRes = Get-AllWin32Processes
if (-not $initProcRes.Ok) {
  Write-Report @("无法枚举系统进程（WMI/CIM 异常）：$($initProcRes.Error)")
  exit 3
}

$skipSet = Build-SkipPidSet $initProcRes.Procs
$isAdmin = Test-IsAdmin

$state = Get-BlockingState $skipSet $isAdmin
if (Test-StateClear $state) {
  exit 0
}

$hadDenied = $false
if ($Mode -eq 'check_only') {
  Write-Report (Format-DiagnosticLines $state)
  # Exit 1 when ONLY killable MeoAssistant processes remain (interactive NSIS can prompt before closing)
  if (-not (Test-HasUnkillableBlockers $state) -and $state.Killable.Count -gt 0) {
    exit 1
  }
  if (-not $isAdmin -and (
    $state.SuspectedElevated.Count -gt 0 -or
    $state.AccessDeniedFiles.Count -gt 0 -or
    $state.HasUnverifiableHolder
  )) {
    exit 2
  }
  exit 3
}

# Mode = check_and_kill:
# If unkillable external/elevated/ACL blockers already prevent installation, do not needlessly
# terminate the user's running app just to immediately fail anyway.
$attemptedKill = $false
if (-not (Test-HasUnkillableBlockers $state) -and $state.Killable.Count -gt 0) {
  $attemptedKill = $true
  $hadDenied = Stop-KillableList $state.Killable
  $after = Wait-UntilClear $skipSet $isAdmin $WaitMs
} else {
  $after = $state
}

if (Test-StateClear $after) {
  exit 0
}

# One more bounded pass in case a helper respawned during shutdown
if (-not (Test-HasUnkillableBlockers $after) -and $after.Killable.Count -gt 0 -and ([DateTime]::UtcNow -lt $overallDeadline)) {
  $attemptedKill = $true
  $denied2 = Stop-KillableList $after.Killable
  if ($denied2) { $hadDenied = $true }
  $after = Wait-UntilClear $skipSet $isAdmin 1200
  if (Test-StateClear $after) {
    exit 0
  }
}

Write-Report (Format-DiagnosticLines $after)

# Exit 2 when running without Administrator rights and elevated MeoAssistant processes,
# unverifiable holders, or admin-protected directory ACLs block installation.
if (-not $isAdmin -and (
  $hadDenied -or
  ($attemptedKill -and $after.Killable.Count -gt 0) -or
  $after.SuspectedElevated.Count -gt 0 -or
  $after.AccessDeniedFiles.Count -gt 0 -or
  $after.HasUnverifiableHolder
)) {
  exit 2
}

exit 3
