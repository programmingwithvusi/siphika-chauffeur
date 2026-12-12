#!/usr/bin/env node
// deps-guard v1 (managed by agent-forge: npm run deps-guard). Local edits are overwritten on the next sync.
//
// Fixes the most common way a dependency update breaks `npm ci`:
// one package is updated (say vite 6 -> 8) and its peer requirement (esbuild ^0.27 || ^0.28)
// no longer matches what package.json pins for another direct dependency (esbuild ^0.25).
// npm then refuses to install (ERESOLVE) and CI goes red.
//
// What it does, for every direct dependency's peerDependencies (optional peers included: npm
// enforces them when the package is present), when a requirement excludes what package.json
// allows for another direct dependency:
//   1. Catch up: if a newer release of the REQUIRING package, in its current major version,
//      accepts what we have, move that package up (e.g. a plugin that now supports vite 8).
//   2. Hold: otherwise move the REQUIRED package to the highest version every requirer accepts
//      (e.g. esbuild ^0.25 -> ^0.28.2 for vite 8, or a too-new esbuild 0.29 back to 0.28.x),
//      but never below what the base branch already has (--base), so nothing on main regresses.
//   3. Report: if neither works, change nothing for it and say which packages disagree. That
//      means "this update can't land yet" (one of them hasn't released support).
// Repeats until stable (a moved package can bring new peer requirements), then refreshes
// package-lock.json without running install scripts.
//
// Usage: node .github/deps-guard/peer-align.mjs [--base base-package.json] [--dry-run] [--report report.md]
// Exit codes: 0 = aligned or nothing to do, 2 = can't align (see report), 1 = tool error.
// Needs only Node 18+ and npm. No dependencies.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

/** Direct dependencies as { name: { range, section } }. Skips git/file/link/workspace specs. */
export function directDependencies(pkg) {
  const out = {};
  for (const section of SECTIONS) {
    for (const [name, range] of Object.entries(pkg[section] ?? {})) {
      if (typeof range !== "string") continue;
      if (/^(git|github:|file:|link:|workspace:|npm:|https?:)/.test(range) || range.includes("/")) continue;
      out[name] = { range, section };
    }
  }
  return out;
}

/** Keeps the style of the existing range: ^1.2.3 -> ^NEW, ~1.2.3 -> ~NEW, 1.2.3 -> NEW, other -> ^NEW. */
export function rewriteRange(oldRange, version) {
  const r = oldRange.trim();
  if (r.startsWith("~")) return `~${version}`;
  if (/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(r)) return version;
  return `^${version}`;
}

function majorOf(version) {
  const p = parse(version);
  return p ? (p[0] > 0 ? `${p[0]}` : `0.${p[1]}`) : null;
}

/**
 * Works out the changes. `registry` is injected so this can be tested without the network:
 *   registry.versions(name, range) -> Promise<string[]>  versions satisfying range (any order)
 *   registry.peers(name, version)  -> Promise<object>    peerDependencies of that version
 *   registry.highest(name, range)  -> Promise<string|null>
 *   registry.all(name)             -> Promise<string[]>  every published release
 * `floors` maps a package to the range the base branch has; nothing moves below it.
 * Returns { changes: [{name, from, to, kind, because}], conflicts: [...], rounds }.
 */
