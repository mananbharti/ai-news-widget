#!/usr/bin/env node
/**
 * build-widget.mjs — AI News Widgy widget data adapter.
 *
 * Reads Manan's ranked news.json (4 Gmail newsletters -> Gemini ranking ->
 * website) and writes widget.json in the v4 contract shape
 * (../v4/design-spec-v4.md §5), computing everything Widgy text layers
 * cannot: age labels, category + colour, big flag, interest tags, reading
 * time, Byte pose state + speech line, morning-briefing phase, and flat
 * story1_* / story2_* fields for Widgy JSON-endpoint key-path binding.
 *
 * No dependencies. Node >= 18 (global fetch).
 *
 * Repo version: defaults to the local news.json next to the repo root
 * (run from repo root: `node scripts/build-widget.mjs` -> ./widget.json).
 *
 * Usage:
 *   node scripts/build-widget.mjs              # local ./news.json -> ./widget.json
 *   node scripts/build-widget.mjs --in path/to/news.json --out path/to/widget.json
 *   node scripts/build-widget.mjs --url <url>  # fetch instead (debugging)
 *   node build-widget.mjs --out path.json      # write somewhere else
 *   node build-widget.mjs --now 2026-12-17T10:49:00+05:30   # pin "now" (testing)
 * Env: NEWS_JSON_URL overrides the default source URL.
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_URL = "https://mananbharti.github.io/ai-news-widget/news.json";
const TIME_ZONE = "Asia/Kolkata";

// ---------------------------------------------------------------- config ---

// v4 category system (design-spec-v4.md §5). Keyword rules are scored:
// title hits weigh 3x, why/body hits capped at 2; highest score wins,
// ties break in CATEGORY_ORDER. Fallback is "tools" (the builder bucket).
const CATEGORIES = {
  launch:   { label: "Launch",   emoji: "🚀", color: "#C7F65A" },
  research: { label: "Research", emoji: "🔬", color: "#B78CFF" },
  business: { label: "Business", emoji: "💼", color: "#7AB8FF" },
  safety:   { label: "Safety",   emoji: "🛡️", color: "#FF7A9C" },
  tools:    { label: "Tools",    emoji: "🛠️", color: "#4AD8E6" },
};
const CATEGORY_ORDER = ["safety", "launch", "research", "business", "tools"];

const CATEGORY_KEYWORDS = {
  safety: [
    "safety", "sue", "sues", "lawsuit", "court", "regulation", "regulator",
    "oversight", "guardrail", "guardrails", "ban", "banned", "policy",
    "harm", "risk", "risks", "misuse", "deepfake", "privacy", "copyright",
    "alignment", "pause", "monitor", "monitors", "compliance", "ethics",
    "anti-competitive", "hacking", "interpretability",
  ],
  launch: [
    "launch", "launches", "launched", "introduces", "introducing",
    "unveils", "unveiled", "releases", "released", "announces", "announced",
    "rolls out", "rollout", "debut", "now available", "ships", "shipping",
    "drops", "unveiling", "preview", "beta",
  ],
  research: [
    "research", "paper", "study", "benchmark", "arxiv", "scientists",
    "researchers", "discover", "discovery", "experiment", "findings",
    "technique", "architecture", "training method", "dataset",
  ],
  business: [
    "raises", "funding", "acquires", "acquisition", "merger", "revenue",
    "valuation", "investment", "investors", "market", "stock", "shares",
    "layoffs", "hiring", "internal", "staff", "workforce", "employees",
    "partnership", "deal", "billion", "million", "startup", "enterprise",
    "customers", "profit", "quarterly", "shipments", "export", "trade",
    "acquisition", "data acquisition",
  ],
  tools: [
    "tool", "tools", "app", "feature", "plugin", "api", "sdk",
    "open-source", "open source", "framework", "library", "workflow",
    "automation", "copilot", "extension", "developer", "coding",
    // Note: "agent(s)" is an interest tag, not a category signal — agent
    // products are usually launches, agent deployments usually business.
  ],
};

// Interest tags (gold ★ in the widget). Manan can edit this list.
const INTERESTS = ["agents", "models"];

// Tag vocabulary: label -> keywords that earn the tag.
const TAG_KEYWORDS = {
  agents: ["agent", "agents", "agentic", "autonomous"],
  models: ["model", "models", "llm", "gpt", "gemini", "claude", "llama"],
  robotics: ["robot", "robots", "robotics", "humanoid"],
  chips: ["chip", "chips", "gpu", "gpus", "semiconductor", "nvidia"],
  coding: ["coding", "code", "developer", "developers", "programming"],
  video: ["video", "videos"],
  image: ["image", "images", "photo", "photos"],
  voice: ["voice", "audio", "speech"],
  "open-source": ["open-source", "open source", "open weights"],
  regulation: ["regulation", "regulator", "court", "lawsuit", "sue", "sues"],
};

// Byte's English line bank (../v4/fun-lines.md). {n} = stories left.
// Picked deterministically by IST date + state so refreshes don't flicker.
const BYTE_LINES = {
  briefing: [
    "Morning brew is ready ☕",
    "I brought today's top stories",
    "Two minutes. Promise.",
    "Byte sifted it all for you",
    "Briefing first, then the world",
    "You're up? So is the news",
    "Today's menu is ready 📰",
    "Eyes open? Byte reporting in",
  ],
  excited: [
    "Whoa, this one's big 👀",
    "{n} fresh stories!",
    "Today is stacked 🔥",
    "This one first!",
    "Byte is fully charged ⚡",
    "Don't miss this one",
    "Something big happened today",
    "Antenna's heating up 📡",
  ],
  reading: [
    "Top story, coming up",
    "{n} left — easy",
    "This one's a good one",
    "One at a time, we've got this",
    "Sip, scroll, done ☕",
    // "Last one left!" is added only when n === 1 (see pickByteLine).
    "No rush, take your time",
    "Byte's sitting right here",
  ],
  worried: [
    "Uh oh, the pile grew 😰",
    "Old stories are stacking up",
    "Two minutes and we clear this",
    "Byte is sweating a little 💦",
    "One tap on Next — let's start",
    "The newspaper mountain is real",
    "Yesterday's news goes stale today",
    "Don't panic, Byte's got you",
  ],
  cool: [
    "Queue clear, sunglasses on 😎",
    "All caught up, champion!",
    "Inbox zero. Byte is happy.",
    "That's today done ✅",
    "Streak saved 🔥",
    "The day is yours now",
    "Byte's chilling too now",
    "Same time tomorrow?",
  ],
  sleepy: [
    "Byte is asleep… 🌙",
    "Fresh stories at 6 am",
    "Five more minutes…",
    "Morning brew, then news ☕",
    "Zzz… stories tomorrow, promise",
    "You should sleep too",
    "Nights are for sleep, not news",
    "Antenna off, dreams on ✨",
  ],
};

// ---------------------------------------------------------------- helpers ---

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") args.url = argv[++i];
    else if (a === "--in") args.input = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--now") args.now = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

// IST wall-clock parts for a Date, without any tz library.
function istParts(date) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(
    fmt.formatToParts(date).filter((x) => x.type !== "literal")
      .map((x) => [x.type, x.value]),
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    minute: Number(p.minute),
    label: `${p.hour}:${p.minute} IST`,
  };
}

function ageLabel(atMs, nowMs) {
  const diff = nowMs - atMs;
  if (!Number.isFinite(diff) || diff < 5 * 60_000) return "now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

function keywordHits(text, keywords) {
  const hay = ` ${String(text || "").toLowerCase()} `;
  let hits = 0;
  for (const kw of keywords) {
    // Word-boundary-ish match that also handles hyphens/phrases.
    const re = new RegExp(`(?<![a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
    if (re.test(hay)) hits++;
  }
  return hits;
}

function inferCategory(story) {
  const titleText = `${story.title || ""} ${story.short || ""}`;
  const bodyText = `${story.why || ""} ${(story.body || []).join(" ")}`;
  let best = "tools";
  let bestScore = 0;
  for (const cat of CATEGORY_ORDER) {
    // Headline signal dominates; body hits are capped so a launch story
    // whose body mentions tools/features still reads as a launch.
    const score =
      keywordHits(titleText, CATEGORY_KEYWORDS[cat]) * 3 +
      Math.min(2, keywordHits(bodyText, CATEGORY_KEYWORDS[cat]));
    if (score > bestScore) {
      bestScore = score;
      best = cat;
    }
  }
  return best; // "tools" fallback when nothing matches
}

function inferTags(story) {
  const text = `${story.title || ""} ${story.short || ""} ${story.why || ""}`;
  const found = Object.entries(TAG_KEYWORDS)
    .filter(([, kws]) => keywordHits(text, kws) > 0)
    .map(([label]) => ({ label, hot: INTERESTS.includes(label) }));
  // Interest tags first, then the rest; cap at 3 for the chip row.
  found.sort((a, b) => Number(b.hot) - Number(a.hot));
  return found.slice(0, 3);
}

function readingMins(story) {
  const words = (story.body || []).join(" ").split(/\s+/).filter(Boolean).length
    + (story.points || []).join(" ").split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
}

// Small stable hash (FNV-1a) for deterministic line picking.
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function pickByteLine(bank, istDate, countNew) {
  let lines = BYTE_LINES[bank] || BYTE_LINES.reading;
  if (bank === "reading" && countNew === 1) lines = [...lines, "Last one left!"];
  const line = lines[hash(`${istDate}:${bank}`) % lines.length];
  return line.replaceAll("{n}", String(countNew));
}

// ------------------------------------------------------------- transform ---

export function buildWidget(news, now = new Date()) {
  const rawStories = Array.isArray(news?.stories) ? news.stories : [];
  const ist = istParts(now);
  const nowMs = now.getTime();

  const stories = rawStories.map((s, i) => {
    const category = inferCategory(s);
    const age = ageLabel(s.at, nowMs);
    const mins = readingMins(s);
    const tags = inferTags(s);
    const source = s.source || (s.sources || []).map((x) => x.newsletter).join(" + ") || "";
    return {
      rank: String(i + 1).padStart(2, "0"),
      rank_num: i + 1,
      id: s.id || "",
      headline: s.short || s.title || "",
      title: s.title || s.short || "",
      why: s.why || "",
      why_label: s.why ? `Why it matters: ${s.why}` : "",
      source,
      site: s.site || "",
      url: s.url || "",
      image: s.image || "",
      at: s.at || null,
      age,
      age_label: age,
      source_age: source ? `${source} · ${age}` : age,
      score: typeof s.score === "number" ? s.score : null,
      big: typeof s.score === "number" && s.score >= 90,
      category,
      category_label: `${CATEGORIES[category].emoji} ${CATEGORIES[category].label}`,
      category_color: CATEGORIES[category].color,
      tags,
      tags_label: tags.map((t) => `${t.hot ? "★ " : ""}#${t.label}`).join("  "),
      mins,
      mins_label: `${mins} min`,
    };
  });

  // Stateless adapter: no read/skip tracking yet, so the ranked set is the
  // unread queue. count_new = stories.length (see README open items).
  const countNew = stories.length;
  const totalMins = stories.reduce((sum, s) => sum + s.mins, 0);
  const top = stories[0] || null;
  const topAgeHours = top?.at ? (nowMs - top.at) / 3_600_000 : Infinity;

  // Phase (Asia/Kolkata): night 23:00–06:00, briefing 06:00–11:00, else stories.
  const isNight = ist.hour >= 23 || ist.hour < 6;
  const phase = isNight ? "night" : ist.hour < 11 ? "briefing" : "stories";
  const status = isNight
    ? "Back at 6 am"
    : phase === "briefing"
      ? "Morning briefing"
      : countNew === 0
        ? "Queue clear"
        : "New stories";

  // Byte state, precedence per v3 STATE-MAPPING:
  // sleepy (night) > cool (0) > worried (>=7 and top >=18h, not big)
  // > excited (>=5 or top big) > reading (1-4).
  let byteState;
  if (isNight) byteState = "sleepy";
  else if (countNew === 0) byteState = "cool";
  else if (countNew >= 7 && topAgeHours >= 18 && !top?.big) byteState = "worried";
  else if (countNew >= 5 || top?.big) byteState = "excited";
  else byteState = "reading";

  const byteLine = pickByteLine(
    phase === "briefing" && byteState !== "cool" ? "briefing" : byteState,
    ist.date,
    countNew,
  );

  // Briefing summary: count, total mins, top categories by frequency
  // (rank order breaks ties).
  const catCounts = new Map();
  for (const s of stories) catCounts.set(s.category, (catCounts.get(s.category) || 0) + 1);
  const topCategories = [...catCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([category, count]) => ({
      category,
      label: `${CATEGORIES[category].emoji} ${CATEGORIES[category].label}`,
      color: CATEGORIES[category].color,
      count,
    }));

  const countLabel =
    countNew === 0 ? "Queue clear"
    : countNew === 1 ? "1 new story"
    : `${countNew} new stories`;
  const countPill =
    phase === "night" ? "🌙 Back at 6 am"
    : phase === "briefing" && countNew > 0 ? "☕ Morning briefing"
    : countNew === 0 ? "✅ Queue clear"
    : countLabel;
  const briefingLabel =
    countNew === 0
      ? "Nothing new — Byte is chilling 😎"
      : `Morning brew ☕ — ${countNew} ${countNew === 1 ? "story" : "stories"}, ${totalMins} min`;

  const widget = {
    // v4 contract core
    phase,
    status,
    status_label: status,
    state: byteState,
    byte_state: byteState,
    byte_line: byteLine,
    count_new: countNew,
    count_label: countLabel,
    count_pill: countPill,
    // Streak needs clear-history state the stateless adapter doesn't have yet.
    streak_days: 0,
    streak_label: "",
    total_mins: totalMins,
    total_mins_label: `${totalMins} min`,
    progress: { read: 0, total: countNew },
    progress_label: countNew ? `0 of ${countNew} read` : "All read",
    briefing: {
      count: countNew,
      total_mins: totalMins,
      label: briefingLabel,
      top_categories: topCategories,
      top_categories_label: topCategories.map((c) => c.label).join("  "),
    },
    briefing_label: briefingLabel,
    stories,
    // Beyond the top 3, for Large / extraLarge queue rows.
    queue: stories.slice(3),
    // Provenance / freshness
    updated_at: news?.updated || null,
    updated_label: ist.label,
    generated_at: now.toISOString(),
    ranked: Boolean(news?.ranked),
    model: news?.model || "",
  };

  // Flat convenience fields: Widgy JSON-endpoint layers bind one key path
  // per text layer (donor descriptor 66, key 23 = key-path array), and
  // array indexing in that path is unverified — flat keys always work.
  for (let i = 0; i < 6; i++) {
    const s = stories[i];
    const p = `story${i + 1}_`;
    widget[`${p}rank`] = s?.rank || "";
    widget[`${p}headline`] = s?.headline || "";
    widget[`${p}title`] = s?.title || "";
    widget[`${p}why`] = s?.why || "";
    widget[`${p}why_label`] = s?.why_label || "";
    widget[`${p}source`] = s?.source || "";
    widget[`${p}site`] = s?.site || "";
    widget[`${p}url`] = s?.url || "";
    widget[`${p}age_label`] = s?.age_label || "";
    widget[`${p}source_age`] = s?.source_age || "";
    widget[`${p}score`] = s?.score ?? "";
    widget[`${p}big`] = Boolean(s?.big);
    widget[`${p}big_label`] = s?.big ? "⚡ BIG STORY" : "";
    widget[`${p}category`] = s?.category || "";
    widget[`${p}category_label`] = s?.category_label || "";
    widget[`${p}category_color`] = s?.category_color || "";
    widget[`${p}tags_label`] = s?.tags_label || "";
    widget[`${p}mins`] = s?.mins ?? "";
    widget[`${p}mins_label`] = s?.mins_label || "";
    widget[`${p}image`] = s?.image || "";
  }

  return widget;
}

// ------------------------------------------------------------------ main ---

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node build-widget.mjs [--url <url> | --in <news.json>] [--out <widget.json>] [--now <ISO>]");
    return;
  }

  let news;
  // Repo default: local news.json in the working directory (repo root in CI).
  if (!args.input && !args.url && !process.env.NEWS_JSON_URL) args.input = "news.json";
  if (args.input) {
    news = JSON.parse(await readFile(args.input, "utf8"));
  } else {
    const url = args.url || process.env.NEWS_JSON_URL || DEFAULT_URL;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Fetch ${url} failed: HTTP ${res.status}`);
    news = await res.json();
  }

  const now = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`Invalid --now: ${args.now}`);

  const widget = buildWidget(news, now);
  const out = args.out || join(process.cwd(), "widget.json");
  await writeFile(out, `${JSON.stringify(widget, null, 2)}\n`, "utf8");
  console.log(
    `widget.json written: ${widget.count_new} stories, phase=${widget.phase}, ` +
    `byte_state=${widget.byte_state}, top="${widget.story1_headline}" -> ${out}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`build-widget failed: ${err.message}`);
    process.exitCode = 1;
  });
}
