# Architecture

Pushback is a single Node.js process. Twilio owns the phone call and the audio; the process owns the conversation,
the tools, and the memory. Nothing is simulated: every voice switch, text message, scheduled call and scorecard in
a demo is a real side effect of a tool Claude called during the call.

```mermaid
flowchart LR
  Caller((Caller's phone)) <-- PSTN --> Twilio[Twilio Voice]
  Judge[Judge's browser] -- "POST /api/call-me" --> App
  Twilio -- "POST /twiml/inbound | /twiml/outbound" --> App[Pushback server<br/>Fastify + TypeScript]
  App -- "TwiML <Connect><ConversationRelay>" --> Twilio
  Twilio <-- "wss://host/relay<br/>setup · prompt · interrupt · dtmf<br/>text · language · end" --> App
  App -- "messages.stream (tools)" --> Claude[Claude API]
  App -- "messages.create / SMS / WhatsApp / Lookup" --> TwilioREST[Twilio REST]
  App <--> SQLite[(SQLite<br/>callers · sessions · callbacks)]
  App -- "SSE /api/events" --> Judge
  Scheduler[Callback scheduler] -- "due rows → calls.create" --> TwilioREST
  Scheduler --- SQLite
```

## Call lifecycle

1. **A call starts** in one of three ways.
   - The caller dials the Twilio number. Twilio requests `POST /twiml/inbound`.
   - A judge enters a number on the web page. `POST /api/call-me` validates it (E.164, Twilio Lookup, per-number and per-IP cooldowns) and places an outbound call whose TwiML URL is `/twiml/outbound?mode=judge&scenario=…&pressure=…`.
   - The callback scheduler finds a due row in `callbacks` (created mid-call by the `schedule_callback` tool) and places an outbound call with `mode=callback`.
2. **TwiML hands the call to ConversationRelay.** Every webhook is verified against `X-Twilio-Signature`. The document (`src/twilio/twiml.ts`) sets ElevenLabs TTS with the host voice, Deepgram nova-3 transcription, full barge-in, DTMF reporting during agent speech, echo filtering, back-channel tolerance, reconnect-on-drop, a Google TTS/STT failover, and passes `mode`, `scenario`, `pressure` and `callback` as `<Parameter>` elements. There is deliberately no `welcomeGreeting`: the server speaks first over the socket, so the opening is scenario-specific and already in the right voice.
3. **The WebSocket session begins** (`src/relay/handler.ts`). The upgrade request's signature is checked. On `setup`, a `CallSession` is created: the caller row is upserted by phone number, their last three sessions are loaded, and a session row is written. If `connectionType` is `reconnect`, the socket is re-attached to the live session instead.
4. **Scripted opening** (`Conversation.start`). For judge and callback calls, Jules introduces the scene in one line, the voice switches, and the counterpart's scripted first line plays. Zero LLM round-trips before the caller hears a human-sounding opening. For plain inbound calls Jules greets (by name, if known) and asks which conversation they're dreading.
5. **Each caller turn** (`prompt` with `last: true`) is appended to history with a `[signals: …]` annotation in scene mode: response delay, filler-word count, word count, whether they interrupted. `Conversation.runTurn` then streams Claude's reply.
6. **Streaming** (`src/ai/claude.ts` or `src/ai/openai-compatible.ts`, chosen by `LLM_PROVIDER` or the credentials present). Every text delta is forwarded to Twilio as `{type: "text", token, last: false}`; when the message completes, `{token: "", last: true}` closes the talk cycle. If the model called tools, they run (with real side effects), their results go back, and the loop continues, up to five rounds per turn. The Claude engine uses the official SDK with a `cache_control` breakpoint on the stable system prompt and structured-output scorecards. The OpenAI-compatible engine speaks the chat-completions protocol over `fetch` (Groq, Gemini, OpenRouter, Ollama, …), accumulates streamed `tool_calls` deltas by index, and translates the shared Anthropic-shaped history (text, `tool_use`, `tool_result` blocks) into chat messages per request, so barge-in history repair behaves identically on both.
7. **Barge-in** (`interrupt`). Twilio stops TTS itself and tells us `utteranceUntilInterrupt`. If a generation is in flight, its `AbortController` fires and the engine commits the partial assistant turn as `<heard text> [cut off here]`. If the turn had already completed, the last assistant message is truncated the same way. The prompt tells the model what the marker means, so the counterpart reacts to being cut off instead of repeating itself. The interruption is also recorded as a signal on the caller's next turn.
8. **Turn serialisation.** A new `prompt` or `dtmf` while a turn is running aborts the running turn and waits for it to settle before starting the next one, so history is never interleaved.
9. **DTMF** shortcuts inject an operator note and run a turn: `#` coach timeout or resume, `*` escalate or raise pressure, `1`–`5` set pressure, `0` wrap up.
10. **Silence.** ConversationRelay has no silence event, so a timer is armed after each talk cycle (nudge delay plus the estimated playback time of what was just said). First expiry: nudge in character. Second: offer to wrap up. Third: end the call.
11. **Ending.** `end_session` sets a flag; after the goodbye line is sent, the server waits for its estimated playback time, sends `{type: "end"}`, and finalises: persist, generate the scorecard (structured output, with a free-form JSON fallback and a heuristic fallback), store it, send it by SMS or WhatsApp, and publish it to the dashboard. Twilio then requests `/twiml/after`, which hangs up. If the caller hangs up first, the socket close triggers the same finaliser after a reconnect grace window.

