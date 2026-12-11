namespace ClaudeMonitor.Core;

public sealed class RateLimiter
{
    readonly TimeSpan cooldown, window;
    readonly int max;
    readonly Dictionary<string, DateTimeOffset> last = new();
    // Per key, like the cooldown: the model-switch step ("switch:<pid>") and the /clear step ("<pid>") must not draw on
    // one shared budget, or a second handoff cycle within the window loses its /clear.
    readonly Dictionary<string, Queue<DateTimeOffset>> recent = new();

    public RateLimiter(TimeSpan cooldown, int maxPerWindow, TimeSpan window)
    {
        this.cooldown = cooldown; max = maxPerWindow; this.window = window;
    }

    public bool TryAcquire(string key, DateTimeOffset now, out string reason)
    {
        reason = "";
        if (last.TryGetValue(key, out var t) && now - t < cooldown) { reason = "cooldown"; return false; }
        if (!recent.TryGetValue(key, out var q)) recent[key] = q = new Queue<DateTimeOffset>();
        while (q.Count > 0 && now - q.Peek() >= window) q.Dequeue();
        if (q.Count >= max) { reason = "rate limit"; return false; }
        last[key] = now;
        q.Enqueue(now);
        return true;
    }
}
