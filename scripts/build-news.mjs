// Builds news.json for the AI News Top 3 widget.
// 1. Reads the last 3 days of issues from the newsletters over Gmail IMAP (only these senders).
// 2. Pulls each issue's story links out of its plain-text part (the direct article links, not tracking links).
// 3. Asks Gemini Flash-Lite to pick and rank the biggest stories. Falls back to newest-first without a key.
// 4. Writes news.json with headlines, newsletter names, times and article links only.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildWidget } from "./build-widget.mjs";

const NEWSLETTERS = [
  { name: "The AI Field", match: /theaifield/i },
  { name: "Uncovering AI", match: /uncoverai|uncovering ai/i },
  { name: "Technology", match: /technology-newsletter|technology news/i },
  { name: "Evolving AI", match: /evolving/i },
];
// Bump when the ranking or writing instructions change, so the next run ranks again even with no new issues.
const RULES = 7;
const FRESH_H = 30; // today's news leads: stories from the last 30 h come first, older ones only fill the gaps
const DAYS = 3, MAX_ISSUES = 14, PER_ISSUE = 18, KEEP = 12, OUT = "news.json";
const SKIP_HOST = /(^|\.)(beehiiv\.com|instagram\.com|facebook\.com|x\.com|twitter\.com|linkedin\.com|threads\.net|tiktok\.com|youtube\.com\/@|technology\.io|evolvingai\.io|uncoverai\.co|theaifield\.com|typeform\.com|google\.com\/forms|forms\.gle|apple\.com\/app-store|apps\.apple\.com|play\.google\.com|bit\.ly|sparkloop\.app|beehiiv\.net)$/i;
const SKIP_TEXT = /^(read more|read online|view online|subscribe|sign up|unsubscribe|here|this|link|sponsor|advertise|learn more|try it|get started|click here)$/i;


// Widgy fields (count pill, Byte state/line, flat story1_* strings) ride along
// at the top level of news.json, so the existing workflow publishes them with
// no extra step. Fail-safe: if the adapter throws, news.json still writes.
const withWidget = out => {
  try {
    const { stories, ranked, model, generated_at, ...flat } = buildWidget(out);
    return { ...out, ...flat };
  } catch (e) { console.error("Widget fields failed:", e.message); return out; }
};

const sha = s => createHash("sha256").update(s).digest("hex").slice(0, 16);
const clean = s => String(s || "").replace(/[\p{Extended_Pictographic}️‍͏­​‌]/gu, "").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
const stripTracking = u => { try { const url = new URL(u); [...url.searchParams.keys()].forEach(k => { if (/^(utm_|ref$|_bhlid|mc_|fbclid|gclid|s$|source$)/i.test(k)) url.searchParams.delete(k); }); url.hash = ""; return url.toString(); } catch { return null; } };
const newsletterOf = (from, name) => NEWSLETTERS.find(n => n.match.test(from) || n.match.test(name || ""));

// The part of the issue that a link sits in: between the divider lines, as plain text.
function rangeAt(text, at) {
  const cuts = [...text.matchAll(/\n-{8,}\n|\n#{2,4} /g)].map(m => m.index);
  return [Math.max(0, ...cuts.filter(i => i <= at)), Math.min(text.length, ...cuts.filter(i => i > at), at + 4000)];
}
// The story's own picture: the nearest newsletter image to its link that is not a header, divider, logo, icon or ad.
function imageAt(text, at) {
  let best = null, dist = Infinity;
  for (const m of text.matchAll(/View image: \((https:\/\/media\.beehiiv\.com\/[^)\s]+)\)(?:\s*Follow image link: \(([^)\s]+)\))?/g)) {
    const file = m[1].split("/").pop().split("?")[0];
    if (/header|divider|logo|banner|footer|signature|avatar|icon|sponsor|morning|ad[_-]/i.test(file) || /^\d{1,2}\.(png|jpe?g|gif)$/i.test(file) || /subscribe|sponsor|utm_campaign/i.test(m[2] || "")) continue;
    const d = m.index < at ? at - m.index : (m.index - at) * 1.5;
    if (d < dist && d < 1800) { dist = d; best = m[1]; }
  }
  return best;
}
function sectionAt(text, at) {
  const [start, end] = rangeAt(text, at);
  return clean(text.slice(start, end).replace(/View image:.*?\)|Follow image link:.*?\)|Caption:/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\(https?:[^)\s]*\)/g, "").replace(/-{3,}|^#+\s*|\n#+\s*/g, " ").replace(/^\s*Instagram \| Sponsor This Newsletter/i, "")).slice(0, 2600);
}

