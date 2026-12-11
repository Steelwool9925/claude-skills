using System.Text.RegularExpressions;

namespace ClaudeMonitor.Core;

/// <summary>
/// The one-shot line the handoff hook makes the model say before the daemon switches it to Haiku:
/// "Handoff: switching model." Stricter than <see cref="ClearPrompt"/> on purpose: the whole message must be short
/// and END with that line on its own, so a report that merely quotes the phrase never fires a model switch.
/// </summary>
public static class SwitchPrompt
{
    public const string Line = "Handoff: switching model.";
    const int MaxLength = 200;

    static readonly Regex Fence = new(@"```.*?```", RegexOptions.Singleline | RegexOptions.Compiled);
    // Markdown emphasis around the line is tolerated; quotes and backticks are not (those quote the phrase, they do not say it).
    static readonly Regex LastLine = new(@"^[\s*_]*handoff:\s*switching model\.?[\s*_]*$",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public static bool Asks(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        var t = Fence.Replace(text.Replace("\r\n", "\n"), "");
        var lines = t.Split('\n')
            .Where(l => !l.TrimStart().StartsWith('>'))
            .Select(l => l.Trim()).Where(l => l.Length > 0).ToArray();
        if (lines.Length == 0 || string.Join("\n", lines).Length > MaxLength) return false;
        return LastLine.IsMatch(lines[^1]);
    }
}
