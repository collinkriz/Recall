// Memo backend: stores memos in Netlify Blobs and uses Claude to file + answer questions.
// Env vars (Netlify > Site configuration > Environment variables):
//   ANTHROPIC_API_KEY  - your Claude API key
//   MEMO_PASSCODE      - any passcode you pick; the app asks for it once per device
//   MEMO_MODEL_FAST    - optional, model for filing memos (default claude-haiku-5-5)
//   GEMINI_API_KEY     - optional, voice transcription via Gemini (used if MEMO_OPENAI_KEY is not set)
//   MEMO_MODEL_SMART   - optional, model for answering questions (default claude-sonnet-5-5)
import { getStore } from "@netlify/blobs";

// Netlify's AI Gateway can inject its own OPENAI_API_KEY into functions, so Memo uses its own name for that key.
const OPENAI_KEY = process.env.MEMO_OPENAI_KEY;

const KEY = "all";
const FAST = process.env.MEMO_MODEL_FAST || "claude-haiku-5-5";
const SMART = process.env.MEMO_MODEL_SMART || "claude-sonnet-5-5";
const TYPES = ["idea", "todo", "reminder", "recommendation", "fact", "person", "quote", "other"];

// Turns a provider error response into one readable sentence.
async function providerError(name, r) {
  const raw = await r.text();
  let msg = raw;
  try { const d = JSON.parse(raw); msg = d.error?.message || d.message || raw; } catch {}
  msg = String(msg).replace(/\s+/g, " ").trim();
  if (r.status === 401 || r.status === 403) msg = "the API key was rejected — check it in Netlify";
  else if (r.status === 402 || /credit|billing|quota/i.test(msg)) msg = "out of credits — top up billing";
  else if (r.status === 429) msg = "too many requests, try again in a moment";
  return new Error(`${name}: ${msg.slice(0, 120)}`);
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const load = async (store) => (await store.get(KEY, { type: "json" })) || [];
const save = (store, memos) => store.setJSON(KEY, memos);

async function claude(model, system, user, maxTokens = 800) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
  });
  if (!r.ok) throw await providerError("Claude", r);
  const d = await r.json();
  return d.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

function parseJSON(t) {
  const m = t.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : t);
}

const todayISO = (tz) =>
  new Date().toLocaleDateString("en-CA", { timeZone: tz || "America/Detroit" }); // YYYY-MM-DD

async function classify(text, topics, tz) {
  const system = `You file quick spoken memos for one person. Today is ${todayISO(tz)} (${new Date().toLocaleDateString("en-US", { weekday: "long", timeZone: tz || "America/Detroit" })}).
Return ONLY a JSON object, no prose:
{
 "title": "3-6 word summary",
 "topic": "Short Title Case topic, 1-3 words. REUSE one of the existing topics when it reasonably fits; only invent a new one if none fit.",
 "type": one of ${JSON.stringify(TYPES)},
 "tags": ["up to 5 lowercase keywords useful for search later"],
 "people": ["names of people mentioned"],
 "when": "YYYY-MM-DD if the memo is about a specific date (resolve 'next Friday' etc. against today), else null",
 "cleaned": "the memo with speech-to-text glitches and filler words (um, like, so yeah) fixed. Keep the speaker's meaning and voice; do not add facts."
}
Existing topics: ${topics.length ? topics.join(", ") : "(none yet)"}`;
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

const topicsOf = (memos) => [...new Set(memos.map((m) => m.topic).filter(Boolean))];

async function file(memo, memos, tz) {
  try {
    Object.assign(memo, await classify(memo.raw, topicsOf(memos.filter((m) => m.id !== memo.id)), tz), { filed: true });
  } catch (e) {
    // Never lose a memo because the AI hiccuped.
    Object.assign(memo, {
      title: memo.raw.split(/\s+/).slice(0, 6).join(" "),
      topic: memo.topic || "Unsorted",
      type: memo.type || "other",
      tags: memo.tags || [],
      people: memo.people || [],
      when: memo.when || null,
      text: memo.text || memo.raw,
      filed: false,
      fileError: String(e.message || e).slice(0, 200),
    });
  }
  return memo;
}

async function ask(question, memos, history, tz) {
  const recent = [...memos].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 3000);
  const lines = recent
    .map((m) => `[${m.id}] ${m.createdAt.slice(0, 10)} | ${m.topic} | ${m.type}${m.when ? ` | about ${m.when}` : ""} | ${m.title}: ${m.text}`)
    .join("\n");
  const system = `You are Memo, the person's second brain. Below are every memo they've saved (newest first). Today is ${todayISO(tz)}.
Answer their question using ONLY these memos. Be brief, warm and direct, like a friend with a perfect memory. Mention when they saved it if it helps ("you noted this Oct 3").
If nothing matches, say so plainly and suggest what they might have called it. Never invent memos.
Return ONLY JSON: {"answer": "your reply", "ids": ["ids of the memos you used, most relevant first, max 6"]}

MEMOS:
${lines || "(no memos yet)"}`;
  const convo = (history || []).slice(-6).map((h) => `${h.role === "user" ? "Q" : "A"}: ${h.text}`).join("\n");
  const user = convo ? `Earlier in this chat:\n${convo}\n\nNew question: ${question}` : question;
  const out = parseJSON(await claude(SMART, system, user, 900));
  const valid = new Set(memos.map((m) => m.id));
  return { answer: String(out.answer || ""), ids: (out.ids || []).filter((id) => valid.has(id)) };
}