export async function planAlignment(pkg, registry, { maxRounds = 6, floors = {} } = {}) {
  const deps = directDependencies(pkg);
  const overrides = pkg.overrides ?? {};
  const ranges = Object.fromEntries(Object.entries(deps).map(([n, d]) => [n, d.range]));
  const changes = new Map();
  let conflicts = [];
  let rounds = 0;

  const record = (name, to, kind, because) => {
    const from = changes.get(name)?.from ?? ranges[name];
    ranges[name] = rewriteRange(ranges[name], to);
    changes.set(name, { name, from, to: ranges[name], kind, because });
  };

  const floorOf = async (name) => (floors[name] ? await registry.highest(name, floors[name]) : null);

  for (; rounds < maxRounds; rounds++) {
    conflicts = [];
    const picked = {};
    for (const [name, range] of Object.entries(ranges)) picked[name] = await registry.highest(name, range);

    const requirements = {}; // target -> [{ by, byName, requires }]
    for (const [name, version] of Object.entries(picked)) {
      if (!version) continue;
      const peers = (await registry.peers(name, version)) ?? {};
      for (const [target, requires] of Object.entries(peers)) {
        if (!(target in ranges) || target in overrides) continue;
        (requirements[target] ??= []).push({ by: `${name}@${version}`, byName: name, requires });
      }
    }

    let moved = false;
    for (const [target, reqs] of Object.entries(requirements)) {
      const current = picked[target];
      const unhappy = [];
      for (const req of reqs) {
        const ok = await registry.versions(target, req.requires);
        if (!current || !ok.includes(current)) unhappy.push(req);
      }
      if (!unhappy.length) continue; // Already fine.

      // 1. Catch up: a newer release of each unhappy requirer, same major, that accepts `current`.
      if (current) {
        let allCaughtUp = true;
        const bumps = [];
        for (const req of unhappy) {
          const have = picked[req.byName];
          const candidates = (await registry.all(req.byName))
            .filter((v) => majorOf(v) === majorOf(have) && compareVersions(v, have) > 0)
            .sort(compareVersions)
            .reverse();
          let found = null;
          for (const v of candidates) {
            const peerRange = ((await registry.peers(req.byName, v)) ?? {})[target];
            if (!peerRange || (await registry.versions(target, peerRange)).includes(current)) {
              found = v;
              break;
            }
          }
          if (found) bumps.push([req.byName, found, req]);
          else allCaughtUp = false;
        }
        if (allCaughtUp && bumps.length) {
          for (const [name, v, req] of bumps) {
            record(name, v, "catch-up", [{ by: `${target}@${current}`, requires: `a ${name} release that supports it (was ${req.requires})` }]);
          }
          moved = true;
          continue;
        }
      }

      // 2. Hold: the highest version of `target` that every requirer accepts, not below the base branch.
      let allowed = null;
      for (const { requires } of reqs) {
        const ok = new Set(await registry.versions(target, requires));
        allowed = allowed === null ? ok : new Set([...allowed].filter((v) => ok.has(v)));
      }
      const floor = await floorOf(target);
      const candidates = [...allowed].filter((v) => !floor || compareVersions(v, floor) >= 0);
      const best = highestOf(candidates);
      if (best) {
        record(target, best, "hold", reqs.map(({ by, requires }) => ({ by, requires })));
        moved = true;
        continue;
      }

      // 3. Report.
      conflicts.push({ name: target, range: ranges[target], floor, requirements: reqs.map(({ by, requires }) => ({ by, requires })) });
    }
    if (!moved) break;
  }

  return { changes: [...changes.values()], conflicts, rounds: rounds + 1 };
}

// --- tiny semver helpers (release versions only; prereleases sort below their release) ---

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? null] : null;
}

export function compareVersions(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  if (x[3] === y[3]) return 0;
  if (x[3] === null) return 1;
  if (y[3] === null) return -1;
  return x[3] < y[3] ? -1 : 1;
}

export function highestOf(versions) {
  return versions.filter((v) => parse(v)).sort(compareVersions).at(-1) ?? null;
}

/**
 * True for requirements that accept any version ("*", "x", "", "latest", or an OR containing one).
 * `npm view pkg@* version` returns only the latest release, so these must not be asked of npm.
 */
export function isAnyRange(range) {
  return String(range ?? "")
    .split("||")
    .some((part) => /^\s*(\*|x|X|latest)?\s*$/.test(part));
}

// --- real registry through the npm CLI (respects .npmrc, proxies and private registries) ---

function npm(args, opts = {}) {
  const isWin = process.platform === "win32";
  return execFileSync(isWin ? "npm.cmd" : "npm", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWin,
    ...opts,
  });
}

