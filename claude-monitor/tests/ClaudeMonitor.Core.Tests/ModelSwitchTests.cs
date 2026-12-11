using Xunit;
using ClaudeMonitor.Core;

namespace ClaudeMonitor.Core.Tests;

public class SwitchPromptTests
{
    [Theory]
    [InlineData("Handoff: switching model.")]
    [InlineData("handoff: switching model")]
    [InlineData("**Handoff: switching model.**")]
    [InlineData("  Handoff: switching model.  \n")]
    [InlineData("Understood.\n\nHandoff: switching model.")]
    public void Accepts_the_line_when_it_ends_a_short_message(string text) => Assert.True(SwitchPrompt.Asks(text));

    [Theory]
    [InlineData("")]
    [InlineData("Handoff: switching model. More text after it.")]
    [InlineData("Handoff: switching model.\n\nAnd then I carried on talking.")]
    [InlineData("The hook told me to say Handoff: switching model. so I will.")]
    [InlineData("\"Handoff: switching model.\"")]
    [InlineData("`Handoff: switching model.`")]
    [InlineData("> Handoff: switching model.")]
    [InlineData("```\nHandoff: switching model.\n```")]
    public void Rejects_quotes_prose_and_anything_that_does_not_end_on_the_line(string text) => Assert.False(SwitchPrompt.Asks(text));

    [Fact]
    public void Rejects_a_long_report_that_happens_to_end_with_the_line()
    {
        var report = string.Join("\n\n", Enumerable.Repeat("This paragraph is a report about the design of the model switch.", 8));
        Assert.False(SwitchPrompt.Asks(report + "\n\nHandoff: switching model."));
    }

    [Fact]
    public void A_clear_request_is_not_a_switch_cue_and_the_reverse()
    {
        Assert.False(SwitchPrompt.Asks("Run /clear."));
        Assert.False(ClearPrompt.Asks("Handoff: switching model."));
    }
}

public class ModelSwitchParsingTests
{
    static readonly DateTimeOffset Now = new(2026, 12, 11, 12, 0, 0, TimeSpan.Zero);
    static readonly DetectorOptions Opts = new(TimeSpan.FromSeconds(5));

    [Fact]
    public void Parser_captures_the_model_on_assistant_entries_only()
    {
        var a = Fx.Parse(Fx.Assistant("hi", model: "claude-sonnet-5-5"))[0];
        Assert.Equal("claude-sonnet-5-5", a.Model);
        Assert.Null(Fx.Parse(Fx.User("hi"))[0].Model);
        Assert.Null(Fx.Parse(Fx.Assistant("hi"))[0].Model);
    }

    [Fact]
    public void Detector_tags_the_switch_cue_and_the_clear_request_differently()
    {
        var sw = Detector.Evaluate(Fx.Parse(Fx.User("go"), Fx.Assistant("Handoff: switching model.", "end_turn", "m1"), Fx.TurnEnd()),
            Now.AddSeconds(-10), Now, Opts);
        Assert.Equal(DetectKind.Fire, sw.Kind);
        Assert.Equal(DetectPhrase.Switch, sw.Phrase);

        var clear = Detector.Evaluate(Fx.Parse(Fx.User("go"), Fx.Assistant("Run /clear.", "end_turn", "m2"), Fx.TurnEnd()),
            Now.AddSeconds(-10), Now, Opts);
        Assert.Equal(DetectKind.Fire, clear.Kind);
        Assert.Equal(DetectPhrase.Clear, clear.Phrase);
    }

    [Fact]
    public void Switch_cue_still_waits_for_idle_and_ignores_a_trailing_task_notification()
    {
        var notquiet = Detector.Evaluate(Fx.Parse(Fx.User("go"), Fx.Assistant("Handoff: switching model.")), Now.AddSeconds(-1), Now, Opts);
        Assert.Equal(DetectKind.Skip, notquiet.Kind);
        var withNote = Detector.Evaluate(
            Fx.Parse(Fx.User("go"), Fx.Assistant("Handoff: switching model.", "end_turn", "m1"), Fx.User("<task-notification>x</task-notification>", "u2")),
            Now.AddSeconds(-10), Now, Opts);
        Assert.Equal(DetectPhrase.Switch, withNote.Phrase);
        Assert.Equal(DetectKind.Fire, withNote.Kind);
    }
}

