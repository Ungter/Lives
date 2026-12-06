// one example hunch runs through the whole page; every number below belongs to it.
// rule levels are the profile defaults: maxDrawdownBps 2000, tauTrim 0.4, tauExit 0.2 (src/shared/schemas.ts)

export const EXAMPLE = {
  text: "Quantum computing stocks will have a strong Q1",
  inUsd: 50,
  nowUsd: 53.2,
  conviction: 72,
  startConviction: 50,
};

export const HUNCHES = [
  "Quantum computing stocks will have a strong Q1",
  "Memory chips stay in short supply",
  "Gold hits a new high",
  "AI keeps driving power demand",
];

export const BASKET = [
  { ticker: "IBM", weight: 40 },
  { ticker: "GOOGL", weight: 35 },
  { ticker: "QUBT", weight: 25 },
];

// position = how far the current value has travelled toward the trigger (0 = safe end, 1 = fires)
export const RULES = [
  { tag: "Loss", big: "−20%", rule: "Basket drops 20%", now: "now +6.4%", left: "26.4 pts to go", position: (20 - 6.4) / 40 },
  { tag: "Time", big: "Mar 31", rule: "March 31 passes", now: "day 2 of 118", left: "116 days to go", position: 2 / 118 },
  { tag: "Evidence", big: "<20%", rule: "Conviction under 20%", now: "now 72%", left: "52 pts to go", position: (100 - 72) / 80 },
];

// example findings; deltas add up to +22, which moves conviction from 50% to 72%.
// x/y place a card on the board (percent); mx/my are the two-column phone layout
export const EVIDENCE = [
  { id: "e1", delta: 6, text: "Quantum stocks up 4.1% this week", source: "Price · Pyth", x: 6, y: 14, rot: -4, mx: 3, my: 3 },
  { id: "e2", delta: 3, text: "New government quantum funding", source: "News · x402", x: 38, y: 6, rot: 3, mx: 51, my: 8 },
  { id: "e3", delta: -4, text: "Rate-cut odds fell", source: "News · x402", x: 68, y: 18, rot: -2, mx: 3, my: 36 },
  { id: "e4", delta: 5, text: "Big cloud deal for quantum compute", source: "News · x402", x: 14, y: 56, rot: 2, mx: 51, my: 41 },
  { id: "e5", delta: 8, text: "Analysts raise 2027 revenue forecasts", source: "News · x402", x: 46, y: 50, rot: -3, mx: 3, my: 69 },
  { id: "e6", delta: 4, text: "Short interest down 12%", source: "News · x402", x: 72, y: 62, rot: 4, mx: 51, my: 74 },
];

export const LOG = [
  { at: "Dec 5 14:02", text: "Conviction 66% to 72%" },
  { at: "Dec 3 22:41", text: "Bought IBM, $20.00" },
  { at: "Dec 3 22:41", text: "Bought Alphabet, $17.50" },
  { at: "Dec 3 22:40", text: "Plan confirmed, 3 exit rules" },
];

export const AGENT_TOPIC_URL = "https://hashscan.io/testnet/topic/0.0.11722570";
export const REPO_URL = "https://github.com/Ungter/Lives";