## Tools executed during the call

| Tool | Side effect | Backed by |
|---|---|---|
| `start_scene` | Loads a library or custom scenario, sets pressure, switches to the counterpart's voice | ConversationRelay `language` message, SQLite |
| `set_pressure` | Changes difficulty 1–5 | SQLite |
| `escalate_counterpart` | Swaps in the tougher persona (e.g. CFO for manager) with a new voice | ConversationRelay `language` message |
| `coach_timeout` | Pauses the scene, switches to Sam's voice, returns the last exchange and the caller's signals | ConversationRelay `language` message |
| `resume_scene` | Returns to the counterpart's voice and picks up mid-conversation | ConversationRelay `language` message |
| `schedule_callback` | Persists a due time; the scheduler places a real outbound round-two call | SQLite, Twilio `calls.create` |
| `send_text_note` | Texts the caller immediately | Twilio `messages.create` (SMS or WhatsApp sandbox) |
| `remember_name` | Stores the caller's name for future greetings | SQLite |
| `end_session` | Triggers scorecard, follow-up text and hang-up | Claude structured output, Twilio Messaging, ConversationRelay `end` |

Tool inputs stream eagerly (`eager_input_streaming: true`), so each one is validated with zod before it runs.

## State

SQLite via Node's built-in `node:sqlite` (no native build).

- `callers(phone, name, first_seen_at, last_seen_at, call_count)`: memory across calls, keyed by phone number.
- `sessions(id, call_sid, phone, direction, scenario_id, scenario_title, pressure, started_at, ended_at, turns, transcript_json, scorecard_json, signals_json)`: one row per call; the last three are summarised into the system prompt on the next call ("Last time you caved at the first objection").
- `callbacks(id, phone, scenario_id, note, due_at, status, created_at, placed_call_sid)`: scheduled round-two calls.

Live sessions are held in memory keyed by ConversationRelay `sessionId` for reconnects. An in-process event bus with a ring buffer feeds the dashboard's SSE stream.

## Voice UX decisions

- **Spoken-first prompt** (`src/ai/prompt.ts`): one to three sentences, under forty words, contractions, numbers as words, one question per turn, no lists or markdown, backchannel when the caller is mid-thought, never narrate tool use.
- **Three personas, three voices.** Jules (host), the counterpart, and Sam (coach) each have an ElevenLabs voice; voice changes are real `language` messages, so the caller hears a different person, not the same voice pretending.
- **Scripted first lines** for every library counterpart, so the scene opens instantly and consistently.
- **Signals, not sentiment claims.** The model gets what the transport can measure (delay, filler words, length, interruptions) and reacts to it in character; it is told never to read the signals aloud.
- **Unclear audio.** Empty or fragmentary transcripts get a one-line in-character "say that again", never a guess.
- **Pressure levels** are written as behaviour, not adjectives, so pressure 4 reliably interrupts rambling and pressure 1 reliably lets the caller win.
- **Safety clause**: genuine distress breaks character and points to real help.

## Latency budget

- First token streams to TTS as soon as Claude emits it; nothing waits for the full reply.
- `max_tokens` is 400 for voice turns; the prompt keeps turns short, so generation finishes while TTS is still speaking the first sentence.
- The stable system prompt is prompt-cached; the per-turn dynamic block is small.
- ElevenLabs Flash v2.5 via Twilio for low TTS start-up; Deepgram nova-3 for fast end-of-turn.
- Scripted openings remove the LLM from the first ten seconds entirely.
- Model is configurable: `claude-haiku-4-5` gives the lowest time-to-first-token on Claude, `claude-sonnet-4-6` the best in-character judgement; on Groq, `llama-3.3-70b-versatile` streams several hundred tokens per second, which makes the turn effectively TTS-bound.

## Security and abuse controls

- Twilio signature verification on every webhook and on the WebSocket upgrade (`src/twilio/signature.ts`); can only be disabled with an explicit env flag for the local simulator.
- `POST /api/call-me`: E.164 validation, Twilio Lookup, 90-second cooldown per number and per IP, outbound disabled when credentials are absent.
- Phone numbers are masked in logs and on the dashboard.
- Hard cap on call length (`MAX_CALL_MINUTES`) with a one-minute wrap-up warning injected into the prompt.

## Reliability

- `applicationReconnect="true"` plus in-memory session re-attachment: a dropped socket resumes the same conversation.
- `<Failover>` to Google TTS/STT if ElevenLabs or Deepgram is unavailable.
- Scorecard degrades from structured output to free-form JSON to a heuristic, so the call always ends with something useful.
- Without Twilio credentials, texts and calls log as dry-runs; without an Anthropic key, a scripted engine stands in so the transport, tools and state can still be exercised with `npm run simulate`.

## Known limits

- Tone is inferred from timing and wording; ConversationRelay delivers text, not audio features.
- The `end` message is sent after an estimated playback time rather than a `tokens-played` event; a long goodbye could be clipped by a second or so.
- Scheduled callbacks need the process running; there is no external job queue.
- SMS delivery depends on the destination country's rules (for example A2P 10DLC in the US, DLT in India). The dashboard always shows the scorecard regardless.