public class ModelSwitchStoreTests : IDisposable
{
    readonly string root = Path.Combine(Path.GetTempPath(), "mss-" + Guid.NewGuid());
    string File_() => Path.Combine(root, "model-switch.json");
    static readonly DateTimeOffset T = new(2026, 12, 11, 12, 0, 0, TimeSpan.Zero);
    public void Dispose() { if (Directory.Exists(root)) Directory.Delete(root, true); }

    [Fact]
    public void Round_trips_across_instances_and_removes()
    {
        new ModelSwitchStore(File_()).Save(4242, new SwitchEntry("s1", "claude-sonnet-5-5", T));
        var again = new ModelSwitchStore(File_());
        Assert.True(again.TryGet(4242, T.AddMinutes(1), out var e));
        Assert.Equal("claude-sonnet-5-5", e.Model);
        Assert.Equal("s1", e.SessionId);
        Assert.False(again.TryGet(9999, T, out _));
        again.Remove(4242);
        Assert.False(new ModelSwitchStore(File_()).TryGet(4242, T, out _));
    }

    [Fact]
    public void An_entry_past_the_ttl_is_never_applied_and_is_handed_back_once()
    {
        var s = new ModelSwitchStore(File_());
        s.Save(1, new SwitchEntry("old", "claude-opus-5-5", T));
        s.Save(2, new SwitchEntry("new", "claude-sonnet-5-5", T.AddMinutes(25)));
        var later = T.AddMinutes(31);
        Assert.False(s.TryGet(1, later, out _));
        Assert.True(s.TryGet(2, later, out _));
        var expired = s.TakeExpired(later);
        Assert.Single(expired);
        Assert.Equal((1, "claude-opus-5-5"), (expired[0].Pid, expired[0].Entry.Model));
        Assert.Empty(s.TakeExpired(later));
        Assert.False(new ModelSwitchStore(File_()).TryGet(1, T, out _)); // gone from disk too
    }

    [Fact]
    public void A_corrupt_file_starts_empty_instead_of_crashing_the_daemon()
    {
        Directory.CreateDirectory(root);
        File.WriteAllText(File_(), "{not json");
        var s = new ModelSwitchStore(File_());
        Assert.False(s.TryGet(1, T, out _));
        s.Save(1, new SwitchEntry("s", "claude-sonnet-5-5", T));
        Assert.True(new ModelSwitchStore(File_()).TryGet(1, T, out _));
    }
}

public class OrchestratorSwitchTests : IDisposable
{
    const string Sonnet = "claude-sonnet-5-5", HaikuId = "claude-haiku-5-5";
    readonly string root = Path.Combine(Path.GetTempPath(), "orsw-" + Guid.NewGuid());
    readonly string cwd, logPath;
    readonly List<SessionInfo> sessions = new();
    readonly SessionInfo s1;
    readonly ModelSwitchStore store;
    readonly List<string> sent = new();
    long length = 100;
    bool paused;
    Func<string, bool> accepts = _ => true;
    Func<string, bool> landsInTranscript = text => text == Orchestrator.WriteNowLine;
    int writeNowSends;
    Func<string, long, string, bool>? reader;

    sealed class FakeInjector(Func<string, bool> send) : IInjector
    {
        public Task<bool> SendAsync(int pid, string text, bool enter, CancellationToken ct) => Task.FromResult(send(text));
    }

    public OrchestratorSwitchTests()
    {
        cwd = Path.Combine(root, "proj");
        Directory.CreateDirectory(Path.Combine(cwd, ".claude", "handoff"));
        logPath = Path.Combine(root, "decisions.jsonl");
        s1 = new SessionInfo("s1", Path.Combine(root, "t.jsonl"), cwd, "startup", 4242, DateTimeOffset.UtcNow.AddMinutes(-30));
        sessions.Add(s1);
        store = new ModelSwitchStore(Path.Combine(root, "model-switch.json"));
    }
    public void Dispose() => Directory.Delete(root, true);

