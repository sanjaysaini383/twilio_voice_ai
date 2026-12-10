# Pushback

**Rehearse the hard conversation before you have it.**

Pushback is a phone line. You call it, say which conversation you're dreading (a raise, a rent increase, a furious customer, a sceptical investor, your mum), and a counterpart picks up in their own voice and pushes back. They notice when you hesitate, ramble or interrupt. Press `#` and a coach cuts in with one specific observation and one line to try. Press `*` and the manager hands you to the CFO. Say "call me back in two minutes" and the line rings you for round two. When you hang up, a scorecard arrives by text. Next time you call, it remembers you.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), Track 2 (The Voice-First NPC), on Twilio ConversationRelay with a pluggable LLM (Claude, or any OpenAI-compatible provider such as Groq or Gemini).

## Try it in 90 seconds

1. Open the demo page and press **Call me now** (enter your number in international format), or dial the number shown on the page.
2. Jules introduces the scene. Dana, your manager, picks up: *"I've got about five minutes. What's up?"*
3. Ask for the raise. Hesitate, and she'll notice. Hold your ground through two objections and she'll loop in the CFO (or press `*`).
4. Press `#` for a timeout. Sam the coach quotes what you said and gives you one line to try. Press `#` again to go back in.
5. Say "call me back in two minutes" to schedule round two, "text me that line" to get it by SMS, or "I'm done" to finish.
6. The scorecard shows on the page and arrives by text.

Everything in that call is a real tool call: voice switches over the ConversationRelay socket, SMS via Twilio Messaging, a row in SQLite that the scheduler turns into an outbound call.

## How it scores

| Criterion | What Pushback does |
|---|---|
| Innovation | A rehearsal partner only works out loud, under time pressure, with a stranger's voice on the line. A phone call is the native medium. People call back because the next round is harder and the line remembers how they folded last time. |
| Technical implementation | Token-level streaming into TTS, barge-in with history repair, tool execution mid-turn (voice switch, SMS, scheduled outbound calls, SQLite memory), prompt caching, signature-verified webhooks and sockets, reconnect handling. |
| Voice UX | Spoken-first prompt (short turns, numbers as words, one question at a time), three distinct voices, scripted openings so the first seconds need no LLM, silence nudges, in-character recovery from mishears, DTMF shortcuts that work even while the agent is talking. |
| Impact | Salary talks, rent negotiations, customer de-escalation, investor pitches and family conversations are high-stakes and almost never practised. Pushback is practice with no app, no account, and no one watching. |
| Presentation | The dashboard streams the call live (transcript, interruptions, voice switches, tool calls, scorecard), which is also what the demo video shows. |

## Architecture

```mermaid
sequenceDiagram
  participant C as Caller
  participant T as Twilio ConversationRelay
  participant S as Pushback (Fastify)
  participant A as Claude
  participant R as Twilio REST
  participant D as SQLite
  C->>T: dials number / receives call
  T->>S: POST /twiml/inbound (signed)
  S-->>T: <Connect><ConversationRelay url=wss://…/relay>
  T->>S: ws setup {callSid, from, customParameters}
  S->>D: upsert caller, load last sessions
  S-->>T: text (scripted opening, host voice)
  C->>T: speaks
  T->>S: prompt {voicePrompt, last:true}
  S->>A: messages.stream(system+tools+history)
  A-->>S: text deltas
  S-->>T: text tokens (last:false …)
  A-->>S: tool_use start_scene
  S-->>T: language {voice: counterpart}
  S->>A: tool_result
  A-->>S: counterpart's first line
  C->>T: talks over the agent
  T->>S: interrupt {utteranceUntilInterrupt}
  S->>S: abort stream, mark history "[cut off here]"
  C->>T: presses #
  T->>S: dtmf {digit:"#"}
  S-->>T: language {voice: coach}
  C->>T: "I'm done"
  A-->>S: tool_use end_session
  S-->>T: text (goodbye), then end
  S->>A: scorecard (structured output)
  S->>R: messages.create (SMS)
  S->>D: save session + scorecard
  T->>S: POST /twiml/after → <Hangup/>
```

The full write-up, including the barge-in algorithm, the tool table, the state schema, the latency budget and the security controls, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it yourself

### Prerequisites