// Without Gemini: the first sentences of the story's section, cut at a sentence end.
const leadOf = t => { const x = clean(t).replace(/^Welcome back to (the )?[A-Za-z ]{2,30}?(newsletter|\.)\s*/i, ""); const cut = x.slice(0, 700); const end = cut.lastIndexOf(". "); return [end > 200 ? cut.slice(0, end + 1) : cut]; };

// Story links from the plain-text part: [anchor](https://...) with the sentence around it.
export function storiesFrom(issue) {
  const text = issue.text || "", out = [], seen = new Set();
  const re = /\[([^\]\n]{6,220})\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = re.exec(text)) && out.length < PER_ISSUE) {
    const anchor = clean(m[1]), url = stripTracking(m[2]);
    if (!url || SKIP_TEXT.test(anchor) || anchor.length < 12) continue;
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (SKIP_HOST.test(host) || /subscribe|sponsor|advertis|referral|unsubscribe|preferences/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const from = Math.max(0, m.index - 160), ctx = clean(text.slice(from, m.index + m[0].length + 160).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/View image:.*?\)|Caption:|-{4,}|#{1,6} /g, " "));
    out.push({ anchor, url, host, context: ctx.slice(0, 360), section: sectionAt(text, m.index), image: imageAt(text, m.index) });
  }
  return out;
}

async function readIssues() {
  const { ImapFlow } = await import("imapflow");
  const { simpleParser } = await import("mailparser");
  const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }, logger: false });
  await client.connect();
  const issues = [];
  // Gmail's "All Mail" folder, whatever its name in the account's language.
  const all = (await client.list()).find(b => b.specialUse === "\\All")?.path || "[Gmail]/All Mail";
  const lock = await client.getMailboxLock(all);
  try {
    const since = new Date(Date.now() - DAYS * 86400000);
    // Gmail's own search, limited to the newsletter senders.
    const query = `newer_than:${DAYS}d from:(theaifield OR technology-newsletter OR uncoverai OR evolving) -in:spam -in:trash`;
    const uids = (await client.search({ since, gmraw: query }, { uid: true })) || [];
    for (const uid of uids.slice(-MAX_ISSUES)) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      const mail = await simpleParser(msg.source);
      const fromAddr = mail.from?.value?.[0]?.address || "", fromName = mail.from?.value?.[0]?.name || "";
      const nl = newsletterOf(fromAddr, fromName);
      if (!nl) continue;
      issues.push({ newsletter: nl.name, subject: clean(mail.subject), at: (mail.date || new Date()).getTime(), text: mail.text || "" });
    }
  } finally { lock.release(); await client.logout(); }
  return issues;
}

async function pickModel(key) {
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL];
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": key } });
  if (!r.ok) throw new Error("Gemini model list: HTTP " + r.status);
  const names = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent")).map(m => m.name.replace(/^models\//, ""));
  const lite = names.filter(n => /flash-lite/i.test(n) && !/preview|exp|image|tts|audio|live/i.test(n));
  const ver = n => (n.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;
  lite.sort((a, b) => ver(b) - ver(a) || a.length - b.length);
  // Backups for when Flash-Lite is overloaded: the plain Flash models, newest first.
  const flash = names.filter(n => /flash/i.test(n) && !/lite|preview|exp|image|tts|audio|live/i.test(n)).sort((a, b) => ver(b) - ver(a) || a.length - b.length);
  const list = [...lite.slice(0, 1), ...flash.slice(0, 2)];
  if (!list.length) throw new Error("No Flash model is available to this key");
  return list;
}