    bool OnSend(string text)
    {
        sent.Add(text);
        if (text == Orchestrator.WriteNowLine) writeNowSends++;
        if (!accepts(text)) return false;
        if (text == "/clear") sessions.Add(new SessionInfo("s2", s1.TranscriptPath, cwd, "clear", 4242, DateTimeOffset.UtcNow));
        if (landsInTranscript(text)) length += 10;
        return true;
    }

    Orchestrator Make(bool dry = false, RateLimiter? limiter = null, TimeSpan? confirm = null, string? timeoutMs = null) => new(
        new FakeInjector(OnSend),
        limiter ?? new RateLimiter(TimeSpan.Zero, 100, TimeSpan.FromMinutes(10)),
        new ActedStore(Path.Combine(root, "acted.txt")),
        new DecisionLog(logPath),
        () => paused,
        () => sessions.ToList(),
        _ => length,
        new OrchestratorOptions(dry, TimeSpan.FromMilliseconds(timeoutMs is null ? 500 : int.Parse(timeoutMs)), TimeSpan.FromMilliseconds(10), TimeSpan.Zero,
            PostModelSwitchDelay: TimeSpan.Zero, WriteNowConfirm: confirm ?? TimeSpan.Zero),
        store, reader);

    static Detection Switch(string uuid = "m1") => new(DetectKind.Fire, "x", uuid, SwitchPrompt.Line, DetectPhrase.Switch);
    static Detection Clear(string text, string uuid = "c1") => new(DetectKind.Fire, "x", uuid, text);
    static IReadOnlyList<TranscriptEntry> OnModel(string model) =>
        Fx.Parse(Fx.User("work"), Fx.Assistant("did it", "end_turn", "a1", model));
    string Log() => File.Exists(logPath) ? File.ReadAllText(logPath) : "";
    string Handoff() { var p = Path.Combine(cwd, ".claude", "handoff", "h.md"); File.WriteAllText(p, "x"); return p; }

    [Fact]
    public async Task Switch_saves_the_model_then_switches_then_asks_for_the_handoff()
    {
        await Make().HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(new[] { Orchestrator.SwitchCommand, Orchestrator.WriteNowLine }, sent);
        Assert.True(store.TryGet(4242, DateTimeOffset.UtcNow, out var e));
        Assert.Equal(Sonnet, e.Model);
        Assert.Contains($"saved {Sonnet}", Log());
    }

    [Fact]
    public async Task Dry_run_paused_and_changed_transcript_send_nothing()
    {
        await Make(dry: true).HandleSwitchAsync(s1, Switch("d"), 100, OnModel(Sonnet), default);
        paused = true;
        await Make().HandleSwitchAsync(s1, Switch("p"), 100, OnModel(Sonnet), default);
        paused = false;
        await Make().HandleSwitchAsync(s1, Switch("t"), 99, OnModel(Sonnet), default); // transcript is 100, not 99: the user typed
        Assert.Empty(sent);
        Assert.False(store.TryGet(4242, DateTimeOffset.UtcNow, out _));
        Assert.Contains("dry-run", Log());
        Assert.Contains("paused", Log());
        Assert.Contains("transcript changed", Log());
    }

    [Fact]
    public async Task Without_a_model_id_the_handoff_prompt_still_goes_out_on_the_current_model()
    {
        await Make().HandleSwitchAsync(s1, Switch(), 100, Fx.Parse(Fx.User("go"), Fx.Assistant("x", model: "<synthetic>")), default);
        Assert.Equal(new[] { Orchestrator.WriteNowLine }, sent);
        Assert.False(store.TryGet(4242, DateTimeOffset.UtcNow, out _));
        Assert.Contains("no model id", Log());
    }

