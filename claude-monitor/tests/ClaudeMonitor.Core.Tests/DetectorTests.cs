using Xunit;
using ClaudeMonitor.Core;

namespace ClaudeMonitor.Core.Tests;

public class DetectorTests
{
    static readonly DateTimeOffset Now = new(2026, 10, 14, 12, 0, 0, TimeSpan.Zero);
    static readonly DetectorOptions Opts = new(TimeSpan.FromSeconds(5));
    const string Ask = "Handoff written. Run /clear and read .claude/handoff/x.md.";

    static Detection Eval(string[] lines, double quietSecondsAgo = 10) =>
        Detector.Evaluate(Fx.Parse(lines), Now.AddSeconds(-quietSecondsAgo), Now, Opts);

    [Fact]
    public void Fires_on_idle_end_turn_with_request()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant(Ask, "end_turn", "m1"), Fx.TurnEnd()]);
        Assert.Equal(DetectKind.Fire, d.Kind);
        Assert.Equal("m1", d.MessageUuid);
        Assert.Equal(Ask, d.MessageText);
    }

    [Fact]
    public void Skips_when_not_quiet_yet()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant(Ask)], quietSecondsAgo: 1);
        Assert.Equal(DetectKind.Skip, d.Kind);
        Assert.Contains("quiet", d.Reason);
    }

    [Fact]
    public void Skips_when_stop_reason_is_not_end_turn()
    {
        Assert.Equal(DetectKind.Skip, Eval([Fx.User("go"), Fx.Assistant(Ask, "tool_use")]).Kind);
    }

    [Fact]
    public void Skips_when_a_later_user_message_follows()
    {
        Assert.Equal(DetectKind.Skip, Eval([Fx.Assistant(Ask), Fx.User("ok wait")]).Kind);
    }

    [Fact]
    public void Skips_when_text_has_no_clear_request()
    {
        Assert.Equal(DetectKind.Skip, Eval([Fx.User("go"), Fx.Assistant("All done.")]).Kind);
    }

    [Fact]
    public void Skips_when_a_tool_call_in_this_turn_has_no_result()
    {
        var d = Eval([Fx.User("go"), Fx.ToolUse("t1"), Fx.Assistant(Ask)]);
        Assert.Equal(DetectKind.Skip, d.Kind);
        Assert.Contains("tool", d.Reason);
    }

    [Fact]
    public void Resolved_tool_calls_do_not_block()
    {
        var d = Eval([Fx.User("go"), Fx.ToolUse("t1"), Fx.ToolResult("t1"), Fx.Assistant(Ask)]);
        Assert.Equal(DetectKind.Fire, d.Kind);
    }

    [Fact]
    public void Orphan_tool_call_from_an_earlier_turn_does_not_block()
    {
        var d = Eval([Fx.User("first"), Fx.ToolUse("old"), Fx.User("second"), Fx.Assistant(Ask)]);
        Assert.Equal(DetectKind.Fire, d.Kind);
    }

    const string Notification = "<task-notification>\n<task-id>ad49916d</task-id>\n<status>completed</status>\n</task-notification>";
    const string HandbackMarker = "<system-reminder>\n<tools-used-before-summary>SubagentHandback</tools-used-before-summary>\n</system-reminder>";

    [Fact]
    public void Fires_when_a_subagent_task_notification_lands_after_the_closing_message()
    {
        // Real order from 2026-12-10: "Run /clear." reply, then the harness wrote the handback marker and the
        // <task-notification> as user entries within a second. The monitor used to skip: "not at end of turn".
        var d = Eval([Fx.User("go"), Fx.Assistant("Run /clear.", "end_turn", "m1"), Fx.TurnEnd(),
                      Fx.User(HandbackMarker, "u2"), Fx.User(Notification, "u3")]);
        Assert.Equal(DetectKind.Fire, d.Kind);
        Assert.Equal("m1", d.MessageUuid);
    }

    [Fact]
    public void Fires_on_the_reply_that_follows_stop_hook_feedback()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant("Handoff written.", "end_turn", "m1"),
                      Fx.User("Stop hook feedback:\nHANDOFF VALID. Reply with exactly this line: Run /clear.", "u2"),
                      Fx.Assistant("Run /clear.", "end_turn", "m2"), Fx.TurnEnd()]);
        Assert.Equal(DetectKind.Fire, d.Kind);
        Assert.Equal("m2", d.MessageUuid);
    }

    [Fact]
    public void A_real_user_message_after_an_automated_one_still_blocks()
    {
        Assert.Equal(DetectKind.Skip, Eval([Fx.User("go"), Fx.Assistant(Ask), Fx.User(Notification, "u2"), Fx.User("ok wait", "u3")]).Kind);
    }

    [Fact]
    public void A_pending_tool_call_still_blocks_when_a_notification_follows()
    {
        var d = Eval([Fx.User("go"), Fx.ToolUse("t1"), Fx.Assistant(Ask), Fx.User(Notification, "u2")]);
        Assert.Equal(DetectKind.Skip, d.Kind);
        Assert.Contains("tool", d.Reason);
    }

    [Fact]
    public void A_report_that_only_quotes_the_closing_line_does_not_fire()
    {
        // Real report that triggered a stray /clear at 11:27 on 2026-12-10.
        var report = "## Results\n- **\"Run /clear.\" dictated exactly once:** passes. `Stop` blocks once, then stays silent.";
        Assert.Equal(DetectKind.Skip, Eval([Fx.User("test it"), Fx.Assistant(report, "end_turn", "m1"), Fx.TurnEnd()]).Kind);
    }

    [Fact]
    public void Fires_past_several_kinds_of_harness_entries_after_the_closing_message()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant("Run /clear.", "end_turn", "m1"), Fx.TurnEnd(),
                      Fx.User("<system-reminder>\nnote\n</system-reminder>", "u2"),
                      Fx.User("[SYSTEM NOTIFICATION] background task done", "u3"),
                      Fx.User("<agent-message>hi</agent-message>", "u4")]);
        Assert.Equal(DetectKind.Fire, d.Kind);
        Assert.Equal("m1", d.MessageUuid);
    }

    [Fact]
    public void A_user_message_that_only_mentions_a_notification_tag_still_blocks()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant(Ask), Fx.User("why did <task-notification> appear?", "u2")]);
        Assert.Equal(DetectKind.Skip, d.Kind);
    }

    [Fact]
    public void Skips_when_only_automated_entries_follow_a_non_clear_message()
    {
        var d = Eval([Fx.User("go"), Fx.Assistant("All done, tests pass.", "end_turn", "m1"), Fx.TurnEnd(),
                      Fx.User(Notification, "u2")]);
        Assert.Equal(DetectKind.Skip, d.Kind);
    }

    [Fact]
    public void Skips_empty()
    {
        Assert.Equal(DetectKind.Skip, Eval([]).Kind);
    }
}
