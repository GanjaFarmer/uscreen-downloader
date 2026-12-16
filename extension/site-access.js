// site-access.js
// Opt-in per-site host access (SiteConfig.SITE_ACCESS). Shared core, copied only into apps whose seed
// sets siteAdapter.siteAccess (docs/reference/site-access-optin.md); every other app is unchanged.
//
// Sites that run on the creator's own domain (Substack publications, Uscreen and Vimeo OTT stores) cannot
// be listed in the manifest. Instead of every-site access at install, the manifest carries
// optional_host_permissions and the user grants one origin at a time:
//
//   background (imported by background-enhanced.js)
//     serpSiteAccess:status  state of the popup's tab:
//       built-in  the manifest content scripts already cover it; nothing to do
//       granted   the origin was granted: its content scripts are registered, and injected now if missing
//       detected  not granted, but the page carries the platform fingerprint (checked through the
//                 activeTab grant of the popup click): the content scripts are injected for this tab
//                 and the popup offers "Enable on <host>"
//       none      not a platform page, or no access to check it
//     serpSiteAccess:enable  after the popup's grant: registers the content scripts for the origin
//     permissions.onAdded/onRemoved and every worker start reconcile the registered scripts
//   popup (popup.html <script src="site-access.js">)
//     asks for the status, shows the "Enable on <host>" box, requests exactly that origin on click
//     (chrome.permissions.request needs the click's user gesture) and reloads the popup once the
//     content scripts are in the tab, so the shared popup's video lookup runs again.
//
// Pattern: legacy kajabi-downloader custom-domain-access.js / custom-domain-popup.js (2026-11-05).
(function () {
  "use strict";
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  if (root.SerpSiteAccess) return;

  const SCRIPT_PREFIX = "serp-site-access:";
  const MESSAGE_STATUS = "serpSiteAccess:status";
  const MESSAGE_ENABLE = "serpSiteAccess:enable";
  const MESSAGE_PING = "serpSiteAccess:ping";
  const PING_TIMEOUT_MS = 1500;
  const BOX_ID = "serpSiteAccess";
  const RELOAD_KEY = "serpSiteAccessReloaded";

  function str(value) {
    return value === undefined || value === null ? "" : String(value);
  }

  // SiteConfig.SITE_ACCESS -> { label, fingerprint: { selectors, resourcePattern } } or null (not opted in).
  function siteAccessConfig(siteConfig = root.SiteConfig) {
    const config = siteConfig && siteConfig.SITE_ACCESS;
    if (!config || typeof config !== "object") return null;
    const selectors = Array.isArray(config.fingerprints) ? config.fingerprints.filter((item) => typeof item === "string" && item.trim()) : [];
    const resourcePattern = typeof config.resourcePattern === "string" ? config.resourcePattern : "";
    if (!selectors.length && !resourcePattern) return null;
    return { label: str(config.label), fingerprint: { selectors, resourcePattern } };
  }

  function escapeRegExp(text) {
    return String(text).replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }

  function matchPatternToRegExp(pattern) {
    if (pattern === "<all_urls>") return /^https?:\/\//i;
    const match = str(pattern).match(/^(\*|https?):\/\/(\*|\*\.[^/*]+|[^/*]+)(\/.*)$/);
    if (!match) return null;
    const scheme = match[1] === "*" ? "https?" : match[1];
    const host = match[2] === "*" ? "[^/]+" : match[2].startsWith("*.")
      ? `(?:[^/]+\\.)?${escapeRegExp(match[2].slice(2))}`
      : escapeRegExp(match[2]);
    const pathPart = escapeRegExp(match[3]).replace(/\\\*/g, ".*").replace(/\*/g, ".*");
    return new RegExp(`^${scheme}://${host}${pathPart}$`, "i");
  }

  function originPatternForUrl(value) {
    try {
      const url = new URL(str(value));
      if (url.protocol !== "https:" || !url.hostname) return null;
      return `https://${url.hostname.toLowerCase()}/*`;
    } catch (_) {
      return null;
    }
  }

  // Only exact-host https patterns ("https://store.example.com/*") are per-site grants.
  function isExactHostPattern(pattern) {
    return /^https:\/\/[^/*]+\/\*$/.test(str(pattern));
  }

  function hostFromPattern(pattern) {
    const match = str(pattern).match(/^https:\/\/([^/*]+)\/\*$/);
    return match ? match[1].toLowerCase() : "";
  }

  function scriptIdForPattern(pattern) {
    return `${SCRIPT_PREFIX}${hostFromPattern(pattern)}`;
  }

  // The manifest's first content script entry: the files a granted origin gets, and the built-in matches.
  function contentScriptPlan(manifest) {
    const script = (manifest && Array.isArray(manifest.content_scripts) && manifest.content_scripts[0]) || null;
    if (!script) return null;
    return {
      js: Array.isArray(script.js) ? script.js.slice() : [],
      css: Array.isArray(script.css) ? script.css.slice() : [],
      allFrames: Boolean(script.all_frames),
      runAt: script.run_at || "document_idle",
      matches: (script.matches || []).map(matchPatternToRegExp).filter(Boolean),
    };
  }

  function coveredByPlan(url, plan) {
    return Boolean(plan && plan.matches.some((re) => re.test(str(url))));
  }

  function isMissingReceiverError(error) {
    const message = str((error && error.message) || error);
    return message.includes("Receiving end does not exist") || message.includes("Could not establish connection");
  }

  // Runs in the tab through chrome.scripting.executeScript({ func, args }): keep it self-contained.
  function pageProbe(fingerprint) {
    let matched = false;
    try {
      const selectors = (fingerprint && fingerprint.selectors) || [];
      matched = selectors.some((selector) => {
        try {
          return Boolean(document.querySelector(selector));
        } catch (_) {
          return false;
        }
      });
      if (!matched && fingerprint && fingerprint.resourcePattern && typeof performance !== "undefined") {
        const re = new RegExp(fingerprint.resourcePattern, "i");
        matched = performance.getEntriesByType("resource").some((entry) => re.test(entry.name));
      }
    } catch (_) {}
    return { matched };
  }

  function createBackground({ chromeApi = root.chrome, config = siteAccessConfig(), manifest, logger = null } = {}) {
    const getManifest = () => manifest || (chromeApi && chromeApi.runtime && chromeApi.runtime.getManifest && chromeApi.runtime.getManifest()) || {};
    const plan = () => contentScriptPlan(getManifest());
    const required = () => new Set(getManifest().host_permissions || []);
    const warn = (label, error) => {
      try {
        if (logger && typeof logger.warn === "function") logger.warn(`site-access ${label} failed`, str((error && error.message) || error));
      } catch (_) {}
    };
    // Host names only (never full URLs).
    const info = (message) => {
      try {
        if (logger && typeof logger.log === "function") logger.log(`site-access ${message}`);
      } catch (_) {}
    };

    function isBuiltInUrl(url) {
      return coveredByPlan(url, plan());
    }

    async function grantedPatterns() {
      const all = await chromeApi.permissions.getAll();
      const requiredSet = required();
      return ((all && all.origins) || []).filter(
        (pattern) => isExactHostPattern(pattern) && !requiredSet.has(pattern) && !isBuiltInUrl(`https://${hostFromPattern(pattern)}/`),
      );
    }

    // Serialised: onAdded and the popup's enable message both sync right after a grant.
    let queue = Promise.resolve();
    function sync() {
      const run = queue.then(syncNow, syncNow);
      queue = run.catch(() => {});
      return run;
    }

    async function syncNow() {
      const current = plan();
      if (!current || !current.js.length) return { registered: [], unregistered: [] };
      const wanted = new Set(await grantedPatterns());
      const registered = (await chromeApi.scripting.getRegisteredContentScripts()) || [];
      const ours = registered.filter((script) => str(script.id).startsWith(SCRIPT_PREFIX));
      const stale = ours
        .filter((script) => !Array.isArray(script.matches) || script.matches.length !== 1 || !wanted.has(script.matches[0]) || scriptIdForPattern(script.matches[0]) !== script.id)
        .map((script) => script.id);
      if (stale.length) {
        await chromeApi.scripting.unregisterContentScripts({ ids: stale });
        info(`unregistered ${stale.join(", ")}`);
      }
      const have = new Set(ours.map((script) => script.id).filter((id) => !stale.includes(id)));
      const missing = [...wanted].filter((pattern) => !have.has(scriptIdForPattern(pattern)));
      if (missing.length) {
        await chromeApi.scripting.registerContentScripts(
          missing.map((pattern) => ({
            id: scriptIdForPattern(pattern),
            matches: [pattern],
            js: current.js,
            ...(current.css.length ? { css: current.css } : {}),
            runAt: current.runAt,
            allFrames: current.allFrames,
            persistAcrossSessions: true,
          })),
        );
        info(`registered ${missing.map(scriptIdForPattern).join(", ")}`);
      }
      return { registered: missing, unregistered: stale };
    }

    async function hasReceiver(tabId) {
      try {
        await Promise.race([
          chromeApi.tabs.sendMessage(tabId, { type: MESSAGE_PING }),
          new Promise((resolve) => setTimeout(resolve, PING_TIMEOUT_MS)),
        ]);
        return true;
      } catch (error) {
        // Any answer, or a listener that does not answer this type, means a content script is there.
        return !isMissingReceiverError(error);
      }
    }

    async function ensureInjected(tabId) {
      const current = plan();
      if (!current || !current.js.length || !Number.isInteger(tabId)) return false;
      if (await hasReceiver(tabId)) return false;
      if (current.css.length) await chromeApi.scripting.insertCSS({ target: { tabId }, files: current.css }).catch(() => {});
      await chromeApi.scripting.executeScript({ target: { tabId }, files: current.js });
      info(`injected the content scripts into tab ${tabId}`);
      return true;
    }

    async function runFingerprint(tabId) {
      if (!config) return null;
      try {
        const results = await chromeApi.scripting.executeScript({ target: { tabId }, func: pageProbe, args: [config.fingerprint] });
        return Boolean(results && results[0] && results[0].result && results[0].result.matched);
      } catch (_) {
        // No activeTab grant (the popup was not opened from the toolbar) or a restricted page.
        return null;
      }
    }

    async function statusForTab(tab) {
      const url = str(tab && tab.url);
      if (!tab || !Number.isInteger(tab.id) || !/^https?:/i.test(url)) return { state: "none" };
      if (isBuiltInUrl(url)) return { state: "built-in" };
      const pattern = originPatternForUrl(url);
      if (!pattern) return { state: "none" };
      const host = hostFromPattern(pattern);
      if (await chromeApi.permissions.contains({ origins: [pattern] })) {
        await sync().catch((error) => warn("sync", error));
        const injected = await ensureInjected(tab.id).catch(() => false);
        return { state: "granted", host, pattern, injected };
      }
      const fingerprinted = await runFingerprint(tab.id);
      if (fingerprinted) {
        const injected = await ensureInjected(tab.id).catch(() => false);
        return { state: "detected", host, pattern, injected };
      }
      return { state: "none", host, checked: fingerprinted !== null };
    }

    async function injectIntoOpenTabs(patterns) {
      for (const pattern of patterns) {
        let tabs = [];
        try {
          tabs = await chromeApi.tabs.query({ url: pattern });
        } catch (_) {}
        for (const tab of tabs || []) await ensureInjected(tab.id).catch(() => {});
      }
    }

    async function handleAdded(permissions) {
      const added = ((permissions && permissions.origins) || []).filter(isExactHostPattern);
      if (!added.length) return;
      await sync();
      await injectIntoOpenTabs(added);
    }

    async function handleRemoved(permissions) {
      if (!((permissions && permissions.origins) || []).some(isExactHostPattern)) return;
      await sync();
    }

    async function tabFor(request) {
      if (Number.isInteger(request && request.tabId)) return chromeApi.tabs.get(request.tabId);
      const tabs = await chromeApi.tabs.query({ active: true, lastFocusedWindow: true });
      return (tabs && tabs[0]) || null;
    }

    async function handleMessage(request) {
      try {
        const tab = await tabFor(request);
        if (request && request.type === MESSAGE_ENABLE) {
          const pattern = originPatternForUrl(tab && tab.url);
          if (!pattern || !(await chromeApi.permissions.contains({ origins: [pattern] }))) {
            return { success: false, state: "none", error: "Access to this site was not granted." };
          }
          await sync();
          const registered = await chromeApi.scripting.getRegisteredContentScripts({ ids: [scriptIdForPattern(pattern)] });
          const status = await statusForTab(tab);
          return { success: true, ...status, registered: Boolean(registered && registered.length) };
        }
        return { success: true, ...(await statusForTab(tab)) };
      } catch (error) {
        return { success: false, state: "none", error: str((error && error.message) || error) };
      }
    }

    function onMessage(request, sender, sendResponse) {
      const type = request && request.type;
      if (type !== MESSAGE_STATUS && type !== MESSAGE_ENABLE) return false;
      handleMessage(request).then(sendResponse, (error) => sendResponse({ success: false, state: "none", error: str(error && error.message) }));
      return true;
    }

    function install() {
      try {
        chromeApi.runtime.onMessage.addListener(onMessage);
        chromeApi.permissions.onAdded.addListener((permissions) => { handleAdded(permissions).catch((error) => warn("onAdded", error)); });
        chromeApi.permissions.onRemoved.addListener((permissions) => { handleRemoved(permissions).catch((error) => warn("onRemoved", error)); });
      } catch (error) {
        warn("listener install", error);
      }
      sync().catch((error) => warn("startup sync", error));
    }

    return { sync, grantedPatterns, statusForTab, ensureInjected, handleAdded, handleRemoved, handleMessage, onMessage, install, isBuiltInUrl };
  }

  function createPopup({ chromeApi = root.chrome, config = siteAccessConfig(), doc = root.document, win = root, siteName = "" } = {}) {
    function removeBox() {
      const existing = doc.getElementById(BOX_ID);
      if (existing) existing.remove();
    }

    function reloadKey(tabId, url) {
      return `${RELOAD_KEY}:${tabId}:${url}`;
    }

    // Reload the popup once per tab and URL after the content scripts landed, so the shared popup asks the
    // page for its video again (its first lookup ran before the scripts were there).
    function reloadOnce(tab) {
      try {
        const key = reloadKey(tab && tab.id, tab && tab.url);
        if (win.sessionStorage.getItem(key)) return false;
        win.sessionStorage.setItem(key, "1");
        win.location.reload();
        return true;
      } catch (_) {
        return false;
      }
    }

    function renderBox(status, tab) {
      removeBox();
      const label = (config && config.label) || siteName || "supported";
      const box = doc.createElement("div");
      box.id = BOX_ID;
      box.className = "status info";
      box.dataset.host = status.host;
      const text = doc.createElement("p");
      text.textContent = `This page looks like a ${label} site on its own domain (${status.host}). Enable the downloader on this site to find videos on every visit.`;
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "download-btn";
      button.textContent = `Enable on ${status.host}`;
      button.addEventListener("click", async () => {
        button.disabled = true;
        let granted = false;
        try {
          // First await of the click handler: the request keeps the user gesture.
          granted = await chromeApi.permissions.request({ origins: [status.pattern] });
        } catch (_) {
          granted = false;
        }
        if (!granted) {
          button.disabled = false;
          text.textContent = `Access to ${status.host} was not granted. Downloads from this popup still work while it is open.`;
          return;
        }
        let result = null;
        try {
          result = await chromeApi.runtime.sendMessage({ type: MESSAGE_ENABLE, tabId: tab && tab.id });
        } catch (_) {}
        if (!result || !result.success) {
          button.disabled = false;
          text.textContent = (result && result.error) || `Could not enable ${status.host}.`;
          return;
        }
        removeBox();
        try {
          win.sessionStorage.removeItem(reloadKey(tab && tab.id, tab && tab.url));
        } catch (_) {}
        reloadOnce(tab);
      });
      box.appendChild(text);
      box.appendChild(button);
      const anchor = doc.getElementById("mainContent") || doc.body;
      anchor.insertBefore(box, anchor.firstChild);
      return box;
    }

    async function activeTab() {
      try {
        const tabs = await chromeApi.tabs.query({ active: true, currentWindow: true });
        return (tabs && tabs[0]) || null;
      } catch (_) {
        return null;
      }
    }

    async function prepare() {
      if (!config) return null;
      const tab = await activeTab();
      let status = null;
      try {
        status = await chromeApi.runtime.sendMessage({ type: MESSAGE_STATUS, tabId: tab && tab.id });
      } catch (_) {
        return null;
      }
      if (status && status.success && status.state === "detected" && status.pattern) renderBox(status, tab);
      else removeBox();
      if (status && status.success && status.injected) status.reloaded = reloadOnce(tab);
      return status;
    }

    return { prepare, renderBox, removeBox };
  }

  const api = {
    SCRIPT_PREFIX,
    MESSAGE_STATUS,
    MESSAGE_ENABLE,
    MESSAGE_PING,
    siteAccessConfig,
    matchPatternToRegExp,
    originPatternForUrl,
    isExactHostPattern,
    hostFromPattern,
    scriptIdForPattern,
    contentScriptPlan,
    coveredByPlan,
    pageProbe,
    createBackground,
    createPopup,
  };
  root.SerpSiteAccess = api;

  // Auto-install only for apps that opted in. The background is the extension service worker (no
  // document); the popup is the only extension page that loads this file.
  const config = siteAccessConfig();
  const chromeApi = root.chrome;
  if (!config || !chromeApi || !chromeApi.runtime || !chromeApi.runtime.id) return;
  if (typeof root.document === "undefined") {
    const logger = root.Logger && typeof root.Logger.createLogger === "function" ? root.Logger.createLogger("[Site Access]") : null;
    api.background = createBackground({ chromeApi, config, logger });
    api.background.install();
    return;
  }
  const siteName = (root.SiteConfig && root.SiteConfig.SITE_NAME) || "";
  api.popup = createPopup({ chromeApi, config, siteName });
  const start = () => { api.popup.prepare().catch(() => {}); };
  if (root.document.readyState === "loading") root.document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
