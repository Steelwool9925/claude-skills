using System.Text.Json;

namespace ClaudeMonitor.Core;

public sealed record SwitchEntry(string SessionId, string Model, DateTimeOffset At);

/// <summary>
/// The model a session was on before the daemon switched it to Haiku, keyed by the Claude pid (the pid survives
/// /clear, the session id does not). `/model` persists as the user's default, so this entry is the only record of
/// what to restore. Entries older than <see cref="Ttl"/> are never applied (a reused pid must not inherit one) and
/// are handed back by <see cref="TakeExpired"/> so the caller can log that a restore was lost.
/// </summary>
public sealed class ModelSwitchStore
{
    public static readonly TimeSpan Ttl = TimeSpan.FromMinutes(30);

    readonly string path;
    readonly Dictionary<string, SwitchEntry> entries;

    public ModelSwitchStore(string path)
    {
        this.path = path;
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        entries = Load(path);
    }

    static Dictionary<string, SwitchEntry> Load(string path)
    {
        try
        {
            if (File.Exists(path))
                return JsonSerializer.Deserialize<Dictionary<string, SwitchEntry>>(File.ReadAllText(path)) ?? new();
        }
        catch (Exception e) when (e is JsonException or IOException) { }
        return new();
    }

    public void Save(int pid, SwitchEntry entry) { entries[pid.ToString()] = entry; Flush(); }

    public bool TryGet(int pid, DateTimeOffset now, out SwitchEntry entry)
    {
        if (entries.TryGetValue(pid.ToString(), out var e) && now - e.At <= Ttl) { entry = e; return true; }
        entry = null!;
        return false;
    }

    public void Remove(int pid) { if (entries.Remove(pid.ToString())) Flush(); }

    /// <summary>Removes and returns every entry past its TTL.</summary>
    public IReadOnlyList<(int Pid, SwitchEntry Entry)> TakeExpired(DateTimeOffset now)
    {
        var gone = entries.Where(kv => now - kv.Value.At > Ttl).ToList();
        if (gone.Count == 0) return Array.Empty<(int, SwitchEntry)>();
        foreach (var kv in gone) entries.Remove(kv.Key);
        Flush();
        return gone.Select(kv => (int.TryParse(kv.Key, out var p) ? p : 0, kv.Value)).ToList();
    }

    void Flush()
    {
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(entries));
        File.Move(tmp, path, overwrite: true);
    }
}
