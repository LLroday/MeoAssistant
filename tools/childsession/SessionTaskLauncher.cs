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
    internal static class SessionTaskLauncher
    {
        // Documented Microsoft Task Scheduler 2.0 COM API:
        // IRegisteredTask::RunEx(params, TASK_RUN_USE_SESSION_ID (0x4), sessionID, user)
        public static Dictionary<string, object> LaunchInSession(int sessionId, string exePath, string arguments, string workDir)
        {
            if (sessionId <= 0)
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "invalid_session_id" } };
            }
            string taskName = "MeoChildAgent_" + Process.GetCurrentProcess().Id + "_" + sessionId;
            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType == null)
                {
                    return new Dictionary<string, object> { { "ok", false }, { "error", "Schedule.Service COM unavailable" } };
                }
                dynamic svc = Activator.CreateInstance(schedType);
                svc.Connect();
                dynamic root = svc.GetFolder("\\");
                dynamic td = svc.NewTask(0);
                td.RegistrationInfo.Description = "MeoAssistant one-shot child-session agent launcher";
                td.Principal.LogonType = 3; // TASK_LOGON_INTERACTIVE_TOKEN
                td.Principal.RunLevel = EnvDiagnostics.IsAdministrator() ? 1 : 0; // LUA or HIGHEST matching host
                td.Settings.Enabled = true;
                td.Settings.Hidden = true;
                td.Settings.AllowDemandStart = true;
                td.Settings.DisallowStartIfOnBatteries = false;
                td.Settings.StopIfGoingOnBatteries = false;
                td.Settings.ExecutionTimeLimit = "PT0S";

                dynamic action = td.Actions.Create(0); // TASK_ACTION_EXEC
                action.Path = exePath;
                if (!string.IsNullOrEmpty(arguments)) action.Arguments = arguments;
                if (!string.IsNullOrEmpty(workDir)) action.WorkingDirectory = workDir;

                // TASK_CREATE_OR_UPDATE = 6, TASK_LOGON_INTERACTIVE_TOKEN = 3
                dynamic regTask = root.RegisterTaskDefinition(taskName, td, 6, null, null, 3, null);
                // TASK_RUN_USE_SESSION_ID = 4
                regTask.RunEx(null, 4, sessionId, null);

                // Clean up one-shot task definition immediately after triggering
                try { root.DeleteTask(taskName, 0); } catch { }

                return new Dictionary<string, object> {
                    { "ok", true },
                    { "sessionId", sessionId },
                    { "method", "task_scheduler_runex" }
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
    }
}