- Node.js 22.13 or newer (SQLite ships with Node, so there is no native build).
- A Twilio account with a voice-capable phone number. In the Twilio Console, go to **Voice → Settings → Privacy & Security** and accept the *Predictive and Generative AI/ML Features Addendum*; ConversationRelay will not connect until you do. ConversationRelay is not available on free trial accounts; the hackathon offers a Twilio credit code to registered participants.
- One model provider (see *Pick your model* below). An Anthropic key is one option, not a requirement.
- A public HTTPS/WSS tunnel for local development, e.g. [ngrok](https://ngrok.com).

### Pick your model

The hackathon rule is "Twilio handles the voice, you bring the LLM", and Pushback ships two engines behind one interface (`src/ai/engine.ts`). Set exactly one in `.env`:

| Option | Set | Notes |
|---|---|---|
| **Groq** (free tier, fastest) | `LLM_BASE_URL=https://api.groq.com/openai/v1`, `LLM_API_KEY=gsk_…`, `LLM_MODEL=llama-3.3-70b-versatile` | Key from [console.groq.com/keys](https://console.groq.com/keys). Tool calling and JSON mode supported. Best choice if you have no Anthropic account. |
| **Google Gemini** (free tier) | `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_API_KEY=AIza…`, `LLM_MODEL=gemini-3.5-flash-lite`, optional `LLM_EXTRA_BODY={"reasoning_effort":"low"}` | Key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey). `gemini-2.5-flash` is deprecated and routes to 3.5 Flash-Lite. |
| **Ollama** (local, free) | `LLM_BASE_URL=http://localhost:11434/v1`, `LLM_API_KEY=ollama`, `LLM_MODEL=llama3.1` | Needs a tool-capable model and a machine fast enough for sub-second first tokens. |
| **Claude** | `ANTHROPIC_API_KEY=sk-ant-…`, `CLAUDE_MODEL=claude-sonnet-4-6` | Uses the official SDK with prompt caching and structured scorecards. On your own machine `ant auth login` with `LLM_PROVIDER=anthropic` also works without a key. |
| **None** | `MOCK_LLM=true` | Scripted stand-in for testing the Twilio plumbing. |

Any other OpenAI-compatible provider (OpenRouter, Together, Mistral, Fireworks) works the same way. The engine is auto-detected from whichever credentials are present; `LLM_PROVIDER` forces it.

### Local

```bash
git clone https://github.com/sanjaysaini383/twilio_voice_ai.git
cd twilio_voice_ai
npm install
cp .env.example .env        # fill in TWILIO_*, ANTHROPIC_API_KEY
npm run dev                 # http://localhost:3000
```

In a second terminal:

```bash
ngrok http 3000
```

Put the ngrok hostname (no scheme) in `.env` as `PUBLIC_HOST=abc123.ngrok.app` and restart, or leave it unset and the server uses each request's `Host` header.

In the Twilio Console, open your number under **Phone Numbers → Manage → Active numbers** and set **A call comes in** to *Webhook*, `https://abc123.ngrok.app/twiml/inbound`, HTTP POST. Call the number.

Open `https://abc123.ngrok.app/` to use the judge page: pick a scene, enter a number, press **Call me now**, and watch the call stream in the right-hand panel.

### Without Twilio or an API key

The whole pipeline (streaming, barge-in, DTMF, tools, SQLite, scorecard, SSE) runs against a scripted stand-in engine and a fake Twilio client:

```bash
MOCK_LLM=true SKIP_TWILIO_SIGNATURE_VALIDATION=true npm run dev
```

```bash
npm run simulate -- --say "I want to practise asking for a raise" \
  --say "I think I deserve fifteen percent more" \
  --interrupt "That's not how I see it. What makes" \
  --say "Because I shipped the billing migration alone" \
  --dtmf "#" --say "ready" --say "call me back in 2 minutes" --say "I'm done"
```

`npm run simulate` with no arguments is interactive (`/dtmf #`, `/int <text heard>`, `/quit`). Add `--mode judge --scenario raise --pressure 3` to replay a web-triggered call.

### Deploy

Any host that runs Node 22 and supports WebSockets works (Fly.io, Railway, Render, a VPS). A `Dockerfile` is included:

```bash
docker build -t pushback .
docker run -p 3000:3000 --env-file .env -v pushback-data:/app/data pushback
```

Set `PUBLIC_HOST` to the deployed hostname and point the Twilio number's voice webhook at `https://<PUBLIC_HOST>/twiml/inbound`.

### Environment

| Variable | Purpose | Default |
|---|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | REST API and webhook signature validation | required for real calls |
| `TWILIO_PHONE_NUMBER` | The line callers dial and texts come from (E.164) | required |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | Any OpenAI-compatible provider (Groq, Gemini, Ollama, OpenRouter, …) | one model option required |
| `LLM_EXTRA_BODY` | JSON merged into every OpenAI-compatible request | empty |
| `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` | Claude via the official SDK | `claude-sonnet-4-6` (`claude-haiku-4-5` for lowest latency) |
| `LLM_PROVIDER` | Force `anthropic`, `openai` or `mock` | auto-detected |
| `PUBLIC_HOST` | Public hostname for TwiML/WebSocket URLs | request `Host` header |
| `FOLLOWUP_CHANNEL` | `sms` or `whatsapp` (Twilio sandbox) | `sms` |
| `ELEVENLABS_MODEL` | Suffix appended to voice ids | `flash_v2_5` |
| `SILENCE_NUDGE_SECONDS` | Seconds of silence before an in-character nudge | `12` |
| `MAX_CALL_MINUTES` | Hard cap per call | `12` |
| `CALL_ME_COOLDOWN_SECONDS` | Per-number and per-IP cooldown on the judge trigger | `90` |
| `DATABASE_PATH` | SQLite file | `./data/pushback.db` |
| `MOCK_LLM` | Use the scripted engine | `false` |
| `SKIP_TWILIO_SIGNATURE_VALIDATION` | Local simulation only | `false` |

## Project layout

```
src/
  index.ts                 server bootstrap
  config.ts                typed environment
  relay/                   ConversationRelay: protocol types, WebSocket handler, call session, conversation controller
  ai/                      system prompt, Claude engine, OpenAI-compatible engine (Groq/Gemini/Ollama), tools, scorecard, mock engine
  scenarios/library.ts     cast, voices, scenarios, pressure guide
  twilio/                  TwiML builder, signature verification, REST gateway
  state/db.ts              SQLite store
  web/                     webhooks, judge API, SSE event bus
  scheduler/callbacks.ts   places scheduled round-two calls
public/                    judge dashboard
scripts/simulate-call.ts   local stand-in for Twilio
docs/                      architecture, Devpost text, video script, judge guide
```

## Licence

MIT. See [LICENSE](LICENSE).
