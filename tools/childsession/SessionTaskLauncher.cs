using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;


namespace MeoChildSessionHost
{
    internal static class SessionTaskLauncher
    {
        private const string TaskFolderName = "MeoAssistant";
        private const string TaskDescriptionMarker = "MeoAssistant one-shot child-session agent launcher";
        private const int TASK_ENUM_HIDDEN = 1;
        private const int TASK_CREATE = 2;
        private const int TASK_STATE_READY = 3;
        private const int TASK_STATE_RUNNING = 4;
        private const int SCHED_S_TASK_RUNNING = 0x00041301;
        private const int SCHED_S_TASK_HAS_NOT_RUN = 0x00041303;

        // Current format: MeoChildAgent_<hostPid>_<sid>_<8hex> (or legacy tick digits)
        private static readonly Regex OwnedTaskNameRegex = new Regex(
            @"^MeoChildAgent_(\d+)_(\d+)_([0-9A-Fa-f]+)$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        // Legacy HEAD 19e5c17 format in root folder: MeoChildAgent_<hostPid>_<sid>
        private static readonly Regex LegacyRootTaskNameRegex = new Regex(
            @"^MeoChildAgent_(\d+)_(\d+)$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly string[] PreferredTokenHosts = new[] {
            "explorer",
            "sihost",
            "taskhostw",
            "ctfmon",
            "ShellExperienceHost"
        };

        private static void SafeReleaseCom(object obj)
        {
            if (obj == null) return;
            try
            {
                if (Marshal.IsComObject(obj))
                {
                    Marshal.FinalReleaseComObject(obj);
                }
            }
            catch { }
        }

        // Only returns true when the owner PID is DEFINITIVELY terminated.
        // Access-denied or uncertain errors return false so live tasks are never deleted.
        private static bool IsProcessDefinitelyDead(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    try { return p.HasExited; }
                    catch { return false; }
                }
            }
            catch (ArgumentException)
            {
                // Process.GetProcessById throws ArgumentException specifically when no process with this PID exists
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool HasOwnedTaskDescription(dynamic task)
        {
            dynamic def = null;
            dynamic regInfo = null;
            try
            {
                def = task.Definition;
                regInfo = def != null ? def.RegistrationInfo : null;
                string desc = regInfo != null ? (Convert.ToString(regInfo.Description) ?? "") : "";
                return string.Equals(desc, TaskDescriptionMarker, StringComparison.Ordinal);
            }
            catch
            {
                return false;
            }
            finally
            {
                SafeReleaseCom(regInfo);
                SafeReleaseCom(def);
            }
        }

        private static bool IsStaleOwnedLauncherTask(dynamic task, bool allowLegacyRootPattern)
        {
            try
            {
                string name = Convert.ToString(task.Name) ?? "";
                Match m = OwnedTaskNameRegex.Match(name);
                if (m.Success)
                {
                    int ownerPid;
                    if (!int.TryParse(m.Groups[1].Value, out ownerPid) || ownerPid <= 0) return false;
                    if (!HasOwnedTaskDescription(task)) return false;
                    return IsProcessDefinitelyDead(ownerPid);
                }
                if (allowLegacyRootPattern)
                {
                    Match lm = LegacyRootTaskNameRegex.Match(name);
                    if (lm.Success)
                    {
                        int legacyOwnerPid;
                        if (!int.TryParse(lm.Groups[1].Value, out legacyOwnerPid) || legacyOwnerPid <= 0) return false;
                        if (!HasOwnedTaskDescription(task)) return false;
                        int st = 0;
                        try { st = Convert.ToInt32(task.State); } catch { return false; }
                        // Only delete idle/ready legacy tasks owned by a definitively dead host PID (exclude RUNNING and QUEUED)
                        if (st != TASK_STATE_READY) return false;
                        return IsProcessDefinitelyDead(legacyOwnerPid);
                    }
                }
                return false;
            }
            catch
            {
                return false;
            }
        }

        private static void CleanupStaleAgentTasks(dynamic folder, bool allowLegacyRootPattern)
        {
            dynamic tasks = null;
            try
            {
                // TASK_ENUM_HIDDEN (1) is required because our one-shot tasks set Settings.Hidden = true
                tasks = folder.GetTasks(TASK_ENUM_HIDDEN);
                var toDelete = new List<string>();
                foreach (dynamic task in tasks)
                {
                    try
                    {
                        if (IsStaleOwnedLauncherTask(task, allowLegacyRootPattern))
                        {
                            string name = Convert.ToString(task.Name) ?? "";
                            if (!string.IsNullOrEmpty(name)) toDelete.Add(name);
                        }
                    }
                    catch { }
                    finally
                    {
                        SafeReleaseCom(task);
                    }
                }
                foreach (string name in toDelete)
                {
                    try { folder.DeleteTask(name, 0); } catch { }
                }
            }
            catch { }
            finally
            {
                SafeReleaseCom(tasks);
            }
        }

        private static bool ValidateTargetSession(
            int sessionId,
            out string currentUserFull,
            out SecurityIdentifier currentUserSid,
            out string error)
        {
            currentUserFull = "";
            currentUserSid = null;
            error = "";

            uint currentSid = EnvDiagnostics.GetCurrentSessionId();
            uint activeConsoleSid = NativeMethods.WTSGetActiveConsoleSessionId();
            if (sessionId <= 0)
            {
                error = "invalid_session_id";
                return false;
            }
            if (sessionId == (int)currentSid)
            {
                error = "refuse_launch_in_caller_session";
                return false;
            }
            if (activeConsoleSid != NativeMethods.INVALID_SESSION_ID && sessionId == (int)activeConsoleSid)
            {
                error = "refuse_launch_in_active_console_session";
                return false;
            }

            // Require authoritative native child-session match from WTSGetChildSessionId
            int activeChildSid = EnvDiagnostics.GetChildSessionId();
            if (activeChildSid <= 0)
            {
                error = "no_active_child_session_for_caller";
                return false;
            }
            if (sessionId != activeChildSid)
            {
                error = "session_mismatch_with_active_child_session(expected=" + activeChildSid + ",requested=" + sessionId + ")";
                return false;
            }

            try
            {
                using (var id = WindowsIdentity.GetCurrent())
                {
                    if (id != null)
                    {
                        currentUserFull = id.Name ?? "";
                        currentUserSid = id.User;
                    }
                }
            }
            catch { }

            if (string.IsNullOrWhiteSpace(currentUserFull) || currentUserSid == null)
            {
                error = "unable_to_resolve_current_user_identity";
                return false;
            }

            string expectedDomain = "";
            string expectedUser = currentUserFull;
            int slash = currentUserFull.IndexOf('\\');
            if (slash >= 0)
            {
                expectedDomain = currentUserFull.Substring(0, slash);
                expectedUser = currentUserFull.Substring(slash + 1);
            }

            string targetUser = EnvDiagnostics.QuerySessionUserName(sessionId);
            string targetDomain = EnvDiagnostics.QuerySessionDomainName(sessionId);
            if (string.IsNullOrWhiteSpace(targetUser))
            {
                error = "target_session_has_no_interactive_user(sid=" + sessionId + ")";
                return false;
            }
            if (!string.Equals(targetUser, expectedUser, StringComparison.OrdinalIgnoreCase))
            {
                error = "target_session_user_mismatch(expected=" + expectedUser + ",actual=" + targetUser + ")";
                return false;
            }
            if (!string.IsNullOrWhiteSpace(expectedDomain))
            {
                if (string.IsNullOrWhiteSpace(targetDomain))
                {
                    error = "target_session_domain_missing(expected=" + expectedDomain + ")";
                    return false;
                }
                if (!string.Equals(targetDomain, expectedDomain, StringComparison.OrdinalIgnoreCase))
                {
                    error = "target_session_domain_mismatch(expected=" + expectedDomain + ",actual=" + targetDomain + ")";
                    return false;
                }
            }
            return true;
        }

        private static bool TryConfirmTaskCancelled(dynamic regTask)
        {
            if (regTask == null) return false;
            try
            {
                regTask.Stop(0);
            }
            catch
            {
                return false;
            }
            try
            {
                // Affirmative cancellation requires an explicit readable TASK_STATE_READY (3) state
                // (never accept unreadable 0, QUEUED 2, or RUNNING 4 as safely cancelled).
                int stAfter = Convert.ToInt32(regTask.State);
                return stAfter == TASK_STATE_READY;
            }
            catch
            {
                return false;
            }
        }

        private static Dictionary<string, object> ConfirmAfterObservationDelay(
            dynamic regTask,
            int sessionId,
            int enginePid,
            DateTime launchStartLocal)
        {
            // Wait briefly so fast-failing launchers (e.g. VBS calling WScript.Quit 1 on sh.Run error)
            // surface their nonzero LastTaskResult instead of being masked as running.
            Thread.Sleep(220);
            int postState = 0;
            bool stateOk = false;
            int postResult = SCHED_S_TASK_HAS_NOT_RUN;
            bool resultOk = false;
            DateTime postLastRun = DateTime.MinValue;
            bool lastRunOk = false;
            try { postState = Convert.ToInt32(regTask.State); stateOk = true; } catch { }
            try { postResult = Convert.ToInt32(regTask.LastTaskResult); resultOk = true; } catch { }
            try { postLastRun = Convert.ToDateTime(regTask.LastRunTime); lastRunOk = true; } catch { }

            // Require ALL three readable properties and a coherent attempt timestamp before confirming execution
            if (stateOk && resultOk && lastRunOk && postState == TASK_STATE_RUNNING
                && postLastRun >= launchStartLocal && postResult == SCHED_S_TASK_RUNNING)
            {
                return new Dictionary<string, object> {
                    { "ok", true },
                    { "sessionId", sessionId },
                    { "method", "task_scheduler_runex" },
                    { "state", "running" },
                    { "safeToRetry", false },
                    { "enginePid", enginePid }
                };
            }

            if (stateOk && resultOk && lastRunOk && postState == TASK_STATE_READY
                && postLastRun >= launchStartLocal && postResult != SCHED_S_TASK_HAS_NOT_RUN)
            {
                if (postResult == 0)
                {
                    return new Dictionary<string, object> {
                        { "ok", true },
                        { "sessionId", sessionId },
                        { "method", "task_scheduler_runex" },
                        { "state", "completed_fast" },
                        { "safeToRetry", false },
                        { "enginePid", enginePid },
                        { "lastTaskResult", 0 }
                    };
                }
                if (postResult != SCHED_S_TASK_RUNNING)
                {
                    // Execution already started before returning nonzero; mark failed (not cancelled) and do NOT auto-fallback
                    return new Dictionary<string, object> {
                        { "ok", false },
                        { "sessionId", sessionId },
                        { "state", "failed" },
                        { "safeToRetry", false },
                        { "cancelled", false },
                        { "lastTaskResult", postResult },
                        { "error", "TaskScheduler launcher exited with 0x" + postResult.ToString("X8") }
                    };
                }
            }

            // Failed property reads, contradictory states (e.g. QUEUED + result 0), or unreadable results
            // MUST return unconfirmed with safeToRetry=false because the asynchronous VBS launcher may already
            // have spawned the detached agent process before Stop(0).
            bool cancelled = TryConfirmTaskCancelled(regTask);
            return new Dictionary<string, object> {
                { "ok", false },
                { "sessionId", sessionId },
                { "state", "unconfirmed" },
                { "cancelled", cancelled },
                { "safeToRetry", false },
                { "lastState", postState },
                { "error", "TaskScheduler post-delay status could not be confirmed (stateOk=" + stateOk + ",state=" + postState + ",resultOk=" + resultOk + ",lastRunOk=" + lastRunOk + ",lastResult=0x" + postResult.ToString("X8") + ",cancelled=" + cancelled + ")" }
            };
        }

        // Channel 1: Documented Microsoft Task Scheduler 2.0 COM API
        // IRegisteredTask::RunEx(params, TASK_RUN_USE_SESSION_ID (0x4), sessionID, currentUser)
        private static Dictionary<string, object> TryLaunchViaTaskScheduler(
            int sessionId,
            string currentUser,
            string exePath,
            string arguments,
            string workDir)
        {
            int currentPid = 0;
            using (var curProc = Process.GetCurrentProcess()) { currentPid = curProc.Id; }
            string nonce = Guid.NewGuid().ToString("N").Substring(0, 8);
            string taskName = "MeoChildAgent_" + currentPid + "_" + sessionId + "_" + nonce;
            dynamic svc = null;
            dynamic root = null;
            dynamic folder = null;
            dynamic td = null;
            dynamic regInfo = null;
            dynamic principal = null;
            dynamic settings = null;
            dynamic actions = null;
            dynamic action = null;
            dynamic regTask = null;
            dynamic running = null;
            bool registered = false;
            bool runExInvoked = false;
            bool folderIsRoot = false;
            bool confirmedExecution = false;

            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType == null)
                {
                    return new Dictionary<string, object> {
                        { "ok", false },
                        { "state", "failed" },
                        { "cancelled", true },
                        { "safeToRetry", true },
                        { "error", "Schedule.Service COM unavailable" }
                    };
                }
                svc = Activator.CreateInstance(schedType);
                svc.Connect();
                root = svc.GetFolder("\\");

                try
                {
                    folder = root.GetFolder(TaskFolderName);
                }
                catch
                {
                    try
                    {
                        folder = root.CreateFolder(TaskFolderName, null);
                    }
                    catch
                    {
                        folder = root;
                        folderIsRoot = true;
                    }
                }

                // Sweep only definitively dead MeoAssistant-owned hidden tasks in our folder (plus legacy root orphans)
                CleanupStaleAgentTasks(folder, folderIsRoot);
                if (!folderIsRoot)
                {
                    CleanupStaleAgentTasks(root, true);
                }

                td = svc.NewTask(0);
                regInfo = td.RegistrationInfo;
                regInfo.Description = TaskDescriptionMarker;
                principal = td.Principal;
                principal.UserId = currentUser;
                principal.LogonType = 3; // TASK_LOGON_INTERACTIVE_TOKEN
                principal.RunLevel = EnvDiagnostics.IsAdministrator() ? 1 : 0; // LUA or HIGHEST matching host
                settings = td.Settings;
                settings.Enabled = true;
                settings.Hidden = true;
                settings.AllowDemandStart = true;
                settings.DisallowStartIfOnBatteries = false;
                settings.StopIfGoingOnBatteries = false;
                settings.ExecutionTimeLimit = "PT0S";

                actions = td.Actions;
                action = actions.Create(0); // TASK_ACTION_EXEC
                action.Path = exePath;
                if (!string.IsNullOrEmpty(arguments)) action.Arguments = arguments;
                if (!string.IsNullOrEmpty(workDir)) action.WorkingDirectory = workDir;

                // TASK_CREATE (2) prevents overwriting any colliding definition; TASK_LOGON_INTERACTIVE_TOKEN = 3
                regTask = folder.RegisterTaskDefinition(
                    taskName,
                    td,
                    TASK_CREATE,
                    currentUser,
                    null,
                    3,
                    null);
                registered = true;

                DateTime launchStartLocal = DateTime.Now.AddSeconds(-2);

                // TASK_RUN_USE_SESSION_ID = 4, explicitly bound to verified currentUser
                runExInvoked = true;
                running = regTask.RunEx(null, 4, sessionId, currentUser);

                int enginePid = 0;
                int lastState = 0;
                int lastTaskResult = SCHED_S_TASK_HAS_NOT_RUN;

                // Poll for confirmed execution: either observed RUNNING / EnginePID > 0 (verified after short delay),
                // or completed quickly (e.g. wscript.exe async sh.Run) with LastRunTime >= launchStartLocal.
                for (int i = 0; i < 16; i++)
                {
                    try
                    {
                        if (running != null)
                        {
                            try { running.Refresh(); } catch { }
                            try { enginePid = Convert.ToInt32(running.EnginePID); } catch { }
                            try { lastState = Convert.ToInt32(running.State); } catch { }
                            if (enginePid > 0 || lastState == TASK_STATE_RUNNING)
                            {
                                var post = ConfirmAfterObservationDelay(regTask, sessionId, enginePid, launchStartLocal);
                                confirmedExecution = post.ContainsKey("ok") && Convert.ToBoolean(post["ok"]);
                                return post;
                            }
                        }

                        DateTime lastRun = DateTime.MinValue;
                        bool lastRunOk = false;
                        bool resultOk = false;
                        bool stateOk = false;
                        try { lastRun = Convert.ToDateTime(regTask.LastRunTime); lastRunOk = true; } catch { }
                        try { lastTaskResult = Convert.ToInt32(regTask.LastTaskResult); resultOk = true; } catch { }
                        try { lastState = Convert.ToInt32(regTask.State); stateOk = true; } catch { }

                        if (stateOk && resultOk && lastRunOk && lastRun >= launchStartLocal && lastTaskResult != SCHED_S_TASK_HAS_NOT_RUN)
                        {
                            if (lastState == TASK_STATE_READY && lastTaskResult == 0)
                            {
                                confirmedExecution = true;
                                return new Dictionary<string, object> {
                                    { "ok", true },
                                    { "sessionId", sessionId },
                                    { "method", "task_scheduler_runex" },
                                    { "state", "completed_fast" },
                                    { "safeToRetry", false },
                                    { "lastTaskResult", 0 }
                                };
                            }
                            if (lastState == TASK_STATE_RUNNING || lastTaskResult == SCHED_S_TASK_RUNNING)
                            {
                                var post = ConfirmAfterObservationDelay(regTask, sessionId, enginePid, launchStartLocal);
                                confirmedExecution = post.ContainsKey("ok") && Convert.ToBoolean(post["ok"]);
                                return post;
                            }
                            if (lastState == TASK_STATE_READY)
                            {
                                confirmedExecution = true;
                                return new Dictionary<string, object> {
                                    { "ok", false },
                                    { "sessionId", sessionId },
                                    { "state", "failed" },
                                    { "cancelled", false },
                                    { "safeToRetry", false },
                                    { "lastTaskResult", lastTaskResult },
                                    { "error", "TaskScheduler launcher exited with 0x" + lastTaskResult.ToString("X8") }
                                };
                            }
                        }
                    }
                    catch { }
                    Thread.Sleep(75);
                }

                // Unconfirmed execution: only mark safeToRetry=true when Stop(0) confirmed TASK_STATE_READY
                // AND LastTaskResult still proves the task never ran (SCHED_S_TASK_HAS_NOT_RUN).
                bool cancelled = TryConfirmTaskCancelled(regTask);
                int finalResult = 0;
                bool neverRan = false;
                try
                {
                    finalResult = Convert.ToInt32(regTask.LastTaskResult);
                    neverRan = (finalResult == SCHED_S_TASK_HAS_NOT_RUN);
                }
                catch { }
                bool canRetry = cancelled && neverRan;

                return new Dictionary<string, object> {
                    { "ok", false },
                    { "sessionId", sessionId },
                    { "state", "unconfirmed" },
                    { "cancelled", cancelled },
                    { "safeToRetry", canRetry },
                    { "lastState", lastState },
                    { "error", "TaskScheduler did not confirm task execution within timeout (state=" + lastState + ", lastResult=0x" + lastTaskResult.ToString("X8") + ", cancelled=" + cancelled + ", neverRan=" + neverRan + ")" }
                };
            }
            catch (Exception ex)
            {
                bool safeToRetry = false;
                if (!runExInvoked)
                {
                    safeToRetry = true;
                }
                else
                {
                    bool cancelled = TryConfirmTaskCancelled(regTask);
                    bool neverRan = false;
                    try
                    {
                        neverRan = (Convert.ToInt32(regTask.LastTaskResult) == SCHED_S_TASK_HAS_NOT_RUN);
                    }
                    catch { }
                    safeToRetry = cancelled && neverRan;
                }
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "sessionId", sessionId },
                    { "state", safeToRetry ? "failed" : "unconfirmed" },
                    { "cancelled", safeToRetry },
                    { "safeToRetry", safeToRetry },
                    { "error", ex.Message }
                };
            }
            finally
            {
                if (registered && regTask != null && !confirmedExecution)
                {
                    try { regTask.Stop(0); } catch { }
                }
                if (registered && folder != null)
                {
                    try { folder.DeleteTask(taskName, 0); } catch { }
                }
                SafeReleaseCom(running);
                SafeReleaseCom(regTask);
                SafeReleaseCom(action);
                SafeReleaseCom(actions);
                SafeReleaseCom(settings);
                SafeReleaseCom(principal);
                SafeReleaseCom(regInfo);
                SafeReleaseCom(td);
                if (!folderIsRoot) SafeReleaseCom(folder);
                SafeReleaseCom(root);
                SafeReleaseCom(svc);
            }
        }

        private sealed class ScopedPrivilege : IDisposable
        {
            private IntPtr _hToken;
            private NativeMethods.TOKEN_PRIVILEGES _prevState;
            private bool _modified;

            public bool Enabled { get; private set; }

            public ScopedPrivilege(string privName)
            {
                _hToken = IntPtr.Zero;
                _modified = false;
                Enabled = false;
                try
                {
                    if (!NativeMethods.OpenProcessToken(
                        NativeMethods.GetCurrentProcess(),
                        NativeMethods.TOKEN_ADJUST_PRIVILEGES | NativeMethods.TOKEN_QUERY,
                        out _hToken))
                    {
                        return;
                    }
                    NativeMethods.LUID luid;
                    if (!NativeMethods.LookupPrivilegeValueW(null, privName, out luid)) return;
                    var newState = new NativeMethods.TOKEN_PRIVILEGES {
                        PrivilegeCount = 1,
                        Luid = luid,
                        Attributes = NativeMethods.SE_PRIVILEGE_ENABLED
                    };
                    var prev = new NativeMethods.TOKEN_PRIVILEGES();
                    uint retLen;
                    uint bufSize = (uint)Marshal.SizeOf(typeof(NativeMethods.TOKEN_PRIVILEGES));
                    if (!NativeMethods.AdjustTokenPrivileges(_hToken, false, ref newState, bufSize, ref prev, out retLen))
                    {
                        return;
                    }
                    if (Marshal.GetLastWin32Error() != 0) return;
                    Enabled = true;
                    if (prev.PrivilegeCount > 0)
                    {
                        _prevState = prev;
                        _modified = true;
                    }
                }
                catch { }
            }

            public void Dispose()
            {
                try
                {
                    if (_modified && _hToken != IntPtr.Zero)
                    {
                        NativeMethods.AdjustTokenPrivileges(_hToken, false, ref _prevState, 0, IntPtr.Zero, IntPtr.Zero);
                    }
                }
                catch { }
                finally
                {
                    if (_hToken != IntPtr.Zero)
                    {
                        NativeMethods.CloseHandle(_hToken);
                        _hToken = IntPtr.Zero;
                    }
                    _modified = false;
                }
            }
        }

        private static SecurityIdentifier GetTokenUserSid(IntPtr hToken)
        {
            uint needed = 0;
            NativeMethods.GetTokenInformation(hToken, NativeMethods.TokenUser, IntPtr.Zero, 0, out needed);
            if (needed == 0) return null;
            IntPtr buf = Marshal.AllocHGlobal((int)needed);
            try
            {
                uint outLen;
                if (!NativeMethods.GetTokenInformation(hToken, NativeMethods.TokenUser, buf, needed, out outLen)) return null;
                var tu = (NativeMethods.SID_AND_ATTRIBUTES)Marshal.PtrToStructure(buf, typeof(NativeMethods.SID_AND_ATTRIBUTES));
                if (tu.Sid == IntPtr.Zero) return null;
                return new SecurityIdentifier(tu.Sid);
            }
            catch
            {
                return null;
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static int GetTokenSessionId(IntPtr hToken)
        {
            IntPtr buf = Marshal.AllocHGlobal(sizeof(int));
            try
            {
                uint outLen;
                if (!NativeMethods.GetTokenInformation(hToken, NativeMethods.TokenSessionId, buf, sizeof(int), out outLen)) return -1;
                return Marshal.ReadInt32(buf);
            }
            catch
            {
                return -1;
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static IntPtr TryGetSameSessionLinkedElevatedToken(IntPtr hToken, int expectedSessionId, SecurityIdentifier expectedSid)
        {
            if (!EnvDiagnostics.IsAdministrator()) return IntPtr.Zero;
            IntPtr typeBuf = Marshal.AllocHGlobal(sizeof(int));
            IntPtr linkBuf = IntPtr.Zero;
            IntPtr linked = IntPtr.Zero;
            bool transferred = false;
            try
            {
                uint outLen;
                if (!NativeMethods.GetTokenInformation(hToken, NativeMethods.TokenElevationType, typeBuf, sizeof(int), out outLen))
                {
                    return IntPtr.Zero;
                }
                if (Marshal.ReadInt32(typeBuf) != NativeMethods.TokenElevationTypeLimited)
                {
                    return IntPtr.Zero;
                }
                int ptrSize = IntPtr.Size;
                linkBuf = Marshal.AllocHGlobal(ptrSize);
                if (!NativeMethods.GetTokenInformation(hToken, NativeMethods.TokenLinkedToken, linkBuf, (uint)ptrSize, out outLen))
                {
                    return IntPtr.Zero;
                }
                linked = Marshal.ReadIntPtr(linkBuf);
                if (linked == IntPtr.Zero) return IntPtr.Zero;
                SecurityIdentifier linkedSid = GetTokenUserSid(linked);
                int linkedSidSession = GetTokenSessionId(linked);
                if (linkedSid != null && linkedSid.Equals(expectedSid) && linkedSidSession == expectedSessionId)
                {
                    transferred = true;
                    return linked;
                }
                return IntPtr.Zero;
            }
            catch
            {
                return IntPtr.Zero;
            }
            finally
            {
                if (!transferred && linked != IntPtr.Zero)
                {
                    NativeMethods.CloseHandle(linked);
                }
                Marshal.FreeHGlobal(typeBuf);
                if (linkBuf != IntPtr.Zero) Marshal.FreeHGlobal(linkBuf);
            }
        }

        private static int TokenHostRank(string processName)
        {
            for (int i = 0; i < PreferredTokenHosts.Length; i++)
            {
                if (string.Equals(processName, PreferredTokenHosts[i], StringComparison.OrdinalIgnoreCase)) return i;
            }
            return PreferredTokenHosts.Length + 1;
        }

        // Channel 2: Fail-closed cross-session CreateProcessAsUserW + CreateEnvironmentBlock(bInherit=false) + CREATE_SUSPENDED.
        // Never inherits caller environment on CreateEnvironmentBlock failure; creates suspended, verifies
        // ProcessIdToSessionId(pi.dwProcessId) == sessionId BEFORE resuming, and terminates + returns terminal
        // error immediately on any session verification or resume failure.
        private static Dictionary<string, object> TryLaunchViaSessionToken(
            int sessionId,
            SecurityIdentifier mySid,
            string exePath,
            string arguments,
            string workDir)
        {
            using (var assignPriv = new ScopedPrivilege("SeAssignPrimaryTokenPrivilege"))
            using (var quotaPriv = new ScopedPrivilege("SeIncreaseQuotaPrivilege"))
            {
                var candidates = new List<Process>();
                try
                {
                    foreach (var p in Process.GetProcesses())
                    {
                        try
                        {
                            uint pidSid;
                            if (NativeMethods.ProcessIdToSessionId((uint)p.Id, out pidSid) && (int)pidSid == sessionId)
                            {
                                candidates.Add(p);
                            }
                            else
                            {
                                p.Dispose();
                            }
                        }
                        catch
                        {
                            try { p.Dispose(); } catch { }
                        }
                    }
                }
                catch (Exception ex)
                {
                    return new Dictionary<string, object> {
                        { "ok", false },
                        { "sessionId", sessionId },
                        { "safeToRetry", true },
                        { "error", "enum_processes_failed: " + ex.Message }
                    };
                }

                candidates.Sort((a, b) =>
                {
                    string na = "";
                    string nb = "";
                    try { na = a.ProcessName; } catch { }
                    try { nb = b.ProcessName; } catch { }
                    return TokenHostRank(na).CompareTo(TokenHostRank(nb));
                });

                string lastErr = "no_matching_same_user_process_in_target_session";
                try
                {
                    string cmdLine = string.IsNullOrWhiteSpace(arguments)
                        ? ("\"" + exePath + "\"")
                        : ("\"" + exePath + "\" " + arguments);

                    foreach (var proc in candidates)
                    {
                        IntPtr hProc = IntPtr.Zero;
                        IntPtr hProcToken = IntPtr.Zero;
                        IntPtr hLinkedToken = IntPtr.Zero;
                        IntPtr hPrimaryToken = IntPtr.Zero;
                        IntPtr envBlock = IntPtr.Zero;
                        var pi = new NativeMethods.PROCESS_INFORMATION();
                        try
                        {
                            hProc = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)proc.Id);
                            if (hProc == IntPtr.Zero)
                            {
                                lastErr = "OpenProcess(pid=" + proc.Id + ") Win32=" + Marshal.GetLastWin32Error();
                                continue;
                            }
                            if (!NativeMethods.OpenProcessToken(
                                hProc,
                                NativeMethods.TOKEN_DUPLICATE | NativeMethods.TOKEN_QUERY,
                                out hProcToken))
                            {
                                lastErr = "OpenProcessToken(pid=" + proc.Id + ") Win32=" + Marshal.GetLastWin32Error();
                                continue;
                            }
                            SecurityIdentifier tokSid = GetTokenUserSid(hProcToken);
                            if (tokSid == null || !tokSid.Equals(mySid))
                            {
                                continue;
                            }
                            hLinkedToken = TryGetSameSessionLinkedElevatedToken(hProcToken, sessionId, mySid);
                            IntPtr srcToken = hLinkedToken != IntPtr.Zero ? hLinkedToken : hProcToken;
                            if (!NativeMethods.DuplicateTokenEx(
                                srcToken,
                                NativeMethods.TOKEN_ASSIGN_PRIMARY | NativeMethods.TOKEN_DUPLICATE | NativeMethods.TOKEN_QUERY,
                                IntPtr.Zero,
                                NativeMethods.SecurityImpersonation,
                                NativeMethods.TokenPrimary,
                                out hPrimaryToken))
                            {
                                lastErr = "DuplicateTokenEx(pid=" + proc.Id + ") Win32=" + Marshal.GetLastWin32Error();
                                continue;
                            }
                            int tokSession = GetTokenSessionId(hPrimaryToken);
                            if (tokSession != sessionId)
                            {
                                lastErr = "token_session_mismatch(expected=" + sessionId + ",actual=" + tokSession + ")";
                                continue;
                            }

                            // Fail closed: require fresh target-session environment block (NEVER inherit caller's Console env)
                            if (!NativeMethods.CreateEnvironmentBlock(out envBlock, hPrimaryToken, false) || envBlock == IntPtr.Zero)
                            {
                                lastErr = "CreateEnvironmentBlock(pid=" + proc.Id + ") Win32=" + Marshal.GetLastWin32Error();
                                continue;
                            }
                            uint flags = NativeMethods.CREATE_NO_WINDOW
                                | NativeMethods.CREATE_UNICODE_ENVIRONMENT
                                | NativeMethods.CREATE_SUSPENDED;

                            var si = new NativeMethods.STARTUPINFOW();
                            si.cb = Marshal.SizeOf(typeof(NativeMethods.STARTUPINFOW));
                            si.lpDesktop = @"winsta0\default";
                            si.dwFlags = NativeMethods.STARTF_USESHOWWINDOW;
                            si.wShowWindow = NativeMethods.SW_HIDE;

                            bool ok = NativeMethods.CreateProcessAsUserW(
                                hPrimaryToken,
                                exePath,
                                new StringBuilder(cmdLine),
                                IntPtr.Zero,
                                IntPtr.Zero,
                                false,
                                flags,
                                envBlock,
                                string.IsNullOrWhiteSpace(workDir) ? null : workDir,
                                ref si,
                                out pi);

                            if (ok)
                            {
                                uint spawnedSid = 0;
                                bool sidChecked = NativeMethods.ProcessIdToSessionId(pi.dwProcessId, out spawnedSid);
                                if (!sidChecked || (int)spawnedSid != sessionId)
                                {
                                    bool terminated = pi.hProcess != IntPtr.Zero && NativeMethods.TerminateProcess(pi.hProcess, 1);
                                    int termErr = terminated ? 0 : Marshal.GetLastWin32Error();
                                    return new Dictionary<string, object> {
                                        { "ok", false },
                                        { "sessionId", sessionId },
                                        { "safeToRetry", terminated },
                                        { "error", "spawned_in_wrong_session(expected=" + sessionId + ",actual=" + (sidChecked ? ((int)spawnedSid).ToString() : "unknown") + ",terminated=" + terminated + ",termWin32=" + termErr + ")" }
                                    };
                                }

                                uint prevSuspend = NativeMethods.ResumeThread(pi.hThread);
                                // CREATE_SUSPENDED starts at suspend count 1; any return != 1 means either error (0xFFFFFFFF)
                                // or the thread remains suspended (>1). Fail closed and terminate immediately.
                                if (prevSuspend != 1)
                                {
                                    int resErr = prevSuspend == 0xFFFFFFFF ? Marshal.GetLastWin32Error() : 0;
                                    bool terminated = pi.hProcess != IntPtr.Zero && NativeMethods.TerminateProcess(pi.hProcess, 1);
                                    return new Dictionary<string, object> {
                                        { "ok", false },
                                        { "sessionId", sessionId },
                                        { "safeToRetry", terminated },
                                        { "error", "ResumeThread_unexpected_count(prev=" + prevSuspend + ",Win32=" + resErr + ",terminated=" + terminated + ")" }
                                    };
                                }

                                string srcName = "";
                                try { srcName = proc.ProcessName; } catch { }
                                return new Dictionary<string, object> {
                                    { "ok", true },
                                    { "sessionId", (int)spawnedSid },
                                    { "method", "create_process_as_user" },
                                    { "safeToRetry", false },
                                    { "pid", (int)pi.dwProcessId },
                                    { "tokenSource", srcName + "#" + proc.Id }
                                };
                            }
                            lastErr = "CreateProcessAsUserW(pid=" + proc.Id + ") Win32=" + Marshal.GetLastWin32Error();
                        }
                        catch (Exception ex)
                        {
                            lastErr = ex.Message;
                        }
                        finally
                        {
                            if (pi.hThread != IntPtr.Zero) NativeMethods.CloseHandle(pi.hThread);
                            if (pi.hProcess != IntPtr.Zero) NativeMethods.CloseHandle(pi.hProcess);
                            if (envBlock != IntPtr.Zero) NativeMethods.DestroyEnvironmentBlock(envBlock);
                            if (hPrimaryToken != IntPtr.Zero) NativeMethods.CloseHandle(hPrimaryToken);
                            if (hLinkedToken != IntPtr.Zero) NativeMethods.CloseHandle(hLinkedToken);
                            if (hProcToken != IntPtr.Zero) NativeMethods.CloseHandle(hProcToken);
                            if (hProc != IntPtr.Zero) NativeMethods.CloseHandle(hProc);
                        }
                    }
                }
                finally
                {
                    foreach (var p in candidates)
                    {
                        try { p.Dispose(); } catch { }
                    }
                }

                return new Dictionary<string, object> {
                    { "ok", false },
                    { "sessionId", sessionId },
                    { "safeToRetry", true },
                    { "error", lastErr }
                };
            }
        }

        public static Dictionary<string, object> LaunchInSession(int sessionId, string exePath, string arguments, string workDir)
        {
            if (sessionId <= 0)
            {
                return new Dictionary<string, object> { { "ok", false }, { "safeToRetry", true }, { "error", "invalid_session_id" } };
            }
            if (string.IsNullOrWhiteSpace(exePath) || !File.Exists(exePath))
            {
                return new Dictionary<string, object> { { "ok", false }, { "sessionId", sessionId }, { "safeToRetry", true }, { "error", "exe_not_found: " + (exePath ?? "") } };
            }

            string currentUser;
            SecurityIdentifier mySid;
            string validationErr;
            if (!ValidateTargetSession(sessionId, out currentUser, out mySid, out validationErr))
            {
                return new Dictionary<string, object> {
                    { "ok", false },
                    { "sessionId", sessionId },
                    { "safeToRetry", true },
                    { "error", validationErr }
                };
            }

            var tsRes = TryLaunchViaTaskScheduler(sessionId, currentUser, exePath, arguments, workDir);
            if (tsRes.ContainsKey("ok") && Convert.ToBoolean(tsRes["ok"]))
            {
                return tsRes;
            }
            string tsErr = tsRes.ContainsKey("error") ? Convert.ToString(tsRes["error"]) : "unknown";
            bool tsSafeToRetry = tsRes.ContainsKey("safeToRetry") && Convert.ToBoolean(tsRes["safeToRetry"]);

            // Never fire Channel 2 fallback unless Channel 1 returned affirmative safeToRetry=true
            // (i.e. RunEx never fired, or Stop(0) confirmed TASK_STATE_READY with SCHED_S_TASK_HAS_NOT_RUN).
            if (!tsSafeToRetry)
            {
                return tsRes;
            }

            var tokRes = TryLaunchViaSessionToken(sessionId, mySid, exePath, arguments, workDir);
            if (tokRes.ContainsKey("ok") && Convert.ToBoolean(tokRes["ok"]))
            {
                tokRes["taskSchedulerError"] = tsErr;
                return tokRes;
            }
            string tokErr = tokRes.ContainsKey("error") ? Convert.ToString(tokRes["error"]) : "unknown";
            bool tokSafeToRetry = tokRes.ContainsKey("safeToRetry") && Convert.ToBoolean(tokRes["safeToRetry"]);

            return new Dictionary<string, object> {
                { "ok", false },
                { "sessionId", sessionId },
                { "safeToRetry", tokSafeToRetry },
                { "taskSchedulerError", tsErr },
                { "tokenError", tokErr },
                { "error", "TaskScheduler: " + tsErr + " | CreateProcessAsUserW: " + tokErr }
            };
        }
    }
}