// Gemini transcription: sends the recording inline and asks for a plain transcript.
async function geminiTranscribe(bytes, mime) {
  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": process.env.GEMINI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [
        { inline_data: { mime_type: mime, data: bytes.toString("base64") } },
        { text: "Transcribe this voice memo word for word. Output only the transcript text, nothing else. If there is no speech, output nothing." },
      ] }],
      generationConfig: { temperature: 0 },
    }),
  });
  if (!r.ok) throw await providerError("Gemini", r);
  const d = await r.json();
  return (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!process.env.MEMO_PASSCODE) return json({ error: "MEMO_PASSCODE is not set in Netlify" }, 500);
  if (req.headers.get("x-memo-passcode") !== process.env.MEMO_PASSCODE) return json({ error: "Wrong passcode" }, 401);

  const body = await req.json().catch(() => ({}));
  const store = getStore({ name: "memo", consistency: "strong" });
  const tz = body.tz;

  try {
    switch (body.action) {
      case "ping":
        return json({ ok: true, ai: !!process.env.ANTHROPIC_API_KEY, transcribe: !!(OPENAI_KEY || process.env.GEMINI_API_KEY) });

      case "transcribe": {
        if (!OPENAI_KEY && !process.env.GEMINI_API_KEY)
          return json({ error: "No transcription key set (OPENAI_API_KEY or GEMINI_API_KEY)" }, 400);
        const mime = String(body.mime || "audio/mp4").split(";")[0];
        const ext = mime.includes("webm") ? "webm" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "mp4";
        const bytes = Buffer.from(String(body.audio || ""), "base64");
        if (bytes.length < 500) return json({ text: "" });
        if (!OPENAI_KEY) return json({ text: await geminiTranscribe(bytes, mime) });
        const form = new FormData();
        form.append("file", new Blob([bytes], { type: mime }), `memo.${ext}`);
        form.append("model", process.env.MEMO_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe");
        form.append("response_format", "json");
        const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
          method: "POST",
          headers: { authorization: `Bearer ${OPENAI_KEY}` },
          body: form,
        });
        if (!r.ok) throw await providerError("OpenAI", r);
        const d = await r.json();
        return json({ text: String(d.text || "").trim() });
      }

      case "list":
        return json({ memos: await load(store) });

      case "add": {
        const raw = String(body.text || "").trim();
        if (!raw) return json({ error: "Empty memo" }, 400);
        const id = String(body.id || crypto.randomUUID());
        const existing = (await load(store)).find((m) => m.id === id);
        if (existing) return json({ memo: existing }); // idempotent retry from offline queue
        const memo = { id, raw, createdAt: body.createdAt || new Date().toISOString() };
        await file(memo, await load(store), tz);
        const memos = await load(store); // reload right before saving to minimise clobbering
        memos.push(memo);
        await save(store, memos);
        return json({ memo });
      }

      case "update": {
        const memos = await load(store);
        const m = memos.find((x) => x.id === body.id);
        if (!m) return json({ error: "Not found" }, 404);
        const p = body.patch || {};
        for (const k of ["text", "topic", "type", "title", "when", "pinned", "done"]) if (k in p) m[k] = p[k];
        if (Array.isArray(p.tags)) m.tags = p.tags;
        m.updatedAt = new Date().toISOString();
        await save(store, memos);
        return json({ memo: m });
      }

      case "refile": {
        const memos = await load(store);
        const m = memos.find((x) => x.id === body.id);
        if (!m) return json({ error: "Not found" }, 404);
        m.raw = m.text || m.raw;
        delete m.topic;
        await file(m, memos, tz);
        await save(store, memos);
        return json({ memo: m });
      }

      case "delete": {
        const memos = (await load(store)).filter((m) => m.id !== body.id);
        await save(store, memos);
        return json({ ok: true });
      }

      case "renameTopic": {
        const memos = await load(store);
        memos.forEach((m) => { if (m.topic === body.from) m.topic = body.to; });
        await save(store, memos);
        return json({ ok: true });
      }

      case "ask": {
        const q = String(body.question || "").trim();
        if (!q) return json({ error: "Ask something" }, 400);
        return json(await ask(q, await load(store), body.history, tz));
      }

      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
};

export const config = { path: "/api/memo" };
