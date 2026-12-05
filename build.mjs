// Runs on every Netlify deploy: stamps the build time + commit so the app can show "Last updated".
import { writeFileSync } from "node:fs";
writeFileSync("version.json", JSON.stringify({
  built: new Date().toISOString(),
  commit: (process.env.COMMIT_REF || "local").slice(0, 7),
}));
console.log("version.json written");
