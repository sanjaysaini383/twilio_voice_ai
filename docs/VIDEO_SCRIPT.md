# Demo video script (2:30)

Format: phone on speaker in frame, laptop screen showing the Pushback dashboard behind it. No title card, no loading screens. The call is already ringing when the video starts.

| Time | Screen | Audio |
|---|---|---|
| 0:00–0:03 | Phone ringing on the desk, dashboard behind shows "Dialing…" | Ring. Hand picks up, taps speaker. |
| 0:03–0:12 | Dashboard status flips to "In scene · Ask for a raise". Transcript lines appear as they're spoken. | **Jules:** "Hi Sanjay, this is Jules from Pushback. You're about to rehearse asking for a raise. Dana, your manager, is on the line. Press pound any time for a coaching timeout, star to make it harder. Here she is." **Dana (new voice):** "Hey, come in. I've got about five minutes before my next thing. What's up?" |
| 0:12–0:30 | Caller speaks; transcript shows the `[signals]` note under the turn (filler words, delay). | **Caller:** "So, um, I wanted to talk about… my compensation. I think I deserve, like, more." **Dana:** "Everyone thinks that. Give me a number." |
| 0:30–0:45 | Caller interrupts mid-sentence; dashboard shows "caller interrupted after 1.1s" and Dana's line trimmed with "…". | **Dana:** "Look, there's a hiring freeze, and I've got four people asking me the same—" **Caller (over her):** "Fifteen percent. I shipped the billing migration alone." **Dana:** "Let me finish. Fifteen's above what I can sign. Why isn't that a precedent?" |
| 0:45–0:55 | Voiceover title lower-third: "Live barge-in. History trimmed to what was heard." | Brief VO: "Every interruption aborts the model mid-stream and rewrites the history to what was actually heard. Dana reacts to being cut off." |
| 0:55–1:10 | Caller presses `#`. Dashboard: tool `coach_timeout`, "voice switched to Sam". | DTMF beep. **Sam (third voice):** "Sam here. You said 'I think I deserve, like, more' and then trailed off. Lead with the number and one reason. Ready to go back in?" **Caller:** "Ready." DTMF beep. **Dana:** "So. Where were we. You were about to justify fifteen." |
| 1:10–1:30 | Caller holds ground; Dana says a handoff line; dashboard shows `escalate_counterpart`, "voice switched to Victor". | **Caller:** "Fifteen percent, because the migration saved us a contractor, and I'd like an answer by the thirtieth." **Dana:** "Hang on. I'm getting Victor." **Victor (fourth voice, slow):** "Dana looped me in. I have two minutes. Give me the number and why it's not a precedent." |
| 1:30–1:45 | Dashboard shows tool `send_text_note`; phone notification sound; cut to phone showing SMS. | **Caller:** "Text me that last line about precedent." **Victor:** "Hm. Fine. Sent. Now answer the question." |
| 1:45–2:00 | Dashboard: tool `schedule_callback` ("2 minutes"), then `end_session`. Status "Ended". | **Caller:** "Call me back in two minutes, I want to try that again. I'm done for now." **Victor:** "Two minutes. Don't waste them." **Jules:** "Scorecard's on its way. Talk soon." Click. |
| 2:00–2:12 | Scorecard card appears on the dashboard; phone shows the SMS: "Pushback scorecard. Ask for a raise, pressure 3/5: 71/100…" | VO: "A structured scorecard, generated from the transcript and the behavioural signals, texted by Twilio Messaging and shown on the page." |
| 2:12–2:22 | Phone rings again. Answer. | **Jules:** "Hey Sanjay, it's Jules, calling you back for round two. Last time: you trailed off before the number. Let's fix that. Here's Dana." **Dana:** "Back already? Go on then." |
| 2:22–2:30 | Architecture diagram (single frame, from the README). | VO: "Twilio ConversationRelay for speech, barge-in and DTMF. Claude streaming with nine real tools. SQLite memory. One Node process. Open source, MIT. Pushback." |

## Recording notes

- Record the real call; do not dub. The dashboard proves the timing.
- Keep the phone on speaker so the barge-in at 0:30 is audible on tape.
- If the CFO escalation does not trigger naturally by 1:10, press `*`; the dashboard shows the DTMF path and it reads just as well.
- The 2:12 callback requires the scheduler to be running; say "two minutes" on the call and cut the waiting time in the edit.
