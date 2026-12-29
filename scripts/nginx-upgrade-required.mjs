// Says whether deploying <to> over <from> bootstraps nginx or updates its image.
//
//   node scripts/nginx-upgrade-required.mjs <from> <to>
//
// A changed nginx service makes doco-cd recreate its container, and so does a
// changed file mounted into it, unless the label
// `cd.doco.deployment.recreate.ignore` names its target. The mounts
// (`- ./source:target`) and the label are read from the service's own text. Writes `bootstrap` to GITHUB_OUTPUT.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error("usage: nginx-upgrade-required.mjs <from> <to>");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

const serviceAt = (commit, name) => {
  let text;
  try {
    text = git("show", `${commit}:docker-compose.yml`);
  } catch {
    return "";
  }
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^  ${name}:\\s*$`).test(line));
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  return lines
    .slice(start, end === -1 ? lines.length : end)
    .map((line) => line.trimEnd())
    .filter((line) => line && !/^\s*#/.test(line))
    .join("\n");
};

const changedMounts = (service) => {
  const label = /cd\.doco\.deployment\.recreate\.ignore:.*?bindMounts:\s*\[([^\]]*)\]/.exec(service);
  const ignored = new Set(label ? label[1].split(",").map((target) => target.trim()) : []);
  const changed = git("diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean);
  return [...service.matchAll(/^\s*- ["']?\.\/([^:"'\n]+):([^:"'\n]+)/gm)]
    .filter(([, , target]) => !ignored.has(target))
    .flatMap(([, source]) => changed.filter((file) => file === source || file.startsWith(`${source}/`)));
};

const service = serviceAt(to, "nginx");
const serviceChanged = serviceAt(from, "nginx") !== service;
const mounted = changedMounts(service);
const bootstrap = serviceChanged || mounted.length > 0;
console.log(serviceChanged ? `the nginx service changed from ${from} to ${to}` : "the nginx service is unchanged");
if (mounted.length > 0) console.log(`changed files mounted into nginx that recreate it: ${mounted.join(", ")}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `bootstrap=${bootstrap}\n`);
