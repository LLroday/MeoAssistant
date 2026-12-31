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
    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        private static readonly object OutLock = new object();

        private static void WriteJson(object payload)
        {
            string line = Json.Serialize(payload);
            lock (OutLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        private static int ParseIntArg(string[] args, string prefix, int fallback)
        {
            foreach (string a in args)
            {
                if (a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    int v;
                    if (int.TryParse(a.Substring(prefix.Length), out v)) return v;
                }
            }
            return fallback;
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string GetStringArg(string[] args, string prefix, string fallback)
        {
            foreach (string a in args)
            {
                if (a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    return a.Substring(prefix.Length);
                }
            }
            return fallback;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Console.InputEncoding = Encoding.UTF8;

            string outFile = GetStringArg(args, "--out=", "");

            Action<object> emitAndExit = (obj) =>
            {
                string json = Json.Serialize(obj);
                if (!string.IsNullOrEmpty(outFile))
                {
                    try { File.WriteAllText(outFile, json, new UTF8Encoding(false)); } catch { }
                }
                WriteJson(obj);
            };

            if (HasFlag(args, "--repair-user"))
            {
                string appExe = GetStringArg(args, "--app-exe=", "");
                string cdrArg = GetStringArg(args, "--suppress-cdr=", "1");
                bool suppressCdr = cdrArg != "0" && !string.Equals(cdrArg, "false", StringComparison.OrdinalIgnoreCase);
                emitAndExit(EnvDiagnostics.RepairCurrentUserEnvironment(appExe, suppressCdr));
                return 0;
            }

            if (HasFlag(args, "--clean-compat-hkcu"))
            {
                string appExe = GetStringArg(args, "--app-exe=", "");
                emitAndExit(EnvDiagnostics.CleanHkcuCompatRunAsAdmin(appExe));
                return 0;
            }

            if (HasFlag(args, "--check-env"))
            {
                string appExe = GetStringArg(args, "--app-exe=", "");
                // Read-only by default: ordinary diagnostic checks must never mutate real startup state
                // unless explicitly requested via --recover-guard.
                if (HasFlag(args, "--recover-guard") && !HasFlag(args, "--no-recover-guard"))
                {
                    TransientStartupGuard.RecoverIfStale();
                }
                emitAndExit(EnvDiagnostics.CheckEnvironment(appExe));
                return 0;
            }

            if (HasFlag(args, "--session-info"))
            {
                emitAndExit(EnvDiagnostics.GetSessionInfo());
                return 0;
            }

            if (HasFlag(args, "--disarm-startup-guard"))
            {
                bool recovered = TransientStartupGuard.RecoverIfStale();
                emitAndExit(new Dictionary<string, object> { { "ok", true }, { "recovered", recovered } });
                return 0;
            }

            if (HasFlag(args, "--list-startup-items"))
            {
                emitAndExit(StartupInventory.ListAll());
                return 0;
            }

            if (HasFlag(args, "--elevated-guard"))
            {
                int durationMs = Math.Max(5000, Math.Min(35000, ParseIntArg(args, "--duration-ms=", 22000)));
                string exclRaw = GetStringArg(args, "--exclude=", "");
                var excl = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (!string.IsNullOrWhiteSpace(exclRaw))
                {
                    foreach (string s in exclRaw.Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        if (!string.IsNullOrWhiteSpace(s)) excl.Add(s.Trim());
                    }
                }
                string readyFile = GetStringArg(args, "--ready-file=", "");
                var info = TransientStartupGuard.Arm(true, excl);
                if (!string.IsNullOrEmpty(readyFile))
                {
                    try { File.WriteAllText(readyFile, Json.Serialize(info), new UTF8Encoding(false)); } catch { }
                }
                try
                {
                    Thread.Sleep(durationMs);
                }
                finally
                {
                    TransientStartupGuard.Disarm();
                }
                emitAndExit(new Dictionary<string, object> { { "ok", true }, { "guard", info }, { "disarmed", true } });
                return 0;
            }

            if (HasFlag(args, "--repair"))
            {
                string blankArg = GetStringArg(args, "--allow-blank-password=", "");
                bool setBlank = !string.IsNullOrEmpty(blankArg);
                bool allowBlank = blankArg == "1" || string.Equals(blankArg, "true", StringComparison.OrdinalIgnoreCase);
                int fps = ParseIntArg(args, "--fps=", 0);
                string appExe = GetStringArg(args, "--app-exe=", "");
                string scope = GetStringArg(args, "--scope=", "");
                if (string.IsNullOrEmpty(scope)) scope = GetStringArg(args, "--compat-scope=", "both");
                bool includeHkcu = !string.Equals(scope, "hklm", StringComparison.OrdinalIgnoreCase);
                emitAndExit(EnvDiagnostics.RepairEnvironment(setBlank, allowBlank, fps, appExe, includeHkcu));
                return 0;
            }

            string setBlankOnly = GetStringArg(args, "--set-blank-password=", "");
            if (!string.IsNullOrEmpty(setBlankOnly))
            {
                bool allow = setBlankOnly == "1" || string.Equals(setBlankOnly, "true", StringComparison.OrdinalIgnoreCase);
                emitAndExit(EnvDiagnostics.SetBlankPasswordPolicy(allow));
                return 0;
            }

            int setFpsOnly = ParseIntArg(args, "--set-fps=", 0);
            if (setFpsOnly > 0)
            {
                emitAndExit(EnvDiagnostics.SetFpsPolicy(setFpsOnly));
                return 0;
            }

            string setCdrArg = GetStringArg(args, "--set-cross-device-resume=", "");
            if (!string.IsNullOrEmpty(setCdrArg))
            {
                bool en = setCdrArg == "1" || string.Equals(setCdrArg, "true", StringComparison.OrdinalIgnoreCase);
                emitAndExit(EnvDiagnostics.SetCrossDeviceResume(en));
                return 0;
            }

            if (HasFlag(args, "--clean-session-popups"))
            {
                string closeApps = GetStringArg(args, "--close-apps=", "");
                bool forceSession = HasFlag(args, "--force-session");
                emitAndExit(EnvDiagnostics.CleanSessionPopups(closeApps, forceSession));
                return 0;
            }

            if (HasFlag(args, "--close-other-sessions"))
            {
                int keepSid = ParseIntArg(args, "--keep-sid=", -1);
                emitAndExit(EnvDiagnostics.CloseOtherChildSessions(keepSid));
                return 0;
            }

            int logoffSid = ParseIntArg(args, "--logoff-session=", -1);
            if (logoffSid > 0)
            {
                emitAndExit(EnvDiagnostics.LogoffSessionById(logoffSid));
                return 0;
            }

            if (HasFlag(args, "--shell"))
            {
                bool forceShell = HasFlag(args, "--force-shell");
                if (!forceShell)
                {
                    var sessInfo = EnvDiagnostics.GetSessionInfo();
                    if (sessInfo.ContainsKey("isConsole") && Convert.ToBoolean(sessInfo["isConsole"]))
                    {
                        return 0;
                    }
                }
                string rootDirArg = GetStringArg(args, "--root=", "");
                string cfgArg = GetStringArg(args, "--config=", "");
                string nodeArg = GetStringArg(args, "--node=", "");
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new ChildSessionShellForm(rootDirArg, cfgArg, nodeArg));
                return 0;
            }

            if (HasFlag(args, "--launch-in-session"))
            {
                int sid = ParseIntArg(args, "--sid=", -1);
                string exeArg = GetStringArg(args, "--exe=", "");
                string argsArg = GetStringArg(args, "--args=", "");
                string cwdArg = GetStringArg(args, "--cwd=", "");
                emitAndExit(SessionTaskLauncher.LaunchInSession(sid, exeArg, argsArg, cwdArg));
                return 0;
            }

            if (HasFlag(args, "--host"))
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var form = new ChildSessionHostForm((ev) => WriteJson(ev));

                var readerThread = new Thread(() =>
                {
                    try
                    {
                        string line;
                        while ((line = Console.In.ReadLine()) != null)
                        {
                            if (string.IsNullOrWhiteSpace(line)) continue;
                            Dictionary<string, object> req;
                            try
                            {
                                req = Json.Deserialize<Dictionary<string, object>>(line);
                            }
                            catch
                            {
                                continue;
                            }
                            if (req == null) continue;
                            int id = req.ContainsKey("id") ? Convert.ToInt32(req["id"]) : 0;
                            string method = req.ContainsKey("method") && req["method"] != null ? req["method"].ToString() : "";
                            var p = req.ContainsKey("params") && req["params"] is Dictionary<string, object>
                                ? (Dictionary<string, object>)req["params"]
                                : new Dictionary<string, object>();

                            try
                            {
                                object result = null;
                                if (method == "check_env")
                                {
                                    string appExe = p.ContainsKey("appExe") && p["appExe"] != null ? p["appExe"].ToString() : "";
                                    result = EnvDiagnostics.CheckEnvironment(appExe);
                                }
                                else if (method == "list_startup_items")
                                {
                                    result = StartupInventory.ListAll();
                                }
                                else if (method == "close_other_sessions")
                                {
                                    int keep = p.ContainsKey("keepSessionId") ? Convert.ToInt32(p["keepSessionId"]) : -1;
                                    result = EnvDiagnostics.CloseOtherChildSessions(keep);
                                }
                                else if (method == "launch_in_session")
                                {
                                    int sid = p.ContainsKey("sessionId") ? Convert.ToInt32(p["sessionId"]) : -1;
                                    string exeArg = p.ContainsKey("exe") && p["exe"] != null ? p["exe"].ToString() : "";
                                    string argsArg = p.ContainsKey("args") && p["args"] != null ? p["args"].ToString() : "";
                                    string cwdArg = p.ContainsKey("cwd") && p["cwd"] != null ? p["cwd"].ToString() : "";
                                    result = SessionTaskLauncher.LaunchInSession(sid, exeArg, argsArg, cwdArg);
                                }
                                else
                                {
                                    Exception uiErr = null;
                                    form.Invoke((Action)(() =>
                                    {
                                        try
                                        {
                                            if (method == "connect")
                                            {
                                                int w = p.ContainsKey("width") ? Convert.ToInt32(p["width"]) : 1920;
                                                int h = p.ContainsKey("height") ? Convert.ToInt32(p["height"]) : 1080;
                                                bool show = p.ContainsKey("showPreview") && Convert.ToBoolean(p["showPreview"]);
                                                bool cleanShell = !p.ContainsKey("cleanShell") || Convert.ToBoolean(p["cleanShell"]);
                                                bool guardLogonTasks = !p.ContainsKey("guardLogonTasks") || Convert.ToBoolean(p["guardLogonTasks"]);
                                                var excludedTasks = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                                                if (p.ContainsKey("excludedTaskPaths") && p["excludedTaskPaths"] is System.Collections.IEnumerable)
                                                {
                                                    foreach (object o in (System.Collections.IEnumerable)p["excludedTaskPaths"])
                                                    {
                                                        string s = Convert.ToString(o) ?? "";
                                                        if (!string.IsNullOrWhiteSpace(s)) excludedTasks.Add(s.Trim());
                                                    }
                                                }
                                                string startProg = p.ContainsKey("startProgram") && p["startProgram"] != null ? p["startProgram"].ToString() : "";
                                                string workDir = p.ContainsKey("workDir") && p["workDir"] != null ? p["workDir"].ToString() : "";
                                                result = form.ConnectSession(w, h, show, cleanShell, startProg, workDir, guardLogonTasks, excludedTasks);
                                            }
                                            else if (method == "disconnect")
                                            {
                                                bool logoff = p.ContainsKey("logoff") && Convert.ToBoolean(p["logoff"]);
                                                int expectedSid = p.ContainsKey("expectedSessionId") ? Convert.ToInt32(p["expectedSessionId"]) : 0;
                                                result = form.DisconnectSession(logoff, expectedSid);
                                            }
                                            else if (method == "set_preview")
                                            {
                                                bool show = p.ContainsKey("show") && Convert.ToBoolean(p["show"]);
                                                result = form.SetPreview(show);
                                            }
                                            else if (method == "status")
                                            {
                                                result = form.GetStatus();
                                            }
                                            else if (method == "quit")
                                            {
                                                result = new Dictionary<string, object> { { "ok", true } };
                                                form.ShutdownHost();
                                            }
                                            else
                                            {
                                                throw new InvalidOperationException("Unknown method: " + method);
                                            }
                                        }
                                        catch (Exception ex)
                                        {
                                            uiErr = ex;
                                        }
                                    }));
                                    if (uiErr != null) throw uiErr;
                                }
                                WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } });
                                if (method == "quit") break;
                            }
                            catch (Exception ex)
                            {
                                WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } });
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        try
                        {
                            if (!form.IsDisposed && form.IsHandleCreated)
                            {
                                form.BeginInvoke((Action)(() => form.ShutdownHost()));
                            }
                        }
                        catch { }
                    }
                });
                readerThread.IsBackground = true;
                readerThread.Start();

                Application.Run(form);
                return 0;
            }

            WriteJson(new Dictionary<string, object> {
                { "ok", false },
                { "error", "Usage: meo-childsession-host.exe [--check-env | --repair | --set-blank-password=0|1 | --set-fps=30|60 | --close-other-sessions | --host]" }
            });
            return 1;
        }
    }
}