export function npmRegistry() {
  const versionCache = new Map();
  const peerCache = new Map();
  const allCache = new Map();
  const all = async (name) => {
    if (!allCache.has(name)) {
      let list = [];
      try {
        list = JSON.parse(npm(["view", name, "versions", "--json"]).trim() || "[]");
      } catch {
        list = [];
      }
      allCache.set(name, (Array.isArray(list) ? list : [list]).filter((v) => !v.includes("-")));
    }
    return allCache.get(name);
  };
  const versions = async (name, range) => {
    if (isAnyRange(range)) return all(name);
    const key = `${name}@${range}`;
    if (!versionCache.has(key)) {
      let list = [];
      try {
        const out = npm(["view", key, "version", "--json"]).trim();
        if (out) {
          const parsed = JSON.parse(out);
          list = Array.isArray(parsed) ? parsed : [parsed];
        }
      } catch {
        list = []; // No version matches (E404 / ETARGET).
      }
      versionCache.set(key, list);
    }
    return versionCache.get(key);
  };
  return {
    versions,
    highest: async (name, range) => highestOf(await versions(name, range)),
    all,
    peers: async (name, version) => {
      const key = `${name}@${version}`;
      if (!peerCache.has(key)) {
        let peers = {};
        try {
          const out = npm(["view", key, "peerDependencies", "--json"]).trim();
          peers = out ? JSON.parse(out) : {};
        } catch {
          peers = {};
        }
        peerCache.set(key, peers);
      }
      return peerCache.get(key);
    },
  };
}

export function formatReport({ changes, conflicts }) {
  const lines = [];
  if (!changes.length && !conflicts.length) {
    lines.push("**deps-guard:** peer dependencies already line up. Nothing to change.");
    return lines.join("\n");
  }
  if (changes.length) {
    lines.push("**deps-guard aligned peer dependencies** so `npm ci` keeps working:", "", "| Package | Was | Now | Why |", "|---|---|---|---|");
    for (const c of changes) {
      const why = c.kind === "catch-up"
        ? `newer release supports \`${c.because[0].by}\``
        : c.because.map((b) => `\`${b.by}\` needs \`${b.requires}\``).join("<br>");
      lines.push(`| \`${c.name}\` | \`${c.from}\` | \`${c.to}\` | ${why} |`);
    }
  }
  if (conflicts.length) {
    lines.push("", "**deps-guard could not align these.** No published version satisfies every requirement, so nothing was changed for them:", "");
    for (const c of conflicts) {
      const floor = c.floor ? ` and not below \`${c.floor}\` (already on the base branch)` : "";
      lines.push(`- \`${c.name}\` (package.json: \`${c.range}\`${floor}): ${c.requirements.map((r) => `\`${r.by}\` needs \`${r.requires}\``).join("; ")}`);
    }
    lines.push("", "**This update can't land yet**: one of those packages hasn't released support. Leave the PR open until it does, or close it (Dependabot will offer it again).");
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const reportPath = args.includes("--report") ? args[args.indexOf("--report") + 1] : null;
  if (!existsSync("package.json")) {
    console.log("deps-guard: no package.json here, nothing to do.");
    return 0;
  }
  const raw = readFileSync("package.json", "utf8");
  const pkg = JSON.parse(raw);
  const basePath = args.includes("--base") ? args[args.indexOf("--base") + 1] : null;
  const floors = {};
  if (basePath && existsSync(basePath)) {
    for (const [name, d] of Object.entries(directDependencies(JSON.parse(readFileSync(basePath, "utf8"))))) floors[name] = d.range;
  }
  const plan = await planAlignment(pkg, npmRegistry(), { floors });
  const report = formatReport(plan);
  console.log(report);
  if (reportPath) writeFileSync(reportPath, report + "\n");

  if (plan.changes.length && !dryRun) {
    for (const c of plan.changes) {
      const section = directDependencies(pkg)[c.name].section;
      pkg[section][c.name] = c.to;
    }
    const indent = /^(\s+)"/m.exec(raw)?.[1] ?? "  ";
    writeFileSync("package.json", JSON.stringify(pkg, null, indent) + (raw.endsWith("\n") ? "\n" : ""));
    // Refresh the lockfile without installing or running scripts, then prove npm accepts it.
    npm(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { stdio: "inherit" });
  }
  return plan.conflicts.length ? 2 : 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`deps-guard: ${err?.message ?? err}`);
      process.exit(1);
    }
  );
}
