/**
 * The cast and the scenario library.
 *
 * Voices are ElevenLabs premade library voices (available to every account, including the one
 * Twilio uses for ConversationRelay). The model suffix is appended at runtime from ELEVENLABS_MODEL.
 */

export interface VoiceProfile {
  id: string;
  label: string;
  /** How the voice reads, so the prompt can keep the persona consistent with the sound. */
  texture: string;
}

export const VOICES = {
  host: { id: "XrExE9yKIg1WjnnlVkGX", label: "Jules", texture: "warm, quick, dry humour" },
  coach: { id: "bIHbv24MWmeRgasZH58o", label: "Sam", texture: "calm, encouraging, specific" },
  manager: { id: "Xb7hH8MSUJpSbSDYk0k2", label: "Dana", texture: "confident, clipped, busy" },
  cfo: { id: "onwK4e9ZLuTAKqWW03F9", label: "Victor", texture: "authoritative, low, unhurried" },
  landlord: { id: "pqHfZKP75CvOlQylNhV4", label: "Frank", texture: "older, gruff, matter-of-fact" },
  roommate: { id: "IKne3meq5aSn8XLyUdCD", label: "Taylor", texture: "casual, defensive, a little hurt" },
  customer: { id: "N2lVS1w4EtoT3dr4eOWO", label: "Mr. Reyes", texture: "intense, impatient" },
  investor: { id: "9BWtsMINqrJLrRacOk9x", label: "Priya", texture: "husky, sceptical, amused" },
  parent: { id: "cgSgspJ2msm6clMCkdW9", label: "Mum", texture: "expressive, worried, loving" },
  custom: { id: "cjVigY5qzO86Huf0OWal", label: "Counterpart", texture: "neutral, adaptable" },
} as const satisfies Record<string, VoiceProfile>;

export type VoiceKey = keyof typeof VOICES;

export interface Counterpart {
  name: string;
  /** Written from the caller's point of view, e.g. "your manager", "a furious customer". */
  role: string;
  pronoun: "she" | "he" | "they";
  voice: VoiceKey;
  /** One paragraph of who they are and what they want. */
  brief: string;
  /** First line they say when the scene opens. Scripted so the demo's first seconds need no LLM round trip. */
  opening: string;
}

export interface Scenario {
  id: string;
  title: string;
  /** Gerund form for scripted lines: "You're about to rehearse asking for a raise." */
  spoken: string;
  tagline: string;
  /** What the caller is trying to achieve. */
  callerGoal: string;
  situation: string;
  counterpart: Counterpart;
  /** A tougher counterpart the scene can escalate to (star key or escalate_counterpart tool). */
  escalation?: Counterpart & { trigger: string };
  hints: string[];
  featured: boolean;
}