async function gemini(model, key, prompt, maxTokens, tries = 3) {
  for (let n = 1; ; n++) {
    try { return await geminiOnce(model, key, prompt, maxTokens); }
    catch (e) { if (n >= tries || /HTTP 4(00|01|03|04)/.test(e.message)) throw e; console.error(`Gemini try ${n} failed: ${e.message}`); await new Promise(r => setTimeout(r, 20000 * n)); }
  }
}
async function geminiOnce(model, key, prompt, maxTokens) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, responseMimeType: "application/json", maxOutputTokens: maxTokens } }),
  });
  if (!r.ok) throw new Error(`Gemini ${model}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
  const data = await r.json();
  const raw = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  return JSON.parse(raw.replace(/^```json\s*|```\s*$/g, ""));
}

// Step 1 picks and merges; step 2 writes the widget headline and the story page from the newsletters' own text.
async function rank(cands, key) {
  const models = await pickModel(key);
  let lastError = null;
  for (const model of models) {
    try { return await rankWith(model, cands, key); }
    catch (e) { lastError = e; console.error(`${model} failed: ${e.message}`); }
  }
  throw lastError;
}

async function rankWith(model, cands, key) {
  const list = cands.map((c, i) => `#${i} [${c.newsletter}, ${Math.round((Date.now() - c.at) / 3600000)}h ago] ${c.anchor} :: ${c.context}`).join("\n");
  const step1 = await gemini(model, key, `You pick the biggest AI and tech news for a student who follows AI closely.
Below are story links from newsletter issues. Each line: #id [newsletter, age] link text :: context.
Today's news matters most: prefer stories from the last ${FRESH_H}h, and take older ones only when they are clearly bigger. Pick the ${KEEP} most important, surprising or impactful DISTINCT stories. Several newsletters often cover the same event: give it ONCE, with its best id in "id" and every other id about the same news in "also", even when the newsletters word it differently. Never list the same news twice. Closely related news of one day (one company's launches, one wave of outages) may be merged into one story.
Prefer big AI launches, major company moves, research breakthroughs, security incidents and big money or policy news. Skip ads, sponsors, tool lists, tutorials, polls and self-promotion. Newer wins when importance is equal.
For each pick also give "event": one plain sentence naming the single news event, and "key": a short lowercase key for that event (company-product-action, e.g. "openai-gpt-6.3-astra-launch"). Two picks must never share an event.
Return JSON only: {"top":[{"id":number,"also":[numbers],"event":"","key":"","score":1-100}]} from biggest to smallest.

${list}`, 1500);
  if (!Array.isArray(step1.top)) throw new Error("Gemini step 1 has no top list");
  // Merge picks that Gemini names as the same event (same key, or the same main link), keeping the higher one.
  const picked = [], used = new Set(), byKey = new Map();
  const norm = k => String(k || "").toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "");
  for (const t of step1.top) {
    const c = cands[t.id]; if (!c) continue;
    const ids = [t.id, ...(Array.isArray(t.also) ? t.also : [])].filter(i => cands[i] && !used.has(i));
    const key = norm(t.key) || "id" + t.id, same = byKey.get(key);
    if (same) { ids.forEach(i => { used.add(i); if (cands[i] !== same.c && !same.also.includes(cands[i])) same.also.push(cands[i]); }); continue; }
    if (used.has(t.id)) continue;
    ids.forEach(i => used.add(i));
    const p = { c, also: ids.slice(1).map(i => cands[i]), event: clean(t.event), key, score: Math.max(1, Math.min(100, Math.round(+t.score || 50))) };
    byKey.set(key, p); picked.push(p);
  }
  const texts = picked.map((p, i) => `=== STORY ${i}\nEVENT: ${p.event || p.c.anchor}\n` + [p.c, ...p.also].map(x => `[${x.newsletter}] ${x.anchor}\n${x.section}`).join("\n---\n").slice(0, 5000)).join("\n\n");
  const step2 = await gemini(model, key, `For each STORY below, written from newsletter text, write about its EVENT only. The text around it may mention other news: leave that out, and never join two news items in one headline.
- "headline": clear, punchy, factual, max 80 characters
- "short": the same news for a tiny phone widget, max 42 characters, still specific (name the company or product)
- "why": why it matters, max 90 characters
- "body": 3 short paragraphs, 120 to 180 words in all, in your own plain words, only facts from the given text, no hype, no ads
- "points": 3 key takeaways, max 70 characters each
Use only facts in the given text. No emoji. Return JSON only: {"stories":[{"n":number,"headline":"","short":"","why":"","body":["",""],"points":["","",""]}]} with one entry per STORY number.

${texts}`, 8000);
  const byN = new Map((step2.stories || []).map(x => [x.n, x]));
  const stories = picked.map((p, i) => {
    const w = byN.get(i) || {};
    const sources = [p.c, ...p.also].filter((x, k, all) => all.findIndex(y => y.newsletter === x.newsletter) === k).map(x => ({ newsletter: x.newsletter, url: x.url, site: x.host }));
    return { ...p.c, also: p.also, title: clean(w.headline) || p.c.anchor, short: clean(w.short), why: clean(w.why), score: p.score,
      body: (Array.isArray(w.body) ? w.body : []).map(clean).filter(Boolean).slice(0, 5), points: (Array.isArray(w.points) ? w.points : []).map(clean).filter(Boolean).slice(0, 4), sources };
  });
  return { model, stories };
}

