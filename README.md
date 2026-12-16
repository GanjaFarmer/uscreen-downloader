# Uscreen Video Downloader

A Chromium Manifest V3 extension (`v1.0.7`) that saves Uscreen videos locally as MP4 files directly in your browser.

## Install

- **Chrome, Edge, Brave, Opera, Vivaldi:** [Chrome Web Store](https://chromewebstore.google.com/detail/hdehkihilioigggacdndhhleidhmlepa)
- **Firefox:** [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/uscreen-downloader/)
- **Manual install:** `uscreen-downloader-v1.0.7.zip` from [GitHub Releases](https://github.com/GanjaFarmer/uscreen-downloader/releases) — see *Loading Unpacked Locally*.

## How Uscreen Media Is Captured

Uscreen-powered membership sites and course portals stream videos over HLS playlists from your signed-in session. The extension detects Uscreen video players on the current page, lists available quality variants, and saves them locally as MP4 files.

### What It Does

- **Course & membership videos:** works on Uscreen-hosted portals you are already signed into.
- **Quality picker:** choose your preferred video resolution before saving.
- **Local processing:** fetches segments using your active browser session and muxes them into MP4 locally.
- **Clean filenames & progress:** saves directly to your browser Downloads folder with progress tracking in the popup.

## Repository Layout

```text
.
├── extension/                     # Unpacked MV3 extension (load this folder directly)
│   ├── manifest.json              # v1.0.7
│   ├── background-enhanced.js     # Service worker and download handling
│   ├── popup.html                 # Toolbar popup and account activation
│   └── icons/
├── scripts/package-extension.mjs  # Manifest validator and ZIP release packager
├── CHANGELOG.md
└── LICENSE
```

## Loading Unpacked Locally

1. Download `uscreen-downloader-v1.0.7.zip` from [GitHub Releases](https://github.com/GanjaFarmer/uscreen-downloader/releases), or build it from this checkout:
   ```bash
   node scripts/package-extension.mjs
   ```
2. Extract the archive to a local folder (or point your browser directly at `extension/`).
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder.
4. Open Uscreen, sign in if required, and use the toolbar popup to download videos you have access to.

## Permissions

- **Host permissions:** `https://api.github.com/*`, `https://auth.serp.co/*`, `https://*.uscreen.io/*`, `https://*.uscreen.tv/*`, `https://*.jumpropedudes.tv/*`, `https://*.artforkidshub.tv/*`, `https://ondemand.jazzercise.com/*`, `https://*.means.tv/*` (and 8 more)
- `downloads`
- `activeTab`
- `storage`
- `notifications`
- `contextMenus`
- `tabs`
- `scripting`
- `offscreen`
- `webRequest`
- `declarativeNetRequest`

## Links

- Product page: https://apps.serp.co/uscreen-downloader
- Support: https://serp.store/support
- Privacy policy: https://apps.serp.co/privacy
