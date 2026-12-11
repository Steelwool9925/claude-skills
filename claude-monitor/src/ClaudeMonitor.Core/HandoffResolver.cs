using System.Text.RegularExpressions;

namespace ClaudeMonitor.Core;

public static class HandoffResolver
{
    static readonly Regex Backticked = new(@"`([^`\r\n]+?\.md)`", RegexOptions.Compiled);
    static readonly Regex Abs = new(@"[A-Za-z]:[\\/][^\s`'""<>|*?]+?\.md", RegexOptions.Compiled);
    static readonly Regex Rel = new(@"\.claude[\\/]handoff[\\/][^\s`'""<>|*?]+?\.md", RegexOptions.Compiled);

    // The injected read line is a user-role instruction, so only files in a `.claude/handoff` folder may be named.
    static bool InHandoffFolder(string fullPath)
    {
        var parts = (Path.GetDirectoryName(fullPath) ?? "").Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        for (var i = 0; i + 1 < parts.Length; i++)
            if (parts[i].Equals(".claude", StringComparison.OrdinalIgnoreCase)
                && parts[i + 1].Equals("handoff", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Claude's project-folder naming: every non-alphanumeric character becomes '-', trailing separators dropped.
    public static string ProjectSlug(string cwd)
    {
        var trimmed = cwd.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return new string(trimmed.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-').ToArray());
    }

    static string DefaultHomeHandoffDir() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "handoff");

    // Handoffs are sometimes written to ~/.claude/handoff/<slug>.md or <slug>--<suffix>.md instead of the project folder.
    static IEnumerable<string> HomeCandidates(string homeDir, string slug)
    {
        if (!Directory.Exists(homeDir)) return Enumerable.Empty<string>();
        return Directory.EnumerateFiles(homeDir, "*.md").Where(f =>
        {
            var n = Path.GetFileName(f);
            return n.Equals(slug + ".md", StringComparison.OrdinalIgnoreCase)
                || (n.StartsWith(slug + "--", StringComparison.OrdinalIgnoreCase) && n.EndsWith(".md", StringComparison.OrdinalIgnoreCase));
        });
    }

    public static string? Resolve(string message, string cwd, DateTimeOffset sessionStart, string? homeHandoffDir = null)
    {
        var candidates = Backticked.Matches(message).Select(m => m.Groups[1].Value)
            .Concat(Abs.Matches(message).Select(m => m.Value))
            .Concat(Rel.Matches(message).Select(m => m.Value));
        foreach (var c in candidates)
        {
            var p = Path.GetFullPath(Path.IsPathRooted(c) ? c : Path.Combine(cwd, c));
            if (InHandoffFolder(p) && File.Exists(p)) return p;
        }

        var dir = Path.Combine(cwd, ".claude", "handoff");
        var projectFiles = Directory.Exists(dir) ? Directory.EnumerateFiles(dir, "*.md") : Enumerable.Empty<string>();
        var homeFiles = HomeCandidates(homeHandoffDir ?? DefaultHomeHandoffDir(), ProjectSlug(cwd));
        return projectFiles.Concat(homeFiles)
            .Where(f => !Path.GetFileName(f).Equals("LEDGER.md", StringComparison.OrdinalIgnoreCase))
            .Where(f => File.GetLastWriteTimeUtc(f) > sessionStart.UtcDateTime)
            .OrderByDescending(File.GetLastWriteTimeUtc)
            .FirstOrDefault();
    }
}
