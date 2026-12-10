/**
 * Local stand-in for Twilio ConversationRelay.
 *
 * Opens a WebSocket to the running server, sends a `setup` message, then plays caller turns
 * the way Twilio would: `prompt` messages, `dtmf` digits and `interrupt` events.
 * Prints every message the server sends back (streamed `text` tokens, `language` voice switches, `end`).
 *
 * Interactive:   npm run simulate
 * Scripted:      npm run simulate -- --say "I want to practise asking for a raise" --say "I think I deserve fifteen percent" --dtmf "#" --say "ready" --say "I'm done"
 * Judge mode:    npm run simulate -- --scenario raise --mode judge --say "Hi Dana, I wanted to talk about my pay"
 *
 * Requires the server to run with SKIP_TWILIO_SIGNATURE_VALIDATION=true (the simulator cannot sign requests).
 */
import { createInterface } from "node:readline";
import WebSocket from "ws";

interface Args {
  url: string;
  from: string;
  scenario?: string;
  mode?: string;
  pressure?: string;
  steps: Array<{ kind: "say" | "dtmf" | "interrupt" | "wait"; value: string }>;
  quiet: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { url: process.env.SIM_URL ?? "ws://localhost:3000/relay", from: "+15550001111", steps: [], quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? "";
    if (a === "--url") args.url = next();
    else if (a === "--from") args.from = next();
    else if (a === "--scenario") args.scenario = next();
    else if (a === "--mode") args.mode = next();
    else if (a === "--pressure") args.pressure = next();
    else if (a === "--say") args.steps.push({ kind: "say", value: next() });
    else if (a === "--dtmf") args.steps.push({ kind: "dtmf", value: next() });
    else if (a === "--interrupt") args.steps.push({ kind: "interrupt", value: next() });
    else if (a === "--wait") args.steps.push({ kind: "wait", value: next() });
    else if (a === "--quiet") args.quiet = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const ws = new WebSocket(args.url);
const callSid = `CA${Math.random().toString(16).slice(2).padEnd(32, "0")}`;
const sessionId = `VX${Math.random().toString(16).slice(2).padEnd(32, "0")}`;

let currentLine = "";
let resolveTalkCycle: (() => void) | null = null;
let ended = false;

const print = (...parts: string[]) => {
  if (!args.quiet) console.log(...parts);
};

function waitForTalkCycle(timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      resolveTalkCycle = null;
      resolve();
    }, timeoutMs);
    resolveTalkCycle = () => {
      clearTimeout(t);
      resolveTalkCycle = null;
      resolve();
    };
  });
}

ws.on("open", () => {
  const customParameters: Record<string, string> = {};
  if (args.mode) customParameters.mode = args.mode;
  if (args.scenario) customParameters.scenario = args.scenario;
  if (args.pressure) customParameters.pressure = args.pressure;
  const outbound = args.mode === "judge" || args.mode === "callback";
  ws.send(
    JSON.stringify({
      type: "setup",
      sessionId,
      callSid,
      accountSid: "ACsimulated",
      from: outbound ? "+15550009999" : args.from,
      to: outbound ? args.from : "+15550009999",
      direction: outbound ? "outbound-api" : "inbound",
      callStatus: "in-progress",
      customParameters,
    }),
  );
  print(`[sim] connected as ${args.from} (${callSid})`);
});

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
  switch (msg.type) {
    case "text": {
      const token = String(msg.token ?? "");
      currentLine += token;
      if (msg.last) {
        print(`  AGENT: ${currentLine.trim()}`);
        currentLine = "";
        resolveTalkCycle?.();
      }
      break;
    }
    case "language":
      print(`  [voice -> ${String(msg.voice)}]`);
      break;
    case "end":
      print(`  [end] ${String(msg.handoffData ?? "")}`);
      ended = true;
      setTimeout(() => ws.close(), 200);
      break;
    default:
      print(`  [${String(msg.type)}] ${JSON.stringify(msg)}`);
  }
});

ws.on("close", () => {
  print("[sim] socket closed");
  process.exit(ended ? 0 : 1);
});

ws.on("error", (err) => {
  console.error("[sim] socket error:", err.message);
  process.exit(1);
});

function say(text: string) {
  print(`  CALLER: ${text}`);
  ws.send(JSON.stringify({ type: "prompt", voicePrompt: text, lang: "en-US", last: true }));
}
function dtmf(digit: string) {
  print(`  CALLER presses ${digit}`);
  ws.send(JSON.stringify({ type: "dtmf", digit }));
}
function interrupt(utteranceHeard: string) {
  print(`  CALLER interrupts (heard: "${utteranceHeard}")`);
  ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: utteranceHeard, durationUntilInterruptMs: 1200 }));
}

async function runScript() {
  await waitForTalkCycle(); // opening line(s)
  await new Promise((r) => setTimeout(r, 300));
  for (const step of args.steps) {
    if (ended) break;
    if (step.kind === "say") {
      say(step.value);
      await waitForTalkCycle();
    } else if (step.kind === "dtmf") {
      dtmf(step.value);
      await waitForTalkCycle();
    } else if (step.kind === "interrupt") {
      interrupt(step.value);
      await new Promise((r) => setTimeout(r, 300));
    } else if (step.kind === "wait") {
      await new Promise((r) => setTimeout(r, Number(step.value) * 1000));
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  // Give the server time to send `end` (it waits for the goodbye line to finish playing).
  const deadline = Date.now() + 15_000;
  while (!ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  if (!ended) {
    print("[sim] script finished; hanging up");
    ws.close();
    setTimeout(() => process.exit(0), 300);
  }
}

function runInteractive() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('[sim] type what the caller says. Commands: "/dtmf #", "/int <text heard so far>", "/quit"');
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    if (text === "/quit") {
      ws.close();
      rl.close();
      return;
    }
    if (text.startsWith("/dtmf ")) return dtmf(text.slice(6).trim());
    if (text.startsWith("/int ")) return interrupt(text.slice(5).trim());
    say(text);
  });
}

ws.once("open", () => {
  if (args.steps.length > 0) void runScript();
  else runInteractive();
});
