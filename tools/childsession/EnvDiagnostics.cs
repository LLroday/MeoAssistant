using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;


namespace MeoChildSessionHost
{
    internal static class EnvDiagnostics
    {
        private const string TsPolicyKey = @"SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services";
        private const string WinStationsKey = @"SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations";
        private const string LsaKey = @"SYSTEM\CurrentControlSet\Control\Lsa";
        private const string CurrentVersionKey = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
        private const string AppCompatLayersKey = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers";

        private static string NormalizePathSafe(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "";
            try { return Path.GetFullPath(raw.Trim().Trim('"')); }
            catch { return raw.Trim().Trim('"'); }
        }

        private static HashSet<string> BuildTrackedAppExeCandidates(string appExePath)
        {
            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string normArg = NormalizePathSafe(appExePath);
            if (!string.IsNullOrWhiteSpace(normArg)) set.Add(normArg);
            try
            {
                // Standard packaged layout: <installRoot>\resources\native\meo-childsession-host.exe -> <installRoot>\妙妙助手.exe
                string hostDir = Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName) ?? "";
                if (!string.IsNullOrWhiteSpace(hostDir))
                {
                    string resDir = Path.GetDirectoryName(hostDir) ?? "";
                    if (string.Equals(Path.GetFileName(resDir), "resources", StringComparison.OrdinalIgnoreCase))
                    {
                        string installRoot = Path.GetDirectoryName(resDir) ?? "";
                        if (!string.IsNullOrWhiteSpace(installRoot))
                        {
                            string candidate = NormalizePathSafe(Path.Combine(installRoot, "妙妙助手.exe"));
                            if (!string.IsNullOrWhiteSpace(candidate)) set.Add(candidate);
                        }
                    }
                }
            }
            catch { }
            return set;
        }

