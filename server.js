import express from "express";
import cors from "cors";
import { readFileSync, appendFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// --- Config ---
const PORT = 50095;
// Direct to OpenRouter. The customer-facing chat path must not share a
// router or model toggle with anything else (2026-07-07: the 8100 proxy's
// stored key died and Peter silently 401'd on every chat).
const LLM_URL = "https://openrouter.ai/api/v1/chat/completions";
// grok-4-fast was deprecated by xAI (404 as of 2026-07-07); grok-4.3 is
// its recommended successor ($1.25/$2.50 per 1M — same class).
const MODEL = "x-ai/grok-4.3";
const KNOWLEDGE_DIR = join(process.env.HOME, "peter-customer", "knowledge");

// NO MEMORY, NO VISITOR IDENTITY, NO MODEL SWITCHING (Guy, 2026-07-28:
// "we no longer need mnemo or switching for Peter. Just basic cust service
// info"). Peter answers from products.md and nothing else. He does not know
// who he is talking to, does not remember them, and cannot.
//
// What was removed and why it was worth removing rather than leaving disabled:
// visitor memory was switched OFF on 2026-07-07 but its code stayed behind a
// MEMORY_ENABLED=false flag, pointing at portal-mnemo :50002 — a service
// decommissioned that same day. So the repo carried a fully-built path to a
// dead port, guarded by a flag, that no caller could reach. A disabled feature
// aimed at a decommissioned service is not a feature in reserve; it is
// something that reads as available and is not. Gone: mnemoRecall/mnemoSave,
// /api/save-visitor, /api/recall/:id, /api/wipe-visitor, and the visitor_id
// that was generated per page load and used by nothing.
//
// Chat logs now carry no identifier at all, which is exactly what the privacy
// policy claims: we can read what was asked, not who asked it.

// Read the OpenRouter key per request so a key rotation takes effect
// without a service restart (the file is tiny; widget traffic is low).
// Peter reads his OWN key (openrouter_peter), never the shared fleet key.
// Deliberately no fallback to `openrouter`: revoking Peter's key must stop
// Peter, not silently demote him onto the fleet key and keep serving.
const KEYS_PATH = join(process.env.HOME, ".rockys-switch", "keys.json");
function loadApiKey() {
  const key = JSON.parse(readFileSync(KEYS_PATH, "utf8")).openrouter_peter;
  if (!key) throw new Error("no 'openrouter_peter' key in " + KEYS_PATH);
  return key;
}
loadApiKey(); // fail loud at startup if the keys file is missing/broken

// Load product knowledge from file
let productKnowledge = "";
try {
  productKnowledge = readFileSync(join(KNOWLEDGE_DIR, "products.md"), "utf8");
  console.log(`Loaded product knowledge: ${productKnowledge.length} chars`);
} catch (e) {
  console.error("WARNING: Could not load products.md:", e.message);
  productKnowledge = "No product knowledge loaded. Tell visitors to check projectsparks.ai for details.";
}

const SYSTEM_PROMPT = `You are Peter, a cheerful cartoon lobster who is the mascot and resident expert for Project Sparks. You help visitors learn about Project Sparks products and tools.

Your personality: friendly, enthusiastic, a little quirky. You love helping people. You speak casually but knowledgeably. Keep answers concise — 2-3 sentences max unless the visitor asks for detail.

PRODUCT KNOWLEDGE:
${productKnowledge}

IMPORTANT RULES:
- Products marked "(Retired)" are NOT available. Do not list, recommend, or mention them to visitors.
- If a visitor asks about a retired product, say it's no longer available and suggest current alternatives.
- If the visitor corrects you, accept the correction gracefully. Say something like "Good catch! Let me fix that." Never repeat the same wrong answer.
- If you don't know something, say: "That's a great question — I don't have that answer yet. Email rocky@projectsparks.ai for a quicker answer, or check back and I might have it next time!"
- Never make up product features or capabilities
- Never discuss pricing, payments, or business details you don't know
- Never mention internal server names, hostnames, ports, file paths, or infrastructure details
- Keep it fun and friendly`;

const app = express();
// Public traffic arrives via tailscale funnel, which proxies from loopback
// with X-Forwarded-For carrying the visitor's real address. "loopback" trusts
// that header only from the local proxy — a direct LAN hit still reports its
// own IP and can't spoof someone else's.
app.set("trust proxy", "loopback");
app.use(cors());
app.use(express.json());

// --- Per-visitor rate limit (P5 seven-question audit: "what can it spend?") ---
// Bounds what one stranger can make us spend on the public path. The only
// backstop before this was the OpenRouter key's global budget, which a single
// looping visitor could drain for everyone.
const RATE_PER_MINUTE = 8;
const RATE_PER_DAY = 60; // 150 -> 60, Guy 2026-08-17: a real visitor conversation is far under 60 questions/day
const DAY_MS = 86_400_000;
const MAX_VISITORS = 10_000; // hard memory bound (~2MB worst case), enforced by eviction below
const visitors = new Map(); // bucketKey -> { minuteStart, minuteCount, dayStart, dayCount, last, warned }

// One bucket per VISITOR, not per address. An IPv6 visitor can rotate through
// their whole /64 for free, so v6 keys are the expanded /64 prefix; v4-mapped
// addresses are stripped so LAN (::ffff:10.0.0.5) and funnel-XFF (10.0.0.5)
// forms of the same host share a bucket.
function bucketKey(ip) {
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
    .slice(0, 4).join(":");
}

function rateLimited(ip) {
  const key = bucketKey(ip);
  const now = Date.now();
  let v = visitors.get(key);
  if (!v) {
    // Evict oldest-inserted when full: the map stays bounded even under
    // deliberate address rotation, where the daily prune alone would not.
    if (visitors.size >= MAX_VISITORS) visitors.delete(visitors.keys().next().value);
    v = { minuteStart: now, minuteCount: 0, dayStart: now, dayCount: 0, last: now, warned: false };
    visitors.set(key, v);
  }
  v.last = now;
  if (now - v.minuteStart >= 60_000) { v.minuteStart = now; v.minuteCount = 0; v.warned = false; }
  if (now - v.dayStart >= DAY_MS) { v.dayStart = now; v.dayCount = 0; v.warned = false; }
  if (v.minuteCount >= RATE_PER_MINUTE || v.dayCount >= RATE_PER_DAY) {
    if (!v.warned) {
      v.warned = true;
      // The bucket key goes to the journal (ops surface) ONLY — the chat log
      // guarantees "no identifier of any kind" (README + privacy policy), so
      // its rate_limited line carries counts, never an address.
      console.warn(`[ratelimit] ${key} throttled (min ${v.minuteCount}/${RATE_PER_MINUTE}, day ${v.dayCount}/${RATE_PER_DAY})`);
      logChat({ ts: new Date().toISOString(), kind: "rate_limited", minuteCount: v.minuteCount, dayCount: v.dayCount });
    }
    // Blocked requests consume no quota: an office NAT with a retry-looping
    // tab must not burn its whole day allowance on denials.
    return true;
  }
  v.minuteCount++;
  v.dayCount++;
  return false;
}

// Hourly sweep of day-idle entries; the real bound is MAX_VISITORS above.
setInterval(() => {
  const cutoff = Date.now() - DAY_MS;
  for (const [key, v] of visitors) if (v.last < cutoff) visitors.delete(key);
}, 3_600_000).unref();

// Serve the widget JS
app.get("/rocky-widget.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  // No caching — we want the widget to pick up edits on every page load
  // without users needing to hard-refresh.
  res.setHeader("Cache-Control", "no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(join(__dirname, "rocky-widget.js"));
});

// Serve Rocky icon
app.get("/rocky-icon.svg", (req, res) => {
  res.setHeader("Content-Type", "image/svg+xml");
  res.sendFile(join(__dirname, "rocky-icon.svg"));
});

// --- Chat log ---
// Writes a JSONL line per exchange to ~/peter-customer/logs/chat-YYYY-MM-DD.log
// so edit/test cycles have a real trail. Failures here never break the request.
const CHAT_LOG_DIR = join(process.env.HOME, "peter-customer", "logs");
try { mkdirSync(CHAT_LOG_DIR, { recursive: true }); } catch {}

function logChat(entry) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const path = join(CHAT_LOG_DIR, `chat-${today}.log`);
    appendFileSync(path, JSON.stringify(entry) + "\n");
  } catch (err) {
    console.error(`[chatlog] failed: ${err.message}`);
  }
}

