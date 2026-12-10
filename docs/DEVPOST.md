# Devpost submission text

**Project name:** Pushback

**Tagline:** Rehearse the hard conversation before you have it. A phone line that pushes back, remembers you, and coaches you mid-call.

**Track:** Track 2, The Voice-First NPC

## Inspiration

Everyone has a conversation they are putting off. Asking for the raise. Telling the landlord no. Calling the customer who has been on hold for forty minutes. Telling your mum you are moving abroad. We rehearse these in the shower, where nobody argues back. The only practice that transfers is practice out loud, under pressure, with a voice on the other end that does not let you off the hook. That is a phone call. So we built the other end of the phone call.

## What it does

You call Pushback (or enter your number and it calls you). Jules, the host, asks which conversation you are dreading. Then the line hands you to a counterpart in a different voice: Dana the manager, Frank the landlord, Mr. Reyes the furious customer, Priya the investor, Taylor the broke roommate, or your mum. Or describe your own and it builds the character on the spot.

The counterpart is not a chatbot with a costume. It has interests, objections in a particular order, and things it rewards and punishes. It reacts to how you behave on the line: hesitate for four seconds and Dana asks a harder question; ramble and she says "give me the short version"; talk over her and she tells you to let her finish. Hold your ground through two objections and she loops in Victor the CFO, who has a different voice and no patience.

Press `#` at any moment and Sam the coach cuts in, quotes what you actually said, gives you one line to try, and asks if you are ready to go back in. Press `*` to make it harder. Say "text me that line" and it arrives by SMS while you are still on the call. Say "call me back in two minutes" and the line rings you for round two. Say "I'm done" and a scorecard lands by text: a score, what worked, what cost you, your best line, the line to try next time.

Call again next week and it remembers: "Last time you caved at the first objection. Dana's going to push harder today."

## Who it's for

Anyone with a conversation they are avoiding. Specifically: early-career engineers negotiating their first raise, tenants facing a rent increase, new support reps who have never been yelled at, first-time founders before their first investor call, and people who need to say something hard to someone they love. It needs no app, no account and no screen; it works from any phone, which is also the point: the nervousness of a real call is part of the training.

## How it uses Twilio

- **ConversationRelay** carries the whole conversation: Deepgram speech-to-text, ElevenLabs text-to-speech, barge-in, DTMF detection during agent speech, echo filtering, back-channel tolerance and automatic reconnect are all configured in the `<ConversationRelay>` TwiML our server returns. Claude's tokens stream straight into TTS as they are generated.
- **Mid-call voice switching** uses ConversationRelay's `language` message: every persona change (host to counterpart, counterpart to CFO, counterpart to coach) is a real voice change the caller hears.
- **The interrupt event** drives both behaviour and memory: when the caller barges in we abort the in-flight generation, trim the conversation history to what was actually heard, and feed the interruption to the model as a signal the counterpart can react to.
- **DTMF events** are the caller's remote control: `#` timeout, `*` escalate, `1`–`5` pressure, `0` wrap up.
- **Programmable Voice REST API** places the outbound calls for the judge trigger ("Call me now") and for scheduled round-two callbacks.
- **Programmable Messaging** (SMS, or WhatsApp via the sandbox) sends mid-call notes and the end-of-call scorecard.
- **Lookup v2** validates numbers before the judge trigger spends a call.
- **Webhook signature validation** protects every HTTP webhook and the WebSocket upgrade.

## How we built it

Node.js and TypeScript on Fastify. A ConversationRelay WebSocket handler feeds a per-call session object that owns the conversation history, the transcript, the behavioural signals and the socket. The LLM is behind one small interface with two engines: Claude through the official SDK, and any OpenAI-compatible provider (we demo on Groq's free tier for its speed) through plain `fetch`. Both stream every token into TTS and run a manual tool loop so a Twilio `interrupt` can abort a turn mid-sentence. Nine tools run real side effects mid-call. SQLite (Node's built-in `node:sqlite`, no native build) stores callers, sessions, scorecards and scheduled callbacks. A scheduler turns due callbacks into outbound calls. The judge page streams the call over server-sent events, which is also how the demo video shows what is happening under the audio.

## Challenges

- **Making barge-in change the conversation, not just the audio.** Twilio stops TTS on its own, but the model still believes it said the whole sentence. We abort the stream, commit only `utteranceUntilInterrupt` plus a `[cut off here]` marker, and the prompt tells the model what that means.
- **Tone without audio.** ConversationRelay delivers text. We measured what the transport can measure (response delay, filler words, word count, interruptions) and gave the counterpart those as signals with a strict rule never to read them aloud.
- **First ten seconds.** Scripted openings in the right voice mean the caller hears a human-sounding scene before any LLM round-trip.
- **Hanging up gracefully.** There is no "TTS finished" callback in the basic flow, so the goodbye line's playback time is estimated before sending `end`.

## Accomplishments

A live, interruptible, multi-voice character that remembers you, with a coach you can summon with one key, round-two calls that actually ring, and a scorecard that quotes you back to yourself. All of it testable by a judge with one phone in ninety seconds.

## What we learned

Short turns are everything in voice. Forty words is a long time to listen to. The prompt spends more lines on how to sound on a phone than on what to say.

## What's next

Speaker diarisation for two-person rehearsal on speakerphone, multilingual scenes using ConversationRelay's `multi` language detection, Conversation Intelligence for post-call analytics, and a scenario builder so teams can load their own counterparts (support scripts, sales objections).

## Built with

Twilio ConversationRelay, Twilio Programmable Voice, Twilio Programmable Messaging, Twilio Lookup, Groq (Llama 3.3 70B) or Claude (Anthropic SDK), Node.js, TypeScript, Fastify, SQLite, ElevenLabs (via Twilio), Deepgram (via Twilio).
