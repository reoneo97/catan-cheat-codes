# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository structure

Two independent projects live here:

| Directory | What it is |
|---|---|
| `extension/` | Chrome MV3 extension — resource tracker for colonist.io |
| `my-catan/` | Full-stack multiplayer Catan (TypeScript monorepo) |

They share no code and have separate `package.json` files. Work in the correct directory.

---

## extension/ — Chrome Resource Tracker

### Commands

```bash
cd extension
npm install
npm run build     # one-off build → extension/dist/
npm run dev       # watch mode — rebuilds on file save
```

After rebuilding, reload the extension at `chrome://extensions` and refresh the colonist.io tab.

### Architecture

```
colonist.io DOM
  └── public/content.js   (MutationObserver — vanilla JS, no build step)
        └── parses log rows such as "PlayerName got [card images]"
              └── chrome.storage.local
                    └── src/App.jsx   (React popup — chrome.storage.onChanged)
```

`content.js` is plain JS (not transpiled) because it runs inside the colonist.io page context. The popup is React + Vite.

**If tracking breaks:** `ROW_SELECTOR` and `GAIN_PATTERNS` in `content.js` match colonist.io's log rows and sentences. The log is a virtual list that re-adds rows on scroll, so rows are counted once by `data-index`. See the comment at the top of the file.

**Data flow:** content.js → `chrome.storage.local` → popup React state via `chrome.storage.onChanged`. To reset, the popup sets `resetAt` in storage; content.js listens for that key only, never for its own writes.

---

## my-catan/ — Full-stack Catan

See `my-catan/CLAUDE.md` for the full architecture, game phases, socket events, implemented features, and instructions for adding new actions.

### Commands (run from `my-catan/`)

```bash
cd my-catan
npm install                          # install all workspaces
npm run dev                          # shared (watch) + server (:3001) + client (:5173) concurrently
npm run dev -w @hexlands/server         # server only
npm run dev -w @hexlands/client         # client only
npm test                             # shared (rules, layouts, random full games) + server
npm run build                        # build all packages (shared → server → client, in order)
```

### Package dependency order

`@hexlands/shared` must be built before `@hexlands/server` and `@hexlands/client` since both import from it. The root `build` script handles this order.