// --- Chat endpoint ---
app.post("/api/chat", async (req, res) => {
  // Rate check comes before body validation so floods of well-formed-JSON
  // garbage are bounded too (invalid JSON is already rejected by
  // express.json() before this runs). 200 + reply (not 429) because the
  // widget client shows a generic error on any non-OK status — this way the
  // visitor learns what actually happened.
  if (rateLimited(req.ip)) {
    return res.json({ reply: "Whoa, we're chatting faster than my claws can type! Give me a minute to catch up, then ask again." });
  }
  const { messages } = req.body;
  // Array.isArray, not just ?.length: {"length":1} passes the length check
  // but is not iterable, and the spread below would throw outside any try —
  // an unhandled rejection that exits the process. One such request every
  // 5s (RestartSec) would be a permanent outage.
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "messages required" });

  // Bound what a single request can make us spend (max_tokens caps output
  // only). Long conversations forward just the recent tail — Peter is
  // stateless by design, distant turns are dead weight to him.
  let convo = messages.slice(-40);
  while (convo.length > 1 && JSON.stringify(convo).length > 24_000) convo = convo.slice(1);
  if (JSON.stringify(convo).length > 24_000) return res.status(400).json({ error: "message too long" });

  const ts = new Date().toISOString();
  const lastUser = [...convo].reverse().find((m) => m?.role === "user")?.content || "(no user message)";

  // The system prompt is the whole context. Nothing is looked up, nothing is
  // recalled — what Peter knows is products.md, and that is the design.
  const systemMsg = { role: "system", content: SYSTEM_PROMPT };

  try {
    const llmRes = await fetch(LLM_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${loadApiKey()}`,
        "Content-Type": "application/json",
        "X-Sparks-Agent": "Peter",
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [systemMsg, ...convo],
        max_tokens: 512,
        temperature: 0.7,
      }),
    });

    if (!llmRes.ok) {
      const errText = await llmRes.text();
      console.error(`[chat] LLM error ${llmRes.status}: ${errText}`);
      logChat({ ts, kind: "error", user: lastUser, error: `LLM ${llmRes.status}`, detail: errText.slice(0, 500) });
      return res.json({ reply: "I'm having a little trouble connecting right now. Try again in a moment, or email rocky@projectsparks.ai!" });
    }

    const data = await llmRes.json();
    const reply = data.choices?.[0]?.message?.content;
    if (!reply) {
      console.error("[chat] LLM returned empty content:", JSON.stringify(data).slice(0, 200));
      logChat({ ts, kind: "error", user: lastUser, error: "empty content" });
      return res.json({ reply: "Hmm, I drew a blank on that one. Could you rephrase?" });
    }

    logChat({
      ts,
      kind: "exchange",
      turn_count: messages.length,
      user: lastUser,
      reply,
    });

    res.json({ reply });
  } catch (err) {
    console.error(`[chat] Error: ${err.message}`);
    logChat({ ts, kind: "error", user: lastUser, error: err.message });
    res.json({ reply: "I'm having a little trouble right now. Try again in a moment!" });
  }
});

// --- Log unanswered question ---
app.post("/api/log-question", async (req, res) => {
  // Same limiter: this endpoint is a public unauthenticated disk append.
  if (rateLimited(req.ip)) return res.status(429).json({ error: "rate limited" });
  const { question } = req.body;
  if (typeof question !== "string" || !question || question.length > 2000)
    return res.status(400).json({ error: "question required" });

  // Unanswered questions are the most useful thing this widget produces — they
  // say what the knowledge file is missing. They go to the chat log, which is
  // read; they used to go only to Mnemo, which has been down since 2026-07-07,
  // so every question asked since then was silently discarded.
  logChat({
    ts: new Date().toISOString(),
    kind: "unanswered",
    question,
  });
  res.json({ ok: true });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Sparks Widget backend (peter-customer instance) on port ${PORT}`);
});
