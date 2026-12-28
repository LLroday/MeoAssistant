using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

internal static partial class Program
{
    /* ───────────────── GAP-144: WASAPI Target Process Audio Mute Control ───────────────── */
    // Pure COM interop via IAudioSessionManager2 + ISimpleAudioVolume (zero external dependencies).

    private static readonly Guid IID_IAudioSessionManager2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        int GetAudioSessionControl(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr SessionControl);
        int GetSimpleAudioVolume(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr AudioVolume);
        int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
        int RegisterSessionNotification(IntPtr SessionNotification);
        int UnregisterSessionNotification(IntPtr SessionNotification);
        int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionID, IntPtr duckNotification);
        int UnregisterDuckNotification(IntPtr duckNotification);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        int GetCount(out int SessionCount);
        int GetSession(int SessionCount, out IAudioSessionControl2 Session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        // IAudioSessionControl (slots 3..11)
        int GetState(out int pRetVal);
        int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        int GetGroupingParam(out Guid pRetVal);
        int SetGroupingParam(ref Guid Override, ref Guid EventContext);
        int RegisterAudioSessionNotification(IntPtr NewNotifications);
        int UnregisterAudioSessionNotification(IntPtr NewNotifications);
        // IAudioSessionControl2 (slots 12..16)
        int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int GetProcessId(out uint pRetVal);
        int IsSystemSoundsSession();
        int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume
    {
        int SetMasterVolume(float fLevel, ref Guid EventContext);
        int GetMasterVolume(out float pfLevel);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid EventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
    }

    private static uint ResolveTargetAudioPid(Dictionary<string, object> p)
    {
        int pidVal = GetInt(p, "pid", 0);
        if (pidVal > 0) return (uint)pidVal;
        IntPtr hwnd = GetHwnd(p);
        if (hwnd != IntPtr.Zero && IsWindow(hwnd))
        {
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid > 0) return pid;
        }
        return 0;
    }

    private static Dictionary<string, object> ProcessMuteInternal(uint targetPid, bool setMute, bool desiredMute, float? desiredVolume)
    {
        if (targetPid == 0) throw new Exception("进程静音控制缺少有效的 pid 或 hwnd");

        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        IAudioSessionManager2 mgr = null;
        IAudioSessionEnumerator sessionEnum = null;
        try
        {
            var enumType = Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator);
            enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumType);
            int hr = 0;
            try
            {
                hr = enumerator.GetDefaultAudioEndpoint(0 /* eRender */, 1 /* eMultimedia */, out device);
            }
            catch (COMException cex)
            {
                hr = cex.ErrorCode;
                device = null;
            }
            if (hr < 0 || device == null)
            {
                return Ok("ok", true, "found", false, "pid", (long)targetPid, "matchedSessions", 0, "muted", false, "reason", "no_render_device");
            }

            Guid iidMgr = IID_IAudioSessionManager2;
            object mgrObj;
            hr = device.Activate(ref iidMgr, 23 /* CLSCTX_ALL */, IntPtr.Zero, out mgrObj);
            if (hr < 0 || mgrObj == null) throw new Exception("无法激活 IAudioSessionManager2: 0x" + hr.ToString("X8"));
            mgr = (IAudioSessionManager2)mgrObj;

            hr = mgr.GetSessionEnumerator(out sessionEnum);
            if (hr < 0 || sessionEnum == null) throw new Exception("无法枚举音频会话: 0x" + hr.ToString("X8"));

            int count;
            sessionEnum.GetCount(out count);
            int matched = 0;
            bool previousMuted = false;
            bool currentMuted = false;
            float previousVolume = 1.0f;
            float currentVolume = 1.0f;
            Guid ctxGuid = Guid.Empty;

            for (int i = 0; i < count; i++)
            {
                IAudioSessionControl2 ctl = null;
                try
                {
                    if (sessionEnum.GetSession(i, out ctl) < 0 || ctl == null) continue;
                    uint spid;
                    if (ctl.GetProcessId(out spid) < 0 || spid != targetPid) continue;
                    var vol = ctl as ISimpleAudioVolume;
                    if (vol == null) continue;

                    bool wasMuted;
                    float wasVol;
                    vol.GetMute(out wasMuted);
                    vol.GetMasterVolume(out wasVol);
                    if (matched == 0)
                    {
                        previousMuted = wasMuted;
                        previousVolume = wasVol;
                    }
                    if (setMute)
                    {
                        vol.SetMute(desiredMute, ref ctxGuid);
                        if (desiredVolume.HasValue)
                        {
                            float clamped = Math.Max(0.0f, Math.Min(1.0f, desiredVolume.Value));
                            vol.SetMasterVolume(clamped, ref ctxGuid);
                        }
                    }
                    vol.GetMute(out currentMuted);
                    vol.GetMasterVolume(out currentVolume);
                    matched++;
                }
                finally
                {
                    if (ctl != null) Marshal.ReleaseComObject(ctl);
                }
            }

            return Ok(
                "ok", true,
                "found", matched > 0,
                "pid", (long)targetPid,
                "matchedSessions", matched,
                "previousMuted", previousMuted,
                "muted", matched > 0 ? currentMuted : false,
                "previousVolume", Math.Round(previousVolume, 4),
                "volume", Math.Round(matched > 0 ? currentVolume : 1.0f, 4)
            );
        }
        finally
        {
            if (sessionEnum != null) Marshal.ReleaseComObject(sessionEnum);
            if (mgr != null) Marshal.ReleaseComObject(mgr);
            if (device != null) Marshal.ReleaseComObject(device);
            if (enumerator != null) Marshal.ReleaseComObject(enumerator);
        }
    }

    private static Dictionary<string, object> AudioSetProcessMuteRpc(Dictionary<string, object> p)
    {
        uint pid = ResolveTargetAudioPid(p);
        bool muted = GetBool(p, "muted", true);
        float? vol = null;
        if (p != null && p.ContainsKey("volume") && p["volume"] != null)
        {
            vol = (float)GetDouble(p, "volume", 1.0);
        }
        return ProcessMuteInternal(pid, true, muted, vol);
    }

    private static Dictionary<string, object> AudioGetProcessMuteRpc(Dictionary<string, object> p)
    {
        uint pid = ResolveTargetAudioPid(p);
        return ProcessMuteInternal(pid, false, false, null);
    }
}
