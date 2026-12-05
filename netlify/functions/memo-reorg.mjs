// Background job: rethinks Memo's topics and tags across everything saved. Runs up to 15 minutes.
import { authorized, store, reorganize } from "../lib/core.mjs";

export default async (req) => {
  if (!authorized(req)) return;
  const s = store();
  const flag = await s.get("reorg-running");
  if (flag && Date.now() - Number(flag) < 5 * 60 * 1000) return; // one at a time
  await s.set("reorg-running", String(Date.now()));
  try { await reorganize(s); }
  catch (e) { console.error("reorganize failed:", e.message); }
  finally { await s.delete("reorg-running"); }
};

export const config = { background: true, path: "/api/reorg" };