        private static bool HasRunAsAdminToken(string rawVal)
        {
            if (string.IsNullOrWhiteSpace(rawVal)) return false;
            string[] tokens = rawVal.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string t in tokens)
            {
                if (string.Equals(t.Trim(), "RUNASADMIN", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool IsCompatPrefixMarker(string token)
        {
            return token == "~" || token == "^" || token == "!" || token == "$";
        }

        private static string StripRunAsAdminToken(string rawVal)
        {
            if (string.IsNullOrWhiteSpace(rawVal)) return "";
            string[] tokens = rawVal.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            var kept = new List<string>();
            foreach (string t in tokens)
            {
                string trimmed = t.Trim();
                if (string.Equals(trimmed, "RUNASADMIN", StringComparison.OrdinalIgnoreCase)) continue;
                kept.Add(trimmed);
            }
            // If nothing meaningful remains besides Windows AppCompat layer prefix markers (~, ^, !, $), delete value completely
            bool hasRealFlag = false;
            foreach (string k in kept)
            {
                if (!IsCompatPrefixMarker(k))
                {
                    hasRealFlag = true;
                    break;
                }
            }
            if (!hasRealFlag) return "";
            return string.Join(" ", kept);
        }

        public static List<Dictionary<string, object>> FindAppCompatRunAsAdminEntries(string appExePath)
        {
            var found = new List<Dictionary<string, object>>();
            var candidates = BuildTrackedAppExeCandidates(appExePath);
            if (candidates.Count == 0) return found;

            var scopes = new[] {
                new { Hive = "HKCU", Root = Registry.CurrentUser },
                new { Hive = "HKLM", Root = Registry.LocalMachine }
            };
            foreach (var sc in scopes)
            {
                try
                {
                    using (var key = sc.Root.OpenSubKey(AppCompatLayersKey, false))
                    {
                        if (key == null) continue;
                        foreach (string valName in key.GetValueNames())
                        {
                            string normName = NormalizePathSafe(valName);
                            if (string.IsNullOrWhiteSpace(normName) || !candidates.Contains(normName)) continue;
                            string val = Convert.ToString(key.GetValue(valName, "", RegistryValueOptions.DoNotExpandEnvironmentNames)) ?? "";
                            if (!HasRunAsAdminToken(val)) continue;
                            found.Add(new Dictionary<string, object> {
                                { "hive", sc.Hive },
                                { "path", valName },
                                { "value", val }
                            });
                        }
                    }
                }
                catch { }
            }
            return found;
        }

        private static void CleanAppCompatRunAsAdminScope(RegistryKey root, string hive, HashSet<string> candidates, List<string> actions, List<string> errors)
        {
            try
            {
                using (var key = root.OpenSubKey(AppCompatLayersKey, true))
                {
                    if (key == null) return;
                    foreach (string valName in key.GetValueNames())
                    {
                        string normName = NormalizePathSafe(valName);
                        if (string.IsNullOrWhiteSpace(normName) || !candidates.Contains(normName)) continue;
                        string val = Convert.ToString(key.GetValue(valName, "", RegistryValueOptions.DoNotExpandEnvironmentNames)) ?? "";
                        if (!HasRunAsAdminToken(val)) continue;
                        RegistryValueKind kind = RegistryValueKind.String;
                        try { kind = key.GetValueKind(valName); } catch { }
                        if (kind != RegistryValueKind.String && kind != RegistryValueKind.ExpandString)
                        {
                            kind = RegistryValueKind.String;
                        }
                        string cleaned = StripRunAsAdminToken(val);
                        if (string.IsNullOrEmpty(cleaned))
                        {
                            key.DeleteValue(valName, false);
                            actions.Add("已清理兼容性 RUNASADMIN 标记 (" + hive + "): " + valName);
                        }
                        else
                        {
                            key.SetValue(valName, cleaned, kind);
                            actions.Add("已移除兼容性 RUNASADMIN 标记并保留其他兼容设置 (" + hive + "): " + valName);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                errors.Add("清理 " + hive + " AppCompatFlags RUNASADMIN 失败: " + ex.Message);
            }
        }

        private static void CleanAppCompatRunAsAdminEntries(string appExePath, List<string> actions, List<string> errors, bool includeHkcu)
        {
            var candidates = BuildTrackedAppExeCandidates(appExePath);
            if (candidates.Count == 0) return;
            if (includeHkcu)
            {
                CleanAppCompatRunAsAdminScope(Registry.CurrentUser, "HKCU", candidates, actions, errors);
            }
            CleanAppCompatRunAsAdminScope(Registry.LocalMachine, "HKLM", candidates, actions, errors);
        }

        public static Dictionary<string, object> RepairCurrentUserEnvironment(string appExePath, bool suppressCrossDeviceResume)
        {
            var actions = new List<string>();
            var errors = new List<string>();

            var candidates = BuildTrackedAppExeCandidates(appExePath);
            if (candidates.Count > 0)
            {
                CleanAppCompatRunAsAdminScope(Registry.CurrentUser, "HKCU", candidates, actions, errors);
            }

            if (suppressCrossDeviceResume)
            {
                try
                {
                    string cbsCrossPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"SystemApps\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\CrossDeviceResume.exe");
                    if (File.Exists(cbsCrossPath))
                    {
                        using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\CrossDeviceResume\Configuration"))
                        {
                            if (key != null)
                            {
                                key.SetValue("IsResumeAllowed", 0, RegistryValueKind.DWord);
                                key.SetValue("IsOneDriveResumeAllowed", 0, RegistryValueKind.DWord);
                                actions.Add("已在当前用户配置中抑制 Win11 CrossDeviceResume 多会话报错弹窗");
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    errors.Add("写入当前用户 HKCU CrossDeviceResume 配置失败: " + ex.Message);
                }
            }

            return new Dictionary<string, object> {
                { "ok", errors.Count == 0 },
                { "actions", actions },
                { "errors", errors },
                { "env", CheckEnvironment(appExePath) }
            };
        }

        public static Dictionary<string, object> CleanHkcuCompatRunAsAdmin(string appExePath)
        {
            return RepairCurrentUserEnvironment(appExePath, false);
        }

        public static bool IsAdministrator()
        {
            try
            {
                using (var identity = WindowsIdentity.GetCurrent())
                {
                    var principal = new WindowsPrincipal(identity);
                    return principal.IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
            catch
            {
                return false;
            }
        }

        private static string ReadRegString(RegistryKey root, string subKey, string name, string fallback)
        {
            try
            {
                using (var key = root.OpenSubKey(subKey, false))
                {
                    if (key == null) return fallback;
                    object val = key.GetValue(name);
                    return val != null ? val.ToString() : fallback;
                }
            }
            catch
            {
                return fallback;
            }
        }

        private static int ReadRegInt(RegistryKey root, string subKey, string name, int fallback)
        {
            try
            {
                using (var key = root.OpenSubKey(subKey, false))
                {
                    if (key == null) return fallback;
                    object val = key.GetValue(name);
                    if (val == null) return fallback;
                    return Convert.ToInt32(val);
                }
            }
            catch
            {
                return fallback;
            }
        }

        private static Dictionary<string, object> GetServiceInfo(string serviceName)
        {
            var info = new Dictionary<string, object>();
            info["name"] = serviceName;
            try
            {
                using (var sc = new ServiceController(serviceName))
                {
                    string status = sc.Status.ToString();
                    string startType = "Unknown";
                    try
                    {
                        int startVal = ReadRegInt(Registry.LocalMachine, @"SYSTEM\CurrentControlSet\Services\" + serviceName, "Start", -1);
                        if (startVal == 2) startType = "Automatic";
                        else if (startVal == 3) startType = "Manual";
                        else if (startVal == 4) startType = "Disabled";
                    }
                    catch { }
                    info["exists"] = true;
                    info["status"] = status;
                    info["running"] = (sc.Status == ServiceControllerStatus.Running);
                    info["startType"] = startType;
                    return info;
                }
            }
            catch
            {
                info["exists"] = false;
                info["status"] = "NotFound";
                info["running"] = false;
                info["startType"] = "None";
                return info;
            }
        }

        public static uint GetCurrentSessionId()
        {
            uint sid = 0;
            try
            {
                NativeMethods.ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out sid);
            }
            catch { }
            return sid;
        }

        public static int GetChildSessionId()
        {
            try
            {
                uint sid;
                if (NativeMethods.WTSGetChildSessionId(out sid) && sid != NativeMethods.INVALID_SESSION_ID && sid != 0)
                {
                    return (int)sid;
                }
            }
            catch { }
            return -1;
        }

        private static string QuerySessionString(int sessionId, int infoClass)
        {
            IntPtr buf = IntPtr.Zero;
            try
            {
                uint bytes;
                if (NativeMethods.WTSQuerySessionInformationW(NativeMethods.WTS_CURRENT_SERVER_HANDLE, sessionId, infoClass, out buf, out bytes) && buf != IntPtr.Zero)
                {
                    return Marshal.PtrToStringUni(buf) ?? "";
                }
            }
            catch { }
            finally
            {
                if (buf != IntPtr.Zero) NativeMethods.WTSFreeMemory(buf);
            }
            return "";
        }

        public static string QuerySessionUserName(int sessionId)
        {
            return QuerySessionString(sessionId, NativeMethods.WTSUserName);
        }

        public static string QuerySessionDomainName(int sessionId)
        {
            return QuerySessionString(sessionId, NativeMethods.WTSDomainName);
        }

        public static List<Dictionary<string, object>> EnumerateRdpSessions()
        {
            var list = new List<Dictionary<string, object>>();
            IntPtr pSessions = IntPtr.Zero;
            int count = 0;
            uint currentSid = GetCurrentSessionId();
            try
            {
                if (!NativeMethods.WTSEnumerateSessions(NativeMethods.WTS_CURRENT_SERVER_HANDLE, 0, 1, out pSessions, out count))
                {
                    return list;
                }
                int structSize = Marshal.SizeOf(typeof(NativeMethods.WTS_SESSION_INFO));
                for (int i = 0; i < count; i++)
                {
                    IntPtr ptr = new IntPtr(pSessions.ToInt64() + (long)i * structSize);
                    var s = (NativeMethods.WTS_SESSION_INFO)Marshal.PtrToStructure(ptr, typeof(NativeMethods.WTS_SESSION_INFO));
                    if (s.SessionId == 0 || s.SessionId == (int)currentSid) continue;
                    string station = s.pWinStationName ?? "";
                    bool isRdpOrChild = station.StartsWith("RDP-", StringComparison.OrdinalIgnoreCase)
                        || s.State == NativeMethods.WTS_CONNECTSTATE_CLASS.WTSDisconnected;
                    if (!isRdpOrChild) continue;
                    string user = QuerySessionString(s.SessionId, NativeMethods.WTSUserName);
                    if (string.IsNullOrEmpty(user) && string.IsNullOrEmpty(station)) continue;
                    var item = new Dictionary<string, object>();
                    item["sessionId"] = s.SessionId;
                    item["station"] = station;
                    item["state"] = s.State.ToString();
                    item["user"] = user;
                    list.Add(item);
                }
            }
            catch { }
            finally
            {
                if (pSessions != IntPtr.Zero) NativeMethods.WTSFreeMemory(pSessions);
            }
            return list;
        }

        public static Dictionary<string, object> CheckEnvironment(string appExePath = "")
        {
            string productName = ReadRegString(Registry.LocalMachine, CurrentVersionKey, "ProductName", "Windows");
            string editionId = ReadRegString(Registry.LocalMachine, CurrentVersionKey, "EditionID", "");
            string buildStr = ReadRegString(Registry.LocalMachine, CurrentVersionKey, "CurrentBuildNumber", "0");
            int buildNum = 0;
            int.TryParse(buildStr, out buildNum);
            if (buildNum >= 22000 && productName.Contains("Windows 10"))
            {
                productName = productName.Replace("Windows 10", "Windows 11");
            }

            string caption = productName;
            try
            {
                using (var searcher = new ManagementObjectSearcher("SELECT Caption FROM Win32_OperatingSystem"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        string c = obj["Caption"] != null ? obj["Caption"].ToString().Trim() : "";
                        if (!string.IsNullOrEmpty(c))
                        {
                            caption = c.Replace("Microsoft ", "");
                            break;
                        }
                    }
                }
            }
            catch { }

            bool isHome = editionId.IndexOf("Core", StringComparison.OrdinalIgnoreCase) >= 0
                || caption.IndexOf("Home", StringComparison.OrdinalIgnoreCase) >= 0
                || caption.IndexOf("家庭", StringComparison.OrdinalIgnoreCase) >= 0;

            bool is64Bit = Environment.Is64BitOperatingSystem;
            bool wtsChildEnabled = false;
            bool wtsCheckOk = false;
            try
            {
                wtsCheckOk = NativeMethods.WTSIsChildSessionsEnabled(out wtsChildEnabled);
            }
            catch { }

            int hwBeforeSw = ReadRegInt(Registry.LocalMachine, TsPolicyKey, "bEnumerateHWBeforeSW", 0);
            int virtGpu = ReadRegInt(Registry.LocalMachine, TsPolicyKey, "fEnableVirtualizedGraphics", 0);
            int avcHw = ReadRegInt(Registry.LocalMachine, TsPolicyKey, "AVCHardwareEncodePreferred", 0);
            bool rdpGpuEnabled = (hwBeforeSw == 1);

            var termService = GetServiceInfo("TermService");
            var scheduleService = GetServiceInfo("Schedule");

            int childSid = GetChildSessionId();
            int limitBlank = ReadRegInt(Registry.LocalMachine, LsaKey, "LimitBlankPasswordUse", 1);
            bool allowBlankPasswordRdp = (limitBlank == 0);

            int dwmInterval = ReadRegInt(Registry.LocalMachine, WinStationsKey, "DWMFRAMEINTERVAL", 33);
            int configuredFps = dwmInterval <= 17 ? 60 : 30;

            string cbsCrossPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"SystemApps\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\CrossDeviceResume.exe");
            bool hasCrossDeviceResume = File.Exists(cbsCrossPath);
            int isResumeAllowed = ReadRegInt(Registry.CurrentUser, @"Software\Microsoft\Windows\CurrentVersion\CrossDeviceResume\Configuration", "IsResumeAllowed", hasCrossDeviceResume ? 1 : 0);
            bool crossDeviceResumeEnabled = hasCrossDeviceResume && (isResumeAllowed != 0);

            var otherSessions = EnumerateRdpSessions();
            var compatRunAsAdminIssues = FindAppCompatRunAsAdminEntries(appExePath);
            bool hasCompatRunAsAdmin = compatRunAsAdminIssues.Count > 0;

            bool termRunning = Convert.ToBoolean(termService["running"]);
            bool schedRunning = Convert.ToBoolean(scheduleService["running"]);
            bool allPassed = is64Bit && wtsChildEnabled && rdpGpuEnabled && termRunning && schedRunning && !hasCompatRunAsAdmin;

            var issues = new List<string>();
            if (!is64Bit) issues.Add("需要 64 位 Windows 系统");
            if (!wtsChildEnabled) issues.Add("子会话功能 (WTS) 未启用");
            if (!rdpGpuEnabled) issues.Add("远程桌面硬件 GPU 加速未启用");
            if (!termRunning) issues.Add("远程桌面服务 (TermService) 未运行");
            if (!schedRunning) issues.Add("任务计划服务 (Schedule) 未运行");
            if (hasCompatRunAsAdmin) issues.Add("检测到可执行文件被勾选了兼容性「以管理员身份运行」(RUNASADMIN)，可能阻断子会话代理启动（报 740），请点击「一键修复」清理");

            var res = new Dictionary<string, object>();
            res["ok"] = true;
            res["osVersion"] = caption;
            res["editionId"] = editionId;
            res["buildNumber"] = buildNum;
            res["isHome"] = isHome;
            res["is64Bit"] = is64Bit;
            res["wtsCheckOk"] = wtsCheckOk;
            res["wtsChildSessionsEnabled"] = wtsChildEnabled;
            res["rdpGpuEnabled"] = rdpGpuEnabled;
            res["rdpGpuDetails"] = new Dictionary<string, object> {
                { "bEnumerateHWBeforeSW", hwBeforeSw },
                { "fEnableVirtualizedGraphics", virtGpu },
                { "AVCHardwareEncodePreferred", avcHw }
            };
            res["termService"] = termService;
            res["scheduleService"] = scheduleService;
            res["currentSessionId"] = (int)GetCurrentSessionId();
            res["childSessionId"] = childSid > 0 ? (object)childSid : null;
            res["allowBlankPasswordRdp"] = allowBlankPasswordRdp;
            res["configuredFps"] = configuredFps;
            res["hasCrossDeviceResume"] = hasCrossDeviceResume;
            res["crossDeviceResumeEnabled"] = crossDeviceResumeEnabled;
            res["hasCompatRunAsAdmin"] = hasCompatRunAsAdmin;
            res["compatRunAsAdminIssues"] = compatRunAsAdminIssues;
            res["isAdmin"] = IsAdministrator();
            res["otherSessions"] = otherSessions;
            res["allPassed"] = allPassed;
            res["canConnect"] = is64Bit && wtsChildEnabled && termRunning;
            res["issues"] = issues;
            return res;
        }

        private static bool EnsureServiceRunning(string serviceName, List<string> actions, List<string> errors)
        {
            try
            {
                using (var sc = new ServiceController(serviceName))
                {
                    int startVal = ReadRegInt(Registry.LocalMachine, @"SYSTEM\CurrentControlSet\Services\" + serviceName, "Start", 3);
                    if (startVal == 4)
                    {
                        IntPtr scm = NativeMethods.OpenSCManager(null, null, NativeMethods.SC_MANAGER_ALL_ACCESS);
                        if (scm != IntPtr.Zero)
                        {
                            try
                            {
                                IntPtr svc = NativeMethods.OpenService(scm, serviceName, NativeMethods.SERVICE_CHANGE_CONFIG);
                                if (svc != IntPtr.Zero)
                                {
                                    try
                                    {
                                        uint targetStart = string.Equals(serviceName, "Schedule", StringComparison.OrdinalIgnoreCase)
                                            ? NativeMethods.SERVICE_AUTO_START
                                            : NativeMethods.SERVICE_DEMAND_START;
                                        NativeMethods.ChangeServiceConfig(
                                            svc,
                                            NativeMethods.SERVICE_NO_CHANGE,
                                            targetStart,
                                            NativeMethods.SERVICE_NO_CHANGE,
                                            null, null, IntPtr.Zero, null, null, null, null);
                                        actions.Add("已将服务 " + serviceName + " 启动类型恢复为可用");
                                    }
                                    finally { NativeMethods.CloseServiceHandle(svc); }
                                }
                            }
                            finally { NativeMethods.CloseServiceHandle(scm); }
                        }
                    }

                    sc.Refresh();
                    if (sc.Status != ServiceControllerStatus.Running)
                    {
                        sc.Start();
                        sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(15));
                        actions.Add("已启动服务 " + serviceName);
                    }
                    return true;
                }
            }
            catch (Exception ex)
            {
                errors.Add("启动服务 " + serviceName + " 失败: " + ex.Message);
                return false;
            }
        }

        public static Dictionary<string, object> RepairEnvironment(bool setBlankPassword, bool allowBlankPassword, int fps, string appExePath = "", bool includeHkcu = true)
        {
            var actions = new List<string>();
            var errors = new List<string>();

            if (!IsAdministrator())
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "needsElevation", true },
                    { "error", "一键修复需要管理员权限" },
                    { "actions", actions },
                    { "errors", new List<string> { "需要管理员权限" } }
                };
            }

            // 1. Enable WTS Child Sessions
            try
            {
                bool already = false;
                NativeMethods.WTSIsChildSessionsEnabled(out already);
                if (!already)
                {
                    if (NativeMethods.WTSEnableChildSessions(true))
                    {
                        actions.Add("已启用 Windows 子会话功能 (WTS)");
                    }
                    else
                    {
                        errors.Add("启用 WTS 子会话失败 (Win32=" + Marshal.GetLastWin32Error() + ")");
                    }
                }
            }
            catch (Exception ex)
            {
                errors.Add("启用 WTS 子会话异常: " + ex.Message);
            }

            // 2. Enable RDP Hardware GPU acceleration policies
            try
            {
                using (var key = Registry.LocalMachine.CreateSubKey(TsPolicyKey))
                {
                    if (key != null)
                    {
                        key.SetValue("bEnumerateHWBeforeSW", 1, RegistryValueKind.DWord);
                        key.SetValue("fEnableVirtualizedGraphics", 1, RegistryValueKind.DWord);
                        key.SetValue("AVCHardwareEncodePreferred", 1, RegistryValueKind.DWord);
                        key.SetValue("AVC444ModePreferred", 1, RegistryValueKind.DWord);
                        actions.Add("已启用远程桌面硬件 GPU 加速策略");
                    }
                }
            }
            catch (Exception ex)
            {
                errors.Add("写入 RDP GPU 策略失败: " + ex.Message);
            }

            // 3. Configure DWM Frame Interval for requested FPS (30 or 60)
            if (fps == 30 || fps == 60)
            {
                try
                {
                    using (var key = Registry.LocalMachine.CreateSubKey(WinStationsKey))
                    {
                        if (key != null)
                        {
                            int interval = fps >= 60 ? 15 : 33;
                            key.SetValue("DWMFRAMEINTERVAL", interval, RegistryValueKind.DWord);
                            actions.Add("已配置子会话帧率上限为 " + fps + " FPS");
                        }
                    }
                }
                catch (Exception ex)
                {
                    errors.Add("设置子会话帧率失败: " + ex.Message);
                }
            }

            // 4. Optional blank password remote login policy
            if (setBlankPassword)
            {
                try
                {
                    using (var key = Registry.LocalMachine.CreateSubKey(LsaKey))
                    {
                        if (key != null)
                        {
                            key.SetValue("LimitBlankPasswordUse", allowBlankPassword ? 0 : 1, RegistryValueKind.DWord);
                            actions.Add(allowBlankPassword ? "已允许无密码账户本地远程登录" : "已重新禁止无密码账户远程登录");
                        }
                    }
                }
                catch (Exception ex)
                {
                    errors.Add("更新无密码远程登录策略失败: " + ex.Message);
                }
            }

            // 5. Suppress Windows 11 CrossDeviceResume multi-session logon popup if present.
            // When elevated via UAC from a non-admin account, includeHkcu=false ensures we NEVER modify
            // the approving administrator's HKCU hive (only HKLM MDM Policy is written here; User A's HKCU
            // is updated separately under User A's own identity via --repair-user).
            try
            {
                string cbsCrossPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"SystemApps\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\CrossDeviceResume.exe");
                if (File.Exists(cbsCrossPath))
                {
                    if (includeHkcu)
                    {
                        using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\CrossDeviceResume\Configuration"))
                        {
                            if (key != null)
                            {
                                key.SetValue("IsResumeAllowed", 0, RegistryValueKind.DWord);
                                key.SetValue("IsOneDriveResumeAllowed", 0, RegistryValueKind.DWord);
                            }
                        }
                    }
                    try
                    {
                        using (var polKey = Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Microsoft\PolicyManager\current\device\Connectivity"))
                        {
                            if (polKey != null)
                            {
                                polKey.SetValue("DisableCrossDeviceResume", 1, RegistryValueKind.DWord);
                            }
                        }
                    }
                    catch { }
                    actions.Add(includeHkcu
                        ? "已配置 Win11 跨设备恢复组件 (CrossDeviceResume) 策略以抑制子会话权限报错弹窗"
                        : "已配置系统级 Win11 跨设备恢复组件 (CrossDeviceResume HKLM) 策略");
                }
            }
            catch { }

            // 6. Clean any Windows compatibility RUNASADMIN flag on the app executable (causes Win32 740 in child session).
            // When includeHkcu=false, only HKLM is modified here; initiating user's HKCU is cleaned via --repair-user.
            CleanAppCompatRunAsAdminEntries(appExePath, actions, errors, includeHkcu);

            // 7. Ensure TermService & Schedule services are running
            EnsureServiceRunning("TermService", actions, errors);
            EnsureServiceRunning("Schedule", actions, errors);

            var res = new Dictionary<string, object> {
                { "ok", errors.Count == 0 },
                { "actions", actions },
                { "errors", errors }
            };
            if (includeHkcu)
            {
                res["env"] = CheckEnvironment(appExePath);
            }
            return res;
        }

        public static Dictionary<string, object> SetBlankPasswordPolicy(bool allow)
        {
            if (!IsAdministrator())
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "needsElevation", true },
                    { "error", "修改无密码远程登录策略需要管理员权限" }
                };
            }
            try
            {
                using (var key = Registry.LocalMachine.CreateSubKey(LsaKey))
                {
                    if (key != null)
                    {
                        key.SetValue("LimitBlankPasswordUse", allow ? 0 : 1, RegistryValueKind.DWord);
                    }
                }
                return new Dictionary<string, object> {
                    { "ok", true },
                    { "allowBlankPasswordRdp", allow },
                    { "env", CheckEnvironment() }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "error", ex.Message }
                };
            }
        }

        public static Dictionary<string, object> SetFpsPolicy(int fps)
        {
            if (!IsAdministrator())
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "needsElevation", true },
                    { "error", "修改帧率策略需要管理员权限" }
                };
            }
            try
            {
                int clamped = fps >= 60 ? 60 : 30;
                int interval = clamped >= 60 ? 15 : 33;
                using (var key = Registry.LocalMachine.CreateSubKey(WinStationsKey))
                {
                    if (key != null)
                    {
                        key.SetValue("DWMFRAMEINTERVAL", interval, RegistryValueKind.DWord);
                    }
                }
                return new Dictionary<string, object> {
                    { "ok", true },
                    { "fps", clamped },
                    { "env", CheckEnvironment() }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "error", ex.Message }
                };
            }
        }

        public static Dictionary<string, object> SetCrossDeviceResume(bool enabled)
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\CrossDeviceResume\Configuration"))
                {
                    if (key != null)
                    {
                        int v = enabled ? 1 : 0;
                        key.SetValue("IsResumeAllowed", v, RegistryValueKind.DWord);
                        key.SetValue("IsOneDriveResumeAllowed", v, RegistryValueKind.DWord);
                    }
                }
                return new Dictionary<string, object> {
                    { "ok", true },
                    { "crossDeviceResumeEnabled", enabled },
                    { "env", CheckEnvironment() }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "error", ex.Message }
                };
            }
        }

        private static string GetWinClass(IntPtr hWnd)
        {
            var sb = new StringBuilder(256);
            NativeMethods.GetClassNameW(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetWinText(IntPtr hWnd)
        {
            var sb = new StringBuilder(1024);
            NativeMethods.GetWindowTextW(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static bool EvaluateIsConsoleSession(uint currentSid, uint activeConsoleSid, string station)
        {
            if (currentSid == 0) return true; // Session 0 (services)
            if (string.Equals(station, "Console", StringComparison.OrdinalIgnoreCase)) return true;
            if (activeConsoleSid != NativeMethods.INVALID_SESSION_ID && activeConsoleSid != 0)
            {
                return currentSid == activeConsoleSid;
            }
            // No active physical console attached: conservatively treat empty/unknown station as unsafe
            return string.IsNullOrEmpty(station);
        }

        public static Dictionary<string, object> GetSessionInfo()
        {
            uint currentSid = GetCurrentSessionId();
            uint activeConsoleSid = NativeMethods.WTSGetActiveConsoleSessionId();
            string station = QuerySessionString((int)currentSid, NativeMethods.WTSWinStationName);
            string envSession = Environment.GetEnvironmentVariable("SESSIONNAME") ?? "";
            bool isConsole = EvaluateIsConsoleSession(currentSid, activeConsoleSid, station);
            return new Dictionary<string, object> {
                { "ok", true },
                { "sessionId", (int)currentSid },
                { "activeConsoleSessionId", activeConsoleSid != NativeMethods.INVALID_SESSION_ID ? (int)activeConsoleSid : -1 },
                { "station", station },
                { "envSession", envSession },
                { "isConsole", isConsole }
            };
        }

        public static Dictionary<string, object> CleanSessionPopups(string closeAppsCsv, bool forceSession)
        {
            uint currentSid = GetCurrentSessionId();
            uint activeConsoleSid = NativeMethods.WTSGetActiveConsoleSessionId();
            string station = QuerySessionString((int)currentSid, NativeMethods.WTSWinStationName);
            bool isConsole = EvaluateIsConsoleSession(currentSid, activeConsoleSid, station);

            if (isConsole && !forceSession)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "refusing_to_run_in_primary_console_session" },
                    { "sessionId", currentSid }
                };
            }

            var dismissed = new List<string>();
            try
            {
                NativeMethods.EnumWindows((hWnd, lParam) =>
                {
                    try
                    {
                        if (!NativeMethods.IsWindowVisible(hWnd)) return true;
                        string cls = GetWinClass(hWnd);
                        if (cls != "#32770") return true;

                        string title = GetWinText(hWnd) ?? "";
                        var bodyParts = new List<string>();
                        var buttons = new List<IntPtr>();
                        NativeMethods.EnumChildWindows(hWnd, (child, lp) =>
                        {
                            string cCls = GetWinClass(child);
                            if (string.Equals(cCls, "Static", StringComparison.OrdinalIgnoreCase))
                            {
                                string t = GetWinText(child);
                                if (!string.IsNullOrWhiteSpace(t)) bodyParts.Add(t.Trim());
                            }
                            else if (string.Equals(cCls, "Button", StringComparison.OrdinalIgnoreCase))
                            {
                                buttons.Add(child);
                            }
                            return true;
                        }, IntPtr.Zero);

                        string body = string.Join(" ", bodyParts);
                        bool isSystemAppPopup =
                            title.IndexOf(@"SystemApps\MicrosoftWindows.Client.CBS", StringComparison.OrdinalIgnoreCase) >= 0
                            || title.IndexOf("CrossDeviceResume", StringComparison.OrdinalIgnoreCase) >= 0
                            || title.IndexOf(@"Windows\SystemApps\", StringComparison.OrdinalIgnoreCase) >= 0
                            || ((body.IndexOf("无法访问指定设备、路径或文件", StringComparison.OrdinalIgnoreCase) >= 0
                                 || body.IndexOf("cannot access the specified device, path, or file", StringComparison.OrdinalIgnoreCase) >= 0)
                                && (title.IndexOf(@"\SystemApps\", StringComparison.OrdinalIgnoreCase) >= 0
                                    || title.IndexOf("OneDrive", StringComparison.OrdinalIgnoreCase) >= 0
                                    || title.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)));

                        if (isSystemAppPopup)
                        {
                            foreach (var btn in buttons)
                            {
                                NativeMethods.PostMessageW(btn, NativeMethods.BM_CLICK, IntPtr.Zero, IntPtr.Zero);
                            }
                            NativeMethods.PostMessageW(hWnd, NativeMethods.WM_COMMAND, new IntPtr(1), IntPtr.Zero); // IDOK
                            NativeMethods.PostMessageW(hWnd, NativeMethods.WM_COMMAND, new IntPtr(2), IntPtr.Zero); // IDCANCEL
                            NativeMethods.PostMessageW(hWnd, NativeMethods.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                            dismissed.Add(title);
                        }
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }

            var closedProcs = new List<string>();
            if (!string.IsNullOrWhiteSpace(closeAppsCsv) && !isConsole)
            {
                var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (string raw in closeAppsCsv.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    string name = raw.Trim();
                    if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                        name = name.Substring(0, name.Length - 4);
                    if (name.Length > 0) targets.Add(name);
                }

                if (targets.Count > 0)
                {
                    foreach (var proc in Process.GetProcesses())
                    {
                        try
                        {
                            if (proc.SessionId == currentSid && targets.Contains(proc.ProcessName))
                            {
                                proc.Kill();
                                closedProcs.Add(proc.ProcessName + "#" + proc.Id);
                            }
                        }
                        catch { }
                        finally { try { proc.Dispose(); } catch { } }
                    }
                }
            }

            return new Dictionary<string, object> {
                { "ok", true },
                { "sessionId", currentSid },
                { "station", station },
                { "dismissedDialogs", dismissed },
                { "closedProcesses", closedProcs }
            };
        }

        public static Dictionary<string, object> LogoffSessionById(int sessionId)
        {
            uint currentSid = GetCurrentSessionId();
            uint activeConsoleSid = NativeMethods.WTSGetActiveConsoleSessionId();
            if (sessionId <= 0 || sessionId == (int)currentSid)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "invalid_or_current_session" },
                    { "sessionId", sessionId }
                };
            }
            if (activeConsoleSid != NativeMethods.INVALID_SESSION_ID && sessionId == (int)activeConsoleSid)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "refuse_logoff_active_console_session" },
                    { "sessionId", sessionId }
                };
            }
            // Require authoritative WTSGetChildSessionId ownership match before executing destructive WTSLogoffSession.
            // Same-user identity alone never authorizes logging off an arbitrary or unverified session.
            int activeChildSid = GetChildSessionId();
            if (activeChildSid <= 0)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "no_active_child_session_for_caller" },
                    { "sessionId", sessionId }
                };
            }
            if (sessionId != activeChildSid)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "session_mismatch_with_active_child_session" },
                    { "sessionId", sessionId },
                    { "activeChildSessionId", activeChildSid }
                };
            }
            string station = QuerySessionString(sessionId, NativeMethods.WTSWinStationName);
            if (EvaluateIsConsoleSession((uint)sessionId, activeConsoleSid, station))
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "refuse_logoff_console_or_unverified_station" },
                    { "sessionId", sessionId }
                };
            }
            string currentUserFull = "";
            try
            {
                using (var id = WindowsIdentity.GetCurrent())
                {
                    currentUserFull = id != null ? (id.Name ?? "") : "";
                }
            }
            catch { }
            if (string.IsNullOrWhiteSpace(currentUserFull))
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "unable_to_verify_current_user" },
                    { "sessionId", sessionId }
                };
            }
            string expectedDomain = "";
            string expectedUser = currentUserFull;
            int slash = currentUserFull.IndexOf('\\');
            if (slash >= 0)
            {
                expectedDomain = currentUserFull.Substring(0, slash);
                expectedUser = currentUserFull.Substring(slash + 1);
            }
            string targetUser = QuerySessionUserName(sessionId);
            string targetDomain = QuerySessionDomainName(sessionId);
            if (string.IsNullOrWhiteSpace(targetUser)
                || !string.Equals(targetUser, expectedUser, StringComparison.OrdinalIgnoreCase))
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "target_session_user_mismatch_or_missing" },
                    { "sessionId", sessionId }
                };
            }
            if (!string.IsNullOrWhiteSpace(expectedDomain)
                && (string.IsNullOrWhiteSpace(targetDomain)
                    || !string.Equals(targetDomain, expectedDomain, StringComparison.OrdinalIgnoreCase)))
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "target_session_domain_mismatch_or_missing" },
                    { "sessionId", sessionId }
                };
            }
            try
            {
                bool ok = NativeMethods.WTSLogoffSession(NativeMethods.WTS_CURRENT_SERVER_HANDLE, sessionId, false);
                return new Dictionary<string, object> {
                    { "ok", ok },
                    { "sessionId", sessionId },
                    { "win32Error", ok ? 0 : Marshal.GetLastWin32Error() }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "sessionId", sessionId },
                    { "error", ex.Message }
                };
            }
        }

        public static Dictionary<string, object> CloseOtherChildSessions(int keepSessionId)
        {
            var closed = new List<int>();
            var failed = new List<string>();
            uint currentSid = GetCurrentSessionId();
            int liveChildSid = GetChildSessionId();
            var sessions = EnumerateRdpSessions();
            foreach (var s in sessions)
            {
                int sid = Convert.ToInt32(s["sessionId"]);
                // Never log off current session, caller's live WTS child session, or explicitly kept session
                if (sid <= 0 || sid == (int)currentSid || (keepSessionId > 0 && sid == keepSessionId) || (liveChildSid > 0 && sid == liveChildSid))
                {
                    continue;
                }
                try
                {
                    if (NativeMethods.WTSLogoffSession(NativeMethods.WTS_CURRENT_SERVER_HANDLE, sid, false))
                    {
                        closed.Add(sid);
                    }
                    else
                    {
                        failed.Add("Session " + sid + " (Win32=" + Marshal.GetLastWin32Error() + ")");
                    }
                }
                catch (Exception ex)
                {
                    failed.Add("Session " + sid + ": " + ex.Message);
                }
            }
            return new Dictionary<string, object> {
                { "ok", failed.Count == 0 },
                { "closed", closed },
                { "failed", failed },
                { "env", CheckEnvironment() }
            };
        }
    }
}
