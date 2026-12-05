// Shared helpers for Memo's functions: storage, Claude calls, filing and reorganizing.
import { getStore } from "@netlify/blobs";

export const KEY = "all";
export const TAX_KEY = "taxonomy";
export const FAST = process.env.MEMO_MODEL_FAST || "claude-haiku-5-5";
export const SMART = process.env.MEMO_MODEL_SMART || "claude-sonnet-5-5";
export const TYPES = ["idea", "todo", "reminder", "recommendation", "fact", "person", "quote", "other"];
export const REORG_EVERY = 6; // rethink the whole filing system after this many new memos

export const store = () => getStore({ name: "memo", consistency: "strong" });
export const load = async (s) => (await s.get(KEY, { type: "json" })) || [];
export const save = (s, memos) => s.setJSON(KEY, memos);
export const loadTax = async (s) => (await s.get(TAX_KEY, { type: "json" })) || { topics: [], addsSince: 0, lastRun: null, summary: "" };
export const saveTax = (s, t) => s.setJSON(TAX_KEY, t);

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export const authorized = (req) =>
  !!process.env.MEMO_PASSCODE && req.headers.get("x-memo-passcode") === process.env.MEMO_PASSCODE;

// Turns a provider error response into one readable sentence.
export async function providerError(name, r) {
  const raw = await r.text();
  let msg = raw;
  try { const d = JSON.parse(raw); msg = d.error?.message || d.message || raw; } catch {}
  msg = String(msg).replace(/\s+/g, " ").trim();
  if (r.status === 401 || r.status === 403) msg = "the API key was rejected — check it in Netlify";
  else if (r.status === 402 || /credit|billing|quota/i.test(msg)) msg = "out of credits — top up billing";
  else if (r.status === 429) msg = "too many requests, try again in a moment";
  return new Error(`${name}: ${msg.slice(0, 120)}`);
}

export async function claude(model, system, user, maxTokens = 800) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
  });
  if (!r.ok) throw await providerError("Claude", r);
  const d = await r.json();
  return d.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

export function parseJSON(t) {
  const m = t.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : t);
}

export const todayISO = (tz) => new Date().toLocaleDateString("en-CA", { timeZone: tz || "America/Detroit" });

// What the filing system looks like right now: topics with what belongs in them and how full they are, plus the tag vocabulary.
export function filingContext(memos, tax) {
  const counts = {};
  memos.forEach((m) => m.topic && (counts[m.topic] = (counts[m.topic] || 0) + 1));
  const desc = Object.fromEntries((tax.topics || []).map((t) => [t.name, t.description]));
  const topics = Object.keys(counts).sort((a, b) => counts[b] - counts[a])
    .map((t) => `- ${t} (${counts[t]})${desc[t] ? ` — ${desc[t]}` : ""}`);
  const tagCounts = {};
  memos.forEach((m) => (m.tags || []).forEach((t) => (tagCounts[t] = (tagCounts[t] || 0) + 1)));
  const tags = Object.keys(tagCounts).sort((a, b) => tagCounts[b] - tagCounts[a]).slice(0, 60);
  return { topics: topics.join("\n") || "(none yet)", tags: tags.join(", ") || "(none yet)" };
}

