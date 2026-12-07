// Native checks: Rust unit tests, package integrity, and each .play script in the software renderer.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const sh = process.env.STARHERMIT || "starhermit";
function run(cmd, args) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) { console.error(`FAILED: ${cmd} ${args.join(" ")}`); process.exit(r.status || 1); }
}
run("cargo", ["test", "--locked", "--offline", "--quiet"]);
run(sh, ["check", "."]);
for (const f of readdirSync("tools").filter((n) => n.endsWith(".play") && n !== "paint-bench.play")) {
  run(sh, [".", "--render-check", "--no-motion-blur", "--script", `tools/${f}`]);
}
console.log("native ok");
