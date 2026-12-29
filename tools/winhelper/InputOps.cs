using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;


internal static partial class Program
{
    /* ───────────────────────── Input ───────────────────────── */

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT { public uint type; public INPUTUNION u; }

    private const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004, KEYEVENTF_SCANCODE = 0x0008;

    private static readonly Dictionary<string, int> Vk = BuildVk();

    private static Dictionary<string, int> BuildVk()
    {
        var d = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase)
        {
            { "backspace", 0x08 }, { "back", 0x08 }, { "tab", 0x09 }, { "enter", 0x0D }, { "return", 0x0D },
            { "shift", 0x10 }, { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "menu", 0x12 },
            { "pause", 0x13 }, { "capslock", 0x14 }, { "esc", 0x1B }, { "escape", 0x1B },
            { "space", 0x20 }, { "pageup", 0x21 }, { "prior", 0x21 }, { "pagedown", 0x22 }, { "next", 0x22 },
            { "end", 0x23 }, { "home", 0x24 }, { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
            { "printscreen", 0x2C }, { "snapshot", 0x2C }, { "insert", 0x2D }, { "delete", 0x2E }, { "del", 0x2E },
            { "lwin", 0x5B }, { "win", 0x5B }, { "rwin", 0x5C }, { "apps", 0x5D },
            { "numlock", 0x90 }, { "scrolllock", 0x91 },
            { ";", 0xBA }, { "semicolon", 0xBA }, { "=", 0xBB }, { "plus", 0xBB }, { ",", 0xBC }, { "comma", 0xBC },
            { "-", 0xBD }, { "minus", 0xBD }, { ".", 0xBE }, { "period", 0xBE }, { "/", 0xBF }, { "slash", 0xBF },
            { "`", 0xC0 }, { "backtick", 0xC0 }, { "[", 0xDB }, { "\\", 0xDC }, { "backslash", 0xDC },
            { "]", 0xDD }, { "'", 0xDE }, { "quote", 0xDE },
            { "空格", 0x20 }, { "回车", 0x0D }, { "退格", 0x08 }, { "删除", 0x2E }, { "退出", 0x1B },
            { "上", 0x26 }, { "下", 0x28 }, { "左", 0x25 }, { "右", 0x27 }, { "控制", 0x11 }, { "换挡", 0x10 },
        };
        for (int i = 0; i < 10; i++) d["numpad" + i] = 0x60 + i;
        d["multiply"] = 0x6A; d["add"] = 0x6B; d["separator"] = 0x6C; d["subtract"] = 0x6D;
        d["decimal"] = 0x6E; d["divide"] = 0x6F;
        for (int i = 1; i <= 24; i++) d["f" + i] = 0x6F + i;
        return d;
    }

    private static readonly HashSet<int> Extended = new HashSet<int>
    {
        0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x2C,
        0x6F, 0x90, 0x5B, 0x5C, 0x5D, 0xA3, 0xA5,
    };

    private static volatile int _lastInjectedInputTick = 0;

