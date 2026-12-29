using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace MeoChildSessionHost
{
    /// <summary>
    /// Stops the in-process RDP ActiveX client from moving the real (main-session) cursor.
    ///
    /// When automation inside the child session moves its cursor, the RDP server sends a
    /// pointer-position update and the client applies it with user32!SetCursorPos. With the
    /// preview window visible, that teleports the user's cursor even while the preview is
    /// "view only" and not in the foreground. While blocked, SetCursorPos /
    /// SetPhysicalCursorPos in THIS process are patched to "return TRUE" without moving
    /// anything; other processes are unaffected (the patched code page is copy-on-write).
    /// Unblocking restores the original bytes.
    /// </summary>
    internal static class CursorSyncGuard
    {
        private static readonly string[] Functions = { "SetCursorPos", "SetPhysicalCursorPos" };
        // mov eax, 1 ; ret
        private static readonly byte[] Stub = { 0xB8, 0x01, 0x00, 0x00, 0x00, 0xC3 };

        private static readonly object Sync = new object();
        private static readonly Dictionary<long, byte[]> Original = new Dictionary<long, byte[]>();
        private static bool _blocked;

        private static string _lastError = "";

        public static bool Blocked { get { lock (Sync) return _blocked; } }
        public static string LastError { get { return _lastError; } private set { _lastError = value ?? ""; } }

        /// <summary>Returns true when the requested state is in effect.</summary>
        public static bool Apply(bool block)
        {
            lock (Sync)
            {
                if (block == _blocked) return true;
                try
                {
                    IntPtr user32 = GetModuleHandle("user32.dll");
                    if (user32 == IntPtr.Zero) user32 = LoadLibrary("user32.dll");
                    if (user32 == IntPtr.Zero) throw new InvalidOperationException("user32.dll not loaded");

                    var targets = new List<IntPtr>();
                    foreach (var name in Functions)
                    {
                        IntPtr p = GetProcAddress(user32, name);
                        if (p != IntPtr.Zero && !targets.Contains(p)) targets.Add(p);
                    }
                    if (targets.Count == 0) throw new InvalidOperationException("SetCursorPos not found");

                    foreach (var target in targets)
                    {
                        if (block)
                        {
                            var saved = new byte[Stub.Length];
                            Marshal.Copy(target, saved, 0, saved.Length);
                            Original[target.ToInt64()] = saved;
                            WriteCode(target, Stub);
                        }
                        else
                        {
                            byte[] saved;
                            if (Original.TryGetValue(target.ToInt64(), out saved))
                            {
                                WriteCode(target, saved);
                                Original.Remove(target.ToInt64());
                            }
                        }
                    }
                    _blocked = block;
                    LastError = "";
                    return true;
                }
                catch (Exception ex)
                {
                    LastError = ex.Message;
                    return false;
                }
            }
        }

        private static void WriteCode(IntPtr target, byte[] bytes)
        {
            uint oldProtect;
            if (!VirtualProtect(target, (UIntPtr)bytes.Length, PAGE_EXECUTE_READWRITE, out oldProtect))
                throw new InvalidOperationException("VirtualProtect failed: " + Marshal.GetLastWin32Error());
            try
            {
                Marshal.Copy(bytes, 0, target, bytes.Length);
            }
            finally
            {
                uint ignored;
                VirtualProtect(target, (UIntPtr)bytes.Length, oldProtect, out ignored);
                FlushInstructionCache(GetCurrentProcess(), target, (UIntPtr)bytes.Length);
            }
        }

        private const uint PAGE_EXECUTE_READWRITE = 0x40;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandle(string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadLibrary(string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi)]
        private static extern IntPtr GetProcAddress(IntPtr module, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool VirtualProtect(IntPtr address, UIntPtr size, uint newProtect, out uint oldProtect);

        [DllImport("kernel32.dll")]
        private static extern bool FlushInstructionCache(IntPtr process, IntPtr address, UIntPtr size);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
    }
}
