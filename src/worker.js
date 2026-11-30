// Repo Board — one card per GitHub repo, sorted into lanes from NOW.md + open PRs.
// One GitHub GraphQL call per page load (cached 60 s). Reads GitHub; the only write is the "Mark done" button (src/done.js).
// Optional: Cloudflare deploy badges per card (see deploys.js), cached 10 minutes.
import { handleT3Request, verifyAccess, enforceRateLimit } from "./t3.js";
import { createT3Client } from "./t3-client.js";
import { handleT3AuthRequest, liveRead, liveSend } from "./t3-live.js";
import { handleDone } from "./done.js";
import { loadDeploys, deploysFor } from "./deploys.js";

const OWNER = "swamp2k";
const DAY = 86400000;

const QUERY = `query($login:String!){
  user(login:$login){
    repositories(first:100, ownerAffiliations:OWNER, orderBy:{field:PUSHED_AT,direction:DESC}){
      nodes{
        id name url pushedAt isPrivate isArchived owner{login}
        now: object(expression:"HEAD:NOW.md"){ ... on Blob { text } }
        pullRequests(states:OPEN, first:5, orderBy:{field:UPDATED_AT,direction:DESC}){
          totalCount nodes{ number title url updatedAt }
        }
      }
    }
  }
}`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/t3")) {
      const authResponse = await handleT3AuthRequest(request, env, {
        authenticate: verifyAccess,
        rateLimit: (identity) => enforceRateLimit(identity, env),
      });
      if (authResponse) return authResponse;
      return handleT3Request(request, env, {
        findRepo: async (id) => (await loadRepos(env.GITHUB_TOKEN)).find((r) => r.id === id) || null,
        liveRead: (req, liveEnv, identity, repo) => liveRead(req, liveEnv, identity, repo),
        liveSend: (req, liveEnv, identity, repo) => liveSend(req, liveEnv, identity, repo),
      });
    }
    const doneResponse = await handleDone(request, env, { authenticate: verifyAccess });
    if (doneResponse) {
      // After a successful edit, drop the cached board so the next load is fresh.
      if (doneResponse.ok) for (const m of ["disabled", "mock", "live"]) ctx.waitUntil(caches.default.delete(new Request(url.origin + "/__board?mode=" + m)));
      return doneResponse;
    }
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });

    const cache = caches.default;
    const mode = env.T3_MODE === "mock" || env.T3_MODE === "live" ? env.T3_MODE : "disabled";
    const key = new Request(url.origin + "/__board?mode=" + mode, request);
    if (!url.searchParams.has("refresh")) {
      const hit = await cache.match(key);
      if (hit) return new Response(hit.body, { status: hit.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-cache" } });
    }

    let repos;
    try {
      repos = await loadRepos(env.GITHUB_TOKEN);
    } catch (e) {
      return new Response(page(`<p class="err">Could not reach GitHub: ${esc(e.message)}</p>`), {
        status: 502, headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    const deploys = await cachedDeploys(env, ctx, url.searchParams.has("refresh"));
    const html = page(renderBoard(repos, Date.now(), mode, deploys), mode);
    // The edge keeps the page for 60 s; browsers always revalidate so a reload is never stale.
    ctx.waitUntil(cache.put(key, new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, max-age=60" } })));
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-cache" } });
  },
};

// Cloudflare deploy facts change rarely, so they get their own 10 minute cache.
// Never throws: any problem (no token, API down) just means no badges.
export async function cachedDeploys(env, ctx, force = false) {
  try {
    const cache = caches.default;
    const key = new Request("https://repo-board.cache/__deploys");
    if (!force) {
      const hit = await cache.match(key);
      if (hit) return await hit.json();
    }
    const list = await loadDeploys(env);
    if (list) ctx.waitUntil(cache.put(key, new Response(JSON.stringify(list), { headers: { "cache-control": "max-age=600" } })));
    return list;
  } catch {
    return null;
  }
}

export async function loadRepos(token) {
  if (!token) throw new Error("GITHUB_TOKEN secret is not set");
  const r = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "user-agent": "repo-board", "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { login: OWNER } }),
    signal: AbortSignal.timeout(5_000),
  });
  const j = await r.json();
  if (!r.ok || j.errors) throw new Error(j.errors?.[0]?.message || `HTTP ${r.status}`);
  return j.data.user.repositories.nodes;
}

// Parse "Key: value" lines from NOW.md
export function parseNow(text) {
  if (!text) return null;
  const out = {};
  for (const line of text.split("\n")) {
    // Accept plain "Doing: x" and markdown like "**Doing:** x" or "- **Doing**: x".
    const m = line.replace(/\*\*|__/g, "").match(/^\s*(?:[-*]\s+)?(Doing|State|Next step|Blocked by|Updated|Epitaph)\s*:\s*(.+)$/i);
    if (m && !(m[1].toLowerCase() in out)) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}

const PR_STALE_DAYS = 14;
// A repo is "done" when its NOW.md Next step says there is nothing left to do.
const DONE_NEXT = /^(none|nothing (outstanding|left|more|to do|further)|no (further|outstanding|remaining|more)|n\/a|done|complete|completed|finished)\b/i;
function isDone(now) { const next = parseNow(now?.text)?.["next step"]; return !!next && DONE_NEXT.test(next.trim()); }

export function laneFor(repo, now) {
  if (repo.isArchived) return "graveyard";
  const days = Math.floor((now - Date.parse(repo.pushedAt)) / DAY);
  const prs = repo.pullRequests.nodes;
  if (prs.length) {
    const freshest = Math.max(...prs.map((p) => Date.parse(p.updatedAt)));
    return now - freshest <= PR_STALE_DAYS * DAY ? "review" : "decide";
  }
  if (repo.now) return isDone(repo.now) ? "done" : days <= 14 ? "progress" : "paused";
  return days <= 30 ? "nobookmark" : "dusty";
}

const LANES = [
  ["decide", "Decide"],
  ["review", "Waiting for review"],
  ["progress", "In progress"],
  ["paused", "Paused"],
  ["nobookmark", "No bookmark yet"],
  ["done", "Done"],
  ["dusty", "Gathering dust"],
  ["graveyard", "Graveyard"],
];
// What you see: four columns plus a closed "Parked" shelf. "No bookmark yet" stays visible on purpose (a nag).
const COLUMNS = [
  ["needs", "Needs me", ["decide", "review"]],
  ["progress", "In progress", ["progress"]],
  ["paused", "Paused", ["paused"]],
  ["nobookmark", "No bookmark yet", ["nobookmark"]],
];
const SHELF = ["done", "dusty", "graveyard"];

const INFO = {
  needs: "Repos with an open pull request. <b>Decide</b>: the PR has been untouched for 14+ days, so merge it, close it or consciously leave it. <b>Waiting for review</b>: the PR was updated within the last 14 days.",
  progress: "Repos with a NOW.md that were pushed to within the last 14 days. The card shows <b>Doing</b> and <b>Next step</b> from NOW.md. <b>Mark done</b> copies a prompt that sets Next step to Done.",
  paused: "Repos with a NOW.md but nothing pushed for more than 14 days. Your note says what you were doing and what comes next. Cards fade the longer they sit.",
  nobookmark: "Repos with no NOW.md that were pushed to within 30 days. This is a nudge: click <b>Copy prompt</b> and paste it into an agent so it writes a NOW.md (and AGENTS.md / CLAUDE.md) for the repo.",
  parked: "Out of the way, one click to open. <b>Done</b>: NOW.md Next step says none, nothing outstanding, done or finished. <b>Gathering dust</b>: no NOW.md and untouched for 30+ days. <b>Graveyard</b>: archived repos. To retire a repo, use <b>Retire</b> on its card.",
};
const info = (id) => `<button type="button" class="info" popovertarget="info-${id}" aria-label="About this column">i</button><div popover id="info-${id}" class="infobox">${INFO[id]}</div>`;

export function renderBoard(repos, now, t3Enabled = false, deploys = null) {
  const groups = Object.fromEntries(LANES.map(([k]) => [k, []]));
  for (const r of repos) groups[laneFor(r, now)].push(r);
  const title = Object.fromEntries(LANES);
  const cards = (k) => groups[k].map((r) => card(r, now, t3Enabled, deploys)).join("");
  const count = (keys) => keys.reduce((n, k) => n + groups[k].length, 0);
  const section = (k, heading) => groups[k].length ? `<h3 class="sub">${heading} <span class="n">${groups[k].length}</span></h3>${cards(k)}` : "";
  const shelfCount = count(SHELF);
  const strip = `<nav class="strip">${COLUMNS.map(([id, name, keys]) => `<a href="#${id}">${count(keys)} ${name.toLowerCase()}</a>`).join(" · ")} · <a href="#parked" data-open>${shelfCount} parked</a></nav>`;
  const columns = COLUMNS.map(([id, name, keys]) => {
    const total = count(keys);
    const body = keys.length > 1
      ? keys.map((k) => section(k, title[k])).join("")
      : cards(keys[0]);
    return `<details class="lane lane-${id}" id="${id}" open><summary>${name} <span class="n">${total}</span></summary>${info(id)}<div class="cards">${body || `<p class="empty">Nothing here</p>`}</div></details>`;
  }).join("");
  const shelf = `<details class="lane lane-parked" id="parked"><summary>Parked <span class="n">${shelfCount}</span></summary>${info("parked")}<div class="cards">${SHELF.map((k) => section(k, title[k])).join("") || `<p class="empty">Nothing here</p>`}</div></details>`;
  return strip + columns + shelf;
}

// Plain data for Nexus (no HTML). Same lanes, same prompts as the web page.
// Version 1 plus two additive fields: deploysAvailable and a deploys list on every repo.
export function buildBoard(repos, now, deploys) {
  return {
    contractVersion: 1,
    generatedAt: new Date(now).toISOString(),
    deploysAvailable: Array.isArray(deploys),
    lanes: LANES.map(([id, title]) => ({
      id, title,
      repos: repos.filter((r) => laneFor(r, now) === id).map((r) => {
        const n = parseNow(r.now?.text) || {};
        const { prompt, retire } = promptsFor(r);
        return {
          name: r.name, url: r.url, isPrivate: r.isPrivate,
          daysSincePush: Math.floor((now - Date.parse(r.pushedAt)) / DAY),
          doing: n.doing ?? null, state: n.state ?? null, nextStep: n["next step"] ?? null,
          blockedBy: n["blocked by"] ?? null, epitaph: n.epitaph ?? null, hasNow: !!r.now,
          openPrs: r.pullRequests.totalCount,
          prs: r.pullRequests.nodes.map((p) => ({ number: p.number, title: p.title, url: p.url, daysSinceUpdate: Math.floor((now - Date.parse(p.updatedAt)) / DAY) })),
          resumePrompt: prompt, retirePrompt: retire,
          deploys: deploysFor(r.name, deploys, r.pushedAt),
        };
      }),
    })),
  };
}

function deployHtml(items, now) {
  return items.slice(0, 4).map((d) => {
    const how = d.git ? (d.trigger === "hand" ? "Git, last deploy by hand" : "Git build") : "by hand";
    const days = d.lastDeploy ? Math.floor((now - Date.parse(d.lastDeploy)) / DAY) : null;
    const when = days === null ? "never deployed" : days <= 0 ? "today" : days + " d ago";
    return `<div class="dep"><b>${esc(d.kind)}</b> ${esc(d.project)} · ${how} · ${when}${d.repoNewer ? ` <span class="behind">· repo is newer</span>` : ""}</div>`;
  }).join("");
}

function card(r, now, t3Enabled = false, deploys = null) {
  const t3Mode = t3Enabled === "live" ? "live" : (t3Enabled === "mock" || t3Enabled === true ? "mock" : "disabled");
  const days = Math.floor((now - Date.parse(r.pushedAt)) / DAY);
  const n = parseNow(r.now?.text);
  const dust = Math.min(days / 60, 1);
  const prList = r.pullRequests.nodes;
  const prs = prList.map((p) => {
    const age = Math.floor((now - Date.parse(p.updatedAt)) / DAY);
    return `<a class="pr" href="${esc(p.url)}">PR #${p.number}: ${esc(p.title)} <span class="muted">· ${age} d</span></a>`;
  }).join("");

  if (r.isArchived) {
    return `<article class="card grave">
      <header><a href="${esc(r.url)}">${esc(r.name)}</a></header>
      <div class="f muted">${n?.epitaph ? esc(n.epitaph) : "Rest in peace"}</div>
    </article>`;
  }

  const { prompt, retire, done } = promptsFor(r);
  const warn = prList.length
    ? `<div class="warn">${r.pullRequests.totalCount} open PR${r.pullRequests.totalCount > 1 ? "s" : ""}: decide before retiring</div>` : "";
  const fields = n
    ? ["doing", "next step", "blocked by"]
        .filter((f) => n[f] && !(f === "blocked by" && /^(nothing|none|no)\b/i.test(n[f].trim())))
        .map((f) => `<div class="f"><b>${f[0].toUpperCase() + f.slice(1)}</b> ${esc(n[f])}</div>`).join("")
    : `<div class="f muted">No NOW.md yet</div>`;
  return `<article class="card" style="--dust:${dust.toFixed(2)}">
    <header><a href="${esc(r.url)}">${esc(r.name)}</a>${r.isPrivate ? `<span class="tag">private</span>` : ""}</header>
    ${fields}${prs}${deployHtml(deploysFor(r.name, deploys, r.pushedAt), now)}${warn}
    <footer><span class="age">${days === 0 ? "today" : days + " d ago"}</span>
    <span class="btns">${t3Mode !== "disabled" && r.id && (t3Mode !== "live" || (r.owner?.login === "swamp2k" && r.name === "glb-viewer")) ? `<button class="ghost" data-t3-repo="${esc(r.id)}" data-t3-name="${esc(r.owner?.login || "")}/${esc(r.name)}" data-t3-url="${esc(r.url)}" data-t3-prompt="${esc(t3InspectionPrompt(r))}" data-t3-now="${esc([n?.doing, n?.state, n?.["next step"]].filter(Boolean).join(" · ") || "No NOW.md status available")}" data-t3-has-now="${r.now ? "yes" : "no"}">${t3Mode === "live" ? "T3 conversations" : "Run in T3"}</button>` : ""}${r.now && !isDone(r.now) && t3Mode !== "mock" ? `<button class="ghost" data-done="${esc(r.name)}" data-fallback="${esc(done)}">Mark done</button>` : ""}<button class="ghost" data-p="${esc(retire)}" data-l="Retire">Retire</button>
    <button data-p="${esc(prompt)}" data-l="Copy prompt">Copy prompt</button></span></footer>
  </article>`;
}

// The only content root CLAUDE.md should have; all guidance lives in AGENTS.md.
export const CLAUDE_POINTER = "@AGENTS.md\n\nDo not add project-specific guidance here. If guidance needs to change, update AGENTS.md instead.";

export function promptsFor(r) {
  const n = parseNow(r.now?.text);
  const prompt = `Open ${OWNER}/${r.name} (${r.url}). Read AGENTS.md, CLAUDE.md and HANDOVER.md where present. Project guidance lives only in the root AGENTS.md; root CLAUDE.md must contain exactly this pointer:\n\n${CLAUDE_POINTER}\n\nCheck both files (exact uppercase filenames). If CLAUDE.md is already that pointer and AGENTS.md exists, leave the layout alone. If neither exists, create AGENTS.md and the pointer. If only AGENTS.md exists, add the pointer. If only CLAUDE.md exists, move its guidance into AGENTS.md, then replace it with the pointer. If both exist with identical contents, keep AGENTS.md and replace CLAUDE.md with the pointer. If CLAUDE.md is another thin pointer to AGENTS.md, replace it with the pointer. If CLAUDE.md is a pointer but AGENTS.md is missing, stop and ask me. If both hold guidance and differ, explain the differences and propose a merged AGENTS.md preserving useful instructions; wait for my choice before changing either file or continuing implementation. Preserve existing instructions, but remove any rule requiring the two files to be identical. Make sure AGENTS.md says to read NOW.md at session start and update it before ending every session. Change guidance only in AGENTS.md. Leave nested instruction files unchanged. ` + (r.now
    ? 'Read NOW.md and continue from "Next step". Update NOW.md before ending the session.'
    : 'Inspect the README, code, recent commits and open pull requests. Summarise the current state and suggest the next concrete action. Check whether NOW.md already exists in the repository root; read and update it if present, preserving relevant content, and create it only if missing. Use these fields: Doing, State, Next step, Blocked by, Updated (YYYY-MM-DD). Base it on verified findings; mark anything uncertain. Keep NOW.md current as work progresses. Commit and push the bookmark and instruction changes following the repository workflow (use a branch and PR if required), so they are available on GitHub. Present your findings and proposed next action, then wait for my direction before implementing further changes.');
  const retire = `Retire the repo ${OWNER}/${r.name}. First list its open pull requests and ask me what to do with each (merge, close, or leave) before doing anything. Then ask me for a one-line epitaph, write it to NOW.md as "Epitaph: <text>", commit, and archive the repo on GitHub.`;
  const done = `Mark ${repoSubject(r, OWNER)} as done. Read NOW.md and change only these lines: set "Next step: Done", set "Doing" to one line saying what was finished, and set "Updated" to today (YYYY-MM-DD). Keep every other line. If there are open pull requests, list them and ask me what to do with each before changing anything. Commit and push following the repository workflow. Do nothing else.`;
  return { prompt, retire, done, inspectionPrompt: inspectionPrompt(r) };
}

function inspectionPrompt(r) {
  return `Inspect the verified workspace for ${repoSubject(r)}. ${inspectionEssentials()} Also read root NOW.md when present, then inspect recent code and repository state. Report the current state, uncertainty, and one safe next action. Ask for direction after reporting.`;
}

export function t3InspectionPrompt(r) {
  return `Check ${repoSubject(r)}: read root NOW.md and, where present, AGENTS.md, CLAUDE.md and HANDOVER.md, plus the git state. This is a read-only pilot: do not modify files, create files, commit, push, merge, release, deploy, or launch any additional agent. Reply for a non-programmer in under 80 words, no headings: one line "State:", one line "Blocker:" (or "none"), then "Next steps:" as a numbered list of 2 to 4 options, one short line each, recommended first.`;
}

function repoSubject(r, owner = r.owner?.login || OWNER) { return `${owner}/${r.name} (${r.url})`; }
function inspectionEssentials() { return "Read AGENTS.md, CLAUDE.md and HANDOVER.md where present."; }

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function page(inner, t3Enabled = false) {
  const t3Live = t3Enabled === "live";
  const t3Mock = t3Enabled === true || t3Enabled === "mock";
  const t3Active = t3Live || t3Mock;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Repo Board</title>
<style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--mut:#77756f;--line:#e3e1db;--acc:#c2410c}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--card:#22221f;--ink:#ecebe6;--mut:#9a988f;--line:#33322e;--acc:#fb923c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif}
h1{font-size:18px;margin:16px}h1 a{font-size:13px;color:var(--mut);margin-left:8px}
main{display:flex;flex-wrap:wrap;gap:12px;overflow-x:auto;padding:0 16px 24px;align-items:flex-start}
.lane{position:relative;flex:0 0 300px;background:color-mix(in srgb,var(--line) 40%,transparent);border-radius:10px;padding:8px}
summary{font-weight:600;cursor:pointer;padding:4px}.n{color:var(--mut);font-weight:400}
.cards{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;
 filter:saturate(calc(1 - var(--dust)*.8));opacity:calc(1 - var(--dust)*.4)}
.card header{display:flex;gap:6px;align-items:center;margin-bottom:4px}.card header a{font-weight:600;color:var(--ink)}
.tag{font-size:11px;color:var(--mut);border:1px solid var(--line);border-radius:4px;padding:0 4px}
.f{font-size:13px;margin:2px 0}.f b{color:var(--mut);font-weight:500}.muted{color:var(--mut)}
.pr{display:block;font-size:13px;color:var(--acc);margin-top:4px}
.card footer{display:flex;justify-content:space-between;align-items:center;margin-top:8px;font-size:12px;color:var(--mut)}
button{background:var(--acc);color:#fff;border:0;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer}
.btns{display:flex;flex-wrap:wrap;gap:6px}.card footer{flex-wrap:wrap;gap:6px}.ghost{background:transparent;color:var(--mut);border:1px solid var(--line)}
.dep{font-size:12px;color:var(--mut);margin-top:4px}.dep b{font-weight:500}.behind{color:var(--acc)}
.warn{font-size:12px;color:var(--acc);margin-top:6px}
.lane-needs summary{color:var(--acc)}.sub{font-size:13px;color:var(--mut);margin:8px 0 0}.info{position:absolute;top:10px;right:10px;width:20px;height:20px;padding:0;border-radius:50%;background:transparent;color:var(--mut);border:1px solid var(--line);font:italic 600 12px/18px Georgia,serif}.infobox{max-width:min(360px,calc(100vw - 32px));margin:auto;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);font-size:14px;line-height:1.5;box-shadow:0 10px 30px #0004}.infobox::backdrop{background:#0004}.strip{flex:0 0 100%;font-size:13px;color:var(--mut)}.strip a{color:var(--ink)}.grave{opacity:.6}.grave header a{text-decoration:line-through}
.empty{color:var(--mut);font-size:13px;margin:4px}.err{margin:16px;color:var(--acc)}
.t3-backdrop{position:fixed;inset:0;background:#0008;z-index:10}.t3-panel{position:fixed;z-index:11;inset:0 0 0 auto;width:min(520px,100vw);height:100dvh;max-width:100vw;max-height:100dvh;margin:0;overflow:auto;background:var(--bg);color:var(--ink);border:0;border-left:1px solid var(--line);padding:18px;box-shadow:-8px 0 30px #0003}
.t3-panel h2{font-size:19px;margin:0}.t3-top{display:flex;justify-content:space-between;gap:12px;align-items:start}.t3-muted{color:var(--mut);font-size:13px}.t3-warning{margin:12px 0;padding:8px;border:1px solid var(--acc);border-radius:6px;color:var(--acc)}
.t3-list{display:grid;gap:8px;margin:14px 0}.t3-item{border:1px solid var(--line);background:var(--card);padding:10px;border-radius:8px}.t3-item button{margin:4px 4px 0 0}.t3-item p{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0}.t3-msg{border-left:2px solid var(--line);padding-left:8px}.t3-badge{display:inline-block;margin:10px 0;padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:12px;color:var(--ink)}.t3-bubble{margin:8px 0;padding:8px 10px;border-radius:10px;line-height:1.45;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere}.t3-bubble.you{background:var(--bg);border:1px solid var(--line);margin-left:24px}.t3-bubble.assistant{background:var(--card);border:1px solid var(--line);margin-right:24px}.t3-who{display:block;font-size:12px;font-weight:600;margin-bottom:2px}.t3-time{font-size:11px;color:var(--mut);float:right;font-weight:400}.t3-bubble code{font-family:ui-monospace,Consolas,monospace;font-size:.92em;padding:0 3px;border-radius:4px;background:var(--line)}.t3-send{display:grid;gap:6px;margin-top:10px}.t3-send textarea{width:100%;min-height:70px;padding:8px;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:6px;font:inherit}.t3-panel details summary{cursor:pointer;color:var(--mut);font-size:13px;margin:8px 0}.t3-status{text-transform:capitalize;color:var(--mut)}
.t3-form[hidden]{display:none}#t3-activity{white-space:pre-line}.t3-form{display:grid;gap:8px;margin-top:14px}.t3-form textarea{width:100%;min-height:90px;padding:8px;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:6px;font:inherit}.t3-top{flex-wrap:wrap}.t3-panel button{max-width:100%;white-space:normal}@media(max-width:360px){.t3-panel{padding:12px}.t3-item{padding:8px}}
@media (max-width:700px){main{flex-direction:column}.lane{flex:auto;width:100%}}
</style></head><body><h1>Repo Board<a href="/?refresh">refresh</a></h1><main>${inner}</main>
${t3Active ? `<dialog class="t3-panel" id="t3-panel" aria-labelledby="t3-title"><div class="t3-top"><div><h2 id="t3-title">${t3Live ? "T3 conversations" : "Run in T3"}</h2><a id="t3-repo" class="t3-muted" target="_blank" rel="noopener"></a></div><button id="t3-close" class="ghost" type="button">Close</button></div><a id="t3-now-link" class="t3-muted" target="_blank" rel="noopener">NOW.md</a><p id="t3-now" class="t3-muted"></p><p id="t3-scope" class="t3-muted"></p>${t3Live ? `<span class="t3-badge" id="t3-badge" title="Reading always works. Sending needs T3 permission beyond read only.">glb-viewer pilot</span> <button id="t3-connect" type="button">Connect to T3</button><button id="t3-disconnect" class="ghost" type="button" hidden>Disconnect</button>` : `<div class="t3-warning">Mock mode: conversations, statuses, and activity are simulated. No T3 agent is contacted.</div>`}<p id="t3-status" class="t3-status">Connection: disconnected</p><p id="t3-error" role="alert" class="err" hidden></p><button id="t3-retry" class="ghost" type="button" hidden>${t3Live ? "Retry read" : "Retry connection"}</button><div id="t3-list" class="t3-list" aria-live="polite"></div>${t3Live ? "" : `<button id="t3-new" type="button">New mock conversation</button><form id="t3-form" class="t3-form"><label for="t3-message">Follow-up</label><textarea id="t3-message" maxlength="4000" required></textarea><button type="submit">Send mock follow-up</button></form><h3>Activity</h3><div id="t3-activity" class="t3-muted">No activity loaded.</div>`}</dialog>` : ""}
<script>
function moveDone(btn){const card=btn.closest("article.card"),col=card.closest("details.lane"),shelf=document.getElementById("parked");const n=(el,by)=>{const c=el.querySelector(":scope > summary .n, :scope > .n");if(c)c.textContent=String(Math.max(0,Number(c.textContent)+by))};for(const f of card.querySelectorAll(".f")){if(f.firstElementChild?.textContent==="Next step"){f.replaceChildren(Object.assign(document.createElement("b"),{textContent:"Next step"}),document.createTextNode(" Done"))}}btn.remove();if(!col||col.id==="needs"||!shelf){const t=document.createElement("span");t.className="muted";t.textContent="Done saved. It leaves this column when the PR is closed.";card.querySelector("footer")?.before(t);return}const cards=shelf.querySelector(".cards");cards.querySelector(":scope > .empty")?.remove();let head=[...cards.querySelectorAll(":scope > h3.sub")].find(h=>h.firstChild?.textContent.trim()==="Done");if(!head){head=document.createElement("h3");head.className="sub";head.append("Done ");const c=document.createElement("span");c.className="n";c.textContent="0";head.append(c);cards.prepend(head)}head.after(card);const hc=head.querySelector(".n");hc.textContent=String(Number(hc.textContent)+1);n(col,-1);n(shelf,1);if(!col.querySelector(".cards > article")){const p=document.createElement("p");p.className="empty";p.textContent="Nothing here";col.querySelector(".cards").append(p)}const strip=document.querySelector("nav.strip");if(strip)for(const a of strip.querySelectorAll("a")){const m=a.getAttribute("href");if(m==="#"+col.id)a.textContent=a.textContent.replace(/^[0-9]+/,x=>String(Math.max(0,Number(x)-1)));if(m==="#parked")a.textContent=a.textContent.replace(/^[0-9]+/,x=>String(Number(x)+1))}}
document.addEventListener("click",async e=>{const d=e.target.closest("button[data-done]");if(d){if(d.textContent!=="Click again to mark done"){d.textContent="Click again to mark done";setTimeout(()=>{if(!d.disabled)d.textContent="Mark done"},5000);return}d.disabled=true;d.textContent="Saving…";try{const r=await fetch("/api/done",{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1"},body:JSON.stringify({name:d.dataset.done})});if(r.ok){moveDone(d);return}const j=await r.json().catch(()=>({}));try{await navigator.clipboard.writeText(d.dataset.fallback)}catch{}d.title=j.error?.message||"Could not save";d.textContent="Not saved - prompt copied";d.disabled=false}catch{d.textContent="Not saved";d.disabled=false}return}
const o=e.target.closest("a[data-open]");if(o){const t=document.getElementById(o.hash.slice(1));if(t)t.open=true}const b=e.target.closest("button[data-p]");if(b){navigator.clipboard.writeText(b.dataset.p).then(()=>{b.textContent="Copied";setTimeout(()=>b.textContent=b.dataset.l,1500)});return;}});
${t3Mock ? `(()=>{
const ClientFactory=(${createT3Client.toString()})();
const client=new ClientFactory({storage:localStorage,transport:async(repoId,body)=>{const r=await fetch("/api/t3?repoId="+encodeURIComponent(repoId),{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1"},body:JSON.stringify(body)});const j=await r.json();if(!r.ok)throw Error(j.error?.message||"Mock service unavailable");return j;}});
const panel=document.getElementById("t3-panel"),list=document.getElementById("t3-list"),error=document.getElementById("t3-error"),retry=document.getElementById("t3-retry"),activity=document.getElementById("t3-activity");let poll;
function render(){const saved=client.read();list.replaceChildren();for(const t of saved.conversations){const box=document.createElement("section");box.className="t3-item";const title=document.createElement("button");title.className="ghost";title.textContent=(t.title||"Conversation")+" · "+new Date(t.createdAt).toLocaleString();title.setAttribute("aria-pressed",String(saved.selectedId===t.id));title.onclick=()=>{saved.selectedId=t.id;client.write(client.repoId,saved);render()};box.append(title);const status=document.createElement("span");status.className="t3-status";status.textContent=" · Mock "+t.status+(t.updatedAt?" · updated "+new Date(t.updatedAt).toLocaleString():"");box.append(status);for(const m of t.messages||[]){const p=document.createElement("p");p.className="t3-msg";p.textContent="Mock "+(m.role||"assistant")+": "+m.text;box.append(p)}if(saved.selectedId===t.id){for(const action of ["resume","cancel"]){const btn=document.createElement("button");btn.className="ghost";btn.textContent="Mock "+action;btn.onclick=()=>operate(action);box.append(btn)}if(["waiting","running"].includes(t.status)){const advance=document.createElement("button");advance.className="ghost";advance.textContent="Mock advance";advance.onclick=()=>{client.advance();render()};box.append(advance)}}list.append(box)}activity.textContent=saved.activity.slice(0,10).map(x=>new Date(x.at).toLocaleTimeString()+" · "+x.text).join(String.fromCharCode(10))||"No activity yet.";document.getElementById("t3-status").textContent="Connection: "+client.connection;document.getElementById("t3-form").hidden=!saved.selectedId}
function showError(e){if(e.stale)return;error.hidden=false;error.textContent=e.message;retry.hidden=false;render()}
async function load(){error.hidden=true;retry.hidden=true;try{const result=await client.list();if(result.stale)return;const d=result.result;document.getElementById("t3-scope").textContent=d.project.workspaceRoot+" · synthetic workspace";render()}catch(e){showError(e)}}
async function operate(action){try{const result=await client.operation(action);if(!result.stale)render()}catch(e){showError(e)}}
document.addEventListener("click",e=>{const b=e.target.closest("[data-t3-repo]");if(!b)return;client.select(b.dataset.t3Repo);const ctx={repoId:b.dataset.t3Repo,prompt:b.dataset.t3Prompt};document.getElementById("t3-title").textContent="Run in T3 · "+b.dataset.t3Name;const link=document.getElementById("t3-repo");link.textContent=b.dataset.t3Name;link.href=b.dataset.t3Url;document.getElementById("t3-now").textContent="NOW.md · "+b.dataset.t3Now;const nowLink=document.getElementById("t3-now-link");const repoUrl=b.dataset.t3Url.endsWith("/")?b.dataset.t3Url.slice(0,-1):b.dataset.t3Url;nowLink.href=repoUrl+"/blob/HEAD/NOW.md";nowLink.hidden=b.dataset.t3HasNow!=="yes";render();panel.showModal();load();clearInterval(poll);poll=setInterval(()=>{if(panel.open&&client.repoId===ctx.repoId)load();else clearInterval(poll)},8000)});
document.getElementById("t3-close").onclick=()=>panel.close();panel.addEventListener("close",()=>clearInterval(poll));retry.onclick=load;
document.getElementById("t3-new").onclick=async()=>{const repoId=client.repoId;const prompt=document.querySelector('[data-t3-repo="'+CSS.escape(repoId)+'"]')?.dataset.t3Prompt;if(!prompt){showError(new Error("Inspection prompt is unavailable"));return}const pendingKey="repo-board-t3-mock:"+repoId+":pending";let requestId=localStorage.getItem(pendingKey);if(!requestId){requestId=crypto.randomUUID();localStorage.setItem(pendingKey,requestId)}try{const result=await client.create(prompt,requestId);localStorage.removeItem(pendingKey);if(!result.stale)render()}catch(e){showError(e)}};
document.getElementById("t3-form").onsubmit=async e=>{e.preventDefault();const text=document.getElementById("t3-message").value.trim();if(!text)return;try{const result=await client.followup(text);if(!result.stale){e.target.reset();render()}}catch(err){showError(err)}};
})();` : ""}
${t3Live ? `(()=>{
const panel=document.getElementById("t3-panel"),list=document.getElementById("t3-list"),error=document.getElementById("t3-error"),retry=document.getElementById("t3-retry"),status=document.getElementById("t3-status"),connect=document.getElementById("t3-connect"),disconnect=document.getElementById("t3-disconnect");let repoId="",poll=null,connected=false,canSend=false,draft="",launchDraft="",launchRequestId="",cardPrompt="",csrfToken="",generation=0,controller=null,listCursor="",nextCursor="",nextPosition=null;
const selectionKey="repo-board-t3-live-selection";
function selection(){try{return JSON.parse(localStorage.getItem(selectionKey)||"null")}catch{return null}}
function saveSelection(threadId,cursor=listCursor){localStorage.setItem(selectionKey,JSON.stringify({repoId,threadId,cursor}))}
function invalidate(){generation++;controller?.abort();controller=null;return generation}
function setDisconnected(){connected=false;csrfToken="";connect.hidden=false;disconnect.hidden=true;list.replaceChildren();status.textContent="Connection: disconnected"}
function inline(el,text){const bt=String.fromCharCode(96);text=String(text).split(String.fromCharCode(10)).map(l=>l.replace(/^#{1,6} +(.*)$/,"**$1**")).join(String.fromCharCode(10));for(const part of String(text).split(new RegExp("([*][*][^*]+[*][*]|"+bt+"[^"+bt+"]+"+bt+")"))){if(!part)continue;if(part.startsWith("**")&&part.endsWith("**")&&part.length>4){const b=document.createElement("strong");b.textContent=part.slice(2,-2);el.append(b)}else if(part.startsWith(bt)&&part.endsWith(bt)&&part.length>2){const c=document.createElement("code");c.textContent=part.slice(1,-1);el.append(c)}else el.append(document.createTextNode(part))}}
function bubble(item){const you=item.type==="user_message",div=document.createElement("div");div.className="t3-bubble "+(you?"you":"assistant");const who=document.createElement("span");who.className="t3-who";who.textContent=you?"You":item.type==="assistant_message"?"T3":"Activity";if(item.at){const t=document.createElement("span");t.className="t3-time";t.textContent=new Date(item.at).toLocaleString([], {dateStyle:"short",timeStyle:"short"});who.append(t)}div.append(who);inline(div,item.text+(item.textTruncated?" …":""));return div}
function launchForm(cursor,empty){const det=document.createElement("details");det.className="t3-item";const sum=document.createElement("summary");sum.textContent="Start new conversation";det.append(sum);if(launchDraft||empty)det.open=true;const wrap=document.createElement("div");wrap.className="t3-send";const box=document.createElement("textarea");box.maxLength=4000;box.placeholder="What should T3 do in this repository?";box.value=launchDraft;box.oninput=()=>{launchDraft=box.value;go.textContent="Start in T3"};const go=document.createElement("button");go.type="button";go.textContent="Start in T3";const note=document.createElement("span");note.className="t3-muted";const start=async(message)=>{go.disabled=true;quick.disabled=true;note.textContent=" Starting…";if(!launchRequestId)launchRequestId=crypto.randomUUID();try{const r=await request("/api/t3?repoId="+encodeURIComponent(repoId),{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1","x-repo-board-csrf":csrfToken},body:JSON.stringify({csrf:csrfToken,action:"launch",message,clientRequestId:launchRequestId})});launchDraft="";launchRequestId="";if(r.threadId)saveSelection(r.threadId,"");setTimeout(()=>load(r.threadId||"",""),3000);note.textContent=" Started. The answer appears here when T3 is done."}catch(e){go.disabled=false;quick.disabled=false;go.textContent="Start in T3";note.textContent="";showError(e.message)}};go.onclick=()=>{const message=box.value.trim();if(!message)return;if(go.textContent!=="Click again to start"){go.textContent="Click again to start";return}start(message)};const quick=document.createElement("button");quick.type="button";quick.textContent="Check status and suggest next steps";quick.hidden=!cardPrompt;quick.onclick=()=>start(cardPrompt);wrap.append(quick,box,go,note);det.append(wrap);return det}
function sendForm(threadId,cursor){const wrap=document.createElement("div");wrap.className="t3-send";const box=document.createElement("textarea");box.maxLength=4000;box.placeholder="Message to T3 (it will be queued if T3 is busy)";box.value=draft;box.oninput=()=>{draft=box.value;send.textContent="Send to T3"};const quick=document.createElement("button");quick.className="ghost";quick.type="button";quick.textContent="Take the next step";quick.onclick=()=>{box.value=draft="Please go ahead with the next step you described.";send.textContent="Send to T3"};const send=document.createElement("button");send.type="button";send.textContent="Send to T3";const note=document.createElement("span");note.className="t3-muted";send.onclick=async()=>{const message=box.value.trim();if(!message)return;if(send.textContent!=="Click again to send"){send.textContent="Click again to send";return}send.disabled=true;note.textContent=" Sending…";try{await request("/api/t3?repoId="+encodeURIComponent(repoId),{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1","x-repo-board-csrf":csrfToken},body:JSON.stringify({csrf:csrfToken,threadId,message})});draft="";box.value="";send.disabled=false;send.textContent="Send to T3";note.textContent=" Sent. T3 will pick it up.";setTimeout(()=>load(threadId,cursor),3000)}catch(e){send.disabled=false;send.textContent="Send to T3";note.textContent="";showError(e.message)}};wrap.append(box,quick,send,note);return wrap}
function showError(message){error.hidden=false;error.textContent=message;retry.hidden=false}
async function request(url,init={},signal){const r=await fetch(url,{...init,signal});const j=await r.json().catch(()=>{throw Error("Refresh Repo Board and sign in again; the connection response was invalid.")});if(!r.ok){const e=Error(j.error?.message||"T3 service is temporarily unavailable");e.code=j.error?.code;throw e}return j}
async function checkSession(gen,signal){try{const s=await request("/api/t3/auth/session",{headers:{"x-repo-board-request":"1"}},signal);if(gen!==generation)return false;connected=s.connected;canSend=s.canSend===true;csrfToken=s.csrf||"";connect.hidden=connected;disconnect.hidden=!connected;status.textContent="Connection: "+(connected?"connected · "+(canSend?"can send":"read only"):"disconnected");if(!connected)list.replaceChildren();return connected}catch(e){if(gen!==generation)return false;if(e.name!=="AbortError")showError(e.message);return false}}
async function load(threadId="",cursor=listCursor,position=null){const gen=invalidate();controller=new AbortController();const signal=controller.signal;error.hidden=true;retry.hidden=true;try{if(!await checkSession(gen,signal)||gen!==generation)return;const q="/api/t3?repoId="+encodeURIComponent(repoId)+(threadId?"&threadId="+encodeURIComponent(threadId):"")+(cursor?"&cursor="+encodeURIComponent(cursor):"")+(position!==null?"&position="+encodeURIComponent(position):"");const d=await request(q,{},signal);if(gen!==generation||!panel.open)return;listCursor=cursor;nextCursor=d.nextCursor||"";nextPosition=d.selected?.hasMore?d.selected.nextPosition:null;document.getElementById("t3-scope").textContent=d.project.workspaceRoot+(Number.isSafeInteger(d.total)&&d.total>d.conversations.length?" · showing "+d.conversations.length+" of "+d.total:"");list.replaceChildren();if(canSend)list.append(launchForm(cursor,!d.conversations.length));if(!d.conversations.length&&!canSend){const p=document.createElement("p");p.className="t3-muted";p.textContent="No conversations in this T3 project yet.";list.append(p)}for(const t of d.conversations){const box=document.createElement("section");box.className="t3-item";const button=document.createElement("button");button.className="ghost";button.textContent=(t.title||"Conversation")+(t.createdAt?" · "+new Date(t.createdAt).toLocaleString():"");button.setAttribute("aria-pressed",String(selection()?.threadId===t.id));button.onclick=()=>{saveSelection(t.id,cursor);load(t.id,cursor)};box.append(button);const meta=document.createElement("span");meta.className="t3-status";meta.textContent=" · "+(t.status||"status unavailable")+(t.updatedAt?" · updated "+new Date(t.updatedAt).toLocaleString():"");box.append(meta);if(d.selected?.id===t.id){const items=d.selected.items,lastIdx=items.map(x=>x.type).lastIndexOf("assistant_message"),answer=lastIdx>=0?items[lastIdx]:null;if(answer){box.append(bubble(answer));if(canSend){const opts=String(answer.text).split(String.fromCharCode(10)).map(l=>l.match(/^ *([1-9])[.)] +(.+)$/)).filter(Boolean).slice(0,6);if(opts.length){const row=document.createElement("div");row.className="t3-send";for(const m of opts){const b=document.createElement("button");b.type="button";b.className="ghost";b.textContent=m[1]+". "+m[2].split("*").join("").split(String.fromCharCode(96)).join("").slice(0,90);b.onclick=()=>{draft="Go ahead with option "+m[1]+": "+m[2].split("*").join("").split(String.fromCharCode(96)).join("");const ta=box.querySelector(".t3-send textarea");if(ta){ta.value=draft;ta.focus()}};row.append(b)}box.append(row)}}}if(!answer){const p=document.createElement("p");p.className="t3-muted";p.textContent="No answer yet.";box.append(p)}const rest=items.filter((_,k)=>k!==lastIdx);if(rest.length){const det=document.createElement("details"),sum=document.createElement("summary");sum.textContent="Show full conversation ("+items.length+" messages)";det.append(sum);for(const item of items)det.append(bubble(item));box.append(det)}if(canSend)box.append(sendForm(t.id,cursor));if(d.selected.hasMore&&d.selected.nextPosition!==null){const more=document.createElement("button");more.className="ghost";more.textContent="Load more messages";more.onclick=()=>load(t.id,cursor,d.selected.nextPosition);box.append(more)}}list.append(box)}if(d.hasMore&&nextCursor){const more=document.createElement("button");more.className="ghost";more.textContent="Load more conversations";more.onclick=()=>load("",nextCursor);list.append(more)}if(d.selected)saveSelection(d.selected.id,cursor);status.textContent="Connection: connected · "+(canSend?"can send":"read only")}catch(e){if(gen!==generation||e.name==="AbortError")return;if(e.code==="conversation_not_found"&&threadId){try{localStorage.removeItem(selectionKey)}catch{}load("","");return}if(e.code==="t3_session_expired"||e.code==="t3_not_connected"){setDisconnected();showError("T3 sign-in expired. Connect to T3 again to continue.");return}showError(e.message)}}
function openCard(b){repoId=b.dataset.t3Repo;cardPrompt=b.dataset.t3Prompt||"";document.getElementById("t3-title").textContent="T3 conversations · "+b.dataset.t3Name;const link=document.getElementById("t3-repo");link.textContent=b.dataset.t3Name;link.href=b.dataset.t3Url;document.getElementById("t3-now").textContent="NOW.md · "+b.dataset.t3Now;const nowLink=document.getElementById("t3-now-link"),repoUrl=b.dataset.t3Url.endsWith("/")?b.dataset.t3Url.slice(0,-1):b.dataset.t3Url;nowLink.href=repoUrl+"/blob/HEAD/NOW.md";nowLink.hidden=b.dataset.t3HasNow!=="yes";panel.showModal();const saved=selection();listCursor=saved?.repoId===repoId?saved.cursor||"":"";load(saved?.repoId===repoId?saved.threadId||"":"",listCursor);clearInterval(poll);poll=setInterval(()=>{if(panel.open&&(draft||launchDraft))return;if(panel.open){const selected=selection();const selectedId=selected?.repoId===repoId&&selected.cursor===listCursor?selected.threadId||"":"";load(selectedId,listCursor)}else clearInterval(poll)},15000)}
document.addEventListener("click",e=>{const b=e.target.closest("[data-t3-repo]");if(b)openCard(b)});
document.getElementById("t3-close").onclick=()=>panel.close();panel.addEventListener("close",()=>{clearInterval(poll);invalidate();list.replaceChildren()});retry.onclick=()=>{const saved=selection();load(saved?.repoId===repoId?saved.threadId||"":"",listCursor)};
connect.onclick=async()=>{error.hidden=true;try{if(!csrfToken){const gen=invalidate();controller=new AbortController();await checkSession(gen,controller.signal)}const result=await request("/api/t3/auth/start",{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1","x-repo-board-csrf":csrfToken},body:JSON.stringify({csrf:csrfToken})});location.assign(result.authorizationUrl)}catch(e){showError(e.message)}};
disconnect.onclick=async()=>{invalidate();try{await request("/api/t3/auth/disconnect",{method:"POST",headers:{"content-type":"application/json","x-repo-board-request":"1","x-repo-board-csrf":csrfToken},body:JSON.stringify({csrf:csrfToken})});setDisconnected();error.hidden=true}catch(e){showError(e.message)}};
const query=new URLSearchParams(location.search);if(query.get("t3")){history.replaceState(null,"",location.pathname+location.hash);if(query.get("t3")==="error"){panel.showModal();showError("T3 sign-in was not completed ("+(query.get("reason")||"unknown")+"). Check T3 permissions and try again.");}else if(query.get("t3")==="connected"){const button=document.querySelector('[data-t3-repo="'+CSS.escape(query.get("repoId")||"")+'"]');if(button)openCard(button);else showError("T3 connected. Open the glb-viewer card to view conversations.")}}
})();` : ""}
</script>
</body></html>`;
}
