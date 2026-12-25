using System;
using System.Collections.Generic;

internal static partial class Program
{
    // Template registrations are explicit. Never evict a live sensor's dependency.
    private const int MaxAudioTemplates = 128;
    private const long MaxAudioTemplateBytes = 128 * 1024;
    private const int MaxAudioSlots = 128;
    private const int MaxAudioKeyLength = 128;
    private static long _audioTemplateBytes;

    // Only the serialized RPC loop reads these workspaces. The WASAPI writer owns the ring.
    private static float[] _audioWindow;
    private static double[] _audioReal, _audioImag;

    private static long AudioTemplateSize(AudioTemplateEntry entry)
    {
        return 128L + entry.Key.Length * sizeof(char) + entry.FeatureVec.LongLength * sizeof(double);
    }

    private static void StoreAudioTemplate(string key, int sr, int slices, double[] features)
    {
        var item = new AudioTemplateEntry { Key = key, SampleRate = sr, FrameCount = slices, FeatureVec = features };
        lock (AudioLock)
        {
            AudioTemplateEntry old;
            bool replacing = AudioTemplates.TryGetValue(key, out old);
            long bytes = _audioTemplateBytes + AudioTemplateSize(item) - (replacing ? AudioTemplateSize(old) : 0);
            if (key.Length > MaxAudioKeyLength || (!replacing && AudioTemplates.Count >= MaxAudioTemplates) || bytes > MaxAudioTemplateBytes)
                throw new Exception("audio_template_budget: templateKey 最多 128 字符，模板最多 128 项、128 KiB，请复用已有键或清理缓存");
            if (replacing) AudioTemplates.Remove(key);
            AudioTemplates.Add(key, item);
            _audioTemplateBytes = bytes;
        }
    }

    private static void CheckAudioSlot(Dictionary<string, AudioSlotEma> slots, string key)
    {
        if (key.Length > MaxAudioKeyLength || (slots.Count >= MaxAudioSlots && !slots.ContainsKey(key)))
            throw new Exception("audio_slot_budget: slot 最多 128 字符，每类最多 128 个槽，请复用槽名或调用 meo.audio.reset()");
    }

    private static int TrimAudioMemory(bool clearCaches)
    {
        lock (AudioLock)
        {
            _audioWindow = null;
            _audioReal = _audioImag = null;
            if (!clearCaches) return 0;
            int count = AudioTemplates.Count;
            AudioTemplates.Clear();
            _audioTemplateBytes = 0;
            AudioRmsSlots.Clear();
            AudioBandSlots.Clear();
            return count;
        }
    }
}
