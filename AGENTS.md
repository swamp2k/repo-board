# AGENTS.md

Single source of truth for AI agents working in `repo-board`. (`CLAUDE.md` imports this file.)

## Session bookmark & logging

1. At the start of a session, read `NOW.md`, `HANDOVER.md`, and `docs/AGENT_LOG.md` (if present).
2. Before ending a session or handing off work:
   - Update `NOW.md` with the fields `Doing`, `State`, `Next step`, `Blocked by`, and `Updated` (`YYYY-MM-DD`). Add `Epitaph: <one line>` only when retiring a repo.
   - Append a concise entry to `docs/AGENT_LOG.md` (Date, Agent used, Summary of changes, Gotchas/Decisions, Next steps).

## Project overview

`repo-board` is a single Cloudflare Worker (plain ES modules, `"type": "module"` in `package.json`, zero npm dependencies, no database) that renders a read-only kanban board of `swamp2k`'s GitHub repositories from each repo's `NOW.md` and open PRs, and exposes the same board data to Nexus via a `WorkerEntrypoint`.

### Directory layout

- `src/entry.js` — Worker default export (`web`) and `NexusIntegration` (`WorkerEntrypoint`) with `getBoard()`.
- `src/worker.js` — GitHub GraphQL fetch (`loadRepos`), `NOW.md` parser (`parseNow`), lane classification (`laneFor`), HTML rendering (`renderBoard`), Nexus JSON builder (`buildBoard`), clipboard prompt generator (`promptsFor`), and Cloudflare Cache API caching (60 s HTML board cache; 10 min deploys cache).
- `src/deploys.js` — Optional read-only Cloudflare Pages and Workers deploy lookup (`loadDeploys`, `deploysFor`).
- `test/board.test.mjs` — Lane, rendering, and `buildBoard` tests (`node:assert`).
- `test/deploys.test.mjs` — Deploy lookup, matching, rendering, and `buildBoard` deploy-field tests (`node:assert`).
- `wrangler.toml` — Worker configuration (`name = "repo-board"`, `main = "src/entry.js"`, `compatibility_date = "2026-10-01"`).
- `NOW.md`, `HANDOVER.md`, `README.md`, `docs/AGENT_LOG.md` — Session bookmark, handover notes, deploy guide, and agent change log.

## Configuration, vars, and secrets

Defined in `wrangler.toml` and read at runtime via `env`:

- `[vars]`: `CF_ACCOUNT_ID` (plain Cloudflare account ID used by `src/deploys.js`).
- Secrets (set via `npx wrangler secret put <NAME>`, never committed):
  - `GITHUB_TOKEN` (required) — read-only GitHub fine-grained token (Contents, Pull requests, Metadata).
  - `CF_API_TOKEN` (optional) — read-only Cloudflare token (Pages Read, Workers Scripts Read, Workers CI Read, scoped to this account). When absent or failing, deploy badges are hidden and the board still renders normally.
- No KV, D1, R2, or Durable Object bindings are configured.
- `T3AuthStore` is a retired Durable Object stub kept only so its existing data is not deleted. Do not remove it or its migration without the owner's approval.
- Keep `preview_urls = false`: version preview URLs are not covered by Cloudflare Access.

## Commands

- Run tests: `npm test` (runs `node test/board.test.mjs && node test/deploys.test.mjs`).
- Dry-run Worker build: `npx wrangler deploy --dry-run` (requires `wrangler` installed/available).
- Deploy manually: `npx wrangler deploy` (no Git build trigger is connected in Cloudflare).

## Ground rules

- Keep it simple: one Worker, plain ES modules, no build step or database unless truly needed.
- Keep the Worker strictly read-only against GitHub and Cloudflare; clipboard prompts are copied for the user/agent to act on manually.
- Always run `npm test` after making changes and verify live behaviour when deploying.
- Keep project-specific agent guidance in `AGENTS.md` only; do not duplicate rules into `CLAUDE.md`.
