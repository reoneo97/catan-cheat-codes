# Catan Resource Tracker

A Chrome extension that tracks resources gained by each player while playing on [colonist.io](https://colonist.io). It reads the game log in real time and displays a running tally in a popup.

This repository also contains [`my-catan/`](my-catan/README.md), a separate multiplayer Catan game.

## Installation (no build required)

1. Download or clone this repository
2. Open Chrome and go to `chrome://extensions`
3. Enable **Developer mode** (toggle in the top-right corner)
4. Click **Load unpacked**
5. Select the `extension/dist/` folder
6. Open [colonist.io](https://colonist.io), start a game, and click the extension icon to see the tracker

## Development

### Prerequisites

- Node.js 18+
- npm

### Setup

```bash
cd extension
npm install
```

### Build

```bash
npm run build        # one-off build → extension/dist/
npm run dev          # watch mode — rebuilds on every file save
```

After rebuilding, go to `chrome://extensions` and click the refresh icon on the extension, then reload your colonist.io tab.

### Project structure

```
extension/
  public/
    manifest.json   Chrome extension manifest (MV3)
    content.js      Vanilla JS — attaches MutationObserver to the game log,
                    parses resource gain messages, writes to chrome.storage.local
  src/
    App.jsx         React popup — reads storage and renders the resource table
    App.css
    main.jsx
  index.html        Popup entry point
  vite.config.js
  dist/             Built output — load this folder as the unpacked extension
```

### How it works

```
colonist.io DOM
  └── content.js (MutationObserver)
        └── parses log rows such as "PlayerName got [card images]"
              └── chrome.storage.local
                    └── React popup (chrome.storage.onChanged)
                          └── re-renders resource table
```

`content.js` stays vanilla JS because it runs inside the colonist.io page context and only needs DOM access. The popup is React + Vite so the UI is easy to extend.

### What is counted

Cards gained from dice rolls, starting settlements, Year of Plenty and gold tiles. Trades, steals, Monopoly, discards and spending are not counted, so the totals are resources collected, not current hands. colonist.io must be set to English.

### If tracking stops working

colonist.io may have changed its page. Inspect a game log row in DevTools and update `ROW_SELECTOR` or `GAIN_PATTERNS` at the top of `public/content.js`.

## Publishing to the Chrome Web Store

1. Zip the `extension/dist/` folder
2. Go to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole)
3. Pay the one-time $5 developer registration fee (if not already done)
4. Upload the zip and fill in the store listing
5. Submit for review (~1–3 business days)
