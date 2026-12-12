# deps-guard
<!-- deps-guard v1 (managed by agent-forge: npm run deps-guard). Local edits are overwritten on the next sync. -->

Keeps dependency updates from breaking the default branch, and repairs the most common breakage
automatically. Managed by agent-forge (`npm run deps-guard`); files with the deps-guard header are
overwritten on the next sync, so change them there.

## Why
A dependency update can be fine on its own and still break `npm ci`. Example: vite 6 → 8 alone,
while package.json pins esbuild `^0.25` and vite 8 only accepts esbuild `^0.27 || ^0.28`. npm refuses to
install (ERESOLVE) and CI goes red. Private repos on GitHub's free plan can't require green CI before a
merge, so a red PR can still be merged.

## The layers
| Layer | File | What it does |
|---|---|---|
| Move together | `.github/dependabot.yml` | Packages that depend on each other are updated in one grouped PR, majors included (vite + plugins + esbuild + tailwind + tsx; react + types; eslint family; Playwright + axe). |
| Repair | `.github/workflows/deps-guard.yml` + `peer-align.mjs` | On a Dependabot PR that touches package files: line up peer dependencies in each changed package folder, prove `npm ci` accepts the result, push the fix, comment what changed, and re-run CI. Any same-repo PR can get this by adding the `deps-guard` label. |
| Explain | generated CI | When `npm ci` fails, the run summary shows which packages clash and the fix. |
| Catch | `.github/workflows/main-health.yml` | When CI fails after a push to the default branch, an issue labelled `main-broken` opens with the run link and a revert command. It closes itself when CI passes again. |

## Alignment rules (peer-align.mjs)
For each direct dependency's `peerDependencies` (optional ones included) that exclude what package.json allows:
1. **Catch up**: if a newer release of the requiring package in its current major version accepts what we have, move it up. Example: a plugin release that adds vite 8 support.
2. **Hold**: otherwise move the required package to the highest version every requirer accepts, but never below the base branch. Examples: esbuild `^0.25` → `^0.28.2` for vite 8; a too-new esbuild held at `0.28.x` until vite supports it.
3. **Report**: if neither works, change nothing and comment "can't land yet", naming the packages that disagree.

It never crosses a major version on its own, never moves the default branch backwards, and never runs install scripts.

## Use it locally
```
node .github/deps-guard/peer-align.mjs             # in a package folder: fix package.json + lockfile
node .github/deps-guard/peer-align.mjs --dry-run   # only show what it would change
```

## When a PR says "can't land yet"
Leave it open until the named package releases support, or close it; Dependabot offers the update again.
To skip a version, comment `@dependabot ignore this minor version` (or `major`) on the PR.

## Notes
- Pushes made with the workflow's own token don't start other workflows, so deps-guard starts CI itself
  (`workflow_dispatch`). GitHub may also list "approval required" runs for the bot's commit; the dispatched CI is the real check.
- After deps-guard pushes to a Dependabot PR, Dependabot stops rebasing it. Comment `@dependabot recreate` to start over.