    [Fact]
    public async Task The_model_is_read_from_the_last_real_assistant_entry_skipping_placeholders()
    {
        var entries = Fx.Parse(Fx.User("go"), Fx.Assistant("a", "end_turn", "a1", Sonnet), Fx.Assistant("b", "end_turn", "a2", "<synthetic>"));
        await Make().HandleSwitchAsync(s1, Switch(), 100, entries, default);
        Assert.True(store.TryGet(4242, DateTimeOffset.UtcNow, out var e));
        Assert.Equal(Sonnet, e.Model);
    }

    [Fact]
    public async Task A_failed_model_command_drops_the_saved_entry_but_still_asks_for_the_handoff()
    {
        accepts = text => text != Orchestrator.SwitchCommand;
        await Make().HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(new[] { Orchestrator.SwitchCommand, Orchestrator.WriteNowLine }, sent);
        Assert.False(store.TryGet(4242, DateTimeOffset.UtcNow, out _)); // nothing to restore: the model never changed
        Assert.Contains("failed", Log());
    }

    [Fact]
    public async Task A_handoff_prompt_that_never_reaches_the_transcript_is_resent_once_then_reported()
    {
        landsInTranscript = _ => false;
        await Make(confirm: TimeSpan.FromMilliseconds(40)).HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(2, writeNowSends);
        Assert.Contains("not confirmed", Log());
    }

    [Fact]
    public async Task Transcript_growth_from_the_model_command_alone_does_not_confirm_the_handoff_prompt()
    {
        // Seen live: /model's own three transcript lines grew the file, so the lost write prompt looked confirmed.
        landsInTranscript = text => text == Orchestrator.SwitchCommand;
        reader = (_, _, text) => text == Orchestrator.ModelAppliedMarker;
        await Make(confirm: TimeSpan.FromMilliseconds(40)).HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(2, writeNowSends);
        Assert.Contains("not confirmed", Log());
    }

    [Fact]
    public async Task The_handoff_prompt_waits_for_the_model_command_to_show_in_the_transcript()
    {
        var applied = false;
        accepts = text => { if (text == Orchestrator.SwitchCommand) applied = true; return true; };
        reader = (_, _, text) => text == Orchestrator.ModelAppliedMarker ? applied : text == Orchestrator.WriteNowLine;
        await Make(confirm: TimeSpan.FromMilliseconds(40)).HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(new[] { Orchestrator.SwitchCommand, Orchestrator.WriteNowLine }, sent);
        Assert.DoesNotContain("no /model confirmation", Log());
        Assert.DoesNotContain("not confirmed", Log());
    }

    [Fact]
    public async Task A_missing_model_confirmation_is_logged_but_the_handoff_prompt_is_still_sent()
    {
        reader = (_, _, text) => text == Orchestrator.WriteNowLine;
        await Make(confirm: TimeSpan.FromMilliseconds(40)).HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Contains("no /model confirmation", Log());
        Assert.Equal(1, writeNowSends);
    }

    [Fact]
    public async Task A_handoff_prompt_lost_the_first_time_lands_on_the_resend()
    {
        landsInTranscript = text => text == Orchestrator.WriteNowLine && writeNowSends >= 2;
        await Make(confirm: TimeSpan.FromMilliseconds(40)).HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        Assert.Equal(2, writeNowSends);
        Assert.DoesNotContain("not confirmed", Log());
        Assert.Contains("write-handoff prompt sent", Log());
    }

    [Fact]
    public async Task The_switch_step_and_the_clear_step_use_separate_rate_limit_keys()
    {
        var limiter = new RateLimiter(TimeSpan.FromMinutes(5), 100, TimeSpan.FromMinutes(10)); // long cooldown
        var h = Handoff();
        var o = Make(limiter: limiter);
        await o.HandleSwitchAsync(s1, Switch(), 100, OnModel(Sonnet), default);
        await o.HandleAsync(s1, Clear($"Run /clear and read `{h}`"), length, default, OnModel(HaikuId));
        Assert.Contains("/clear", sent); // not eaten by the switch step's cooldown
    }

