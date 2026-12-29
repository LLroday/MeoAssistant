using System;
using System.IO;
using System.Text;

internal static partial class Program
{
    private const int ImportScratchLimit = 32 * 1024 * 1024;
    // Imports, memory_stats and trim run on the synchronous dispatcher.
    // Decode before reading another request. Never retain this array in a bitmap.
    private static byte[] _importScratch;

    // One reader owns stdin, including any bytes read ahead beyond a JSON line.
    // A text StreamReader could consume and corrupt the start of a binary frame.
    private sealed class FrameWire
    {
        private readonly Stream input;
        private readonly byte[] block = new byte[16384];
        private int start, end;

        public FrameWire(Stream stream) { input = stream; }

        public string ReadLine()
        {
            MemoryStream longLine = null;
            for (;;)
            {
                if (start == end)
                {
                    start = 0;
                    end = input.Read(block, 0, block.Length);
                    if (end == 0) return longLine == null ? null :
                        Encoding.UTF8.GetString(longLine.GetBuffer(), 0, (int)longLine.Length);
                }
                int sep = Array.IndexOf(block, (byte)10, start, end - start);
                if (sep >= 0 && longLine == null)
                {
                    int begin = start;
                    start = sep + 1;
                    return Encoding.UTF8.GetString(block, begin, sep - begin);
                }
                if (longLine == null) longLine = new MemoryStream();
                longLine.Write(block, start, (sep >= 0 ? sep : end) - start);
                if (longLine.Length > 128L * 1024 * 1024) throw new InvalidDataException("RPC 消息超出容量限制");
                if (sep >= 0)
                {
                    start = sep + 1;
                    return Encoding.UTF8.GetString(longLine.GetBuffer(), 0, (int)longLine.Length);
                }
                start = end;
            }
        }

        public void ReadFrame(int length)
        {
            if (length < 1 || length > ImportScratchLimit) throw new InvalidDataException("图像附件长度无效");
            if (_importScratch == null || _importScratch.Length < length)
            {
                int capacity = 65536;
                while (capacity < length) capacity *= 2;
                _importScratch = new byte[capacity];
            }
            int copied = Math.Min(end - start, length);
            Buffer.BlockCopy(block, start, _importScratch, 0, copied);
            start += copied;
            while (copied < length)
            {
                int n = input.Read(_importScratch, copied, length - copied);
                if (n == 0) throw new EndOfStreamException("图像附件不完整");
                copied += n;
            }
        }
    }
}
