namespace ClaudeMonitor.Core;

public interface IInjector
{
    Task<bool> SendAsync(int claudePid, string text, bool enter, CancellationToken ct);
}

/// <param name="PostModelSwitchDelay">Pause after a /model command before the next prompt: a prompt injected 2 s after /model was lost in the spike.</param>
/// <param name="WriteNowConfirm">How long to wait for an injected prompt to show up in the transcript before resending it once; zero skips the check.</param>
public sealed record OrchestratorOptions(bool DryRun, TimeSpan ConfirmTimeout, TimeSpan PollInterval, TimeSpan PostClearDelay,
    TimeSpan PostModelSwitchDelay = default, TimeSpan WriteNowConfirm = default);

public sealed class Orchestrator
{
    readonly IInjector injector;
    readonly RateLimiter limiter;
    readonly ActedStore acted;
    readonly DecisionLog log;
    readonly Func<bool> isPaused;
    readonly Func<IReadOnlyList<SessionInfo>> loadSessions;
    readonly Func<string, long> fileLength;
    readonly OrchestratorOptions options;
    readonly ModelSwitchStore? switches;
    readonly Func<string, long, string, bool> landed;

    public const string SwitchCommand = "/model haiku";
    public const string WriteNowLine = "Write the handoff now.";
    /// <summary>What Claude Code prints into the transcript once /model has taken effect ("Set model to ...").</summary>
    public const string ModelAppliedMarker = "Set model to";

    public Orchestrator(IInjector injector, RateLimiter limiter, ActedStore acted, DecisionLog log, Func<bool> isPaused,
        Func<IReadOnlyList<SessionInfo>> loadSessions, Func<string, long> fileLength, OrchestratorOptions options,
        ModelSwitchStore? switches = null, Func<string, long, string, bool>? transcriptHasTextSince = null)
    {
        this.injector = injector; this.limiter = limiter; this.acted = acted; this.log = log;
        this.isPaused = isPaused; this.loadSessions = loadSessions; this.fileLength = fileLength; this.options = options;
        this.switches = switches;
        // (transcript path, byte offset, text): did the text show up in the transcript after that offset? Without a reader,
        // any growth counts (only the unit-test fakes run that way: a real transcript also grows from /model's own lines).
        landed = transcriptHasTextSince ?? ((path, before, _) => fileLength(path) > before);
    }

    /// <summary>The last assistant entry carrying a real model id (a placeholder entry may carry something else).</summary>
    static string? LastModel(IReadOnlyList<TranscriptEntry>? entries)
    {
        if (entries is null) return null;
        for (var i = entries.Count - 1; i >= 0; i--)
        {
            var m = entries[i].Model;
            if (m is not null && m.StartsWith("claude-", StringComparison.OrdinalIgnoreCase)) return m;
        }
        return null;
    }