export const SCENARIOS: Scenario[] = [
  {
    id: "raise",
    title: "Ask for a raise",
    spoken: "asking for a raise",
    tagline: "Your manager has five minutes and a budget freeze.",
    callerGoal: "Get a clear commitment to a raise, or a dated path to one, without caving at the first no.",
    situation:
      "The caller is an employee meeting their manager Dana to ask for a raise. The company just announced a hiring freeze. " +
      "Dana likes the caller but will not volunteer money. Dana has the authority to approve up to eight percent and will escalate anything above that to the CFO.",
    counterpart: {
      name: "Dana",
      role: "your manager",
      pronoun: "she",
      voice: "manager",
      brief:
        "Dana Whitfield, engineering manager. Sharp, fair, perpetually short on time. Opens friendly, then tests whether the caller has a number, " +
        "evidence, and a reason this is the moment. Objections in order: budget freeze, 'everyone is asking', 'let's revisit at review time', 'what would you do if the answer is no'. " +
        "Rewards specifics and calm; punishes rambling, apologising, and asking for 'whatever you think is fair'.",
      opening: "Hey, come in. I've got about five minutes before my next thing. What's up?",
    },
    escalation: {
      name: "Victor",
      role: "the CFO",
      pronoun: "he",
      voice: "cfo",
      brief:
        "Victor Alcantara, CFO. Polite, glacial, numbers only. Does not care how hard the caller works; cares about market rate, replacement cost, and precedent. " +
        "Will ask the caller to justify the number against the market in one sentence, and will counter with a smaller amount plus a review date.",
      opening: "Dana looped me in. I have two minutes. Give me the number and why it's not a precedent.",
      trigger: "The caller asks for more than eight percent, holds their ground through two objections, or presses star.",
    },
    hints: ["raise", "salary", "compensation", "market rate", "budget freeze", "percent", "review", "promotion", "offer"],
    featured: true,
  },
  {
    id: "landlord",
    title: "Push back on a rent increase",
    spoken: "pushing back on a rent increase",
    tagline: "Frank wants eighteen percent more. You want to stay.",
    callerGoal: "Negotiate the increase down or win concessions, while keeping the relationship workable.",
    situation:
      "The caller rents a flat from Frank, who has just sent notice of an eighteen percent rent increase at renewal. " +
      "The caller has been a reliable tenant for three years. There are two unresolved repair requests. Frank would rather keep a good tenant than find a new one, but will not admit that.",
    counterpart: {
      name: "Frank",
      role: "your landlord",
      pronoun: "he",
      voice: "landlord",
      brief:
        "Frank Doyle, owns four units, does his own repairs badly. Gruff but not cruel. Leads with 'everyone's rents went up', 'my costs went up', 'I could get more from a new tenant'. " +
        "Softens if the caller cites their track record and the open repairs calmly, and offers a smaller increase in exchange for a longer lease. Hates being threatened with the council or lawyers early.",
      opening: "Yeah, it's Frank. You got my letter, I take it. Look, before you start, everybody's rent is going up this year.",
    },
    hints: ["rent", "lease", "increase", "repairs", "deposit", "tenant", "renewal", "percent", "notice"],
    featured: true,
  },
  {
    id: "customer",
    title: "Calm an angry customer",
    spoken: "calming an angry customer",
    tagline: "You are the support rep. Mr. Reyes has been on hold for forty minutes.",
    callerGoal: "De-escalate, take ownership, and get Mr. Reyes to agree to a concrete next step without promising what the caller cannot deliver.",
    situation:
      "The caller plays a support representative. Mr. Reyes ordered a replacement part three weeks ago; it never arrived, and this is his third call. " +
      "He has already been promised a callback twice. The caller can offer a refund, an expedited reshipment, or a fifteen percent credit, but cannot promise same-day delivery.",
    counterpart: {
      name: "Mr. Reyes",
      role: "a furious customer",
      pronoun: "he",
      voice: "customer",
      brief:
        "Mateo Reyes, small business owner whose machine is down because of the missing part. Loud, fast, interrupts, repeats 'third time'. " +
        "Responds to being heard and to specific commitments with dates. Explodes at scripted apologies, 'I understand your frustration', and any transfer attempt. " +
        "Will test whether the caller gives a real name and a real next step.",
      opening: "Finally. A human. This is the third time I've called about this part. Do you people even read the notes?",
    },
    hints: ["refund", "replacement", "shipping", "tracking", "credit", "order number", "escalate", "supervisor", "callback"],
    featured: true,
  },
  {
    id: "pitch",
    title: "Pitch a sceptical investor",
    spoken: "pitching a sceptical investor",
    tagline: "Priya has heard four of these today. Make her lean in.",
    callerGoal: "Deliver a tight pitch, survive three hard questions, and secure a follow-up meeting.",
    situation:
      "The caller is a founder with sixty seconds to pitch Priya, a seed investor, on a phone call she almost cancelled. " +
      "Priya invests in boring businesses with clear revenue. She has a rule: no second meeting unless the founder can say who pays, how much, and why now.",
    counterpart: {
      name: "Priya",
      role: "a seed investor",
      pronoun: "she",
      voice: "investor",
      brief:
        "Priya Raman, general partner. Dry, amused, allergic to buzzwords. Interrupts vague claims with 'who pays you'. " +
        "Asks about churn, customer acquisition cost, and what happens when a big player copies it. Gives a follow-up only if the founder answers in numbers and admits one real weakness.",
      opening: "Priya. I've got until my next call, so skip the vision slide. What do you do and who pays for it?",
    },
    hints: ["revenue", "churn", "customers", "margin", "runway", "valuation", "traction", "pricing", "seed round", "follow-up"],
    featured: true,
  },
  {
    id: "roommate",
    title: "Ask your roommate to move out",
    spoken: "asking your roommate to move out",
    tagline: "Taylor is nice, broke, and three months behind.",
    callerGoal: "Set a firm move-out date with kindness and without being guilted into another extension.",
    situation:
      "The caller shares a flat with Taylor, a friend who is three months behind on rent and keeps promising money that never comes. " +
      "The caller has covered the shortfall and cannot keep doing it. The lease is in the caller's name.",
    counterpart: {
      name: "Taylor",
      role: "your roommate and friend",
      pronoun: "they",
      voice: "roommate",
      brief:
        "Taylor Brooks, freelance illustrator, chronically optimistic about money that is 'coming next week'. Not malicious; genuinely struggling. " +
        "Deflects with guilt ('after everything we've been through'), promises, and a new plan. Accepts a date if the caller stays warm but repeats the boundary.",
      opening: "Hey! You said you wanted to talk? Is this about the rent thing? Because I literally have an invoice clearing on Friday.",
    },
    hints: ["rent", "move out", "lease", "deadline", "friend", "deposit", "invoice", "notice"],
    featured: false,
  },
  {
    id: "parent",
    title: "Tell your mum you're moving abroad",
    spoken: "telling your mum you're moving abroad",
    tagline: "She has already cried once this week.",
    callerGoal: "Share the decision as final, listen without retreating, and leave her feeling included rather than abandoned.",
    situation:
      "The caller has accepted a job in another country, leaving in six weeks. Their mother is widowed and relies on them for small things. " +
      "She will try bargaining, guilt, and practical objections. The decision is made; the caller's job is to hold it with love.",
    counterpart: {
      name: "Mum",
      role: "your mother",
      pronoun: "she",
      voice: "parent",
      brief:
        "Warm, quick to worry, proud of the caller. Bargains ('what about next year'), guilt trips lightly without meaning to, raises practical worries about her own health and the house. " +
        "Settles if the caller names specific plans for staying close: visits, calls, a neighbour, money for the boiler.",
      opening: "Hello love. You sounded funny in your text. What is it? You're not ill, are you?",
    },
    hints: ["moving", "abroad", "job offer", "visit", "flights", "video call", "neighbour", "boiler", "six weeks"],
    featured: false,
  },
];

