// Memo backend: stores memos in Netlify Blobs, uses Claude to file them and answer questions,
// and keeps the filing system tidy over time (see ../lib/core.mjs and memo-reorg.mjs).
// Env vars (Netlify > Project configuration > Environment variables):
//   ANTHROPIC_API_KEY  - Claude key
//   MEMO_PASSCODE      - passcode the app asks for once per device
//   GEMINI_API_KEY     - voice transcription via Gemini (used if MEMO_OPENAI_KEY is not set)
//   MEMO_OPENAI_KEY    - optional, voice transcription via OpenAI
//   MEMO_MODEL_FAST / MEMO_MODEL_SMART / GEMINI_MODEL - optional model overrides
import { json, authorized, store, load, save, loadTax, saveTax, classify, claude, parseJSON, todayISO, providerError,
         TYPES, SMART, REORG_EVERY } from "../lib/core.mjs";

// Netlify's AI Gateway can inject its own OPENAI_API_KEY into functions, so Memo uses its own name for that key.
const OPENAI_KEY = process.env.MEMO_OPENAI_KEY;

async function file(memo, memos, tax, tz) {
  try {
    Object.assign(memo, await classify(memo.raw, memos.filter((m) => m.id !== memo.id), tax, tz), { filed: true });
    delete memo.fileError;
  } catch (e) {
    // Never lose a memo because the AI hiccuped.
    Object.assign(memo, {
      title: memo.title || memo.raw.split(/\s+/).slice(0, 6).join(" "),
      topic: memo.topic || "Unsorted", type: memo.type || "other", tags: memo.tags || [],
      people: memo.people || [], when: memo.when || null, text: memo.text || memo.raw,
      filed: false, fileError: String(e.message || e).slice(0, 200),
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
  if (!authorized(req)) return json({ error: "Wrong passcode" }, 401);

  const body = await req.json().catch(() => ({}));
  const s = store();
  const tz = body.tz;

  try {
    switch (body.action) {
      case "ping":
        return json({ ok: true, ai: !!process.env.ANTHROPIC_API_KEY, transcribe: !!(OPENAI_KEY || process.env.GEMINI_API_KEY) });

      case "list": {
        const tax = await loadTax(s);
        return json({ memos: await load(s), organized: { lastRun: tax.lastRun, summary: tax.summary, changed: tax.changed || 0, topics: tax.topics.length } });
      }

      case "transcribe": {
        if (!OPENAI_KEY && !process.env.GEMINI_API_KEY) return json({ error: "No transcription key set (GEMINI_API_KEY or MEMO_OPENAI_KEY)" }, 400);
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
          method: "POST", headers: { authorization: `Bearer ${OPENAI_KEY}` }, body: form,
        });
        if (!r.ok) throw await providerError("OpenAI", r);
        return json({ text: String((await r.json()).text || "").trim() });
      }

      case "add": {
        const raw = String(body.text || "").trim();
        if (!raw) return json({ error: "Empty memo" }, 400);
        const id = String(body.id || crypto.randomUUID());
        const existing = (await load(s)).find((m) => m.id === id);
        if (existing) return json({ memo: existing }); // idempotent retry from offline queue
        const memo = { id, raw, createdAt: body.createdAt || new Date().toISOString() };
        const tax = await loadTax(s);
        await file(memo, await load(s), tax, tz);
        const memos = await load(s); // reload right before saving to minimise clobbering
        memos.push(memo);
        await save(s, memos);
        const t = await loadTax(s);
        t.addsSince = (t.addsSince || 0) + 1;
        await saveTax(s, t);
        return json({ memo, reorgDue: memos.length >= 4 && t.addsSince >= REORG_EVERY });
      }

      case "restore": { // undo for discard/delete
        const m = body.memo;
        if (!m || !m.id) return json({ error: "Nothing to restore" }, 400);
        const memos = await load(s);
        if (!memos.some((x) => x.id === m.id)) { memos.push(m); await save(s, memos); }
        return json({ memo: m });
      }

      case "update": {
        const memos = await load(s);
        const m = memos.find((x) => x.id === body.id);
        if (!m) return json({ error: "Not found" }, 404);
        const p = body.patch || {};
        if ("topic" in p && p.topic && p.topic !== m.topic) m.lockedTopic = true; // the person chose this; reorganizing won't move it
        for (const k of ["text", "topic", "type", "title", "when", "pinned", "done"]) if (k in p) m[k] = p[k];
        if (Array.isArray(p.tags)) m.tags = p.tags;
        m.updatedAt = new Date().toISOString();
        await save(s, memos);
        return json({ memo: m });
      }

      case "refile": {
        const memos = await load(s);
        const m = memos.find((x) => x.id === body.id);
        if (!m) return json({ error: "Not found" }, 404);
        m.raw = m.text || m.raw;
        delete m.topic; delete m.lockedTopic;
        await file(m, memos, await loadTax(s), tz);
        await save(s, memos);
        return json({ memo: m });
      }

      case "delete": {
        const memos = (await load(s)).filter((m) => m.id !== body.id);
        await save(s, memos);
        return json({ ok: true });
      }

      case "renameTopic": {
        const memos = await load(s);
        memos.forEach((m) => { if (m.topic === body.from) m.topic = body.to; });
        await save(s, memos);
        return json({ ok: true });
      }

      case "ask": {
        const q = String(body.question || "").trim();
        if (!q) return json({ error: "Ask something" }, 400);
        return json(await ask(q, await load(s), body.history, tz));
      }

      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
};

export const config = { path: "/api/memo" };
