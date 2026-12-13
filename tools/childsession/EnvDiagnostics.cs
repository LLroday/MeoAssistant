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
                if (NativeMethods.WTSQuerySessionInformation(NativeMethods.WTS_CURRENT_SERVER_HANDLE, sessionId, infoClass, out buf, out bytes) && buf != IntPtr.Zero)
                {
                    return Marshal.PtrToStringAnsi(buf) ?? "";
                }
            }
            catch { }
            finally
            {
                if (buf != IntPtr.Zero) NativeMethods.WTSFreeMemory(buf);
            }
            return "";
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

        public static Dictionary<string, object> CheckEnvironment()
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

            bool termRunning = Convert.ToBoolean(termService["running"]);
            bool schedRunning = Convert.ToBoolean(scheduleService["running"]);
            bool allPassed = is64Bit && wtsChildEnabled && rdpGpuEnabled && termRunning && schedRunning;

            var issues = new List<string>();
            if (!is64Bit) issues.Add("需要 64 位 Windows 系统");
            if (!wtsChildEnabled) issues.Add("子会话功能 (WTS) 未启用");
            if (!rdpGpuEnabled) issues.Add("远程桌面硬件 GPU 加速未启用");
            if (!termRunning) issues.Add("远程桌面服务 (TermService) 未运行");
            if (!schedRunning) issues.Add("任务计划服务 (Schedule) 未运行");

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

        public static Dictionary<string, object> RepairEnvironment(bool setBlankPassword, bool allowBlankPassword, int fps)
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

            // 5. Suppress Windows 11 CrossDeviceResume multi-session logon popup if present (HKCU + HKLM MDM Policy)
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
                    actions.Add("已配置 Win11 跨设备恢复组件 (CrossDeviceResume) 策略以抑制子会话权限报错弹窗");
                }
            }
            catch { }

            // 6. Ensure TermService & Schedule services are running
            EnsureServiceRunning("TermService", actions, errors);
            EnsureServiceRunning("Schedule", actions, errors);

            var env = CheckEnvironment();
            return new Dictionary<string, object> {
                { "ok", errors.Count == 0 },
                { "actions", actions },
                { "errors", errors },
                { "env", env }
            };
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

        public static Dictionary<string, object> GetSessionInfo()
        {
            int currentSid = (int)GetCurrentSessionId();
            string station = QuerySessionString(currentSid, NativeMethods.WTSWinStationName);
            string envSession = Environment.GetEnvironmentVariable("SESSIONNAME") ?? "";
            bool isConsole = string.Equals(station, "Console", StringComparison.OrdinalIgnoreCase)
                || (string.IsNullOrEmpty(station) && (string.IsNullOrEmpty(envSession) || string.Equals(envSession, "Console", StringComparison.OrdinalIgnoreCase)));
            return new Dictionary<string, object> {
                { "ok", true },
                { "sessionId", currentSid },
                { "station", station },
                { "envSession", envSession },
                { "isConsole", isConsole }
            };
        }

        public static Dictionary<string, object> CleanSessionPopups(string closeAppsCsv, bool forceSession)
        {
            int currentSid = (int)GetCurrentSessionId();
            string station = QuerySessionString(currentSid, NativeMethods.WTSWinStationName);
            string envSession = Environment.GetEnvironmentVariable("SESSIONNAME") ?? "";
            bool isConsole = string.Equals(station, "Console", StringComparison.OrdinalIgnoreCase)
                || (string.IsNullOrEmpty(station) && (string.IsNullOrEmpty(envSession) || string.Equals(envSession, "Console", StringComparison.OrdinalIgnoreCase)));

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
            if (sessionId <= 0 || sessionId == (int)currentSid)
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "skipped", true },
                    { "reason", "invalid_or_current_session" },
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
            var sessions = EnumerateRdpSessions();
            foreach (var s in sessions)
            {
                int sid = Convert.ToInt32(s["sessionId"]);
                if (sid <= 0 || sid == (int)currentSid || (keepSessionId > 0 && sid == keepSessionId)) continue;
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