export async function classify(text, memos, tax, tz) {
  const ctx = filingContext(memos, tax);
  const system = `You file quick spoken memos for one person. Today is ${todayISO(tz)} (${new Date().toLocaleDateString("en-US", { weekday: "long", timeZone: tz || "America/Detroit" })}).
Their filing system so far — topics with how many memos each holds and what belongs there:
${ctx.topics}
Tags already in use (reuse these exact spellings when they fit): ${ctx.tags}

Return ONLY a JSON object, no prose:
{
 "title": "3-6 word summary",
 "topic": "Pick the existing topic this clearly belongs to. Only invent a new topic (1-3 words, Title Case) if nothing fits — a new topic should be something more memos are likely to join.",
 "type": one of ${JSON.stringify(TYPES)},
 "tags": ["2-5 lowercase keywords that will help find this later; prefer existing tags"],
 "people": ["names of people mentioned"],
 "when": "YYYY-MM-DD if the memo is about a specific date (resolve 'next Friday' etc. against today), else null",
 "cleaned": "the memo with speech-to-text glitches and filler words (um, like, so yeah) fixed. Keep the speaker's meaning and voice; do not add facts."
}`;
  const out = parseJSON(await claude(FAST, system, text, 500));
  return {
    title: String(out.title || "").slice(0, 80),
    topic: String(out.topic || "Unsorted").slice(0, 40),
    type: TYPES.includes(out.type) ? out.type : "other",
    tags: Array.isArray(out.tags) ? out.tags.slice(0, 5).map((t) => String(t).toLowerCase()) : [],
    people: Array.isArray(out.people) ? out.people.slice(0, 8).map(String) : [],
    when: /^\d{4}-\d{2}-\d{2}$/.test(out.when || "") ? out.when : null,
    text: String(out.cleaned || text),
  };
}

// Steps back and redesigns the filing system across every memo: merges near-duplicate topics,
// splits overgrown ones, keeps the tag vocabulary consistent. Topics the person set by hand are kept.
export async function reorganize(s) {
  const memos = await load(s);
  const tax = await loadTax(s);
  if (memos.length < 4) { await saveTax(s, { ...tax, addsSince: 0, lastRun: new Date().toISOString() }); return { changed: 0 }; }
  const lines = memos.slice(-1500).map((m) =>
    `${m.id} | ${m.topic || "Unsorted"}${m.lockedTopic ? " [locked]" : ""} | ${(m.tags || []).join(",")} | ${m.title || ""}: ${(m.text || m.raw || "").slice(0, 160)}`).join("\n");
  const system = `You maintain the filing system for one person's collection of quick memos. Your goal: when they browse or search later, related things sit together and nothing is hard to find.
Look at every memo and design the best set of topics for THIS collection as it stands now:
- Merge near-duplicates and overly narrow topics (e.g. "Cabin" + "Cabin Projects" + "Propane" -> "Cabin").
- Split a topic only when it has grown large (8+) and holds clearly distinct themes.
- Avoid one-memo topics unless the memo truly fits nowhere else; "Misc" is a last resort.
- Topic names: 1-3 words, Title Case, in the person's own vocabulary. Keep existing names when they still work — renaming everything is disruptive.
- A memo marked [locked] keeps its topic (the person chose it); keep that topic in the set and file similar memos there.
- Tags: 2-5 per memo, lowercase, consistent spelling across memos, useful for search (people, places, projects, things). Drop vague tags.
Return ONLY JSON:
{"topics":[{"name":"...","description":"one line: what belongs here"}],
 "changes":[{"id":"...","topic":"...","tags":["..."]}],
 "summary":"one short friendly sentence describing what you changed, or 'No changes needed.'"}
List in "changes" ONLY memos whose topic or tags should change.`;
  const out = parseJSON(await claude(SMART, system, lines, 8000));

  const fresh = await load(s); // reload: memos may have been added while we thought
  let changed = 0;
  for (const c of out.changes || []) {
    const m = fresh.find((x) => x.id === c.id);
    if (!m) continue;
    let touched = false;
    if (c.topic && !m.lockedTopic && c.topic !== m.topic) { m.topic = String(c.topic).slice(0, 40); touched = true; }
    if (Array.isArray(c.tags)) {
      const tags = c.tags.slice(0, 5).map((t) => String(t).toLowerCase());
      if (tags.join() !== (m.tags || []).join()) { m.tags = tags; touched = true; }
    }
    if (touched) changed++;
  }
  await save(s, fresh);
  const latest = await loadTax(s);
  await saveTax(s, {
    topics: (out.topics || []).map((t) => ({ name: String(t.name), description: String(t.description || "") })),
    addsSince: Math.max(0, (latest.addsSince || 0) - (tax.addsSince || 0)),
    lastRun: new Date().toISOString(),
    summary: changed ? String(out.summary || "") : "No changes needed.",
    changed,
  });
  return { changed, summary: out.summary };
}