    /// <summary>
    /// Injects a prompt and waits for the transcript to grow (the prompt landed); resends once if it did not. With
    /// confirmation off (WriteNowConfirm zero) it is a plain single send.
    /// </summary>
    async Task<bool> SendConfirmedAsync(int pid, string text, string transcriptPath, CancellationToken ct)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var before = fileLength(transcriptPath);
            if (!await injector.SendAsync(pid, text, true, ct)) return false;
            if (options.WriteNowConfirm <= TimeSpan.Zero) return true;
            if (await WaitForTextAsync(transcriptPath, before, text, ct)) return true;
        }
        return false;
    }

    async Task<bool> WaitForTextAsync(string transcriptPath, long before, string text, CancellationToken ct)
    {
        var deadline = DateTimeOffset.UtcNow + options.WriteNowConfirm;
        while (DateTimeOffset.UtcNow < deadline)
        {
            if (landed(transcriptPath, before, text)) return true;
            await Task.Delay(options.PollInterval, ct);
        }
        return landed(transcriptPath, before, text);
    }

    /// <summary>
    /// The hook said "Handoff: switching model.": remember the current model, switch the session to Haiku and tell it
    /// to write the handoff. If the switch cannot be done the write prompt is still sent (on the current model) so the
    /// hook's silent wait always ends.
    /// </summary>
    public async Task HandleSwitchAsync(SessionInfo s, Detection d, long lengthAtDetection,
        IReadOnlyList<TranscriptEntry>? entries, CancellationToken ct)
    {
        var uuid = d.MessageUuid!;
        if (acted.Has(uuid)) return;
        if (isPaused()) { acted.Add(uuid); log.Write(s.SessionId, "skip", "paused", uuid); return; }
        if (!options.DryRun && fileLength(s.TranscriptPath) != lengthAtDetection)
        { LogSkipOnce(s.SessionId, "abort", "transcript changed", uuid); return; }
        // Own key space: the 60 s cooldown on the switch step must not eat the budget the /clear step needs shortly after.
        if (!limiter.TryAcquire("switch:" + s.ClaudePid, DateTimeOffset.UtcNow, out var why))
        { LogSkipOnce(s.SessionId, "skip", why, uuid); return; }

        acted.Add(uuid);
        var model = LastModel(entries);
        if (options.DryRun)
        {
            log.Write(s.SessionId, "dry-run", $"would switch to haiku (saving {model ?? "(unknown model)"}) and send: {WriteNowLine}", uuid);
            return;
        }

        var switched = false;
        if (model is null || switches is null)
            log.Write(s.SessionId, "error", "no model id on the transcript (or no switch store); handoff will be written on the current model", uuid);
        else
        {
            // Save BEFORE switching: /model persists as the user's default, so a lost restore changes every new session.
            switches.Save(s.ClaudePid, new SwitchEntry(s.SessionId, model, DateTimeOffset.UtcNow));
            var beforeSwitch = fileLength(s.TranscriptPath);
            if (await injector.SendAsync(s.ClaudePid, SwitchCommand, true, ct))
            {
                switched = true;
                // /model can take several seconds to apply and swallows anything typed meanwhile (seen live): wait for its
                // own confirmation line in the transcript before sending the write prompt.
                if (options.WriteNowConfirm > TimeSpan.Zero && !await WaitForTextAsync(s.TranscriptPath, beforeSwitch, ModelAppliedMarker, ct))
                    log.Write(s.SessionId, "warn", "no /model confirmation in the transcript; sending the write prompt anyway", uuid);
                log.Write(s.SessionId, "inject", $"{SwitchCommand} sent (saved {model})", uuid);
            }
            else
            {
                switches.Remove(s.ClaudePid);
                log.Write(s.SessionId, "error", $"inject {SwitchCommand} failed; handoff will be written on {model}", uuid);
            }
        }

        if (switched && options.PostModelSwitchDelay > TimeSpan.Zero) await Task.Delay(options.PostModelSwitchDelay, ct);
        if (await SendConfirmedAsync(s.ClaudePid, WriteNowLine, s.TranscriptPath, ct))
            log.Write(s.SessionId, "inject", "write-handoff prompt sent", uuid);
        else
            log.Write(s.SessionId, "error", "write-handoff prompt not confirmed in the transcript", uuid);
    }

    readonly HashSet<string> loggedSkips = new();

    void LogSkipOnce(string sessionId, string action, string reason, string uuid)
    {
        if (loggedSkips.Add($"{uuid}|{reason}")) log.Write(sessionId, action, reason, uuid);
    }

    public async Task HandleAsync(SessionInfo s, Detection d, long lengthAtDetection, CancellationToken ct,
        IReadOnlyList<TranscriptEntry>? entries = null)
    {
        var uuid = d.MessageUuid!;
        if (acted.Has(uuid)) return;

        // One action per message, but only once we actually act (or deliberately decline, as when paused).
        // Rate-limit and transcript-changed skips are transient: the caller re-detects the same message on its
        // next poll, so leave it un-acted and it fires as soon as the obstacle clears.
        if (isPaused()) { acted.Add(uuid); log.Write(s.SessionId, "skip", "paused", uuid); return; }
        if (!options.DryRun && fileLength(s.TranscriptPath) != lengthAtDetection)
        { LogSkipOnce(s.SessionId, "abort", "transcript changed", uuid); return; }
        if (!limiter.TryAcquire(s.ClaudePid.ToString(), DateTimeOffset.UtcNow, out var why))
        { LogSkipOnce(s.SessionId, "skip", why, uuid); return; }

        acted.Add(uuid);
        var handoff = HandoffResolver.Resolve(d.MessageText ?? "", s.Cwd, s.StartedAt);
        if (options.DryRun)
        {
            log.Write(s.SessionId, "dry-run", $"would /clear then read: {handoff ?? "(none)"}", uuid);
            return;
        }

        // A model switch in flight for this session (the daemon moved it to Haiku to write the handoff)? Then the write
        // turn's last assistant entry tells whether the switch took effect, and the original model must be restored.
        SwitchEntry? pending = null;
        if (switches is not null && switches.TryGet(s.ClaudePid, DateTimeOffset.UtcNow, out var inflight))
        {
            pending = inflight;
            var written = LastModel(entries);
            if (written is null || !written.Contains("haiku", StringComparison.OrdinalIgnoreCase))
                log.Write(s.SessionId, "warn", $"model switch did not take effect; handoff written on {written ?? "an unknown model"}", uuid);
        }

        if (!await injector.SendAsync(s.ClaudePid, "/clear", true, ct))
        { log.Write(s.SessionId, "error", "inject /clear failed", uuid); return; }
        log.Write(s.SessionId, "inject", "/clear sent", uuid);

        if (handoff is null && pending is null) { log.Write(s.SessionId, "done", "clear only (no handoff found)", uuid); return; }

        var deadline = DateTimeOffset.UtcNow + options.ConfirmTimeout;
        while (DateTimeOffset.UtcNow < deadline)
        {
            var fresh = loadSessions().FirstOrDefault(x =>
                x.ClaudePid == s.ClaudePid && x.SessionId != s.SessionId && x.Source == "clear");
            if (fresh is not null)
            {
                if (options.PostClearDelay > TimeSpan.Zero) await Task.Delay(options.PostClearDelay, ct);
                var restored = false;
                if (pending is not null)
                {
                    // /clear keeps the model, so put the original back in the fresh session. Never fatal: the read-handoff
                    // line below still goes out so the new session is not left without instructions.
                    restored = await injector.SendAsync(s.ClaudePid, $"/model {pending.Model}", true, ct);
                    switches!.Remove(s.ClaudePid);
                    if (restored) log.Write(fresh.SessionId, "inject", $"model restored: /model {pending.Model}", uuid);
                    else log.Write(fresh.SessionId, "error", $"inject /model {pending.Model} failed; the default model may still be haiku", uuid);
                    if (options.PostModelSwitchDelay > TimeSpan.Zero) await Task.Delay(options.PostModelSwitchDelay, ct);
                }
                if (handoff is null) { log.Write(fresh.SessionId, "done", "clear only (no handoff found)", uuid); return; }
                var line = $"Read \"{handoff}\" and follow its instructions.";
                var sent = restored
                    ? await SendConfirmedAsync(s.ClaudePid, line, fresh.TranscriptPath, ct) // a prompt right after /model can be lost
                    : await injector.SendAsync(s.ClaudePid, line, true, ct);
                if (sent) log.Write(fresh.SessionId, "inject", $"read-handoff sent: {handoff}", uuid);
                else log.Write(fresh.SessionId, "error", "inject read-handoff failed", uuid);
                return;
            }
            await Task.Delay(options.PollInterval, ct);
        }
        log.Write(s.SessionId, "error", "timeout waiting for new session after /clear; handoff not sent", uuid);
        if (pending is not null)
            log.Write(s.SessionId, "error", $"model restore not sent; the default model may still be haiku (saved original: {pending.Model})", uuid);
    }
}
