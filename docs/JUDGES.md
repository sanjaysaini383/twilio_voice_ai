# For judges: test Pushback in 90 seconds

**Two ways in, no setup.**

- **Dial the number on the demo page.** Works from any phone.
- **Enter your number and press "Call me now."** The server places the call via Twilio, so there is no international charge to you. The page then streams the call live: every spoken turn, interruption, voice switch, tool call and the final scorecard.

**What to do on the call**

1. Jules introduces the scene; the counterpart picks up in a different voice. Just talk. Try hesitating, rambling, or talking over them: the counterpart reacts to it.
2. Press `#` for a coaching timeout (third voice). Press `#` again to go back in.
3. Press `*` to escalate. In "Ask for a raise", Dana hands you to Victor the CFO.
4. Say "text me that" to receive a line by SMS mid-call.
5. Say "call me back in two minutes" to schedule round two. Hang up; your phone rings two minutes later and the line remembers what you worked on.
6. Say "I'm done" (or press `0`). A scorecard appears on the page and arrives by text.

**Call back.** The second call greets you by name if you gave one, references your last session and recommended pressure, and the counterpart pushes harder.

**If something's off**

- A judge test with no SMS received: delivery depends on the destination country's carrier rules; the scorecard is always on the page.
- Nothing on the dashboard: it filters to the most recent call; refresh and start another.
- Want to see the plumbing without a phone: `MOCK_LLM=true SKIP_TWILIO_SIGNATURE_VALIDATION=true npm run dev` then `npm run simulate` (see README).