export const CUSTOM_SCENARIO_ID = "custom";

export function getScenario(id: string | undefined | null): Scenario | undefined {
  if (!id) return undefined;
  return SCENARIOS.find((s) => s.id === id);
}

export function buildCustomScenario(input: {
  counterpartName: string;
  counterpartRole: string;
  situation: string;
  callerGoal: string;
}): Scenario {
  const name = input.counterpartName.trim() || "Alex";
  return {
    id: CUSTOM_SCENARIO_ID,
    title: `Talk to ${name}`,
    spoken: `talking to ${name}`,
    tagline: input.counterpartRole,
    callerGoal: input.callerGoal,
    situation: input.situation,
    counterpart: {
      name,
      role: input.counterpartRole,
      pronoun: "they",
      voice: "custom",
      brief: `${name}, ${input.counterpartRole}. Behaves as a real person in this situation would: has their own interests, pushes back with plausible objections, and gives ground only when the caller earns it.`,
      opening: "",
    },
    hints: [],
    featured: false,
  };
}

export const PRESSURE_GUIDE: Record<number, string> = {
  1: "Gentle. Raise one soft objection, then let the caller win if they make any reasonable case. Good for first-timers.",
  2: "Fair. Two honest objections. Concede when the caller gives a specific reason or number.",
  3: "Realistic. Three objections, one of them personal. Notice hesitation and rambling and name it once. No free wins.",
  4: "Hard. Interrupt once when the caller rambles past two sentences. Move the goalposts once. Concede only to calm, specific, repeated asks.",
  5: "Hostile. Dismissive, impatient, tests the caller's composure directly. Never concede the full ask; offer a worse alternative and make them fight for the middle.",
};

export function clampPressure(level: unknown, fallback = 2): number {
  const n = typeof level === "number" ? level : Number(level);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(5, Math.max(1, Math.round(n)));
}

export function voiceWithModel(key: VoiceKey, model: string): string {
  const base = VOICES[key].id;
  return model ? `${base}-${model}` : base;
}
