/**
 * Catan Resource Tracker - Content Script
 *
 * Watches the colonist.io game log and totals the resources each player gains.
 *
 * WHAT THE LOG LOOKS LIKE (read from colonist.io's own scripts, December 2026):
 *   - It is a virtual list: only rows near the scroll position exist in the DOM,
 *     and they are removed and re-added while scrolling. Each row carries its
 *     position in the log as data-index, which is how we count it only once.
 *   - Class names end in a build hash ("scrollItemContainer-WXX2rkzf"), so match
 *     on the part before the hash.
 *   - Cards are one <img> each, e.g. ".../card_lumber.cf22f808.svg".
 *   - The chat uses the same list component; its rows never match GAIN_PATTERNS.
 *
 * If tracking stops working, inspect a log row in DevTools and update ROW_SELECTOR
 * or GAIN_PATTERNS.
 */

const ROW_SELECTOR = "[class*='scrollItemContainer-'][data-index]";

/**
 * Sentences that mean a player gained cards, once the images are left out. Matching
 * the whole sentence keeps out trades ("Ann gave and got from Bob"). English only.
 */
const GAIN_PATTERNS = [
  /^(.+?) got$/, // dice roll
  /^(.+?) received starting resources$/,
  /^(.+?) took from bank$/, // Year of Plenty
  /^(.+?) selected from (?:gold tile|Aqueduct)$/,
];

// ── Resource aliases ──────────────────────────────────────────────────────────
// Maps the names used in image files and alt text to our resource names.
const RESOURCE_ALIASES = {
  wood: "wood", lumber: "wood",
  brick: "brick",
  wheat: "wheat", grain: "wheat",
  ore: "ore",
  sheep: "sheep", wool: "sheep",
};

// ── State ─────────────────────────────────────────────────────────────────────

let resourceTotals = {}; // { playerName: { wood: 0, brick: 0, ... } }
/** Rows already counted in this game: { [data-index]: signature }. Survives a page refresh. */
let countedRows = {};
let gameUrl = "";

function saveState() {
  chrome.storage.local.set({ resourceTotals, countedRows, gameUrl });
}

function startNewGame() {
  resourceTotals = {};
  countedRows = {};
  gameUrl = location.pathname + location.hash;
}

// ── Parsing ───────────────────────────────────────────────────────────────────

function resourceFromImage(img) {
  const file = (img.getAttribute("src") || "").split("/").pop();
  for (const text of [file, img.alt]) {
    const word = text.toLowerCase().split(/[^a-z]+/).find((w) => Object.hasOwn(RESOURCE_ALIASES, w));
    if (word) return RESOURCE_ALIASES[word];
  }
  return null;
}

/** Returns { player, cards: ["wood", ...] }, or null if the row is not a resource gain. */
function parseRow(row) {
  const text = row.textContent.replace(/\s+/g, " ").trim();
  const match = GAIN_PATTERNS.map((p) => text.match(p)).find(Boolean);
  if (!match) return null;
  const cards = Array.from(row.querySelectorAll("img"), resourceFromImage).filter(Boolean);
  return cards.length > 0 ? { player: match[1], cards } : null;
}

function processRow(row) {
  const gain = parseRow(row);
  if (!gain) return;

  const index = row.dataset.index;
  const signature = `${gain.player}:${gain.cards.join(",")}`;
  if (gameUrl !== location.pathname + location.hash) startNewGame();
  if (countedRows[index] === signature) return; // scrolled back into view
  if (countedRows[index] !== undefined) startNewGame(); // the log started over (rematch)

  countedRows[index] = signature;
  resourceTotals[gain.player] ??= { wood: 0, brick: 0, wheat: 0, ore: 0, sheep: 0 };
  for (const card of gain.cards) resourceTotals[gain.player][card]++;
  saveState();
}

// ── Init ──────────────────────────────────────────────────────────────────────

// The popup asks for a reset through storage, which works from any tab. Rows stay
// marked as counted so that the ones on screen are not added again.
chrome.storage.onChanged.addListener((changes) => {
  if (!changes.resetAt) return;
  resourceTotals = {};
  saveState();
});

chrome.storage.local.get(["resourceTotals", "countedRows", "gameUrl"], (saved) => {
  resourceTotals = saved.resourceTotals || {};
  countedRows = saved.countedRows || {};
  gameUrl = saved.gameUrl || "";

  // Watch the whole page: the log is created and replaced as games start and end.
  new MutationObserver((mutations) => {
    for (const { addedNodes } of mutations) {
      for (const node of addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const parentRow = node.closest(ROW_SELECTOR);
        if (parentRow) processRow(parentRow);
        else node.querySelectorAll(ROW_SELECTOR).forEach(processRow);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.querySelectorAll(ROW_SELECTOR).forEach(processRow);
});
