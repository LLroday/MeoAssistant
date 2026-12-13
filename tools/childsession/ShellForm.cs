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
    internal sealed class ChildSessionShellForm : Form
    {
        private readonly string _rootDir;
        private readonly string _configPath;
        private readonly string _nodeExe;
        private readonly int _sessionId;
        private Process _agentProc;
        private readonly System.Windows.Forms.Timer _watchTimer;
        private readonly Label _statusLbl;
        private bool _shuttingDown;

        public ChildSessionShellForm(string rootDir, string configPath, string nodeExe)
        {
            _rootDir = !string.IsNullOrWhiteSpace(rootDir)
                ? rootDir
                : Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
            _configPath = !string.IsNullOrWhiteSpace(configPath)
                ? configPath
                : Path.Combine(_rootDir, "data", "child-session.json");
            _nodeExe = ResolveNodeRuntime(nodeExe);
            _sessionId = (int)EnvDiagnostics.GetCurrentSessionId();

            Text = "MeoAssistant 子会话纯净桌面";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            BackColor = Color.FromArgb(15, 23, 42);
            StartPosition = FormStartPosition.Manual;
            Rectangle bounds = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.Bounds : new Rectangle(0, 0, 1920, 1080);
            Bounds = bounds;

            var topBar = new Panel {
                Dock = DockStyle.Top,
                Height = 36,
                BackColor = Color.FromArgb(24, 33, 52),
                Padding = new Padding(12, 4, 12, 4)
            };

            _statusLbl = new Label {
                AutoSize = true,
                ForeColor = Color.FromArgb(203, 213, 225),
                Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular),
                Text = "MeoAssistant 纯净隔离桌面 · Session #" + _sessionId + " · 正在启动代理…",
                Location = new Point(12, 9)
            };
            topBar.Controls.Add(_statusLbl);

            var btnPanel = new FlowLayoutPanel {
                Dock = DockStyle.Right,
                AutoSize = true,
                FlowDirection = FlowDirection.LeftToRight,
                WrapContents = false,
                BackColor = Color.Transparent,
                Padding = new Padding(0, 2, 0, 0)
            };

            Func<string, Action, Button> makeBtn = (txt, act) =>
            {
                var b = new Button {
                    Text = txt,
                    AutoSize = true,
                    Height = 24,
                    FlatStyle = FlatStyle.Flat,
                    BackColor = Color.FromArgb(37, 49, 74),
                    ForeColor = Color.FromArgb(226, 232, 240),
                    Font = new Font("Microsoft YaHei UI", 8.5f),
                    Margin = new Padding(4, 0, 0, 0),
                    Cursor = Cursors.Hand
                };
                b.FlatAppearance.BorderColor = Color.FromArgb(60, 78, 112);
                b.Click += (s, e) => { try { act(); } catch { } };
                return b;
            };

            btnPanel.Controls.Add(makeBtn("启动程序…", LaunchProgramPicker));
            btnPanel.Controls.Add(makeBtn("任务管理器", () => Process.Start("taskmgr.exe")));
            btnPanel.Controls.Add(makeBtn("命令行", () => Process.Start("cmd.exe")));
            btnPanel.Controls.Add(makeBtn("加载系统桌面", () => Process.Start("explorer.exe")));
            topBar.Controls.Add(btnPanel);
            Controls.Add(topBar);

            var centerHint = new Label {
                AutoSize = false,
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = Color.FromArgb(100, 116, 139),
                Font = new Font("Microsoft YaHei UI", 11f),
                Text = "MeoAssistant Windows 子会话纯净模式\r\n已跳过 explorer.exe 与全部系统自启项，零主桌面弹窗干扰 · 完整 GPU / DirectX / 键鼠隔离"
            };
            Controls.Add(centerHint);
            centerHint.SendToBack();

            _watchTimer = new System.Windows.Forms.Timer { Interval = 2500 };
            _watchTimer.Tick += (s, e) =>
            {
                KeepAtBottom();
                EnsureAgentRunning();
            };

            Shown += (s, e) =>
            {
                KeepAtBottom();
                EnsureAgentRunning();
                _watchTimer.Start();
            };

            FormClosing += (s, e) =>
            {
                _shuttingDown = true;
                _watchTimer.Stop();
                try
                {
                    if (_agentProc != null && !_agentProc.HasExited)
                    {
                        _agentProc.Kill();
                    }
                }
                catch { }
            };
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= NativeMethods.WS_EX_NOACTIVATE | NativeMethods.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        protected override void WndProc(ref Message m)
        {
            const int WM_WINDOWPOSCHANGING = 0x0046;
            if (m.Msg == WM_WINDOWPOSCHANGING)
            {
                KeepAtBottom();
            }
            base.WndProc(ref m);
        }

        private void KeepAtBottom()
        {
            try
            {
                if (IsHandleCreated)
                {
                    // HWND_BOTTOM = 1, SWP_NOSIZE|SWP_NOMOVE|SWP_NOACTIVATE = 0x0013
                    NativeMethods.SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
                }
            }
            catch { }
        }

        private void LaunchProgramPicker()
        {
            using (var dlg = new OpenFileDialog())
            {
                dlg.Title = "在子会话中启动程序";
                dlg.Filter = "可执行程序 (*.exe;*.bat;*.cmd;*.lnk)|*.exe;*.bat;*.cmd;*.lnk|所有文件 (*.*)|*.*";
                if (dlg.ShowDialog() == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.FileName))
                {
                    Process.Start(new ProcessStartInfo {
                        FileName = dlg.FileName,
                        WorkingDirectory = Path.GetDirectoryName(dlg.FileName) ?? "",
                        UseShellExecute = true
                    });
                }
            }
        }

        private static string ResolveNodeRuntime(string preferred)
        {
            if (!string.IsNullOrWhiteSpace(preferred) && File.Exists(preferred)) return preferred;
            string envNode = Environment.GetEnvironmentVariable("MEO_NODE_EXE") ?? "";
            if (!string.IsNullOrWhiteSpace(envNode) && File.Exists(envNode)) return envNode;
            try
            {
                var p = Process.Start(new ProcessStartInfo {
                    FileName = "where.exe",
                    Arguments = "node",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                });
                if (p != null)
                {
                    string outStr = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(2000);
                    foreach (string line in outStr.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        string trimmed = line.Trim();
                        if (File.Exists(trimmed)) return trimmed;
                    }
                }
            }
            catch { }
            string[] common = new[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"),
                @"D:\nodejs\node.exe",
                @"C:\nodejs\node.exe"
            };
            foreach (string c in common)
            {
                if (File.Exists(c)) return c;
            }
            return "node.exe";
        }

        private void EnsureAgentRunning()
        {
            if (_shuttingDown) return;
            try
            {
                if (_agentProc != null && !_agentProc.HasExited)
                {
                    _statusLbl.Text = "MeoAssistant 纯净隔离桌面 · Session #" + _sessionId + " · 子会话代理在线 (PID " + _agentProc.Id + ")";
                    return;
                }
            }
            catch { _agentProc = null; }

            string agentScript = Path.Combine(_rootDir, "scripts", "child-session-agent.js");
            if (!File.Exists(agentScript))
            {
                _statusLbl.Text = "MeoAssistant 纯净隔离桌面 · Session #" + _sessionId + " · 未找到代理脚本";
                return;
            }
            try
            {
                var psi = new ProcessStartInfo {
                    FileName = _nodeExe,
                    Arguments = "\"" + agentScript + "\" --config \"" + _configPath + "\"",
                    WorkingDirectory = _rootDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                _agentProc = Process.Start(psi);
                if (_agentProc != null)
                {
                    _statusLbl.Text = "MeoAssistant 纯净隔离桌面 · Session #" + _sessionId + " · 子会话代理已启动 (PID " + _agentProc.Id + ")";
                }
            }
            catch (Exception ex)
            {
                _statusLbl.Text = "MeoAssistant 纯净隔离桌面 · 代理启动失败: " + ex.Message;
            }
        }
    }
}
