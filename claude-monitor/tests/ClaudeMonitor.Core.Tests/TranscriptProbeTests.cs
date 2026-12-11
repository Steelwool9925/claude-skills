using System.Text.Json;
using ClaudeMonitor.Core;
using Xunit;

namespace ClaudeMonitor.Core.Tests;

public class TranscriptProbeTests : IDisposable
{
    readonly string path = Path.Combine(Path.GetTempPath(), "probe-" + Guid.NewGuid() + ".jsonl");
    public void Dispose() { if (File.Exists(path)) File.Delete(path); }

    // What Claude Code writes: relaxed escaping (\" for quotes, raw <, >, ', non-ASCII).
    static string Line(string text) => JsonSerializer.Serialize(
        new { type = "user", message = new { content = text } },
        new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) + "\n";

    [Theory]
    [InlineData("Write the handoff now.")]
    [InlineData("Read \"C:\\Users\\Jo\\proj\\.claude\\handoff\\x.md\" and follow its instructions.")]
    [InlineData("it's <b> & é")]
    public void Finds_a_prompt_written_after_the_offset(string text)
    {
        File.WriteAllText(path, Line("old"));
        var before = new FileInfo(path).Length;
        File.AppendAllText(path, Line(text));
        Assert.True(TranscriptProbe.HasTextSince(path, before, text));
    }

    [Fact]
    public void Ignores_text_that_was_already_there_and_missing_files()
    {
        File.WriteAllText(path, Line("Write the handoff now."));
        Assert.False(TranscriptProbe.HasTextSince(path, new FileInfo(path).Length, "Write the handoff now."));
        Assert.False(TranscriptProbe.HasTextSince(path + ".nope", 0, "x"));
    }
}
