# Agent Log

## 2026-11-30 — Agent docs unification (`chore/unify-agent-docs`)

- **Agent used:** Gemini 4 Hydrogen (via Paseo worker)
- **Summary of changes:**
  - Verified project layout, scripts (`package.json`), Worker config (`wrangler.toml`), entrypoints (`src/entry.js`, `src/worker.js`, `src/deploys.js`), and test suites (`test/board.test.mjs`, `test/deploys.test.mjs`).
  - Consolidated session bookmark rules, verified architecture/file map, vars/secrets, commands, and ground rules into `AGENTS.md` as the single source of truth.
  - Replaced `CLAUDE.md` with the `@AGENTS.md` pointer shim.
  - Created `docs/AGENT_LOG.md` with initial project state and this session's log.
  - Updated `NOW.md` (`State` and `Updated`) while preserving Martin's pending live deploy and `CF_API_TOKEN` next steps.
- **Current project state:**
  - Single Cloudflare Worker (`repo-board`, `main = "src/entry.js"`, plain ESM, zero npm dependencies).
  - `npm test` passes (`node test/board.test.mjs && node test/deploys.test.mjs`).
  - On `main`, Cloudflare deploy badges and `NexusIntegration` (`getBoard()`) are committed (`a4fb930`), awaiting manual `npx wrangler deploy` (or connecting Workers Builds) and `npx wrangler secret put CF_API_TOKEN`.
- **Gotchas / Decisions:**
  - Flagged: `src/worker.js` (`promptsFor`, line 205) generates clipboard prompts for *other* repositories on the board and still tells agents on those repos to keep root `AGENTS.md` and `CLAUDE.md` identical. Left untouched as out-of-scope for this docs-only chore.
  - Flagged: `HANDOVER.md` line 61 still mentions adding the session bookmark rule to `star-rewards`'s `CLAUDE.md` (historical handover note for another repo, left untouched).
  - Note: `wrangler` is not pre-installed globally or in `node_modules` in this environment, so `npx wrangler deploy --dry-run` was not executed here.
- **Next steps:**
  - Review and merge `chore/unify-agent-docs` into `main` when ready.
  - Proceed with `NOW.md` next steps: deploy Worker (`npx wrangler deploy` or connect Git build in Cloudflare), set `CF_API_TOKEN`, and verify deploy badges live.

## 2026-11-30 — Supervisor review corrections
- **Agent used:** Claude Opus 5.5 (Supervisor)
- **Summary of changes:**
  - Reverted `NOW.md` to the `main` version so the project bookmark is preserved (supersedes the `NOW.md` update noted above).
- **Gotchas/Decisions:** Applied after owner review; documentation only.
- **Next steps:** Review and merge `chore/unify-agent-docs`.

## 2026-11-30 — Copy prompt uses the AGENTS.md pointer convention
- **Agent used:** Claude Opus 5.5
- **Summary of changes:** `promptsFor` now tells agents to keep guidance in `AGENTS.md` and make `CLAUDE.md` the exact pointer, instead of keeping both identical. Added prompt tests.
- **Gotchas/Decisions:** Differing files still require the owner's choice. `NOW.md` left unchanged to preserve its pending deploy steps.
- **Next steps:** Merge, then deploy manually (`npx wrangler deploy`); this also ships the pending deploy-badge change.

## 2026-11-30 — Prepare T3 retirement
- **Agent used:** Claude Opus 5.5
- **Summary of changes:** Added an unbound `T3AuthStore` stub and its migration history so `main` can replace the live T3 pilot without deleting stored data. Kept the pilot's `preview_urls = false` and log settings.
- **Gotchas/Decisions:** The live Worker (version 33, 2026-11-04) was deployed from a feature branch, not `main`. Deleting the namespace needs a separate `deleted_classes` migration and owner approval.
- **Next steps:** Owner approves and deploys; then check the board, Access redirect, preview URLs and Nexus.
