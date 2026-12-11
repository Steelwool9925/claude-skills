using System.Text.Encodings.Web;
using System.Text.Json;

namespace ClaudeMonitor.Core;

public static class TranscriptProbe
{
    // Claude Code writes `"` as \" and leaves <, >, &, ' and non-ASCII as they are. The default .NET encoder would write
    // \u0022 and friends, so use the relaxed one or any prompt containing a quote is never found (seen live).
    static readonly JsonSerializerOptions Relaxed = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>Did `text` appear in the transcript after byte offset `before`? The file is JSON lines, so compare the JSON-escaped text.</summary>
    public static bool HasTextSince(string path, long before, string text)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (fs.Length <= before) return false;
            fs.Seek(before, SeekOrigin.Begin);
            var tail = new StreamReader(fs).ReadToEnd();
            var escaped = JsonSerializer.Serialize(text, Relaxed);
            return tail.Contains(escaped[1..^1], StringComparison.Ordinal);
        }
        catch (IOException) { return false; }
    }
}
