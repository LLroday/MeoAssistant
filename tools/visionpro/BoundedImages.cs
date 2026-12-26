using System;
using System.Collections.Generic;
using OpenCvSharp;

namespace MeoVisionPro
{
    internal static partial class Program
    {
        private const long MaxProbeBudgetBytes = 32L * 1024L * 1024L;
        private const int MaxProbeCount = 8;

        // O(n) on tiny queues. Reset and replacement must remove old positions,
        // including positions of a slot that is immediately reused.
        private static void RemovePosition(Queue<string> order, string key)
        {
            for (int n = order.Count; n > 0; --n)
            {
                var prior = order.Dequeue();
                if (prior != key) order.Enqueue(prior);
            }
        }

        private static long ProbeBytes(Dictionary<string, Mat> cache)
        {
            long sum = 0;
            foreach (var item in cache)
                sum += item.Value.Total() * item.Value.ElemSize() + item.Key.Length * 2L;
            return sum;
        }

        private static void ResetProbe(Dictionary<string, Mat> cache, Queue<string> order, string key)
        {
            if (cache.Remove(key, out var mat)) mat.Dispose();
            RemovePosition(order, key);
        }

        private static void StoreLruMat(Dictionary<string, Mat> cache, Queue<string> order, string slot, Mat frame)
        {
            long needed = frame.Total() * frame.ElemSize() + slot.Length * 2L;
            if (needed > MaxProbeBudgetBytes) throw new Exception("probe frame exceeds byte budget; reduce scale");
            cache.TryGetValue(slot, out var prior);
            RemovePosition(order, slot);
            var target = prior ?? new Mat();
            try
            {
                // OpenCV reuses the allocation when dimensions and pixel type match.
                frame.CopyTo(target);
                cache[slot] = target;
                order.Enqueue(slot);
            }
            catch
            {
                target.Dispose();
                cache.Remove(slot);
                throw;
            }
            while (cache.Count > MaxProbeCount || ProbeBytes(cache) > MaxProbeBudgetBytes)
            {
                var oldest = order.Dequeue();
                cache.Remove(oldest, out var removed);
                removed.Dispose();
            }
        }

        // GetFeature adds gray and gradient channels lazily. Account for them
        // before allocating, preserving the source borrowed by the current call.
        private static void ReserveSource(CachedImage image, long extraBytes)
        {
            var key = image.Key;
            if (key == null) return;
            if (image.EstimatedBytes + key.Length * 2L + extraBytes > MaxSourceBudgetBytes)
                throw new Exception("source image exceeds byte budget; reduce resolution");
            RemovePosition(SourceOrder, key);
            SourceOrder.Enqueue(key);
            while (SourceCache.Count > MaxSourceCount || EstimateSourceCacheBytes() + extraBytes > MaxSourceBudgetBytes)
            {
                var oldest = SourceOrder.Dequeue();
                SourceCache.Remove(oldest, out var removed);
                removed.Dispose();
            }
        }

        private static CachedImage CacheSource(string key, Mat bgr)
        {
            var entry = new CachedImage { Key = key, Bgr = bgr };
            if (entry.EstimatedBytes + key.Length * 2L > MaxSourceBudgetBytes)
            {
                entry.Dispose();
                throw new Exception("source image exceeds byte budget; reduce resolution");
            }
            if (SourceCache.Remove(key, out var previous)) previous.Dispose();
            SourceCache[key] = entry;
            ReserveSource(entry, 0);
            return entry;
        }
    }
}