async function main() {
  const issues = process.env.ISSUES_FILE ? JSON.parse(readFileSync(process.env.ISSUES_FILE, "utf8")) : await readIssues();
  const cands = [];
  for (const issue of issues.sort((a, b) => b.at - a.at)) for (const s of storiesFrom(issue)) if (!cands.some(c => c.url === s.url)) cands.push({ ...s, newsletter: issue.newsletter, subject: issue.subject, at: issue.at });
  const input = sha(RULES + "|" + cands.map(c => c.url).join("|"));
  const old = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : null;
  // Today's news leads, every run: stories from the last FRESH_H hours first (by rank), older ones after.
  const fresh = s => Date.now() - s.at < FRESH_H * 3600000;
  const order = list => [...list.filter(fresh), ...list.filter(s => !fresh(s))];
  const keep = extra => {
    const next = withWidget({ ...old, stories: order(old.stories), ...extra });
    if (JSON.stringify(next) !== JSON.stringify(old)) writeFileSync(OUT, JSON.stringify(next, null, 1) + "\n");
  };
  if (old && old.input === input && old.ranked) { keep(); console.log("No new stories; news.json kept, today's first."); return; }

  let result = null, ranked = false, error = null;
  if (process.env.GEMINI_API_KEY && cands.length) {
    try { result = await rank(cands, process.env.GEMINI_API_KEY); ranked = true; } catch (e) { error = String(e.message).replace(/key=[^&\s]+/g, "key=…").slice(0, 300); console.error("Ranking failed:", error); }
  }
  // A failed ranking keeps the last good one, and notes the error for the next look.
  if (!ranked && old && old.ranked && old.stories && old.stories.length) {
    keep({ lastError: error, lastErrorAt: Date.now() });
    console.log("Kept the last ranked news.json.");
    return;
  }
  if (!result) {
    // Without Gemini: each issue's lead story, newest first.
    const leads = []; for (const c of cands) if (!leads.some(l => l.subject === c.subject)) leads.push(c);
    result = { model: null, stories: leads.map(c => ({ ...c, title: c.subject || c.anchor, why: c.subject ? c.anchor : "", score: 0 })) };
  }
  const stories = order(result.stories).slice(0, KEEP).map(s => {
    const title = clean(s.title), short = clean(s.short);
    return { id: sha(s.url), title, short: short && short.length <= 48 ? short : title.length <= 48 ? title : "", why: clean(s.why), source: s.newsletter, site: s.host, url: s.url, at: s.at, score: s.score,
      body: s.body && s.body.length ? s.body : leadOf(s.section), image: s.image || (s.also || []).map(x => x.image).find(Boolean) || null, points: s.points || [], sources: s.sources || [{ newsletter: s.newsletter, url: s.url, site: s.host }] };
  });
  const out = withWidget({ updated: Date.now(), ranked, model: result.model, input, stories, ...(error ? { lastError: error } : {}) });
  writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
  console.log(`Wrote ${stories.length} stories from ${issues.length} issues${ranked ? " ranked by " + result.model : " (not ranked)"}.`);
}
if (process.argv[1] && process.argv[1].endsWith("build-news.mjs")) main().catch(e => { console.error(e); process.exit(1); });
