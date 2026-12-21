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
    internal sealed class ChildSessionHostForm : Form
    {
        private static readonly string[] RdpClsids = new[]
        {
            "A3BC03A0-041D-42E3-AD22-882B7865C9C5", // MsRdpClient9NotSafeForScripting
            "8B918B82-7985-4C24-89DF-C33AD2BBFBCD", // MsRdpClient10NotSafeForScripting
            "A0C63C30-F08D-4AB4-907C-34905D770C7D", // MsRdpClient11NotSafeForScripting
            "1DF7C823-B2D4-4B54-975A-F2AC5D7CF8B8", // MsRdpClient12NotSafeForScripting
            "3F859AA3-C2D4-4FAA-B0E4-FD0C9C4E5E3A", // MsRdpClient13NotSafeForScripting
            "54D38BF7-B1EF-4479-9674-1BD6EA465258"  // MsRdpClient8NotSafeForScripting
        };

        private DynamicRdpAxHost _rdpHost;
        private RdpEventSink _sink;
        private bool _connected;
        private bool _connecting;
        private bool _previewVisible;
        private bool _allowRealClose;
        private bool _cleanShell = true;
        private bool _startProgramSet = false;
        private System.Windows.Forms.Timer _startupDisarmTimer;
        private System.Windows.Forms.Timer _mainPopupShieldTimer;
        private HashSet<long> _baselineMainWindows;
        private HashSet<int> _baselineHiddenPids;
        private IntPtr _baselineForegroundHwnd = IntPtr.Zero;
        private int _mainShieldTicks;
        private int _childSessionId = -1;
        private int _width = 1920;
        private int _height = 1080;
        private string _activeClsid = "";
        private readonly Action<Dictionary<string, object>> _emit;
        private Icon _brandIcon;
        private Panel _topBar;
        private Panel _rdpContainer;
        private Label _lblBrandTitle;
        private Label _lblMeta;
        private Button _btnPin;
        private Button _btnHide;
        private Button _btnViewOnly;
        private Button _btnSound;
        private bool _pinned;
        // 预览默认「仅观看」：禁止鼠标/键盘穿透进子会话，避免鼠标掠过时误触游戏
        private bool _viewOnly = true;
        // 预览打开时是否放声音；预览隐藏时一律静音
        private bool _soundOn = true;
        private System.Windows.Forms.Timer _audioMuteTimer;

        private static Icon CreateBrandIcon()
        {
            try
            {
                // 1. Prefer embedded Win32 icon compiled into meo-childsession-host.exe
                Icon exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (exeIcon != null)
                {
                    return exeIcon;
                }
            }
            catch { }

            try
            {
                // 2. Fallback to sibling assets/meo-assistant.ico
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string[] candidates = new[]
                {
                    Path.GetFullPath(Path.Combine(baseDir, "..", "assets", "meo-assistant.ico")),
                    Path.Combine(baseDir, "meo-assistant.ico")
                };
                foreach (string p in candidates)
                {
                    if (File.Exists(p)) return new Icon(p);
                }
            }
            catch { }

            try
            {
                using (var bmp = new Bitmap(64, 64))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    g.Clear(Color.Transparent);

                    using (var path = new GraphicsPath())
                    {
                        int r = 16;
                        int d = r * 2;
                        path.AddArc(2, 2, d, d, 180, 90);
                        path.AddArc(62 - d, 2, d, d, 270, 90);
                        path.AddArc(62 - d, 62 - d, d, d, 0, 90);
                        path.AddArc(2, 62 - d, d, d, 90, 90);
                        path.CloseFigure();

                        using (var brush = new LinearGradientBrush(
                            new Rectangle(0, 0, 64, 64),
                            Color.FromArgb(109, 74, 255),
                            Color.FromArgb(8, 145, 178),
                            45f))
                        {
                            g.FillPath(brush, path);
                        }
                    }

                    using (var font = new Font("Segoe UI", 32f, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    {
                        g.DrawString("M", font, Brushes.White, new RectangleF(0, 2, 64, 62), sf);
                    }

                    IntPtr hIcon = bmp.GetHicon();
                    try
                    {
                        using (Icon tmp = Icon.FromHandle(hIcon))
                        {
                            return (Icon)tmp.Clone();
                        }
                    }
                    finally
                    {
                        NativeMethods.DestroyIcon(hIcon);
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private void ApplyDwmTitlebarTheme()
        {
            try
            {
                if (!IsHandleCreated) return;
                int dark = 1;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));
                // COLORREF is 0x00BBGGRR -> #0F172A (R=15, G=23, B=42)
                int captionColor = (42 << 16) | (23 << 8) | 15;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_CAPTION_COLOR, ref captionColor, sizeof(int));
                // #F8FAFC (R=248, G=250, B=252)
                int textColor = (252 << 16) | (250 << 8) | 248;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_TEXT_COLOR, ref textColor, sizeof(int));
                // Accent subtle border #3B2F80 (R=59, G=47, B=128)
                int borderColor = (128 << 16) | (47 << 8) | 59;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_BORDER_COLOR, ref borderColor, sizeof(int));
            }
            catch { }
        }

        private void UpdatePreviewChrome()
        {
            string sidPart = _childSessionId > 0 ? (" · Session #" + _childSessionId) : "";
            string statePart = _connected ? "运行中" : (_connecting ? "连接中" : "未连接");
            Text = "妙妙助手 · 子会话实时预览（" + _width + "×" + _height + sidPart + "）";
            if (_lblMeta != null)
            {
                _lblMeta.Text = _width + " × " + _height + sidPart + " · " + statePart;
            }
            if (_btnPin != null)
            {
                _btnPin.Text = _pinned ? "★ 已置顶" : "☆ 置顶";
                _btnPin.BackColor = _pinned ? Color.FromArgb(109, 74, 255) : Color.FromArgb(30, 41, 59);
                _btnPin.ForeColor = Color.White;
            }
            if (_btnViewOnly != null)
            {
                _btnViewOnly.Text = _viewOnly ? "👁 仅观看" : "🖱 可操作";
                _btnViewOnly.BackColor = _viewOnly ? Color.FromArgb(30, 41, 59) : Color.FromArgb(180, 83, 9);
            }
            if (_btnSound != null)
            {
                _btnSound.Text = _soundOn ? "🔊 声音" : "🔇 静音";
                _btnSound.BackColor = _soundOn ? Color.FromArgb(30, 41, 59) : Color.FromArgb(51, 65, 85);
            }
        }

        private void ApplyViewOnly()
        {
            try
            {
                // 禁用承载 RDP 控件的容器 = 禁用其子窗口输入，但画面照常刷新
                if (_rdpContainer != null) _rdpContainer.Enabled = _previewVisible && !_viewOnly;
            }
            catch { }
            ApplyCursorSyncGuard();
        }

        // 子会话里的自动化移动光标时，RDP 客户端会用 SetCursorPos 把主会话的真实光标拉过去
        // （实测预览可见时每次点击都会瞬移光标，即使预览不在前台、处于「仅观看」）。
        // 仅观看或预览隐藏时屏蔽本进程的 SetCursorPos；切到「可操作」时恢复。
        private bool _cursorGuardFailureReported;
        private void ApplyCursorSyncGuard()
        {
            bool block = _viewOnly || !_previewVisible;
            if (CursorSyncGuard.Apply(block))
            {
                _cursorGuardFailureReported = false;
                return;
            }
            if (_cursorGuardFailureReported) return;
            _cursorGuardFailureReported = true;
            try
            {
                _emit(new Dictionary<string, object> {
                    { "event", "cursor_sync_guard_failed" },
                    { "block", block },
                    { "error", CursorSyncGuard.LastError }
                });
            }
            catch { }
        }

        private void ApplyAudioMute()
        {
            bool mute = !_previewVisible || !_soundOn;
            try { ProcessAudioMute.Apply(mute); } catch { }
        }

        private void StartAudioMuteTimer()
        {
            if (_audioMuteTimer != null) return;
            // 音频会话是 RDP 有声音时才懒创建的，所以定期补一刀
            _audioMuteTimer = new System.Windows.Forms.Timer { Interval = 1500 };
            _audioMuteTimer.Tick += (s, e) => ApplyAudioMute();
            _audioMuteTimer.Start();
        }

        private Button MakeBarButton(string text)
        {
            var b = new Button
            {
                Text = text,
                AutoSize = true,
                Height = 24,
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(30, 41, 59),
                ForeColor = Color.FromArgb(226, 232, 240),
                Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular),
                Cursor = Cursors.Hand,
                Padding = new Padding(6, 0, 6, 0),
                Margin = new Padding(6, 0, 0, 0),
                TabStop = false
            };
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.BorderColor = Color.FromArgb(51, 65, 85);
            return b;
        }

        private void BuildPreviewChrome()
        {
            _rdpContainer = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Color.Black,
                Margin = Padding.Empty,
                Padding = Padding.Empty
            };

            _topBar = new Panel
            {
                Dock = DockStyle.Top,
                Height = 34,
                BackColor = Color.FromArgb(15, 23, 42),
                Padding = new Padding(12, 0, 10, 0),
                Visible = false
            };
            _topBar.Paint += (s, e) =>
            {
                using (var pen = new Pen(Color.FromArgb(30, 41, 59)))
                {
                    e.Graphics.DrawLine(pen, 0, _topBar.Height - 1, _topBar.Width, _topBar.Height - 1);
                }
            };

            var leftFlow = new FlowLayoutPanel
            {
                Dock = DockStyle.Left,
                AutoSize = true,
                WrapContents = false,
                BackColor = Color.Transparent,
                Padding = new Padding(0, 7, 0, 0),
                Margin = Padding.Empty
            };

            var statusDot = new Panel
            {
                Width = 8,
                Height = 8,
                BackColor = Color.FromArgb(34, 197, 94),
                Margin = new Padding(0, 6, 8, 0)
            };
            statusDot.Paint += (s, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (var b = new SolidBrush(Color.FromArgb(34, 197, 94)))
                {
                    e.Graphics.FillEllipse(b, 0, 0, 7, 7);
                }
            };

            _lblBrandTitle = new Label
            {
                AutoSize = true,
                Text = "妙妙助手 · 隔离桌面",
                ForeColor = Color.FromArgb(241, 245, 249),
                Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold),
                Margin = new Padding(0, 1, 10, 0)
            };

            _lblMeta = new Label
            {
                AutoSize = true,
                Text = _width + " × " + _height,
                ForeColor = Color.FromArgb(148, 163, 184),
                Font = new Font("Segoe UI", 8.5f, FontStyle.Regular),
                Margin = new Padding(0, 2, 0, 0)
            };

            PictureBox brandPic = null;
            if (_brandIcon != null)
            {
                try
                {
                    brandPic = new PictureBox
                    {
                        Width = 18,
                        Height = 18,
                        SizeMode = PictureBoxSizeMode.Zoom,
                        Image = _brandIcon.ToBitmap(),
                        BackColor = Color.Transparent,
                        Margin = new Padding(0, 1, 6, 0)
                    };
                }
                catch { brandPic = null; }
            }

            if (brandPic != null) leftFlow.Controls.Add(brandPic);
            leftFlow.Controls.Add(statusDot);
            leftFlow.Controls.Add(_lblBrandTitle);
            leftFlow.Controls.Add(_lblMeta);

            var rightFlow = new FlowLayoutPanel
            {
                Dock = DockStyle.Right,
                AutoSize = true,
                FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false,
                BackColor = Color.Transparent,
                Padding = new Padding(0, 4, 0, 0),
                Margin = Padding.Empty
            };

            _btnHide = new Button
            {
                Text = "隐藏到后台",
                AutoSize = true,
                Height = 24,
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(30, 41, 59),
                ForeColor = Color.FromArgb(226, 232, 240),
                Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular),
                Cursor = Cursors.Hand,
                Padding = new Padding(6, 0, 6, 0),
                Margin = new Padding(6, 0, 0, 0),
                TabStop = false
            };
            _btnHide.FlatAppearance.BorderSize = 1;
            _btnHide.FlatAppearance.BorderColor = Color.FromArgb(51, 65, 85);
            _btnHide.Click += (s, e) =>
            {
                SetPreview(false);
                _emit(new Dictionary<string, object> {
                    { "event", "preview_changed" },
                    { "previewVisible", false }
                });
            };

            _btnPin = new Button
            {
                Text = "☆ 置顶",
                AutoSize = true,
                Height = 24,
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(30, 41, 59),
                ForeColor = Color.FromArgb(226, 232, 240),
                Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular),
                Cursor = Cursors.Hand,
                Padding = new Padding(6, 0, 6, 0),
                Margin = new Padding(0),
                TabStop = false
            };
            _btnPin.FlatAppearance.BorderSize = 1;
            _btnPin.FlatAppearance.BorderColor = Color.FromArgb(51, 65, 85);
            _btnPin.Click += (s, e) =>
            {
                _pinned = !_pinned;
                TopMost = _pinned;
                UpdatePreviewChrome();
            };

            _btnViewOnly = MakeBarButton("👁 仅观看");
            _btnViewOnly.Click += (s, e) =>
            {
                _viewOnly = !_viewOnly;
                ApplyViewOnly();
                UpdatePreviewChrome();
            };

            _btnSound = MakeBarButton("🔊 声音");
            _btnSound.Click += (s, e) =>
            {
                _soundOn = !_soundOn;
                ApplyAudioMute();
                UpdatePreviewChrome();
            };

            rightFlow.Controls.Add(_btnHide);
            rightFlow.Controls.Add(_btnPin);
            rightFlow.Controls.Add(_btnSound);
            rightFlow.Controls.Add(_btnViewOnly);

            _topBar.Controls.Add(leftFlow);
            _topBar.Controls.Add(rightFlow);

            Controls.Add(_rdpContainer);
            Controls.Add(_topBar);
        }

        public ChildSessionHostForm(Action<Dictionary<string, object>> emit)
        {
            _emit = emit;
            Text = "妙妙助手 · 子会话实时预览";
            _brandIcon = CreateBrandIcon();
            if (_brandIcon != null) Icon = _brandIcon;
            StartPosition = FormStartPosition.Manual;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            Width = 960;
            Height = 540;
            Location = new Point(-20000, -20000);
            BackColor = Color.FromArgb(15, 23, 42);
            Opacity = 0.01;
            BuildPreviewChrome();

            FormClosing += (s, e) =>
            {
                if (!_allowRealClose && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    SetPreview(false);
                    _emit(new Dictionary<string, object> {
                        { "event", "preview_changed" },
                        { "previewVisible", false }
                    });
                }
            };
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                if (!_previewVisible)
                {
                    cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE;
                }
                return cp;
            }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            ApplyWindowStyle();
            _emit(new Dictionary<string, object> {
                { "event", "host_ready" },
                { "pid", Process.GetCurrentProcess().Id }
            });
        }

        private void ApplyWindowStyle()
        {
            ApplyViewOnly();
            ApplyAudioMute();
            StartAudioMuteTimer();
            try
            {
                if (_previewVisible)
                {
                    int ex = NativeMethods.GetWindowLong(Handle, NativeMethods.GWL_EXSTYLE);
                    ex &= ~(NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE | NativeMethods.WS_EX_TRANSPARENT);
                    NativeMethods.SetWindowLong(Handle, NativeMethods.GWL_EXSTYLE, ex);
                    FormBorderStyle = FormBorderStyle.Sizable;
                    ShowInTaskbar = true;
                    Opacity = 1.0;
                    if (_topBar != null) _topBar.Visible = true;
                    TopMost = _pinned;
                    ApplyDwmTitlebarTheme();
                    UpdatePreviewChrome();
                    Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1280, 720);
                    int chromeH = (_topBar != null ? _topBar.Height : 0) + 38;
                    int targetW = Math.Min(Math.Max(800, wa.Width - 160), 1280);
                    int targetH = (int)Math.Round(targetW * (double)_height / Math.Max(1, _width)) + chromeH;
                    if (targetH > wa.Height - 80)
                    {
                        targetH = Math.Max(480, wa.Height - 80);
                        targetW = (int)Math.Round((targetH - chromeH) * (double)_width / Math.Max(1, _height));
                    }
                    Size = new Size(targetW, targetH);
                    Location = new Point(wa.Left + (wa.Width - targetW) / 2, wa.Top + (wa.Height - targetH) / 2);
                    WindowState = FormWindowState.Normal;
                    BringToFront();
                    Activate();
                }
                else
                {
                    // Keep WindowState=Normal (never Minimized) so DWM keeps compositing child session frames!
                    TopMost = false;
                    if (_topBar != null) _topBar.Visible = false;
                    WindowState = FormWindowState.Normal;
                    FormBorderStyle = FormBorderStyle.None;
                    ShowInTaskbar = false;
                    Opacity = 0.01;
                    Size = new Size(320, 180);
                    Location = new Point(-20000, -20000);
                    int ex = NativeMethods.GetWindowLong(Handle, NativeMethods.GWL_EXSTYLE);
                    ex |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE | NativeMethods.WS_EX_TRANSPARENT;
                    NativeMethods.SetWindowLong(Handle, NativeMethods.GWL_EXSTYLE, ex);
                }
            }
            catch { }
        }

        private void EnsureRdpControl()
        {
            if (_rdpHost != null) return;
            Exception lastErr = null;
            foreach (string clsid in RdpClsids)
            {
                try
                {
                    var host = new DynamicRdpAxHost(clsid);
                    host.Dock = DockStyle.Fill;
                    if (_rdpContainer != null) _rdpContainer.Controls.Add(host);
                    else Controls.Add(host);
                    host.CreateControl();
                    object ocx = host.OcxInstance;
                    if (ocx != null)
                    {
                        _rdpHost = host;
                        _activeClsid = clsid;
                        _sink = new RdpEventSink(
                            OnRdpConnecting,
                            OnRdpConnected,
                            OnRdpLoginComplete,
                            OnRdpDisconnected,
                            OnRdpFatalError,
                            OnRdpLogonError);
                        _rdpHost.AttachEvents(_sink);
                        return;
                    }
                    if (_rdpContainer != null) _rdpContainer.Controls.Remove(host);
                    else Controls.Remove(host);
                    host.Dispose();
                }
                catch (Exception ex)
                {
                    lastErr = ex;
                }
            }
            throw new InvalidOperationException("无法初始化 Windows RDP ActiveX 控件 (mstscax.dll): " + (lastErr != null ? lastErr.Message : "unknown"));
        }

        private void OnRdpConnecting()
        {
            _connecting = true;
            _emit(new Dictionary<string, object> {
                { "event", "connecting" }
            });
        }

        private void OnRdpConnected()
        {
            _connected = true;
            _connecting = false;
            _childSessionId = EnvDiagnostics.GetChildSessionId();
            UpdatePreviewChrome();
            _emit(new Dictionary<string, object> {
                { "event", "connected" },
                { "childSessionId", _childSessionId > 0 ? (object)_childSessionId : null },
                { "width", _width },
                { "height", _height },
                { "previewVisible", _previewVisible }
            });
        }

        private void OnRdpLoginComplete()
        {
            // Keep StartupGuard armed for 16s after login_complete to cover Windows 11's ~10s StartupDelayInMSec
            // and delayed Task Scheduler logon triggers, then cleanly restore registry & task triggers.
            StartStartupDisarmTimer(16000);
            _connected = true;
            _connecting = false;
            _childSessionId = EnvDiagnostics.GetChildSessionId();
            UpdatePreviewChrome();
            _emit(new Dictionary<string, object> {
                { "event", "login_complete" },
                { "childSessionId", _childSessionId > 0 ? (object)_childSessionId : null }
            });
        }

        private void OnRdpDisconnected(int reason)
        {
            TransientStartupGuard.Disarm();
            StopStartupDisarmTimer();
            StopMainPopupShield();
            _connected = false;
            _connecting = false;
            _childSessionId = -1;
            UpdatePreviewChrome();
            if (_previewVisible)
            {
                _previewVisible = false;
                ApplyWindowStyle();
            }
            _emit(new Dictionary<string, object> {
                { "event", "disconnected" },
                { "reason", reason },
                { "reasonText", DescribeDisconnectReason(reason) }
            });
        }

        private void OnRdpFatalError(int errorCode)
        {
            TransientStartupGuard.Disarm();
            StopStartupDisarmTimer();
            StopMainPopupShield();
            _connecting = false;
            _emit(new Dictionary<string, object> {
                { "event", "fatal_error" },
                { "errorCode", errorCode }
            });
        }

        private void OnRdpLogonError(int lError)
        {
            TransientStartupGuard.Disarm();
            StopStartupDisarmTimer();
            StopMainPopupShield();
            _emit(new Dictionary<string, object> {
                { "event", "logon_error" },
                { "errorCode", lError }
            });
        }

        private void StopStartupDisarmTimer()
        {
            try
            {
                if (_startupDisarmTimer != null)
                {
                    _startupDisarmTimer.Stop();
                    _startupDisarmTimer.Dispose();
                    _startupDisarmTimer = null;
                }
            }
            catch { }
        }

        // 实测（2026-12-21）：子会话登录后约 34 秒 Explorer 才处理「启动」文件夹，16 秒就解除会让 MAA.lnk / Ollama.lnk 照样被拉起。
        // 所以分两段：登录计划任务按 delayMs 恢复；Run / 启动文件夹 / AppX 只在 Explorer 登录时读取，留到 FullDisarmMs 再恢复。
        private const int FullDisarmMs = 90000;

        private void StartStartupDisarmTimer(int delayMs)
        {
            StopStartupDisarmTimer();
            int tasksDelay = Math.Max(2000, delayMs);
            int restDelay = Math.Max(2000, FullDisarmMs - tasksDelay);
            bool tasksDone = false;
            _startupDisarmTimer = new System.Windows.Forms.Timer { Interval = tasksDelay };
            _startupDisarmTimer.Tick += (s, e) =>
            {
                if (!tasksDone)
                {
                    tasksDone = true;
                    TransientStartupGuard.DisarmLogonTasks();
                    var t = s as System.Windows.Forms.Timer;
                    if (t != null) { t.Stop(); t.Interval = restDelay; t.Start(); }
                    return;
                }
                TransientStartupGuard.Disarm();
                StopStartupDisarmTimer();
            };
            _startupDisarmTimer.Start();
        }

        private static readonly HashSet<string> ShellExcludedProcessNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "explorer", "dwm", "sihost", "shellhost", "startmenuexperiencehost",
            "searchhost", "textinputhost", "applicationframehost", "csrss",
            "winlogon", "conhost", "ctfmon", "taskhostw", "runtimebroker",
            "meo-childsession-host", "electron", "node"
        };

        private static HashSet<long> SnapshotVisibleWindows(out HashSet<int> visiblePids)
        {
            var set = new HashSet<long>();
            var pids = new HashSet<int>();
            try
            {
                NativeMethods.EnumWindows((hWnd, lp) =>
                {
                    if (NativeMethods.IsWindowVisible(hWnd))
                    {
                        set.Add(hWnd.ToInt64());
                        // Only count a process as "already visibly open on desktop" if it owns a real non-minimized window >= 120x80;
                        // hidden 0x0 tray/WebView2 helper HWNDs stay in _baselineHiddenPids so cross-session wakeups are shielded.
                        NativeMethods.RECT r;
                        if (!NativeMethods.IsIconic(hWnd) && NativeMethods.GetWindowRect(hWnd, out r)
                            && (r.Right - r.Left) >= 120 && (r.Bottom - r.Top) >= 80)
                        {
                            uint pid = 0;
                            NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                            if (pid != 0) pids.Add((int)pid);
                        }
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            visiblePids = pids;
            return set;
        }

        private void StopMainPopupShield()
        {
            try
            {
                if (_mainPopupShieldTimer != null)
                {
                    _mainPopupShieldTimer.Stop();
                    _mainPopupShieldTimer.Dispose();
                    _mainPopupShieldTimer = null;
                }
            }
            catch { }
            _baselineMainWindows = null;
            _baselineHiddenPids = null;
            _baselineForegroundHwnd = IntPtr.Zero;
            _mainShieldTicks = 0;
        }

        private void StartMainPopupShield()
        {
            StopMainPopupShield();
            HashSet<int> visiblePids;
            _baselineMainWindows = SnapshotVisibleWindows(out visiblePids);
            _baselineForegroundHwnd = NativeMethods.GetForegroundWindow();
            uint fgPid = 0;
            if (_baselineForegroundHwnd != IntPtr.Zero)
            {
                NativeMethods.GetWindowThreadProcessId(_baselineForegroundHwnd, out fgPid);
            }

            int myPid = Process.GetCurrentProcess().Id;
            int mySid = (int)EnvDiagnostics.GetCurrentSessionId();
            var hiddenPids = new HashSet<int>();
            try
            {
                foreach (var proc in Process.GetProcesses())
                {
                    try
                    {
                        if (proc.SessionId != mySid) continue;
                        if (proc.Id == myPid || proc.Id == (int)fgPid) continue;
                        if (visiblePids.Contains(proc.Id)) continue;
                        if (ShellExcludedProcessNames.Contains(proc.ProcessName ?? "")) continue;
                        hiddenPids.Add(proc.Id);
                    }
                    catch { }
                    finally { try { proc.Dispose(); } catch { } }
                }
            }
            catch { }

            _baselineHiddenPids = hiddenPids;
            _mainShieldTicks = 0;
            _mainPopupShieldTimer = new System.Windows.Forms.Timer { Interval = 250 };
            _mainPopupShieldTimer.Tick += (s, e) =>
            {
                _mainShieldTicks++;
                if (_mainShieldTicks > 88 || _baselineMainWindows == null || _baselineHiddenPids == null) // ~22s logon window
                {
                    StopMainPopupShield();
                    return;
                }
                try
                {
                    bool shieldedAny = false;
                    NativeMethods.EnumWindows((hWnd, lp) =>
                    {
                        try
                        {
                            if (!NativeMethods.IsWindowVisible(hWnd) || NativeMethods.IsIconic(hWnd)) return true;
                            long key = hWnd.ToInt64();
                            if (_baselineMainWindows.Contains(key)) return true;
                            NativeMethods.RECT r;
                            if (!NativeMethods.GetWindowRect(hWnd, out r) || (r.Right - r.Left) < 120 || (r.Bottom - r.Top) < 80) return true;
                            uint pid = 0;
                            NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                            if (pid == 0 || (int)pid == myPid) return true;
                            if (!_baselineHiddenPids.Contains((int)pid)) return true;

                            // A background tray/daemon process that had zero visible windows before child logon
                            // suddenly popped a window onto the primary desktop via cross-session IPC — minimize it.
                            NativeMethods.ShowWindow(hWnd, NativeMethods.SW_MINIMIZE);
                            _baselineMainWindows.Add(key);
                            shieldedAny = true;
                        }
                        catch { }
                        return true;
                    }, IntPtr.Zero);

                    if (shieldedAny && _baselineForegroundHwnd != IntPtr.Zero
                        && NativeMethods.IsWindow(_baselineForegroundHwnd)
                        && !NativeMethods.IsIconic(_baselineForegroundHwnd))
                    {
                        NativeMethods.SetForegroundWindow(_baselineForegroundHwnd);
                    }
                }
                catch { }
            };
            _mainPopupShieldTimer.Start();
        }

        private static string DescribeDisconnectReason(int reason)
        {
            switch (reason)
            {
                case 0: return "无错误";
                case 1: return "本地主动断开连接";
                case 2: return "远程会话注销结束";
                case 3: return "远程会话被管理员断开";
                case 260: return "DNS 解析失败";
                case 264: return "连接超时";
                case 516: return "无法建立连接（请检查 TermService 服务和 WTS 子会话开关）";
                case 2055: return "登录失败（若本机为无密码账户，请点击一键修复或允许无密码远程登录）";
                case 2825: return "远程计算机要求网络级身份验证 (NLA)";
                case 3334: return "子会话已达系统并发上限或被其他子会话占用";
                default: return "断开连接 (错误码 " + reason + ")";
            }
        }

        private static void SetComProperty(object target, string propName, object value)
        {
            if (target == null) return;
            target.GetType().InvokeMember(propName, BindingFlags.SetProperty, null, target, new[] { value });
        }

        private static object GetComProperty(object target, string propName)
        {
            if (target == null) return null;
            return target.GetType().InvokeMember(propName, BindingFlags.GetProperty, null, target, null);
        }

        private static void InvokeComMethod(object target, string methodName, params object[] args)
        {
            if (target == null) return;
            target.GetType().InvokeMember(methodName, BindingFlags.InvokeMethod, null, target, args);
        }

        public Dictionary<string, object> ConnectSession(
            int width,
            int height,
            bool showPreview,
            bool cleanShell,
            string startProgram,
            string workDir,
            bool guardLogonTasks = true,
            HashSet<string> excludedTaskPaths = null)
        {
            if (_connected || _connecting)
            {
                return GetStatus();
            }

            _width = Math.Max(800, Math.Min(3840, width > 0 ? width : 1920));
            _height = Math.Max(600, Math.Min(2160, height > 0 ? height : 1080));
            _cleanShell = cleanShell;
            _startProgramSet = false;

            EnsureRdpControl();
            object ocx = _rdpHost.OcxInstance;

            var ext = ocx as IMsRdpExtendedSettings;
            if (ext == null)
            {
                throw new InvalidOperationException("当前 RDP ActiveX 控件不支持 IMsRdpExtendedSettings (ConnectToChildSession)");
            }

            object trueVal = true;
            ext.set_Property("ConnectToChildSession", ref trueVal);

            SetComProperty(ocx, "Server", "localhost");
            SetComProperty(ocx, "DesktopWidth", _width);
            SetComProperty(ocx, "DesktopHeight", _height);
            SetComProperty(ocx, "ColorDepth", 32);

            try
            {
                object adv = GetComProperty(ocx, "AdvancedSettings9")
                    ?? GetComProperty(ocx, "AdvancedSettings8")
                    ?? GetComProperty(ocx, "AdvancedSettings7")
                    ?? GetComProperty(ocx, "AdvancedSettings2");
                if (adv != null)
                {
                    try { SetComProperty(adv, "SmartSizing", true); } catch { }
                    try { SetComProperty(adv, "EnableCredSspSupport", true); } catch { }
                    try { SetComProperty(adv, "AuthenticationLevel", 0); } catch { }
                    try { SetComProperty(adv, "RedirectClipboard", false); } catch { }
                    try { SetComProperty(adv, "RedirectPrinters", false); } catch { }
                    try { SetComProperty(adv, "RedirectDrives", false); } catch { }
                    try { SetComProperty(adv, "RedirectPorts", false); } catch { }
                    try { SetComProperty(adv, "RedirectSmartCards", false); } catch { }
                    try { SetComProperty(adv, "DisplayConnectionBar", false); } catch { }
                    try { SetComProperty(adv, "BitmapPeristence", 0); } catch { }
                }
            }
            catch { }

            try
            {
                object sec = GetComProperty(ocx, "SecuredSettings3")
                    ?? GetComProperty(ocx, "SecuredSettings2")
                    ?? GetComProperty(ocx, "SecuredSettings");
                if (sec != null)
                {
                    if (!string.IsNullOrWhiteSpace(startProgram))
                    {
                        SetComProperty(sec, "StartProgram", startProgram.Trim());
                        if (!string.IsNullOrWhiteSpace(workDir))
                        {
                            SetComProperty(sec, "WorkDir", workDir.Trim());
                        }
                        _startProgramSet = true;
                    }
                    else
                    {
                        try { SetComProperty(sec, "StartProgram", ""); } catch { }
                        try { SetComProperty(sec, "WorkDir", ""); } catch { }
                    }
                }
            }
            catch { }

            if (_cleanShell)
            {
                // Suppress Explorer HKCU/HKLM Run keys and Task Scheduler LogonTrigger tasks transiently during Child Session logon
                // (NEVER stops or interrupts already-running Main Session processes!) and shield Main Desktop from tray wakeups.
                var guardInfo = TransientStartupGuard.Arm(guardLogonTasks, excludedTaskPaths);
                StartStartupDisarmTimer(28000);
                StartMainPopupShield();
                _emit(new Dictionary<string, object> {
                    { "event", "startup_guard_armed" },
                    { "hkcuGuarded", guardInfo["hkcuGuarded"] },
                    { "hklmGuarded", guardInfo["hklmGuarded"] },
                    { "startupFolderGuarded", guardInfo["startupFolderGuarded"] },
                    { "appxStartupGuarded", guardInfo["appxStartupGuarded"] },
                    { "guardedTasks", guardInfo["guardedTasks"] }
                });
            }
            else
            {
                TransientStartupGuard.Disarm();
            }

            _previewVisible = showPreview;
            ApplyWindowStyle();

            _connecting = true;
            try
            {
                InvokeComMethod(ocx, "Connect");
            }
            catch
            {
                TransientStartupGuard.Disarm();
                StopStartupDisarmTimer();
                StopMainPopupShield();
                _connecting = false;
                throw;
            }
            return GetStatus();
        }

        public Dictionary<string, object> DisconnectSession(bool logoffSession = false)
        {
            int sidToLogoff = _childSessionId > 0 ? _childSessionId : EnvDiagnostics.GetChildSessionId();
            if (_rdpHost != null && (_connected || _connecting))
            {
                try
                {
                    InvokeComMethod(_rdpHost.OcxInstance, "Disconnect");
                }
                catch { }
            }
            if (logoffSession && sidToLogoff > 0 && sidToLogoff != (int)EnvDiagnostics.GetCurrentSessionId())
            {
                try
                {
                    NativeMethods.WTSLogoffSession(NativeMethods.WTS_CURRENT_SERVER_HANDLE, sidToLogoff, false);
                }
                catch { }
            }
            _connected = false;
            _connecting = false;
            _childSessionId = -1;
            _previewVisible = false;
            ApplyWindowStyle();
            return GetStatus();
        }

        public Dictionary<string, object> SetPreview(bool show)
        {
            _previewVisible = show && (_connected || _connecting);
            ApplyWindowStyle();
            return GetStatus();
        }

        public Dictionary<string, object> GetStatus()
        {
            int liveSid = EnvDiagnostics.GetChildSessionId();
            if (_connected && liveSid > 0) _childSessionId = liveSid;
            return new Dictionary<string, object> {
                { "ok", true },
                { "connected", _connected },
                { "connecting", _connecting },
                { "previewVisible", _previewVisible },
                { "previewViewOnly", _viewOnly },
                { "cursorSyncBlocked", CursorSyncGuard.Blocked },
                { "cursorSyncGuardError", CursorSyncGuard.LastError },
                { "previewSoundOn", _soundOn },
                { "childSessionId", _childSessionId > 0 ? (object)_childSessionId : (liveSid > 0 ? (object)liveSid : null) },
                { "width", _width },
                { "height", _height },
                { "cleanShell", _cleanShell },
                { "startProgramSet", _startProgramSet },
                { "clsid", _activeClsid }
            };
        }

        public void ShutdownHost()
        {
            TransientStartupGuard.Disarm();
            StopStartupDisarmTimer();
            StopMainPopupShield();
            try { DisconnectSession(false); } catch { }
            try { if (_rdpHost != null) _rdpHost.DetachEvents(); } catch { }
            _allowRealClose = true;
            try { Close(); } catch { }
        }
    }
}
