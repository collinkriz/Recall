# Memo

Tap, talk, done. Memo transcribes what you say, files it by topic/type/date with Claude, and lets you ask questions about anything you've saved.

## Netlify setup
1. Connect this repo (`recall`) to a new Netlify site. No build command; publish directory `.`.
2. Site configuration → Environment variables:
   - `ANTHROPIC_API_KEY` — your Claude API key (console.anthropic.com)
   - `MEMO_PASSCODE` — any passcode you choose
   - `MEMO_OPENAI_KEY` — optional but recommended: rock-solid voice transcription (gpt-4o-mini-transcribe) that works in Safari and from the home screen. Or set `GEMINI_API_KEY` instead (Google AI Studio). Without either, Memo falls back to the iPhone's built-in speech recognition.
3. Deploy, open the site on your iPhone in Safari, enter the passcode, then Share → Add to Home Screen.

Memos live in Netlify Blobs (synced across devices). Filing uses `claude-haiku-5-5`; answers use `claude-sonnet-5-5` (override with `MEMO_MODEL_FAST` / `MEMO_MODEL_SMART`).
