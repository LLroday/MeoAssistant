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
    internal static class StartupInventory
    {
        private static void CollectLogonTasks(dynamic folder, bool isAdmin, List<Dictionary<string, object>> output)
        {
            try
            {
                foreach (dynamic task in folder.GetTasks(0))
                {
                    try
                    {
                        string taskPath = (string)task.Path ?? "";
                        if (taskPath.StartsWith(@"\Microsoft\Windows\", StringComparison.OrdinalIgnoreCase)) continue;
                        if (taskPath.StartsWith(@"\MeoChildAgent_", StringComparison.OrdinalIgnoreCase)) continue;

                        bool hasLogon = false;
                        foreach (dynamic tr in task.Definition.Triggers)
                        {
                            try
                            {
                                if (Convert.ToInt32(tr.Type) == 9) { hasLogon = true; break; } // TASK_TRIGGER_LOGON
                            }
                            catch { }
                        }
                        if (!hasLogon) continue;

                        var cmds = new List<string>();
                        foreach (dynamic act in task.Definition.Actions)
                        {
                            try
                            {
                                if (Convert.ToInt32(act.Type) == 0) // TASK_ACTION_EXEC
                                {
                                    string p = Convert.ToString(act.Path) ?? "";
                                    string a = Convert.ToString(act.Arguments) ?? "";
                                    string full = (p + " " + a).Trim();
                                    if (!string.IsNullOrEmpty(full)) cmds.Add(full);
                                }
                            }
                            catch { }
                        }

                        int runLevel = 0;
                        string userId = "";
                        try { runLevel = Convert.ToInt32(task.Definition.Principal.RunLevel); } catch { }
                        try { userId = Convert.ToString(task.Definition.Principal.UserId) ?? ""; } catch { }

                        bool enabled = false;
                        int state = 0;
                        try { enabled = Convert.ToBoolean(task.Enabled); } catch { }
                        try { state = Convert.ToInt32(task.State); } catch { }

                        bool isSystem = string.Equals(userId, "SYSTEM", StringComparison.OrdinalIgnoreCase)
                            || userId.StartsWith(@"NT AUTHORITY\", StringComparison.OrdinalIgnoreCase);
                        bool needsAdmin = (runLevel >= 1) || isSystem;

                        output.Add(new Dictionary<string, object> {
                            { "id", "task:" + taskPath },
                            { "path", taskPath },
                            { "name", (string)task.Name ?? taskPath },
                            { "scope", "TASK" },
                            { "command", string.Join("; ", cmds) },
                            { "enabled", enabled },
                            { "isRunningNow", state == 4 },
                            { "runLevel", runLevel },
                            { "userId", userId },
                            { "needsAdmin", needsAdmin },
                            { "canGuardNow", !needsAdmin || isAdmin }
                        });
                    }
                    catch { }
                }
            }
            catch { }

            try
            {
                foreach (dynamic sub in folder.GetFolders(0))
                {
                    try
                    {
                        string subPath = (string)sub.Path ?? "";
                        if (subPath.StartsWith(@"\Microsoft\Windows", StringComparison.OrdinalIgnoreCase)) continue;
                        CollectLogonTasks(sub, isAdmin, output);
                    }
                    catch { }
                }
            }
            catch { }
        }

        private static bool IsStartupApprovedEnabled(RegistryKey root, string approvedSubKey, string valueName)
        {
            try
            {
                using (var key = root.OpenSubKey(approvedSubKey, false))
                {
                    if (key == null) return true;
                    byte[] raw = key.GetValue(valueName) as byte[];
                    if (raw == null || raw.Length == 0) return true;
                    // Windows StartupApproved convention: odd first byte (e.g. 0x03) = disabled; even (0x02/0x06) = enabled
                    return (raw[0] & 1) == 0;
                }
            }
            catch
            {
                return true;
            }
        }

        private static List<Dictionary<string, object>> ReadRunKey(RegistryKey root, string subKey, string approvedSubKey, string scope, bool needsAdmin, bool isAdmin)
        {
            var list = new List<Dictionary<string, object>>();
            try
            {
                using (var key = root.OpenSubKey(subKey, false))
                {
                    if (key == null) return list;
                    foreach (string name in key.GetValueNames())
                    {
                        try
                        {
                            string cmd = Convert.ToString(key.GetValue(name)) ?? "";
                            if (string.IsNullOrWhiteSpace(cmd)) continue;
                            bool enabled = IsStartupApprovedEnabled(root, approvedSubKey, name);
                            list.Add(new Dictionary<string, object> {
                                { "id", scope.ToLowerInvariant() + ":" + name },
                                { "name", name },
                                { "command", cmd },
                                { "scope", scope },
                                { "enabled", enabled },
                                { "needsAdmin", needsAdmin },
                                { "canGuardNow", !needsAdmin || isAdmin }
                            });
                        }
                        catch { }
                    }
                }
            }
            catch { }
            return list;
        }

        public static Dictionary<string, object> ListAll()
        {
            bool isAdmin = EnvDiagnostics.IsAdministrator();
            var tasks = new List<Dictionary<string, object>>();
            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType != null)
                {
                    dynamic svc = Activator.CreateInstance(schedType);
                    svc.Connect();
                    CollectLogonTasks(svc.GetFolder("\\"), isAdmin, tasks);
                }
            }
            catch { }

            var hkcuRun = ReadRunKey(
                Registry.CurrentUser,
                @"Software\Microsoft\Windows\CurrentVersion\Run",
                @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
                "HKCU",
                false,
                isAdmin);
            var hklmRun = ReadRunKey(
                Registry.LocalMachine,
                @"Software\Microsoft\Windows\CurrentVersion\Run",
                @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
                "HKLM",
                true,
                isAdmin);
            var hklmWow = ReadRunKey(
                Registry.LocalMachine,
                @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run",
                @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32",
                "HKLM32",
                true,
                isAdmin);
            hklmRun.AddRange(hklmWow);

            return new Dictionary<string, object> {
                { "ok", true },
                { "isAdmin", isAdmin },
                { "logonTasks", tasks },
                { "hkcuRun", hkcuRun },
                { "hklmRun", hklmRun }
            };
        }
    }

    internal static class TransientStartupGuard
    {
        private const string GuardStateKey = @"Software\MeoAssistant\ChildSessionGuard";
        private const string HkcuRunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string HkcuApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
        private const string HklmRunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string HklmApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
        private const string HklmWowRunKey = @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run";
        private const string HklmApproved32Key = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32";
        private const string ExplorerPolKey = @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";
        private const string SentinelValue = "MeoTransientStartupGuard";
        private static readonly byte[] DisabledApprovedBytes = new byte[] { 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };

        private static readonly object GuardLock = new object();
        private static readonly JavaScriptSerializer GuardJson = new JavaScriptSerializer();
        private static List<string> _guardedTaskPaths;
        private static Dictionary<string, string> _hkcuApprovedBackup;
        private static Dictionary<string, string> _hklmApprovedBackup;
        private static Dictionary<string, string> _hklm32ApprovedBackup;
        private static bool _armed;

        private static void SaveGuardStateValue(string name, string val)
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(GuardStateKey))
                {
                    if (key == null) return;
                    if (!string.IsNullOrEmpty(val)) key.SetValue(name, val, RegistryValueKind.String);
                    else key.DeleteValue(name, false);
                }
            }
            catch { }
        }

        private static string ReadGuardStateValue(string name)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(GuardStateKey, false))
                {
                    if (key == null) return "";
                    return Convert.ToString(key.GetValue(name)) ?? "";
                }
            }
            catch { return ""; }
        }

        private static Dictionary<string, string> ArmStartupApprovedScope(
            RegistryKey root,
            string runSubKey,
            string approvedSubKey,
            string scopePrefix,
            string backupStateName,
            HashSet<string> excludedIds)
        {
            var backup = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                var names = new List<string>();
                using (var rk = root.OpenSubKey(runSubKey, false))
                {
                    if (rk == null) return backup;
                    foreach (string n in rk.GetValueNames())
                    {
                        if (!string.IsNullOrWhiteSpace(n)) names.Add(n);
                    }
                }
                if (names.Count == 0) return backup;

                using (var ak = root.CreateSubKey(approvedSubKey))
                {
                    if (ak == null) return backup;
                    var toDisable = new List<string>();
                    foreach (string name in names)
                    {
                        string id = scopePrefix + ":" + name;
                        if (excludedIds != null && (excludedIds.Contains(id) || excludedIds.Contains(name))) continue;
                        byte[] cur = ak.GetValue(name) as byte[];
                        if (cur != null && cur.Length > 0 && (cur[0] & 1) == 1) continue; // already disabled by user
                        backup[name] = cur != null ? Convert.ToBase64String(cur) : "__ABSENT__";
                        toDisable.Add(name);
                    }
                    if (toDisable.Count == 0) return backup;

                    // Persist exact original bytes BEFORE modifying so crash recovery is lossless
                    SaveGuardStateValue(backupStateName, GuardJson.Serialize(backup));
                    foreach (string name in toDisable)
                    {
                        try
                        {
                            ak.SetValue(name, DisabledApprovedBytes, RegistryValueKind.Binary);
                        }
                        catch
                        {
                            backup.Remove(name);
                        }
                    }
                    SaveGuardStateValue(backupStateName, backup.Count > 0 ? GuardJson.Serialize(backup) : "");
                }
            }
            catch { }
            return backup;
        }

        private static bool RestoreStartupApprovedScope(RegistryKey root, string approvedSubKey, Dictionary<string, string> backup, string backupStateName)
        {
            if (backup == null || backup.Count == 0)
            {
                SaveGuardStateValue(backupStateName, "");
                return false;
            }
            bool any = false;
            try
            {
                using (var ak = root.OpenSubKey(approvedSubKey, true))
                {
                    if (ak != null)
                    {
                        foreach (var kv in backup)
                        {
                            try
                            {
                                if (kv.Value == "__ABSENT__")
                                {
                                    ak.DeleteValue(kv.Key, false);
                                }
                                else
                                {
                                    byte[] orig = Convert.FromBase64String(kv.Value);
                                    ak.SetValue(kv.Key, orig, RegistryValueKind.Binary);
                                }
                                any = true;
                            }
                            catch { }
                        }
                    }
                }
            }
            catch { }
            SaveGuardStateValue(backupStateName, "");
            return any;
        }

        private static List<string> ArmLogonTasks(HashSet<string> excludedIds)
        {
            var disabled = new List<string>();
            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType == null) return disabled;
                dynamic svc = Activator.CreateInstance(schedType);
                svc.Connect();

                var invDict = StartupInventory.ListAll();
                var tasks = invDict["logonTasks"] as List<Dictionary<string, object>>;
                if (tasks == null) return disabled;

                var toDisable = new List<string>();
                foreach (var item in tasks)
                {
                    bool enabled = item.ContainsKey("enabled") && Convert.ToBoolean(item["enabled"]);
                    bool canGuard = item.ContainsKey("canGuardNow") && Convert.ToBoolean(item["canGuardNow"]);
                    string taskPath = item.ContainsKey("path") ? Convert.ToString(item["path"]) : "";
                    string id = "task:" + taskPath;
                    if (!enabled || !canGuard || string.IsNullOrEmpty(taskPath)) continue;
                    if (excludedIds != null && (excludedIds.Contains(id) || excludedIds.Contains(taskPath))) continue;
                    toDisable.Add(taskPath);
                }
                if (toDisable.Count == 0) return disabled;

                // Persist recovery list BEFORE toggling any task so even a hard crash restores cleanly
                SaveGuardStateValue("GuardedLogonTasks", string.Join("\n", toDisable));

                dynamic root = svc.GetFolder("\\");
                foreach (string taskPath in toDisable)
                {
                    try
                    {
                        string relPath = taskPath.StartsWith("\\") ? taskPath.Substring(1) : taskPath;
                        dynamic task = root.GetTask(relPath);
                        if (task != null && Convert.ToBoolean(task.Enabled))
                        {
                            // IMPORTANT: Setting Enabled=false ONLY pauses future LogonTrigger invocations.
                            // It NEVER stops, kills, or interrupts already-running processes in Session 1 / Session 0.
                            task.Enabled = false;
                            disabled.Add(taskPath);
                        }
                    }
                    catch { }
                }
                SaveGuardStateValue("GuardedLogonTasks", disabled.Count > 0 ? string.Join("\n", disabled) : "");
            }
            catch { }
            return disabled;
        }

        private static void RestoreLogonTasks(IEnumerable<string> paths)
        {
            if (paths == null)
            {
                SaveGuardStateValue("GuardedLogonTasks", "");
                return;
            }
            var list = new List<string>();
            foreach (string p in paths)
            {
                if (!string.IsNullOrWhiteSpace(p)) list.Add(p.Trim());
            }
            if (list.Count == 0)
            {
                SaveGuardStateValue("GuardedLogonTasks", "");
                return;
            }
            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType != null)
                {
                    dynamic svc = Activator.CreateInstance(schedType);
                    svc.Connect();
                    dynamic root = svc.GetFolder("\\");
                    foreach (string taskPath in list)
                    {
                        try
                        {
                            string relPath = taskPath.StartsWith("\\") ? taskPath.Substring(1) : taskPath;
                            dynamic task = root.GetTask(relPath);
                            if (task != null)
                            {
                                task.Enabled = true;
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
            SaveGuardStateValue("GuardedLogonTasks", "");
        }

        public static Dictionary<string, object> Arm(bool guardLogonTasks = true, HashSet<string> excludedIds = null)
        {
            lock (GuardLock)
            {
                if (_hkcuApprovedBackup == null || _hkcuApprovedBackup.Count == 0)
                {
                    _hkcuApprovedBackup = ArmStartupApprovedScope(
                        Registry.CurrentUser, HkcuRunKey, HkcuApprovedKey, "hkcu", "HkcuApprovedBackup", excludedIds);
                }

                bool isAdmin = EnvDiagnostics.IsAdministrator();
                if (isAdmin)
                {
                    if (_hklmApprovedBackup == null || _hklmApprovedBackup.Count == 0)
                    {
                        _hklmApprovedBackup = ArmStartupApprovedScope(
                            Registry.LocalMachine, HklmRunKey, HklmApprovedKey, "hklm", "HklmApprovedBackup", excludedIds);
                    }
                    if (_hklm32ApprovedBackup == null || _hklm32ApprovedBackup.Count == 0)
                    {
                        _hklm32ApprovedBackup = ArmStartupApprovedScope(
                            Registry.LocalMachine, HklmWowRunKey, HklmApproved32Key, "hklm32", "Hklm32ApprovedBackup", excludedIds);
                    }
                }

                if (guardLogonTasks && (_guardedTaskPaths == null || _guardedTaskPaths.Count == 0))
                {
                    _guardedTaskPaths = ArmLogonTasks(excludedIds);
                }

                int hkcuCnt = _hkcuApprovedBackup != null ? _hkcuApprovedBackup.Count : 0;
                int hklmCnt = (_hklmApprovedBackup != null ? _hklmApprovedBackup.Count : 0)
                    + (_hklm32ApprovedBackup != null ? _hklm32ApprovedBackup.Count : 0);
                int taskCnt = _guardedTaskPaths != null ? _guardedTaskPaths.Count : 0;
                _armed = (hkcuCnt + hklmCnt + taskCnt) > 0;

                return new Dictionary<string, object> {
                    { "armed", _armed },
                    { "hkcuGuarded", hkcuCnt > 0 },
                    { "hkcuCount", hkcuCnt },
                    { "hklmGuarded", hklmCnt > 0 },
                    { "hklmCount", hklmCnt },
                    { "guardedTasks", _guardedTaskPaths ?? new List<string>() }
                };
            }
        }

        public static void Disarm()
        {
            lock (GuardLock)
            {
                if (!_armed) return;
                try { RestoreStartupApprovedScope(Registry.CurrentUser, HkcuApprovedKey, _hkcuApprovedBackup, "HkcuApprovedBackup"); } catch { }
                try { RestoreStartupApprovedScope(Registry.LocalMachine, HklmApprovedKey, _hklmApprovedBackup, "HklmApprovedBackup"); } catch { }
                try { RestoreStartupApprovedScope(Registry.LocalMachine, HklmApproved32Key, _hklm32ApprovedBackup, "Hklm32ApprovedBackup"); } catch { }
                try { RestoreLogonTasks(_guardedTaskPaths); } catch { }
                finally
                {
                    _armed = false;
                    _hkcuApprovedBackup = null;
                    _hklmApprovedBackup = null;
                    _hklm32ApprovedBackup = null;
                    _guardedTaskPaths = null;
                }
            }
        }

        private static Dictionary<string, string> ParseBackupDict(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return null;
            try { return GuardJson.Deserialize<Dictionary<string, string>>(raw); }
            catch { return null; }
        }

        public static bool RecoverIfStale()
        {
            lock (GuardLock)
            {
                if (_armed) return false;
                bool recovered = false;

                var hkcuB = ParseBackupDict(ReadGuardStateValue("HkcuApprovedBackup"));
                if (hkcuB != null && hkcuB.Count > 0)
                {
                    if (RestoreStartupApprovedScope(Registry.CurrentUser, HkcuApprovedKey, hkcuB, "HkcuApprovedBackup")) recovered = true;
                }

                string rawTasks = ReadGuardStateValue("GuardedLogonTasks");
                if (!string.IsNullOrWhiteSpace(rawTasks))
                {
                    RestoreLogonTasks(rawTasks.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries));
                    recovered = true;
                }

                if (EnvDiagnostics.IsAdministrator())
                {
                    var hklmB = ParseBackupDict(ReadGuardStateValue("HklmApprovedBackup"));
                    if (hklmB != null && hklmB.Count > 0)
                    {
                        if (RestoreStartupApprovedScope(Registry.LocalMachine, HklmApprovedKey, hklmB, "HklmApprovedBackup")) recovered = true;
                    }
                    var hklm32B = ParseBackupDict(ReadGuardStateValue("Hklm32ApprovedBackup"));
                    if (hklm32B != null && hklm32B.Count > 0)
                    {
                        if (RestoreStartupApprovedScope(Registry.LocalMachine, HklmApproved32Key, hklm32B, "Hklm32ApprovedBackup")) recovered = true;
                    }
                    try
                    {
                        using (var key = Registry.LocalMachine.OpenSubKey(ExplorerPolKey, true))
                        {
                            if (key != null && key.GetValue(SentinelValue) != null)
                            {
                                key.DeleteValue("DisableLocalMachineRun", false);
                                key.DeleteValue("DisableLocalMachineRunOnce", false);
                                key.DeleteValue(SentinelValue, false);
                                recovered = true;
                            }
                        }
                    }
                    catch { }
                }
                return recovered;
            }
        }
    }
}