    [Fact]
    public async Task Clear_after_a_switch_restores_the_saved_model_before_the_read_handoff_line()
    {
        var h = Handoff();
        store.Save(4242, new SwitchEntry("s1", Sonnet, DateTimeOffset.UtcNow));
        await Make().HandleAsync(s1, Clear($"Run /clear and read `{h}`"), 100, default, OnModel(HaikuId));
        Assert.Equal(new[] { "/clear", $"/model {Sonnet}", $"Read \"{h}\" and follow its instructions." }, sent);
        Assert.False(store.TryGet(4242, DateTimeOffset.UtcNow, out _));
        Assert.DoesNotContain("did not take effect", Log());
        Assert.Contains("model restored", Log());
    }

    [Fact]
    public async Task A_switch_that_did_not_take_effect_is_logged_and_the_sequence_still_completes()
    {
        var h = Handoff();
        store.Save(4242, new SwitchEntry("s1", Sonnet, DateTimeOffset.UtcNow));
        await Make().HandleAsync(s1, Clear($"Run /clear and read `{h}`"), 100, default, OnModel(Sonnet)); // still on Sonnet
        Assert.Contains("did not take effect", Log());
        Assert.Equal(3, sent.Count); // /clear, restore, read-handoff
    }

    [Fact]
    public async Task A_failed_restore_is_logged_loudly_and_never_blocks_the_read_handoff_line()
    {
        var h = Handoff();
        store.Save(4242, new SwitchEntry("s1", Sonnet, DateTimeOffset.UtcNow));
        accepts = text => !text.StartsWith("/model");
        await Make().HandleAsync(s1, Clear($"Run /clear and read `{h}`"), 100, default, OnModel(HaikuId));
        Assert.Equal($"Read \"{h}\" and follow its instructions.", sent[^1]);
        Assert.Contains("default model may still be haiku", Log());
        Assert.False(store.TryGet(4242, DateTimeOffset.UtcNow, out _));
    }

    [Fact]
    public async Task Without_a_handoff_path_the_model_is_still_restored_after_clear()
    {
        store.Save(4242, new SwitchEntry("s1", Sonnet, DateTimeOffset.UtcNow));
        await Make().HandleAsync(s1, Clear("Run /clear."), 100, default, OnModel(HaikuId));
        Assert.Equal(new[] { "/clear", $"/model {Sonnet}" }, sent);
        Assert.Contains("clear only", Log());
    }

    [Fact]
    public async Task A_timeout_waiting_for_the_new_session_reports_the_lost_restore()
    {
        var h = Handoff();
        store.Save(4242, new SwitchEntry("s1", Sonnet, DateTimeOffset.UtcNow));
        accepts = text => { sent.Add(text); return true; }; // never registers the cleared session
        var o = new Orchestrator(new FakeInjector(text => { sent.Add(text); return true; }),
            new RateLimiter(TimeSpan.Zero, 100, TimeSpan.FromMinutes(10)), new ActedStore(Path.Combine(root, "acted.txt")),
            new DecisionLog(logPath), () => false, () => sessions.ToList(), _ => length,
            new OrchestratorOptions(false, TimeSpan.FromMilliseconds(60), TimeSpan.FromMilliseconds(10), TimeSpan.Zero), store);
        await o.HandleAsync(s1, Clear($"Run /clear and read `{h}`"), 100, default, OnModel(HaikuId));
        Assert.Contains("model restore not sent", Log());
        Assert.True(store.TryGet(4242, DateTimeOffset.UtcNow, out _)); // kept: the TTL sweep reports it if it is never applied
    }

    [Fact]
    public async Task A_clear_with_no_switch_in_flight_behaves_exactly_as_before()
    {
        var h = Handoff();
        await Make().HandleAsync(s1, Clear($"Run /clear and read `{h}`"), 100, default, OnModel(Sonnet));
        Assert.Equal(new[] { "/clear", $"Read \"{h}\" and follow its instructions." }, sent);
        Assert.DoesNotContain("did not take effect", Log());
    }
}