    private static bool Send(INPUT[] inputs)
    {
        if (inputs == null || inputs.Length == 0) return false;
        lock (SendInputLock)
        {
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != inputs.Length)
            {
                int error = Marshal.GetLastWin32Error();
                throw new Exception(String.Format("Windows accepted {0} of {1} input events (SendInput, last error {2})", sent, inputs.Length, error));
            }
            _lastInjectedInputTick = Environment.TickCount;
            return true;
        }
    }

    private static INPUT MouseInput(uint flags, int dx, int dy, int data)
    {
        return new INPUT { type = INPUT_MOUSE, u = new INPUTUNION { mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = unchecked((uint)data), dwFlags = flags } } };
    }

    private static INPUT KeyInput(int vk, int scan, uint flags)
    {
        return new INPUT { type = INPUT_KEYBOARD, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = (ushort)vk, wScan = (ushort)scan, dwFlags = flags } } };
    }

    private static int[] VirtualScreen()
    {
        int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        if (vw <= 1 || vh <= 1) { vx = 0; vy = 0; vw = 1920; vh = 1080; }
        return new[] { vx, vy, vw, vh };
    }

    private static int[] Absolute(int x, int y)
    {
        int[] vs = VirtualScreen();
        long nx = (long)Math.Round((x - vs[0]) * 65535.0 / (vs[2] - 1));
        long ny = (long)Math.Round((y - vs[1]) * 65535.0 / (vs[3] - 1));
        return new[] { (int)Math.Max(0, Math.Min(65535, nx)), (int)Math.Max(0, Math.Min(65535, ny)) };
    }

    private static double NextRand()
    {
        lock (Rng) { return Rng.NextDouble(); }
    }

    private static bool MoveTo(int x, int y, double duration)
    {
        return MoveTo(x, y, duration, false);
    }

    // A nonzero handle is an explicit binding. Never fall through to untargeted
    // physical input when the window disappears, including during a settle delay.
    private static void GuardInputTarget(IntPtr hwnd, int sequence)
    {
        if (AbortInputSequence != sequence) throw new OperationCanceledException("Input cancelled");
        if (hwnd != IntPtr.Zero && !IsWindow(hwnd)) throw new InvalidOperationException("目标窗口已失效，已取消输入");
    }

    private static bool MoveTo(int x, int y, double duration, bool curve, IntPtr hwnd = default(IntPtr))
    {
        int startSeq = AbortInputSequence;
        GuardInputTarget(hwnd, startSeq);
        if (duration <= 0.001)
        {
            int[] n = Absolute(x, y);
            return Send(new[] { MouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, n[0], n[1], 0) });
        }
        POINT cur; GetCursorPos(out cur);
        double dx = x - cur.X;
        double dy = y - cur.Y;
        double dist = Math.Sqrt(dx * dx + dy * dy);
        int steps = Math.Max(4, Math.Min(64, (int)(duration * 60)));

        double cx1 = cur.X + dx * 0.33, cy1 = cur.Y + dy * 0.33;
        double cx2 = cur.X + dx * 0.66, cy2 = cur.Y + dy * 0.66;
        if (curve && dist > 6.0)
        {
            double px = -dy / dist;
            double py = dx / dist;
            double bow = Math.Min(48.0, Math.Max(4.0, dist * (0.06 + NextRand() * 0.10))) * (NextRand() < 0.5 ? -1.0 : 1.0);
            cx1 = cur.X + dx * (0.25 + NextRand() * 0.15) + px * bow * (0.6 + NextRand() * 0.5);
            cy1 = cur.Y + dy * (0.25 + NextRand() * 0.15) + py * bow * (0.6 + NextRand() * 0.5);
            cx2 = cur.X + dx * (0.65 + NextRand() * 0.15) + px * bow * (0.3 + NextRand() * 0.4);
            cy2 = cur.Y + dy * (0.65 + NextRand() * 0.15) + py * bow * (0.3 + NextRand() * 0.4);
        }

        for (int i = 1; i <= steps; i++)
        {
            if (AbortInputSequence != startSeq) return false;
            GuardInputTarget(hwnd, startSeq);
            double rawT = (double)i / steps;
            int pxInt, pyInt;
            if (i == steps)
            {
                pxInt = x;
                pyInt = y;
            }
            else if (curve && dist > 6.0)
            {
                double t = 1.0 - Math.Pow(1.0 - rawT, 2.2);
                double u = 1.0 - t;
                double bx = u * u * u * cur.X + 3.0 * u * u * t * cx1 + 3.0 * u * t * t * cx2 + t * t * t * x;
                double by = u * u * u * cur.Y + 3.0 * u * u * t * cy1 + 3.0 * u * t * t * cy2 + t * t * t * y;
                double trX = dist > 20.0 ? (NextRand() - 0.5) * 2.0 : 0.0;
                double trY = dist > 20.0 ? (NextRand() - 0.5) * 2.0 : 0.0;
                pxInt = (int)Math.Round(bx + trX);
                pyInt = (int)Math.Round(by + trY);
            }
            else
            {
                double ease = rawT * rawT * (3.0 - 2.0 * rawT);
                pxInt = (int)Math.Round(cur.X + dx * ease);
                pyInt = (int)Math.Round(cur.Y + dy * ease);
            }
            int[] n = Absolute(pxInt, pyInt);
            if (!Send(new[] { MouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, n[0], n[1], 0) })) return false;
            System.Threading.Thread.Sleep((int)Math.Max(1, duration * 1000 / steps));
        }
        return true;
    }

    private static uint[] ButtonFlags(string button)
    {
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "right": case "r": return new[] { MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP };
            case "middle": case "m": return new[] { MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP };
            default: return new[] { MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP };
        }
    }

    private static Dictionary<string, object> MouseMove(Dictionary<string, object> p)
    {
        int x = GetInt(p, "x", 0), y = GetInt(p, "y", 0);
        if (!MoveTo(x, y, GetDouble(p, "duration", 0), GetBool(p, "curve", false), GetHwnd(p))) throw new Exception("Mouse movement cancelled");
        return Ok("ok", true, "x", x, "y", y);
    }

    private static Dictionary<string, object> MouseRelative(Dictionary<string, object> p)
    {
        int dx = GetInt(p, "dx", 0);
        int dy = GetInt(p, "dy", 0);
        double duration = Math.Max(0.0, Math.Min(10.0, GetDouble(p, "duration", 0.0)));
        int reqSteps = GetInt(p, "steps", 0);
        int steps = reqSteps > 0
            ? Math.Max(1, Math.Min(240, reqSteps))
            : (duration <= 0.001 ? 1 : Math.Max(2, Math.Min(120, (int)Math.Round(duration * 60.0))));

        int startSeq = AbortInputSequence;
        int sentX = 0, sentY = 0;
        int executed = 0;
        bool aborted = false;
        int sleepMs = steps > 1 && duration > 0.001 ? Math.Max(1, (int)Math.Round(duration * 1000.0 / steps)) : 0;

        for (int i = 1; i <= steps; i++)
        {
            if (AbortInputSequence != startSeq) { aborted = true; break; }
            GuardInputTarget(GetHwnd(p), startSeq);
            double t = (double)i / steps;
            int targetX = (i == steps) ? dx : (int)Math.Round(dx * t);
            int targetY = (i == steps) ? dy : (int)Math.Round(dy * t);
            int stepDx = targetX - sentX;
            int stepDy = targetY - sentY;
            if (stepDx != 0 || stepDy != 0)
            {
                if (!Send(new[] { MouseInput(MOUSEEVENTF_MOVE, stepDx, stepDy, 0) }))
                    throw new Exception("Windows rejected relative mouse movement (SendInput)");
                sentX += stepDx;
                sentY += stepDy;
            }
            executed++;
            if (sleepMs > 0 && i < steps) System.Threading.Thread.Sleep(sleepMs);
        }
        return Ok("ok", !aborted, "dx", sentX, "dy", sentY, "steps", executed, "aborted", aborted);
    }

    private static Dictionary<string, object> MouseButton(Dictionary<string, object> p)
    {
        int sequence = AbortInputSequence;
        string btnName = GetString(p, "button");
        if (btnName.Length == 0) btnName = "left";
        uint[] btn = ButtonFlags(btnName);
        string mode = GetString(p, "mode").Trim().ToLowerInvariant();
        if (mode.Length == 0) mode = "tap";
        if (p.ContainsKey("x") && p.ContainsKey("y") && p["x"] != null && p["y"] != null)
        {
            MoveTo(GetInt(p, "x", 0), GetInt(p, "y", 0), 0.0, false, GetHwnd(p));
        }
        if (mode != "up") GuardInputTarget(GetHwnd(p), sequence);
        if (mode == "down")
        {
            Send(new[] { MouseInput(btn[0], 0, 0, 0) });
        }
        else if (mode == "up")
        {
            Send(new[] { MouseInput(btn[1], 0, 0, 0) });
        }
        else
        {
            double hold = Math.Max(0.0, Math.Min(3.0, GetDouble(p, "hold", 0.035)));
            Send(new[] { MouseInput(btn[0], 0, 0, 0) });
            if (hold > 0.001) System.Threading.Thread.Sleep((int)Math.Max(1, Math.Round(hold * 1000.0)));
            Send(new[] { MouseInput(btn[1], 0, 0, 0) });
        }
        return Ok("ok", true, "button", btnName, "mode", mode);
    }

    private static Dictionary<string, object> Click(Dictionary<string, object> p)
    {
        uint[] btn = ButtonFlags(GetString(p, "button"));
        bool hasPoint = p.ContainsKey("x") && p.ContainsKey("y");
        int sx = hasPoint ? GetInt(p, "x", 0) : 0;
        int sy = hasPoint ? GetInt(p, "y", 0) : 0;
        IntPtr targetHwnd = GetHwnd(p);
        int sequence = AbortInputSequence;
        GuardInputTarget(targetHwnd, sequence);
        string policy = GetString(p, "occlusionPolicy").Trim().ToLowerInvariant();
        if (policy.Length == 0) policy = targetHwnd != IntPtr.Zero ? "penetrate_msg" : "ignore";

        bool raisedTopmost = false;
        bool wasTopmost = false;
        bool restoreBg = GetBool(p, "restoreBackground", false);
        IntPtr origFg = restoreBg ? GetForegroundWindow() : IntPtr.Zero;
        POINT origCursor = new POINT();
        bool hasOrigCursor = restoreBg && GetCursorPos(out origCursor);
        if (hasPoint && targetHwnd != IntPtr.Zero && policy != "ignore")
        {
            IntPtr hitRoot;
            string hitTitle;
            if (CheckOcclusion(targetHwnd, sx, sy, out hitRoot, out hitTitle))
            {
                FocusWindow(targetHwnd);
                System.Threading.Thread.Sleep(25);
                if (CheckOcclusion(targetHwnd, sx, sy, out hitRoot, out hitTitle))
                {
                    if (policy == "penetrate_msg")
                    {
                        POINT pt = new POINT { X = sx, Y = sy };
                        int cx = p.ContainsKey("clientX") ? GetInt(p, "clientX", 0) : (ScreenToClient(targetHwnd, ref pt) ? pt.X : 0);
                        int cy = p.ContainsKey("clientY") ? GetInt(p, "clientY", 0) : pt.Y;
                        var bgRes = BgClick(Ok(
                            "hwnd", targetHwnd.ToInt64(),
                            "x", cx, "y", cy,
                            "button", GetString(p, "button"),
                            "double", GetBool(p, "double", false),
                            "hold", GetDouble(p, "hold", 0.06),
                            "activate", true
                        ));
                        bgRes["occluded"] = true;
                        bgRes["penetrated"] = true;
                        bgRes["occluder"] = hitTitle;
                        return bgRes;
                    }
                    else if (policy == "topmost_raise")
                    {
                        wasTopmost = (GetWindowLong(targetHwnd, -20) & 0x00000008) != 0;
                        if (!wasTopmost)
                        {
                            SetWindowPos(targetHwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0003);
                            raisedTopmost = true;
                            System.Threading.Thread.Sleep(20);
                        }
                    }
                    else if (policy == "skip_error")
                    {
                        throw new Exception("目标位置被窗口「" + hitTitle + "」遮挡，已触发防误触保护");
                    }
                }
            }
        }

        try
        {
            double moveDur = Math.Max(0, GetDouble(p, "moveDuration", 0));
            bool curve = GetBool(p, "curve", false);
            int settleMs = GetInt(p, "settleMs", -1);
            if (hasPoint)
            {
                GuardInputTarget(targetHwnd, sequence);
                if (!MoveTo(sx, sy, moveDur, curve, targetHwnd))
                {
                    return Ok("ok", false, "aborted", true);
                }
                int effSettle = settleMs >= 0 ? Math.Min(2000, settleMs) : (moveDur > 0.01 ? 15 : 35);
                if (effSettle > 0) System.Threading.Thread.Sleep(effSettle);
            }
            double hold = Math.Max(0.005, GetDouble(p, "hold", 0.06));
            int taps = GetBool(p, "double", false) ? 2 : 1;
            for (int tap = 0; tap < taps; tap++)
            {
                if (tap > 0) System.Threading.Thread.Sleep(Math.Max(10, Math.Min(500, GetInt(p, "doubleGapMs", 50))));
                GuardInputTarget(targetHwnd, sequence);
                if (!Send(new[] { MouseInput(btn[0], 0, 0, 0) })) throw new Exception("Windows rejected button down");
                try { System.Threading.Thread.Sleep((int)Math.Max(1, Math.Round(hold * 1000.0))); }
                finally
                {
                    if (!Send(new[] { MouseInput(btn[1], 0, 0, 0) })) throw new Exception("Windows rejected button up");
                }
            }
            return Ok("ok", true, "penetrated", raisedTopmost);
        }
        finally
        {
            if (raisedTopmost && !wasTopmost && IsWindow(targetHwnd))
            {
                SetWindowPos(targetHwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0003);
            }
            if (restoreBg)
            {
                if (hasOrigCursor) SetCursorPos(origCursor.X, origCursor.Y);
                if (targetHwnd != IntPtr.Zero && IsWindow(targetHwnd)) SendWindowToBack(targetHwnd);
                if (origFg != IntPtr.Zero && origFg != targetHwnd && IsWindow(origFg))
                {
                    SetForegroundWindow(origFg);
                }
            }
        }
    }

    private static Dictionary<string, object> Drag(Dictionary<string, object> p)
    {
        uint[] btn = ButtonFlags(GetString(p, "button"));
        int x1 = GetInt(p, "x1", 0), y1 = GetInt(p, "y1", 0), x2 = GetInt(p, "x2", 0), y2 = GetInt(p, "y2", 0);
        double duration = Math.Max(0.05, GetDouble(p, "duration", 0.4));
        IntPtr targetHwnd = GetHwnd(p);
        int sequence = AbortInputSequence;
        GuardInputTarget(targetHwnd, sequence);
        string policy = GetString(p, "occlusionPolicy").Trim().ToLowerInvariant();
        if (policy.Length == 0) policy = targetHwnd != IntPtr.Zero ? "penetrate_msg" : "ignore";

        bool raisedTopmost = false;
        bool wasTopmost = false;
        bool restoreBg = GetBool(p, "restoreBackground", false);
        IntPtr origFg = restoreBg ? GetForegroundWindow() : IntPtr.Zero;
        POINT origCursor = new POINT();
        bool hasOrigCursor = restoreBg && GetCursorPos(out origCursor);
        if (targetHwnd != IntPtr.Zero && policy != "ignore")
        {
            IntPtr hitRoot;
            string hitTitle;
            if (CheckOcclusion(targetHwnd, x1, y1, out hitRoot, out hitTitle))
            {
                FocusWindow(targetHwnd);
                System.Threading.Thread.Sleep(25);
                if (CheckOcclusion(targetHwnd, x1, y1, out hitRoot, out hitTitle))
                {
                    if (policy == "penetrate_msg")
                    {
                        POINT pt1 = new POINT { X = x1, Y = y1 };
                        POINT pt2 = new POINT { X = x2, Y = y2 };
                        ScreenToClient(targetHwnd, ref pt1);
                        ScreenToClient(targetHwnd, ref pt2);
                        var bgRes = BgDrag(Ok(
                            "hwnd", targetHwnd.ToInt64(),
                            "x1", pt1.X, "y1", pt1.Y,
                            "x2", pt2.X, "y2", pt2.Y,
                            "duration", duration,
                            "button", GetString(p, "button"),
                            "holdEndMs", GetInt(p, "holdEndMs", 30)
                        ));
                        bgRes["occluded"] = true;
                        bgRes["penetrated"] = true;
                        bgRes["occluder"] = hitTitle;
                        return bgRes;
                    }
                    else if (policy == "topmost_raise")
                    {
                        wasTopmost = (GetWindowLong(targetHwnd, -20) & 0x00000008) != 0;
                        if (!wasTopmost)
                        {
                            SetWindowPos(targetHwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0003);
                            raisedTopmost = true;
                            System.Threading.Thread.Sleep(20);
                        }
                    }
                    else if (policy == "skip_error")
                    {
                        throw new Exception("拖拽起点被窗口「" + hitTitle + "」遮挡，已触发防误触保护");
                    }
                }
            }
        }

        try
        {
            int startSeq = sequence;
            GuardInputTarget(targetHwnd, sequence);
            bool curve = GetBool(p, "curve", false);
            double moveDur = Math.Max(0, GetDouble(p, "moveDuration", 0));
            if (!MoveTo(x1, y1, moveDur, curve, targetHwnd)) throw new Exception("Windows rejected the drag start position input (SendInput)");
            System.Threading.Thread.Sleep(35);
            GuardInputTarget(targetHwnd, sequence);
            if (!Send(new[] { MouseInput(btn[0], 0, 0, 0) })) throw new Exception("Windows rejected the drag button-down input (SendInput)");
            System.Threading.Thread.Sleep(35);
            int steps = Math.Max(12, Math.Min(100, (int)(duration * 60)));
            double ddx = x2 - x1, ddy = y2 - y1;
            double ddist = Math.Sqrt(ddx * ddx + ddy * ddy);
            double dcx1 = x1 + ddx * 0.33, dcy1 = y1 + ddy * 0.33;
            double dcx2 = x1 + ddx * 0.66, dcy2 = y1 + ddy * 0.66;
            if (curve && ddist > 8.0)
            {
                double px = -ddy / ddist, py = ddx / ddist;
                double bow = Math.Min(36.0, Math.Max(3.0, ddist * (0.04 + NextRand() * 0.08))) * (NextRand() < 0.5 ? -1.0 : 1.0);
                dcx1 = x1 + ddx * 0.30 + px * bow;
                dcy1 = y1 + ddy * 0.30 + py * bow;
                dcx2 = x1 + ddx * 0.70 + px * bow * 0.6;
                dcy2 = y1 + ddy * 0.70 + py * bow * 0.6;
            }
            try
            {
                for (int i = 1; i <= steps; i++)
                {
                    GuardInputTarget(targetHwnd, startSeq);
                    double rawT = (double)i / steps;
                    int tx, ty;
                    if (i == steps) { tx = x2; ty = y2; }
                    else if (curve && ddist > 8.0)
                    {
                        double u = 1.0 - rawT;
                        tx = (int)Math.Round(u * u * u * x1 + 3.0 * u * u * rawT * dcx1 + 3.0 * u * rawT * rawT * dcx2 + rawT * rawT * rawT * x2);
                        ty = (int)Math.Round(u * u * u * y1 + 3.0 * u * u * rawT * dcy1 + 3.0 * u * rawT * rawT * dcy2 + rawT * rawT * rawT * y2);
                    }
                    else
                    {
                        tx = (int)(x1 + ddx * rawT);
                        ty = (int)(y1 + ddy * rawT);
                    }
                    if (!MoveTo(tx, ty, 0, false, targetHwnd))
                        throw new Exception("Windows rejected mouse movement during drag (SendInput)");
                    System.Threading.Thread.Sleep((int)Math.Max(5, duration * 1000 / steps));
                }
                int holdEndMs = Math.Max(20, Math.Min(2500, GetInt(p, "holdEndMs", 60)));
                if (holdEndMs > 60)
                {
                    int remain = holdEndMs;
                    while (remain > 0 && AbortInputSequence == startSeq)
                    {
                        int chunk = Math.Min(40, remain);
                        GuardInputTarget(targetHwnd, startSeq);
                        MoveTo(x2, y2, 0, false, targetHwnd);
                        System.Threading.Thread.Sleep(chunk);
                        remain -= chunk;
                    }
                }
                else
                {
                    System.Threading.Thread.Sleep(holdEndMs);
                }
                GuardInputTarget(targetHwnd, startSeq);
            }
            finally
            {
                // Release even when the target was destroyed mid-drag.
                if (!Send(new[] { MouseInput(btn[1], 0, 0, 0) })) throw new Exception("Windows rejected the drag button-up input (SendInput)");
            }
            return Ok("ok", true, "penetrated", raisedTopmost);
        }
        finally
        {
            if (raisedTopmost && !wasTopmost && IsWindow(targetHwnd))
            {
                SetWindowPos(targetHwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0003);
            }
            if (restoreBg)
            {
                if (hasOrigCursor) SetCursorPos(origCursor.X, origCursor.Y);
                if (targetHwnd != IntPtr.Zero && IsWindow(targetHwnd)) SendWindowToBack(targetHwnd);
                if (origFg != IntPtr.Zero && origFg != targetHwnd && IsWindow(origFg))
                {
                    SetForegroundWindow(origFg);
                }
            }
        }
    }

    private static Dictionary<string, object> Scroll(Dictionary<string, object> p)
    {
        GuardInputTarget(GetHwnd(p), AbortInputSequence);
        int amount = GetInt(p, "amount", 3);
        bool horizontal = GetBool(p, "horizontal", false);
        uint flag = horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
        Send(new[] { MouseInput(flag, 0, 0, amount * 120) });
        return Ok("ok", true);
    }

    private static int[] ResolveVk(string key)
    {
        string k = (key ?? "").Trim();
        if (k.Length == 0) return new[] { 0, 0, 0 };
        int vk;
        if (Vk.TryGetValue(k, out vk)) return new[] { vk, 0, 0 };
        if (k.Length == 1)
        {
            short vsc = VkKeyScanW(k[0]);
            if (vsc != -1)
            {
                int shifted = (vsc >> 8) & 0x01;
                return new[] { vsc & 0xFF, shifted, 1 };
            }
        }
        string low = k.ToLowerInvariant();
        if (low.Length >= 2 && low[0] == 'f')
        {
            int n;
            if (int.TryParse(low.Substring(1), out n) && n >= 1 && n <= 24) return new[] { 0x6F + n, 0, 0 };
        }
        return new[] { 0, 0, 0 };
    }

    private static INPUT KeyInputFor(int vk, bool up, bool useScancode)
    {
        uint flags = up ? KEYEVENTF_KEYUP : 0;
        if (useScancode)
        {
            int scan = (int)MapVirtualKeyW((uint)vk, 0);
            flags |= KEYEVENTF_SCANCODE;
            if (Extended.Contains(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            return KeyInput(0, scan, flags);
        }
        return KeyInput(vk, 0, flags);
    }

    private static bool KeyDown(int vk, bool useScancode) { return Send(new[] { KeyInputFor(vk, false, useScancode) }); }
    private static bool KeyUp(int vk, bool useScancode) { return Send(new[] { KeyInputFor(vk, true, useScancode) }); }

    private static Dictionary<string, object> KeyAction(Dictionary<string, object> p)
    {
        int sequence = AbortInputSequence;
        string key = GetString(p, "key").Trim();
        if (key.Length == 0) throw new Exception("按键不能为空");
        string mode = GetString(p, "mode");
        if (mode.Length == 0) mode = "tap";
        bool useSc = GetBool(p, "useScancode", true);
        int[] r = ResolveVk(key);
        int vk = r[0], shift = r[1];
        if (vk == 0) throw new Exception("无法识别按键: " + key);
        if (mode == "down")
        {
            GuardInputTarget(GetHwnd(p), sequence);
            if (shift != 0) KeyDown(0x10, useSc);
            KeyDown(vk, useSc);
        }
        else if (mode == "up")
        {
            KeyUp(vk, useSc);
            if (shift != 0) KeyUp(0x10, useSc);
        }
        else
        {
            int times = Math.Max(1, GetInt(p, "times", 1));
            double hold = Math.Max(0.01, GetDouble(p, "hold", 0.05));
            for (int i = 0; i < times; i++)
            {
                GuardInputTarget(GetHwnd(p), sequence);
                if (shift != 0) KeyDown(0x10, useSc);
                KeyDown(vk, useSc);
                System.Threading.Thread.Sleep((int)(hold * 1000));
                KeyUp(vk, useSc);
                if (shift != 0) KeyUp(0x10, useSc);
                System.Threading.Thread.Sleep(20);
            }
        }
        return Ok("ok", true);
    }

    private static Dictionary<string, object> Combo(Dictionary<string, object> p)
    {
        int sequence = AbortInputSequence;
        GuardInputTarget(GetHwnd(p), sequence);
        string combo = GetString(p, "combo").Trim();
        var parts = new List<string>();
        foreach (var part in combo.Split('+')) { if (part.Trim().Length > 0) parts.Add(part.Trim()); }
        if (parts.Count == 0) throw new Exception("组合键不能为空");
        bool useSc = GetBool(p, "useScancode", true);
        double hold = Math.Max(0.01, GetDouble(p, "hold", 0.06));
        if (parts.Count == 1)
        {
            return KeyAction(Ok("key", parts[0], "hold", hold, "useScancode", useSc, "hwnd", GetHwnd(p).ToInt64()));
        }
        var mods = new List<int>();
        for (int i = 0; i < parts.Count - 1; i++)
        {
            int mv = ResolveVk(parts[i])[0];
            if (mv == 0) throw new Exception("无法识别修饰键: " + parts[i]);
            mods.Add(mv);
        }
        int[] main = ResolveVk(parts[parts.Count - 1]);
        if (main[0] == 0) throw new Exception("无法识别按键: " + parts[parts.Count - 1]);
        var held = new List<int>();
        try
        {
            foreach (int m in mods)
            {
                GuardInputTarget(GetHwnd(p), sequence);
                KeyDown(m, useSc);
                held.Add(m);
                System.Threading.Thread.Sleep(10);
            }
            GuardInputTarget(GetHwnd(p), sequence);
            if (main[1] != 0) { KeyDown(0x10, useSc); held.Add(0x10); }
            KeyDown(main[0], useSc);
            held.Add(main[0]);
            System.Threading.Thread.Sleep((int)(hold * 1000));
        }
        finally
        {
            for (int i = held.Count - 1; i >= 0; i--) KeyUp(held[i], useSc);
        }
        return Ok("ok", true);
    }

    private static Dictionary<string, object> TypeText(Dictionary<string, object> p)
    {
        string text = GetString(p, "text");
        double interval = Math.Max(0, GetDouble(p, "interval", 0.01));
        bool useSc = GetBool(p, "useScancode", true);
        int sequence = AbortInputSequence;
        var events = new List<INPUT>();
        foreach (char ch in text)
        {
            if (ch == '\n') { events.Add(KeyInputFor(0x0D, false, useSc)); events.Add(KeyInputFor(0x0D, true, useSc)); continue; }
            if (ch == '\t') { events.Add(KeyInputFor(0x09, false, useSc)); events.Add(KeyInputFor(0x09, true, useSc)); continue; }
            byte[] units = Encoding.Unicode.GetBytes(ch.ToString());
            for (int i = 0; i < units.Length; i += 2)
            {
                int cu = units[i] | (units[i + 1] << 8);
                events.Add(KeyInput(0, cu, KEYEVENTF_UNICODE));
                events.Add(KeyInput(0, cu, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
        }
        for (int i = 0; i < events.Count; i += 40)
        {
            int n = Math.Min(40, events.Count - i);
            GuardInputTarget(GetHwnd(p), sequence);
            Send(events.GetRange(i, n).ToArray());
            System.Threading.Thread.Sleep((int)(interval * 1000 * n));
        }
        return Ok("ok", true);
    }

    private static Dictionary<string, object> CursorPos()
    {
        POINT p; GetCursorPos(out p);
        return Ok("x", p.X, "y", p.Y);
    }

    /* ───────────────────────── Background Win32 Messages & Occlusion Penetration ───────────────────────── */

    private const uint WM_ACTIVATE = 0x0006;
    private const uint WM_SETFOCUS = 0x0007;
    private const uint WM_SETCURSOR = 0x0020;
    private const uint WM_MOUSEACTIVATE = 0x0021;
    private const uint WM_NCACTIVATE = 0x0086;
    private const uint WM_KEYDOWN = 0x0100;
    private const uint WM_KEYUP = 0x0101;
    private const uint WM_CHAR = 0x0102;
    private const uint WM_SYSKEYDOWN = 0x0104;
    private const uint WM_SYSKEYUP = 0x0105;
    private const uint WM_MOUSEMOVE = 0x0200;
    private const uint WM_LBUTTONDOWN = 0x0201;
    private const uint WM_LBUTTONUP = 0x0202;
    private const uint WM_LBUTTONDBLCLK = 0x0203;
    private const uint WM_RBUTTONDOWN = 0x0204;
    private const uint WM_RBUTTONUP = 0x0205;
    private const uint WM_RBUTTONDBLCLK = 0x0206;
    private const uint WM_MBUTTONDOWN = 0x0207;
    private const uint WM_MBUTTONUP = 0x0208;
    private const uint WM_MBUTTONDBLCLK = 0x0209;
    private const uint WM_MOUSEWHEEL = 0x020A;
    private const uint WM_MOUSEHWHEEL = 0x020E;

    private static IntPtr MakeLParam(int lo, int hi)
    {
        return new IntPtr(((hi & 0xFFFF) << 16) | (lo & 0xFFFF));
    }

    private static IntPtr MakeKeyLParam(int vk, bool up)
    {
        uint scan = MapVirtualKeyW((uint)vk, 0) & 0xFF;
        uint lp = 1u | (scan << 16);
        if (Extended.Contains(vk)) lp |= (1u << 24);
        if (up) lp |= (1u << 30) | (1u << 31);
        return new IntPtr(unchecked((int)lp));
    }

    private static IntPtr ResolveDeepChild(IntPtr rootHwnd, int clientX, int clientY, out int localX, out int localY)
    {
        localX = clientX;
        localY = clientY;
        if (rootHwnd == IntPtr.Zero || !IsWindow(rootHwnd)) return rootHwnd;
        POINT rootScreen = new POINT { X = clientX, Y = clientY };
        ClientToScreen(rootHwnd, ref rootScreen);
        IntPtr cur = rootHwnd;
        POINT pt = new POINT { X = clientX, Y = clientY };
        for (int depth = 0; depth < 16; depth++)
        {
            IntPtr child = ChildWindowFromPointEx(cur, pt, 0x0007);
            if (child == IntPtr.Zero || child == cur) break;
            POINT screenPt = pt;
            ClientToScreen(cur, ref screenPt);
            POINT nextPt = screenPt;
            ScreenToClient(child, ref nextPt);
            cur = child;
            pt = nextPt;
        }
        // In Chromium/CEF windows (e.g. Google Play Games launcher), ChildWindowFromPointEx can hit
        // "Intermediate D3D Window" (rendering surface only) instead of the input-receiving
        // "Chrome_RenderWidgetHostHWND" sibling. Redirect when applicable.
        var clsSb = new StringBuilder(128);
        try { GetClassNameW(cur, clsSb, clsSb.Capacity); } catch { }
        string curCls = clsSb.ToString();
        if (curCls.IndexOf("Intermediate D3D", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            IntPtr renderHost = IntPtr.Zero;
            EnumChildWindows(rootHwnd, (ch, lp) =>
            {
                if (!IsWindowVisible(ch)) return true;
                var sb = new StringBuilder(128);
                try { GetClassNameW(ch, sb, sb.Capacity); } catch { }
                if (sb.ToString().IndexOf("Chrome_RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    RECT r;
                    if (GetWindowRect(ch, out r) && rootScreen.X >= r.Left && rootScreen.X <= r.Right && rootScreen.Y >= r.Top && rootScreen.Y <= r.Bottom)
                    {
                        renderHost = ch;
                        return false;
                    }
                }
                return true;
            }, IntPtr.Zero);
            if (renderHost != IntPtr.Zero)
            {
                POINT nextPt = rootScreen;
                ScreenToClient(renderHost, ref nextPt);
                cur = renderHost;
                pt = nextPt;
            }
        }
        localX = pt.X;
        localY = pt.Y;
        return cur;
    }

    private static void PostClickMessage(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp)
    {
        if (PostMessageW(hwnd, msg, wp, lp)) return;
        int code = Marshal.GetLastWin32Error();
        throw new InvalidOperationException("PostMessageW 失败 hwnd=" + hwnd.ToInt64() + " msg=0x" + msg.ToString("X")
            + " Win32=" + code + "，此前的消息可能已投递，请核对目标状态，勿补点");
    }

    private static void PostBgActivate(IntPtr root, IntPtr target, uint downMsg)
    {
        PostClickMessage(root, WM_NCACTIVATE, new IntPtr(1), IntPtr.Zero);
        PostClickMessage(root, WM_ACTIVATE, new IntPtr(2), IntPtr.Zero); // WA_CLICKACTIVE
        PostClickMessage(target, WM_MOUSEACTIVATE, root, MakeLParam(1, (int)downMsg)); // HTCLIENT
        if (target != root) PostClickMessage(target, WM_ACTIVATE, new IntPtr(2), IntPtr.Zero);
        PostClickMessage(target, WM_SETFOCUS, IntPtr.Zero, IntPtr.Zero);
    }

    private static IntPtr FindKeyboardTarget(IntPtr rootHwnd)
    {
        if (rootHwnd == IntPtr.Zero || !IsWindow(rootHwnd)) return rootHwnd;
        RECT cr;
        if (!GetClientRect(rootHwnd, out cr)) return rootHwnd;
        int cw = Math.Max(2, cr.Right - cr.Left);
        int ch = Math.Max(2, cr.Bottom - cr.Top);
        int lx, ly;
        return ResolveDeepChild(rootHwnd, cw / 2, ch / 2, out lx, out ly);
    }

    private static bool CheckOcclusion(IntPtr targetHwnd, int sx, int sy, out IntPtr hitRoot, out string hitTitle)
    {
        hitRoot = IntPtr.Zero;
        hitTitle = "";
        if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd)) return false;
        IntPtr hit = WindowFromPoint(new POINT { X = sx, Y = sy });
        if (hit == IntPtr.Zero) return false;
        hitRoot = GetAncestor(hit, 2); // GA_ROOT
        if (hitRoot == IntPtr.Zero) hitRoot = hit;
        if (hitRoot == targetHwnd) return false;
        int len = GetWindowTextLengthW(hitRoot);
        if (len > 0)
        {
            var sb = new StringBuilder(len + 2);
            GetWindowTextW(hitRoot, sb, sb.Capacity);
            hitTitle = sb.ToString();
        }
        if (hitTitle.Length == 0)
        {
            var cls = new StringBuilder(128);
            try { GetClassNameW(hitRoot, cls, cls.Capacity); } catch { }
            hitTitle = cls.ToString();
        }
        return true;
    }

    private static uint[] BgButtonMessages(string button, out int wParamMask)
    {
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "right": case "r":
                wParamMask = 0x0002; // MK_RBUTTON
                return new[] { WM_RBUTTONDOWN, WM_RBUTTONUP, WM_RBUTTONDBLCLK };
            case "middle": case "m":
                wParamMask = 0x0010; // MK_MBUTTON
                return new[] { WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MBUTTONDBLCLK };
            default:
                wParamMask = 0x0001; // MK_LBUTTON
                return new[] { WM_LBUTTONDOWN, WM_LBUTTONUP, WM_LBUTTONDBLCLK };
        }
    }

    private static Dictionary<string, object> BgClick(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台点击缺少有效窗口句柄");
        int cx = GetInt(p, "x", 0), cy = GetInt(p, "y", 0);
        double hold = Math.Max(0.01, GetDouble(p, "hold", 0.05));
        bool isDouble = GetBool(p, "double", false);
        bool activate = GetBool(p, "activate", true);
        int sequence = AbortInputSequence;
        int lx, ly;
        IntPtr target = ResolveDeepChild(root, cx, cy, out lx, out ly);
        int mk;
        uint[] msgs = BgButtonMessages(GetString(p, "button"), out mk);
        IntPtr lp = MakeLParam(lx, ly);

        int hoverSteps = Math.Max(0, Math.Min(6, GetInt(p, "hoverSteps", 0)));
        IntPtr fgBefore = GetForegroundWindow();
        POINT cursorBefore, cursorAfter;
        bool gotBefore = GetCursorPos(out cursorBefore);
        if (activate)
        {
            PostBgActivate(root, target, msgs[0]);
        }
        PostClickMessage(target, WM_SETCURSOR, target, MakeLParam(1, (int)WM_MOUSEMOVE));
        if (hoverSteps > 0)
        {
            int ox = (int)Math.Round((NextRand() - 0.5) * 32.0);
            int oy = (int)Math.Round((NextRand() - 0.5) * 32.0);
            if (Math.Abs(ox) < 6) ox = ox < 0 ? -10 : 10;
            if (Math.Abs(oy) < 6) oy = oy < 0 ? -10 : 10;
            for (int hs = 0; hs < hoverSteps; hs++)
            {
                double f = (double)(hoverSteps - hs) / (hoverSteps + 1);
                int hx = Math.Max(0, lx + (int)Math.Round(ox * f));
                int hy = Math.Max(0, ly + (int)Math.Round(oy * f));
                PostClickMessage(target, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(hx, hy));
                System.Threading.Thread.Sleep(8 + (int)(NextRand() * 10));
            }
        }
        bool fast = GetBool(p, "fast", false);
        int settleMs = GetInt(p, "settleMs", -1);
        int pre1 = settleMs >= 0 ? Math.Min(500, (int)Math.Round(settleMs * 0.7)) : (fast ? 8 : 28);
        int pre2 = settleMs >= 0 ? Math.Min(500, Math.Max(0, settleMs - pre1)) : (fast ? 4 : 12);
        // Settle cursor at target coordinates across at least one game/emulator frame before press.
        PostClickMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lp);
        if (pre1 > 0) System.Threading.Thread.Sleep(pre1);
        PostClickMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lp);
        PostClickMessage(target, WM_SETCURSOR, target, MakeLParam(1, (int)msgs[0]));
        if (pre2 > 0) System.Threading.Thread.Sleep(pre2);
        // Ensure hold duration spans multiple frames in Android VM / Unity games (minimum 85ms default, 25ms in fast mode).
        int minHoldMs = fast ? 25 : 85;
        int holdMs = Math.Max(minHoldMs, (int)Math.Round(hold * 1000));
        int halfHold = holdMs / 2;
        GuardInputTarget(root, sequence);
        PostClickMessage(target, msgs[0], new IntPtr(mk), lp);
        try
        {
            System.Threading.Thread.Sleep(halfHold);
            PostClickMessage(target, WM_MOUSEMOVE, new IntPtr(mk), lp);
            System.Threading.Thread.Sleep(Math.Max(5, holdMs - halfHold));
        }
        finally { PostClickMessage(target, msgs[1], IntPtr.Zero, lp); }
        int postMs = fast ? 5 : 15;
        if (postMs > 0) System.Threading.Thread.Sleep(postMs);
        if (isDouble)
        {
            int doubleGapMs = Math.Max(10, Math.Min(500, GetInt(p, "doubleGapMs", fast ? 25 : 40)));
            System.Threading.Thread.Sleep(doubleGapMs);
            GuardInputTarget(root, sequence);
            PostClickMessage(target, msgs[2], new IntPtr(mk), lp);
            try { System.Threading.Thread.Sleep(holdMs); }
            finally { PostClickMessage(target, msgs[1], IntPtr.Zero, lp); }
        }
        // Endpoint samples only. The recipient can process messages after this return.
        IntPtr fgAfter = GetForegroundWindow();
        bool gotAfter = GetCursorPos(out cursorAfter);
        return Ok("ok", true, "mode", "background_msg", "rootHwnd", root.ToInt64(),
            "targetHwnd", target.ToInt64(), "localX", lx, "localY", ly,
            "activate", activate, "posted", true, "effect", "unverified",
            "foregroundBefore", fgBefore == IntPtr.Zero ? null : (object)fgBefore.ToInt64(),
            "foregroundAfter", fgAfter == IntPtr.Zero ? null : (object)fgAfter.ToInt64(),
            "foregroundChanged", fgBefore == IntPtr.Zero || fgAfter == IntPtr.Zero ? null : (object)(fgBefore != fgAfter),
            "cursorBefore", gotBefore ? Ok("x", cursorBefore.X, "y", cursorBefore.Y) : null,
            "cursorAfter", gotAfter ? Ok("x", cursorAfter.X, "y", cursorAfter.Y) : null,
            "cursorChanged", gotBefore && gotAfter ? (object)(cursorBefore.X != cursorAfter.X || cursorBefore.Y != cursorAfter.Y) : null);
    }

    private static Dictionary<string, object> BgMove(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台移动缺少有效窗口句柄");
        int cx = GetInt(p, "x", 0), cy = GetInt(p, "y", 0);
        int lx, ly;
        IntPtr target = ResolveDeepChild(root, cx, cy, out lx, out ly);
        PostMessageW(target, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(lx, ly));
        return Ok("ok", true, "mode", "background_msg", "localX", lx, "localY", ly);
    }

    private static Dictionary<string, object> BgDrag(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台拖拽缺少有效窗口句柄");
        int x1 = GetInt(p, "x1", 0), y1 = GetInt(p, "y1", 0);
        int x2 = GetInt(p, "x2", 0), y2 = GetInt(p, "y2", 0);
        double duration = Math.Max(0.05, GetDouble(p, "duration", 0.35));
        int lx1, ly1;
        IntPtr target = ResolveDeepChild(root, x1, y1, out lx1, out ly1);
        POINT s2 = new POINT { X = x2, Y = y2 };
        ClientToScreen(root, ref s2);
        ScreenToClient(target, ref s2);
        int lx2 = s2.X, ly2 = s2.Y;
        int mk;
        uint[] msgs = BgButtonMessages(GetString(p, "button"), out mk);

        PostBgActivate(root, target, msgs[0]);
        PostMessageW(target, WM_SETCURSOR, target, MakeLParam(1, (int)WM_MOUSEMOVE));
        PostMessageW(target, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(lx1, ly1));
        System.Threading.Thread.Sleep(28);
        PostMessageW(target, WM_SETCURSOR, target, MakeLParam(1, (int)msgs[0]));
        System.Threading.Thread.Sleep(12);
        PostMessageW(target, msgs[0], new IntPtr(mk), MakeLParam(lx1, ly1));
        System.Threading.Thread.Sleep(40);
        int steps = Math.Max(10, Math.Min(80, (int)(duration * 60)));
        try
        {
            for (int i = 1; i <= steps; i++)
            {
                double t = (double)i / steps;
                int px = (int)Math.Round(lx1 + (lx2 - lx1) * t);
                int py = (int)Math.Round(ly1 + (ly2 - ly1) * t);
                PostMessageW(target, WM_MOUSEMOVE, new IntPtr(mk), MakeLParam(px, py));
                System.Threading.Thread.Sleep((int)Math.Max(4, duration * 1000 / steps));
            }
            int holdEndMs = Math.Max(20, Math.Min(2500, GetInt(p, "holdEndMs", 30)));
            if (holdEndMs > 30)
            {
                int remain = holdEndMs;
                while (remain > 0)
                {
                    int chunk = Math.Min(45, remain);
                    PostMessageW(target, WM_MOUSEMOVE, new IntPtr(mk), MakeLParam(lx2, ly2));
                    System.Threading.Thread.Sleep(chunk);
                    remain -= chunk;
                }
            }
            else
            {
                System.Threading.Thread.Sleep(holdEndMs);
            }
        }
        finally
        {
            PostMessageW(target, msgs[1], IntPtr.Zero, MakeLParam(lx2, ly2));
        }
        return Ok("ok", true, "mode", "background_msg");
    }

    private static Dictionary<string, object> BgScroll(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台滚轮缺少有效窗口句柄");
        RECT cr; GetClientRect(root, out cr);
        int cx = p.ContainsKey("x") ? GetInt(p, "x", 0) : Math.Max(1, (cr.Right - cr.Left) / 2);
        int cy = p.ContainsKey("y") ? GetInt(p, "y", 0) : Math.Max(1, (cr.Bottom - cr.Top) / 2);
        int lx, ly;
        IntPtr target = ResolveDeepChild(root, cx, cy, out lx, out ly);
        POINT sp = new POINT { X = cx, Y = cy };
        ClientToScreen(root, ref sp);
        int amount = GetInt(p, "amount", 3);
        bool horizontal = GetBool(p, "horizontal", false);
        IntPtr wp = new IntPtr(unchecked((amount * 120) << 16));
        PostMessageW(target, horizontal ? WM_MOUSEHWHEEL : WM_MOUSEWHEEL, wp, MakeLParam(sp.X, sp.Y));
        return Ok("ok", true, "mode", "background_msg");
    }

    private static Dictionary<string, object> BgKeyAction(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台按键缺少有效窗口句柄");
        string key = GetString(p, "key").Trim();
        if (key.Length == 0) throw new Exception("按键不能为空");
        string mode = GetString(p, "mode");
        if (mode.Length == 0) mode = "tap";
        int[] r = ResolveVk(key);
        int vk = r[0];
        if (vk == 0) throw new Exception("无法识别按键: " + key);
        IntPtr target = FindKeyboardTarget(root);
        uint downMsg = (vk == 0x12) ? WM_SYSKEYDOWN : WM_KEYDOWN;
        uint upMsg = (vk == 0x12) ? WM_SYSKEYUP : WM_KEYUP;

        if (mode == "down")
        {
            PostMessageW(target, downMsg, new IntPtr(vk), MakeKeyLParam(vk, false));
        }
        else if (mode == "up")
        {
            PostMessageW(target, upMsg, new IntPtr(vk), MakeKeyLParam(vk, true));
        }
        else
        {
            int times = Math.Max(1, GetInt(p, "times", 1));
            double hold = Math.Max(0.01, GetDouble(p, "hold", 0.05));
            for (int i = 0; i < times; i++)
            {
                PostMessageW(target, downMsg, new IntPtr(vk), MakeKeyLParam(vk, false));
                System.Threading.Thread.Sleep((int)(hold * 1000));
                PostMessageW(target, upMsg, new IntPtr(vk), MakeKeyLParam(vk, true));
                if (i + 1 < times) System.Threading.Thread.Sleep(20);
            }
        }
        return Ok("ok", true, "mode", "background_msg", "targetHwnd", target.ToInt64());
    }

    private static Dictionary<string, object> BgCombo(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台组合键缺少有效窗口句柄");
        string combo = GetString(p, "combo").Trim();
        var parts = new List<string>();
        foreach (var part in combo.Split('+')) { if (part.Trim().Length > 0) parts.Add(part.Trim()); }
        if (parts.Count == 0) throw new Exception("组合键不能为空");
        double hold = Math.Max(0.01, GetDouble(p, "hold", 0.06));
        if (parts.Count == 1)
        {
            return BgKeyAction(Ok("hwnd", root.ToInt64(), "key", parts[0], "hold", hold));
        }
        var mods = new List<int>();
        bool hasAlt = false;
        for (int i = 0; i < parts.Count - 1; i++)
        {
            int mv = ResolveVk(parts[i])[0];
            if (mv == 0) throw new Exception("无法识别修饰键: " + parts[i]);
            if (mv == 0x12) hasAlt = true;
            mods.Add(mv);
        }
        int mainVk = ResolveVk(parts[parts.Count - 1])[0];
        if (mainVk == 0) throw new Exception("无法识别按键: " + parts[parts.Count - 1]);
        IntPtr target = FindKeyboardTarget(root);
        foreach (int m in mods)
        {
            PostMessageW(target, m == 0x12 ? WM_SYSKEYDOWN : WM_KEYDOWN, new IntPtr(m), MakeKeyLParam(m, false));
            System.Threading.Thread.Sleep(10);
        }
        PostMessageW(target, hasAlt ? WM_SYSKEYDOWN : WM_KEYDOWN, new IntPtr(mainVk), MakeKeyLParam(mainVk, false));
        System.Threading.Thread.Sleep((int)(hold * 1000));
        PostMessageW(target, hasAlt ? WM_SYSKEYUP : WM_KEYUP, new IntPtr(mainVk), MakeKeyLParam(mainVk, true));
        for (int i = mods.Count - 1; i >= 0; i--)
        {
            int m = mods[i];
            PostMessageW(target, m == 0x12 ? WM_SYSKEYUP : WM_KEYUP, new IntPtr(m), MakeKeyLParam(m, true));
            System.Threading.Thread.Sleep(10);
        }
        return Ok("ok", true, "mode", "background_msg");
    }

    private static Dictionary<string, object> BgTypeText(Dictionary<string, object> p)
    {
        IntPtr root = GetHwnd(p);
        if (root == IntPtr.Zero || !IsWindow(root)) throw new Exception("后台文本输入缺少有效窗口句柄");
        string text = GetString(p, "text");
        double interval = Math.Max(0, GetDouble(p, "interval", 0.01));
        IntPtr target = FindKeyboardTarget(root);
        foreach (char ch in text)
        {
            if (ch == '\n')
            {
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x0D), MakeKeyLParam(0x0D, false));
                PostMessageW(target, WM_KEYUP, new IntPtr(0x0D), MakeKeyLParam(0x0D, true));
            }
            else if (ch == '\t')
            {
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x09), MakeKeyLParam(0x09, false));
                PostMessageW(target, WM_KEYUP, new IntPtr(0x09), MakeKeyLParam(0x09, true));
            }
            else
            {
                PostMessageW(target, WM_CHAR, new IntPtr((int)ch), IntPtr.Zero);
            }
            if (interval > 0.001) System.Threading.Thread.Sleep((int)(interval * 1000));
        }
        return Ok("ok", true, "mode", "background_msg");
    }

    /* ───────────────────────── Clipboard ───────────────────────── */

    private const uint CF_UNICODETEXT = 13;
    private const uint GMEM_MOVEABLE = 0x0002;

    [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("user32.dll")] private static extern bool EmptyClipboard();
    [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint uFormat);
    [DllImport("user32.dll")] private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr hMem);

    private static string GetClipboard()
    {
        for (int i = 0; i < 8; i++)
        {
            if (OpenClipboard(IntPtr.Zero))
            {
                try
                {
                    IntPtr handle = GetClipboardData(CF_UNICODETEXT);
                    if (handle == IntPtr.Zero) return "";
                    IntPtr ptr = GlobalLock(handle);
                    if (ptr == IntPtr.Zero) return "";
                    try { return Marshal.PtrToStringUni(ptr) ?? ""; }
                    finally { GlobalUnlock(handle); }
                }
                finally { CloseClipboard(); }
            }
            System.Threading.Thread.Sleep(20);
        }
        return "";
    }

    private static bool SetClipboard(string text)
    {
        byte[] bytes = Encoding.Unicode.GetBytes((text ?? "") + "\0");
        for (int i = 0; i < 8; i++)
        {
            if (OpenClipboard(IntPtr.Zero))
            {
                try
                {
                    EmptyClipboard();
                    IntPtr handle = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                    if (handle == IntPtr.Zero) return false;
                    IntPtr ptr = GlobalLock(handle);
                    if (ptr == IntPtr.Zero) return false;
                    Marshal.Copy(bytes, 0, ptr, bytes.Length);
                    GlobalUnlock(handle);
                    return SetClipboardData(CF_UNICODETEXT, handle) != IntPtr.Zero;
                }
                finally { CloseClipboard(); }
            }
            System.Threading.Thread.Sleep(20);
        }
        return false;
    }
}
