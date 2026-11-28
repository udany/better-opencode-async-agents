import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";

// The plugin is loaded from `dist/`, so a source change that was never rebuilt
// is invisible at runtime: the running process keeps serving the old bundle and
// the fix "does not work". This file records what `dist/` actually contains, and
// the plugin prints it at setup, so the answer to "am I running the fix?" is one
// line in the log instead of an investigation.

function git(command) {
  try {
    return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const info = {
  name: pkg.name,
  version: pkg.version,
  sha: git("git rev-parse --short HEAD"),
  branch: git("git rev-parse --abbrev-ref HEAD"),
  dirty: Boolean(git("git status --porcelain")),
  builtAt: new Date().toISOString(),
};

mkdirSync("dist", { recursive: true });
writeFileSync("dist/build-info.json", `${JSON.stringify(info, null, 2)}\n`, "utf8");
console.log(
  `[build-info] ${info.name}@${info.version} ${info.sha ?? "no-git"}${info.dirty ? "+dirty" : ""} -> dist/build-info.json`
);
