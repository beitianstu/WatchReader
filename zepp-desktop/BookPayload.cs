using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace WatchReaderSender;

internal sealed record BookPayload(string Title, byte[] Bytes, string Id, string BookId, uint Hash, byte[] IndexBytes, uint IndexHash, int ChapterCount)
{
    internal const int MaxBytes = 4 * 1024 * 1024;
    internal const int MaxIndexBytes = 128 * 1024;
    internal const int MaxHeadingBytes = 256;
    internal const uint PackedIndexMagic = 0x524e4304u;
    internal const uint PackedIndexFooterMagic = 0x524e4305u;
    internal const int MaxChapters = (MaxIndexBytes - 20) / 4;

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly Encoding Gb18030 = CodePagesEncodingProvider.Instance.GetEncoding(54936,
        EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback)!;
    private static readonly Regex ChapterHeading = new(
        @"^(?:第\s*[0-9零〇一二三四五六七八九十百千万两]{1,12}\s*[章节節回卷幕篇集话話]|chapter\s*[0-9ivxlc]{1,6}(?![A-Za-z0-9_])|序章|序言|楔子|前言|引子|后记|後記|尾声|尾聲|番外|终章|終章)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

    public static async Task<BookPayload> ReadAsync(string path)
    {
        if (!string.Equals(Path.GetExtension(path), ".txt", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("请选择 TXT 文件。");
        await using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
            bufferSize: 8192, useAsync: true);
        if (input.Length > 2L * MaxBytes + 4)
            throw new InvalidDataException("文件太大，手表每本最多接收 4 MiB 的 UTF-8 正文。");
        var data = new byte[(int)input.Length];
        await input.ReadExactlyAsync(data).ConfigureAwait(false);
        return Prepare(Path.GetFileName(path), data);
    }

    private static BookPayload Prepare(string fileName, byte[] data)
    {
        string text;
        try
        {
            ReadOnlySpan<byte> raw = data;
            if (raw.StartsWith(Encoding.UTF8.GetPreamble())) text = StrictUtf8.GetString(raw[3..]);
            else if (raw.StartsWith(Encoding.Unicode.GetPreamble()))
                text = new UnicodeEncoding(false, false, true).GetString(raw[2..]);
            else if (raw.StartsWith(Encoding.BigEndianUnicode.GetPreamble()))
                text = new UnicodeEncoding(true, false, true).GetString(raw[2..]);
            else
            {
                try { text = StrictUtf8.GetString(raw); }
                catch (DecoderFallbackException) { text = Gb18030.GetString(raw); }
            }
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException("无法识别 TXT 编码，请另存为 UTF-8 后重试。");
        }
        if (text.Contains('\0')) throw new InvalidDataException("TXT 含有无法传输的字符，请另存为 UTF-8 后重试。");
        var normalized = text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n').Trim();
        var size = StrictUtf8.GetByteCount(normalized);
        if (size == 0) throw new InvalidDataException("TXT 没有正文。");
        if (size > MaxBytes) throw new InvalidDataException("转成 UTF-8 后超过 4 MiB，请分册传输。");
        var bytes = StrictUtf8.GetBytes(normalized);
        var title = Path.GetFileNameWithoutExtension(fileName).Trim();
        if (title.Length == 0) title = "未命名";
        if (title.Length > 80) title = title[..(char.IsHighSurrogate(title[79]) ? 79 : 80)];
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        digest.AppendData(Encoding.UTF8.GetBytes(title));
        digest.AppendData([0]);
        digest.AppendData(bytes);
        var id = Hex(digest.GetHashAndReset().AsSpan(0, 16));
        var hash = Fnv1a(bytes);
        var (indexBytes, indexHash, chapterCount) = BuildChapterIndex(bytes, hash);
        var match = Regex.Match(fileName, @"_([0-9]{6,24})\.txt\z", RegexOptions.CultureInvariant);
        var bookId = match.Success ? "fanqie-" + match.Groups[1].Value
            : "local-" + Hex(SHA256.HashData(StrictUtf8.GetBytes(title)).AsSpan(0, 8));
        return new(title, bytes, id, bookId, hash, indexBytes, indexHash, chapterCount);
    }

    internal static (byte[] IndexBytes, uint IndexHash, int ChapterCount) BuildChapterIndex(byte[] bytes, uint hash)
    {
        var records = new List<uint>();
        void Add(int start, int body)
        {
            if (records.Count < MaxChapters) records.Add(((uint)start << 9) | (uint)(body - start));
        }

        for (var start = 0; start < bytes.Length;)
        {
            var end = Array.IndexOf(bytes, (byte)'\n', start);
            if (end < 0) end = bytes.Length;
            var length = end - start;
            var body = end < bytes.Length ? end + 1 : bytes.Length;
            if (length > 0 && length <= MaxHeadingBytes)
            {
                var lineTitle = StrictUtf8.GetString(bytes, start, length).Trim();
                if (lineTitle.Length <= 64 && ChapterHeading.IsMatch(lineTitle))
                {
                    if (records.Count == 0 && start > 0) Add(0, 0);
                    Add(start, body);
                }
            }
            start = end + 1;
        }
        if (records.Count == 0) Add(0, 0);

        var indexBytes = new byte[16 + records.Count * 4 + 4];
        BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(0, 4), PackedIndexMagic);
        BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(4, 4), hash);
        BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(8, 4), (uint)bytes.Length);
        BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(12, 4), (uint)records.Count);
        for (var i = 0; i < records.Count; i++)
            BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(16 + i * 4, 4), records[i]);
        BinaryPrimitives.WriteUInt32LittleEndian(indexBytes.AsSpan(16 + records.Count * 4, 4), PackedIndexFooterMagic);
        return (indexBytes, Fnv1a(indexBytes), records.Count);
    }

    internal static uint Fnv1a(ReadOnlySpan<byte> bytes)
    {
        var hash = 0x811c9dc5u;
        foreach (var item in bytes) hash = unchecked((hash ^ item) * 0x01000193u);
        return hash;
    }

    internal static string Hex(ReadOnlySpan<byte> bytes) => Convert.ToHexString(bytes).ToLowerInvariant();
}
