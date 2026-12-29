using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace MeoChildSessionHost
{
    /// <summary>
    /// Mutes / unmutes this host process's own WASAPI render sessions.
    /// The RDP ActiveX plays the child session's audio inside this process, so muting our
    /// own session silences the preview without touching the game's audio inside the
    /// child session (meo.audio capture there keeps working).
    /// </summary>
    internal static class ProcessAudioMute
    {
        private const int eRender = 0;
        private const uint DEVICE_STATE_ACTIVE = 0x1;
        private const int CLSCTX_ALL = 0x17;

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        private class MMDeviceEnumeratorCom { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint stateMask, out IMMDeviceCollection devices);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out uint count);
            [PreserveSig] int Item(uint index, out IMMDevice device);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        }

        [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionManager2
        {
            [PreserveSig] int GetAudioSessionControl(IntPtr sessionGuid, int streamFlags, out IntPtr control);
            [PreserveSig] int GetSimpleAudioVolume(IntPtr sessionGuid, int streamFlags, out IntPtr volume);
            [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
        }

        [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionEnumerator
        {
            [PreserveSig] int GetCount(out int count);
            [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
        }

        [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionControl2
        {
            // IAudioSessionControl
            [PreserveSig] int GetState(out int state);
            [PreserveSig] int GetDisplayName(out IntPtr name);
            [PreserveSig] int SetDisplayName(IntPtr name, IntPtr eventContext);
            [PreserveSig] int GetIconPath(out IntPtr path);
            [PreserveSig] int SetIconPath(IntPtr path, IntPtr eventContext);
            [PreserveSig] int GetGroupingParam(out Guid groupingParam);
            [PreserveSig] int SetGroupingParam(IntPtr groupingParam, IntPtr eventContext);
            [PreserveSig] int RegisterAudioSessionNotification(IntPtr client);
            [PreserveSig] int UnregisterAudioSessionNotification(IntPtr client);
            // IAudioSessionControl2
            [PreserveSig] int GetSessionIdentifier(out IntPtr id);
            [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
            [PreserveSig] int GetProcessId(out uint pid);
        }

        [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface ISimpleAudioVolume
        {
            [PreserveSig] int SetMasterVolume(float level, ref Guid eventContext);
            [PreserveSig] int GetMasterVolume(out float level);
            [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid eventContext);
            [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        }

        /// <summary>Apply mute state to every render session owned by this process. Returns sessions touched.</summary>
        public static int Apply(bool mute)
        {
            int touched = 0;
            uint myPid = (uint)Process.GetCurrentProcess().Id;
            IMMDeviceEnumerator enumerator = null;
            try
            {
                enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
                IMMDeviceCollection devices;
                if (enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, out devices) != 0 || devices == null) return 0;
                uint devCount;
                devices.GetCount(out devCount);
                Guid iidMgr = typeof(IAudioSessionManager2).GUID;
                for (uint d = 0; d < devCount; d++)
                {
                    IMMDevice dev = null;
                    try
                    {
                        if (devices.Item(d, out dev) != 0 || dev == null) continue;
                        object mgrObj;
                        if (dev.Activate(ref iidMgr, CLSCTX_ALL, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) continue;
                        var mgr = (IAudioSessionManager2)mgrObj;
                        IAudioSessionEnumerator sessions;
                        if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) continue;
                        int n;
                        sessions.GetCount(out n);
                        for (int i = 0; i < n; i++)
                        {
                            object s;
                            if (sessions.GetSession(i, out s) != 0 || s == null) continue;
                            try
                            {
                                var ctl = s as IAudioSessionControl2;
                                uint pid;
                                if (ctl == null || ctl.GetProcessId(out pid) != 0 || pid != myPid) continue;
                                var vol = s as ISimpleAudioVolume;
                                if (vol == null) continue;
                                bool cur;
                                if (vol.GetMute(out cur) == 0 && cur == mute) { touched++; continue; }
                                Guid ctx = Guid.Empty;
                                if (vol.SetMute(mute, ref ctx) == 0) touched++;
                            }
                            finally { Marshal.ReleaseComObject(s); }
                        }
                        Marshal.ReleaseComObject(sessions);
                        Marshal.ReleaseComObject(mgrObj);
                    }
                    catch { }
                    finally { if (dev != null) Marshal.ReleaseComObject(dev); }
                }
                Marshal.ReleaseComObject(devices);
            }
            catch { }
            finally { if (enumerator != null) Marshal.ReleaseComObject(enumerator); }
            return touched;
        }
    }
}
