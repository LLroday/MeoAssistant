using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static partial class Program
{
    /* ───────────────── GAP-104: Raw Input (RIDEV_INPUTSINK) Active Mouse Axis Cancellation ─────────────────
     * Why Raw Input counter-cancellation instead of WH_MOUSE_LL?
     *   Modern 3D engines (Unreal / Unity / DirectX) read relative camera deltas via WM_INPUT (Raw Input),
     *   which bypasses WH_MOUSE_LL return-1 suppression on Windows 10/11.
     *   By observing real hardware mouse deltas (hDevice != 0) via a hidden message-only window with
     *   RIDEV_INPUTSINK and injecting exact 1:1 counter-deltas SendInput(0, -lLastY) ONLY when:
     *     1) target window is foreground, AND
     *     2) cursor is hidden / PointerLocked (menus & desktop stay 100% untouched),
     *   horizontal dx is never altered or doubled while vertical pitch drift is actively cancelled in user-space
     *   with zero kernel drivers and zero DLL injection.
     */

    private const int WM_INPUT_MSG = 0x00FF;
    private const uint RID_INPUT = 0x10000003;
    private const uint RIM_TYPEMOUSE = 0;
    private const uint RIDEV_INPUTSINK = 0x00000100;
    private const uint RIDEV_REMOVE = 0x00000001;
    private const ushort MOUSE_MOVE_ABSOLUTE = 0x0001;
    private static readonly IntPtr HWND_MESSAGE_PARENT = new IntPtr(-3);
    private static readonly IntPtr MEO_AXIS_LOCK_TAG = new IntPtr(0x4D454F59); // 'MEOY'

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE
    {
        public ushort usUsagePage;
        public ushort usUsage;
        public uint dwFlags;
        public IntPtr hwndTarget;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTHEADER
    {
        public uint dwType;
        public uint dwSize;
        public IntPtr hDevice;
        public IntPtr wParam;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct RAWMOUSE
    {
        [FieldOffset(0)] public ushort usFlags;
        [FieldOffset(4)] public uint ulButtons;
        [FieldOffset(4)] public ushort usButtonFlags;
        [FieldOffset(6)] public ushort usButtonData;
        [FieldOffset(8)] public uint ulRawButtons;
        [FieldOffset(12)] public int lLastX;
        [FieldOffset(16)] public int lLastY;
        [FieldOffset(20)] public uint ulExtraInformation;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUT_MOUSE
    {
        public RAWINPUTHEADER header;
        public RAWMOUSE mouse;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] pRawInputDevices, uint uiNumDevices, uint cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputData(IntPtr hRawInput, uint uiCommand, out RAWINPUT_MOUSE pData, ref uint pcbSize, uint cbSizeHeader);

    private static readonly object MouseAxisLockSync = new object();
    private static volatile bool _mouseAxisLockEnabled = false;
    private static volatile bool _mouseAxisLockX = false;
    private static volatile bool _mouseAxisLockY = true;
    private static volatile bool _mouseAxisLockOnlyPointerLocked = true;
    private static IntPtr _mouseAxisLockHwnd = IntPtr.Zero;
    private static Thread _mouseAxisLockThread = null;
    private static ApplicationContext _mouseAxisLockAppCtx = null;
    private static RawInputSinkWindow _mouseAxisLockSink = null;
    private static long _mouseAxisLockClampedCount = 0;
    private static long _mouseAxisLockCanceledDy = 0;
    private static long _mouseAxisLockPassedCount = 0;

    private sealed class RawInputSinkWindow : NativeWindow
    {
        public RawInputSinkWindow()
        {
            var cp = new CreateParams
            {
                Caption = "MeoRawInputAxisLock",
                Parent = HWND_MESSAGE_PARENT
            };
            CreateHandle(cp);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_INPUT_MSG && _mouseAxisLockEnabled)
            {
                HandleRawMouseInput(m.LParam);
            }
            base.WndProc(ref m);
        }
    }

    private static void HandleRawMouseInput(IntPtr hRawInput)
    {
        try
        {
            uint size = (uint)Marshal.SizeOf(typeof(RAWINPUT_MOUSE));
            uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
            RAWINPUT_MOUSE raw;
            if (GetRawInputData(hRawInput, RID_INPUT, out raw, ref size, headerSize) == unchecked((uint)-1))
                return;

            if (raw.header.dwType != RIM_TYPEMOUSE) return;

            // Loop guard: only react to real hardware mouse packets (hDevice != 0), never our own SendInput (hDevice == 0)
            if (raw.header.hDevice == IntPtr.Zero) return;
            if (raw.mouse.ulExtraInformation == 0x4D454F59u) return;
            if ((raw.mouse.usFlags & MOUSE_MOVE_ABSOLUTE) != 0) return;

            int dx = raw.mouse.lLastX;
            int dy = raw.mouse.lLastY;
            if (dx == 0 && dy == 0) return;

            // Scope guard 1: target window must be in foreground
            IntPtr target = _mouseAxisLockHwnd;
            if (target != IntPtr.Zero && GetForegroundWindow() != target)
            {
                Interlocked.Increment(ref _mouseAxisLockPassedCount);
                return;
            }

            // Scope guard 2: free cursor (ESC menu / map / UI) is never clamped
            if (_mouseAxisLockOnlyPointerLocked)
            {
                var ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                if (GetCursorInfo(ref ci) && (ci.flags & CURSOR_SHOWING) != 0)
                {
                    Interlocked.Increment(ref _mouseAxisLockPassedCount);
                    return;
                }
            }

            int cancelDx = (_mouseAxisLockX && dx != 0) ? -dx : 0;
            int cancelDy = (_mouseAxisLockY && dy != 0) ? -dy : 0;
            if (cancelDx != 0 || cancelDy != 0)
            {
                var inp = new INPUT[1];
                inp[0] = new INPUT
                {
                    type = INPUT_MOUSE,
                    u = new INPUTUNION
                    {
                        mi = new MOUSEINPUT
                        {
                            dx = cancelDx,
                            dy = cancelDy,
                            mouseData = 0,
                            dwFlags = MOUSEEVENTF_MOVE,
                            time = 0,
                            dwExtraInfo = MEO_AXIS_LOCK_TAG
                        }
                    }
                };
                SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
                Interlocked.Increment(ref _mouseAxisLockClampedCount);
                Interlocked.Add(ref _mouseAxisLockCanceledDy, Math.Abs(cancelDy));
            }
            else
            {
                Interlocked.Increment(ref _mouseAxisLockPassedCount);
            }
        }
        catch { }
    }

    private static void StopMouseAxisLockInternal()
    {
        Thread th = null;
        ApplicationContext ctx = null;
        lock (MouseAxisLockSync)
        {
            _mouseAxisLockEnabled = false;
            th = _mouseAxisLockThread;
            ctx = _mouseAxisLockAppCtx;
            _mouseAxisLockThread = null;
            _mouseAxisLockAppCtx = null;
        }
        if (ctx != null)
        {
            try { ctx.ExitThread(); } catch { }
        }
        if (th != null && th.IsAlive)
        {
            try { th.Join(900); } catch { }
        }
    }

    private static Dictionary<string, object> SetMouseAxisLock(Dictionary<string, object> p)
    {
        bool enabled = GetBool(p, "enabled", false);
        bool lockY = GetBool(p, "lockY", true);
        bool lockX = GetBool(p, "lockX", false);
        bool onlyPointerLocked = GetBool(p, "onlyWhenPointerLocked", true);
        IntPtr hwnd = GetHwnd(p);

        if (!enabled || (!lockX && !lockY))
        {
            StopMouseAxisLockInternal();
            return GetMouseAxisLock();
        }

        lock (MouseAxisLockSync)
        {
            _mouseAxisLockX = lockX;
            _mouseAxisLockY = lockY;
            _mouseAxisLockOnlyPointerLocked = onlyPointerLocked;
            _mouseAxisLockHwnd = hwnd;
            _mouseAxisLockEnabled = true;

            if (_mouseAxisLockThread != null && _mouseAxisLockThread.IsAlive && _mouseAxisLockSink != null)
            {
                return GetMouseAxisLock();
            }

            Interlocked.Exchange(ref _mouseAxisLockClampedCount, 0);
            Interlocked.Exchange(ref _mouseAxisLockCanceledDy, 0);
            Interlocked.Exchange(ref _mouseAxisLockPassedCount, 0);
            var ready = new ManualResetEventSlim(false);
            string initErr = null;

            var th = new Thread(() =>
            {
                RawInputSinkWindow sink = null;
                try
                {
                    sink = new RawInputSinkWindow();
                    var rids = new[]
                    {
                        new RAWINPUTDEVICE
                        {
                            usUsagePage = 0x01,
                            usUsage = 0x02,
                            dwFlags = RIDEV_INPUTSINK,
                            hwndTarget = sink.Handle
                        }
                    };
                    if (!RegisterRawInputDevices(rids, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE))))
                    {
                        int err = Marshal.GetLastWin32Error();
                        initErr = "RegisterRawInputDevices(RIDEV_INPUTSINK) failed, error " + err;
                        _mouseAxisLockEnabled = false;
                        sink.DestroyHandle();
                        ready.Set();
                        return;
                    }
                    var appCtx = new ApplicationContext();
                    _mouseAxisLockSink = sink;
                    _mouseAxisLockAppCtx = appCtx;
                    ready.Set();
                    Application.Run(appCtx);
                }
                catch (Exception ex)
                {
                    initErr = ex.Message;
                    _mouseAxisLockEnabled = false;
                    ready.Set();
                }
                finally
                {
                    try
                    {
                        var removeRids = new[]
                        {
                            new RAWINPUTDEVICE
                            {
                                usUsagePage = 0x01,
                                usUsage = 0x02,
                                dwFlags = RIDEV_REMOVE,
                                hwndTarget = IntPtr.Zero
                            }
                        };
                        RegisterRawInputDevices(removeRids, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
                    }
                    catch { }
                    try { if (sink != null && sink.Handle != IntPtr.Zero) sink.DestroyHandle(); } catch { }
                    _mouseAxisLockSink = null;
                    _mouseAxisLockAppCtx = null;
                }
            });
            th.SetApartmentState(ApartmentState.STA);
            th.IsBackground = true;
            th.Name = "MouseAxisLockRawInput";
            _mouseAxisLockThread = th;
            th.Start();
            ready.Wait(1500);
            if (initErr != null)
            {
                _mouseAxisLockThread = null;
                throw new Exception(initErr);
            }
        }
        return GetMouseAxisLock();
    }

    private static Dictionary<string, object> GetMouseAxisLock()
    {
        bool activeNow = false;
        bool installed = _mouseAxisLockEnabled && _mouseAxisLockSink != null;
        if (installed)
        {
            bool fgOk = (_mouseAxisLockHwnd == IntPtr.Zero) || (GetForegroundWindow() == _mouseAxisLockHwnd);
            bool cursorOk = true;
            if (_mouseAxisLockOnlyPointerLocked)
            {
                var ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                cursorOk = GetCursorInfo(ref ci) && ((ci.flags & CURSOR_SHOWING) == 0);
            }
            activeNow = fgOk && cursorOk;
        }
        return Ok(
            "ok", true,
            "mode", "raw_input_cancel",
            "enabled", installed,
            "activeNow", activeNow,
            "lockX", _mouseAxisLockX,
            "lockY", _mouseAxisLockY,
            "onlyWhenPointerLocked", _mouseAxisLockOnlyPointerLocked,
            "hwnd", _mouseAxisLockHwnd.ToInt64(),
            "clampedEvents", Interlocked.Read(ref _mouseAxisLockClampedCount),
            "canceledDy", Interlocked.Read(ref _mouseAxisLockCanceledDy),
            "passedEvents", Interlocked.Read(ref _mouseAxisLockPassedCount)
        );
    }
}
