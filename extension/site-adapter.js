// site-adapter.js
// Generated media-provider site adapter for Uscreen.
// Profiles: mux-v1. Contract: docs/reference/media-provider-profile-contract.md
(function () {
  const Runtime = globalThis.SerpProviderRuntime;
  if (!Runtime) return;
  const SiteAdapter = Runtime.createSiteAdapter({ profiles: ["mux-v1"] });
  try {
    globalThis.SerpSiteAdapter = SiteAdapter;
  } catch {}
})();

// SERP ott-platform BEGIN (from factory/templates/ott-platform/site-adapter-ott-hooks.js via factory/tools/sync-ott-platform-hooks.mjs; edit the source, not this copy)
(function (OTT_APP_ID) {
  // OTT-platform hooks for subscription streaming apps (uscreen, vimeo-ott, nebula).
  // Source of truth: factory/templates/ott-platform/site-adapter-ott-hooks.js. The sync tool
  // (factory/tools/sync-ott-platform-hooks.mjs) appends this block to factory/adapters/<app>/site-adapter.js
  // and calls it with the app id. Loaded in the content scripts and the background (module import).
  //
  // Each app gets one app-local provider profile that knows the storefront's player, then delegates
  // the media resolution to the shared profile (mux-v1, vimeo-v1) or returns the page's own HLS:
  //   uscreen    uscreen-web-v1  Uscreen storefront (custom domain). The player plays Mux HLS
  //                              (stream.mux.com/<playbackId>.m3u8, ?token= for signed playback ids).
  //   vimeo-ott  vhx-embed-v1    Vimeo OTT / VHX storefront (custom domain). The page embeds
  //                              embed.vhx.tv/<kind>/<id>?...; that page's window.OTTData.config_url is a
  //                              signed player.vimeo.com config, resolved like vimeo-v1.
  //   nebula     nebula-web-v1   nebula.tv. The player loads starlight.nebula.tv HLS (unauthenticated
  //                              trailers, or the subscriber's own session). The master is split into
  //                              one format per height, H.264 first (splitNebulaHls).
  // Real DRM is refused by the runtime's playlist inspection (Widevine/FairPlay/PlayReady key formats).
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const R = root.SerpProviderRuntime;
  if (!R) return;

  const MUX_PLAYBACK = /^https?:\/\/stream\.mux\.com\/([A-Za-z0-9]{20,})\.m3u8(?:\?([^#]*))?/i;
  const VHX_EMBED = /^https?:\/\/embed\.vhx\.tv\/(videos|subscriptions|packages|products|collections|live_events|trailers)\/(\d+)(?:[/?#]|$)/i;
  const VIMEO_CONFIG = /^https?:\/\/player\.vimeo\.com\/video\/(\d{5,})\/config\?/i;
  const STARLIGHT_HLS = /^https?:\/\/starlight\.nebula\.tv\/[^?#]+\.m3u8(?:[?#]|$)/i;
  // Starlight masters sit in the upload folder (.../<upload>/all.<hash>.m3u8, avc.<hash>.m3u8); the
  // video/audio renditions (demuxed) sit below it (.../video/<hash>/avc1/<n>/media.m3u8, .../audio/...).
  const STARLIGHT_RENDITION = /\/(?:video|audio|subtitles?|text)\/|\/(?:media|iframes)\.m3u8(?:[?#]|$)/i;
  const NEBULA_MANIFEST = /^https?:\/\/content\.api\.nebula\.app\/video_episodes\/[^/?#]+\/manifest\.m3u8/i;

  function str(value) {
    return typeof value === "string" ? value : value == null ? "" : String(value);
  }

  function pageTitle(doc) {
    if (!doc || typeof doc.querySelector !== "function") return "";
    try {
      const meta = doc.querySelector('meta[property="og:title"], meta[name="twitter:title"]');
      const value = (meta && meta.getAttribute("content")) || doc.title || "";
      return str(value).trim();
    } catch {
      return "";
    }
  }

  function requested(helpers) {
    try {
      return (helpers && typeof helpers.requestedUrls === "function" ? helpers.requestedUrls() : R.requestedUrls()) || [];
    } catch {
      return [];
    }
  }

  // Newest request last in the performance timeline; the player's current media wins.
  function newestFirst(urls) {
    return Array.from(urls).reverse();
  }

  // ---- Uscreen ----------------------------------------------------------------------------------
  // Catalog markup carries many slider preview playlists (slider_video_hls), so only the playlists the
  // player actually requested (performance entries) or a <video src> count, never URLs scraped from HTML.
  function detectUscreen({ pageUrl, document: doc, helpers }) {
    const refs = [];
    const add = (url, origin) => {
      const match = str(url).match(MUX_PLAYBACK);
      if (!match || refs.some((ref) => ref.mediaId === match[1])) return;
      let token = "";
      try { token = new URLSearchParams(match[2] || "").get("token") || ""; } catch {}
      refs.push({ mediaId: match[1], embedUrl: pageUrl, pageUrl, title: pageTitle(doc), data: { token, origin } });
    };
    for (const url of newestFirst(requested(helpers))) add(url, "player-request");
    if (doc && typeof doc.querySelectorAll === "function") {
      try {
        doc.querySelectorAll("video[src], video source[src]").forEach((node) => add(node.getAttribute("src"), "video-element"));
      } catch {}
    }
    return refs.slice(0, 2);
  }

  async function resolveUscreen(ref) {
    const query = ref.data && ref.data.token ? `?token=${encodeURIComponent(ref.data.token)}` : "";
    return [{ url: `https://stream.mux.com/${ref.mediaId}.m3u8${query}`, delivery: "hls", title: ref.title, refererUrl: ref.pageUrl }];
  }

  // ---- Vimeo OTT (VHX) --------------------------------------------------------------------------
  function parseOttData(html) {
    const text = str(html);
    const marker = text.indexOf("OTTData");
    if (marker < 0) return null;
    const start = text.indexOf("{", marker);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  function findConfigUrl(value, depth = 0) {
    if (!value || depth > 6) return "";
    if (typeof value === "string") return VIMEO_CONFIG.test(value) ? value : "";
    if (typeof value !== "object") return "";
    if (typeof value.config_url === "string" && VIMEO_CONFIG.test(value.config_url)) return value.config_url;
    for (const item of Object.values(value)) {
      const found = findConfigUrl(item, depth + 1);
      if (found) return found;
    }
    return "";
  }

  // The played video's own name: the embed's OTTData video.title (a VHX video or trailer), else the Vimeo
  // config title. Vimeo OTT uploads are often "Untitled" on Vimeo, so that placeholder does not count.
  const PLACEHOLDER_TITLE = /^(?:untitled(?: video)?|video|vimeo ott)$/i;

  function ownTitle(...values) {
    for (const value of values) {
      const text = str(value).replace(/\s+/g, " ").trim();
      if (text && !PLACEHOLDER_TITLE.test(text)) return text;
    }
    return "";
  }

  function ottVideoTitle(data) {
    return ownTitle(data && data.video && data.video.title);
  }

  function titleKey(value) {
    return str(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  // Name the file after the media that plays. A storefront page titled after a different (locked) film
  // while its trailer plays must not lend the film's name to the trailer. When the page title already
  // starts with the media's name ("<video> - <collection> - <site>"), it names this media and is kept.
  function mediaTitle(media, page) {
    const own = ownTitle(media);
    if (!own) return str(page);
    const pageKey = titleKey(page);
    const ownKey = titleKey(own);
    if (pageKey && ownKey && (pageKey === ownKey || pageKey.startsWith(`${ownKey} `))) return str(page);
    return own;
  }

  function detectVhx({ urls, pageUrl, document: doc }) {
    const refs = [];
    const title = pageTitle(doc);
    // On the embed page itself (embed.vhx.tv frame or opened directly) the inline OTTData is enough.
    if (VHX_EMBED.test(str(pageUrl)) && doc && typeof doc.querySelectorAll === "function") {
      for (const script of Array.from(doc.querySelectorAll("script:not([src])"))) {
        const data = parseOttData(script.textContent);
        const configUrl = findConfigUrl(data);
        if (configUrl) {
          const match = str(pageUrl).match(VHX_EMBED);
          refs.push({ mediaId: `${match[1]}-${match[2]}`, embedUrl: pageUrl, pageUrl, title, data: { embedUrl: pageUrl, configUrl, videoTitle: ottVideoTitle(data) } });
          break;
        }
      }
    }
    for (const url of urls) {
      const match = str(url).match(VHX_EMBED);
      if (!match) continue;
      const mediaId = `${match[1]}-${match[2]}`;
      if (refs.some((ref) => ref.mediaId === mediaId)) continue;
      refs.push({ mediaId, embedUrl: url, pageUrl, title, data: { embedUrl: url } });
    }
    // The video player (kind "videos") first, then trailers and subscription/package previews.
    refs.sort((a, b) => Number(!a.mediaId.startsWith("videos-")) - Number(!b.mediaId.startsWith("videos-")));
    return refs.slice(0, 3);
  }

  async function resolveVhx(ref, helpers) {
    const embedUrl = str(ref.data && ref.data.embedUrl);
    let configUrl = str(ref.data && ref.data.configUrl);
    let videoTitle = str(ref.data && ref.data.videoTitle);
    if (!configUrl) {
      let html = "";
      try {
        // A bare 403 from the storefront's own embed means this account has no access; a bot challenge
        // (Cloudflare and similar) or 429/5xx keeps its own reason (site-blocked, rate-limited, site-error).
        html = await helpers.fetchText(embedUrl, { referer: ref.pageUrl, credentials: "include", forbiddenMeansLogin: true });
      } catch (error) {
        if (error && error.reason === helpers.REASONS.login) throw helpers.providerError(helpers.REASONS.login, "Sign in to this storefront to watch this video", { status: error.status });
        throw error;
      }
      const ottData = parseOttData(html);
      configUrl = findConfigUrl(ottData);
      videoTitle = ottVideoTitle(ottData);
      if (!configUrl) {
        if (/sign[ -]?in|log[ -]?in|subscribe|purchase/i.test(html)) throw helpers.providerError(helpers.REASONS.login, "Sign in to this storefront to watch this video");
        throw helpers.providerError(helpers.REASONS.noMedia, "The storefront player did not expose a video");
      }
    }
    const config = await helpers.fetchJson(configUrl, { referer: "https://embed.vhx.tv/", credentials: "include" });
    const vimeo = R.get("vimeo-v1");
    if (!vimeo) throw helpers.providerError(helpers.REASONS.unknown, "vimeo-v1 profile is not loaded");
    const id = str((config && config.video && config.video.id) || ((configUrl.match(VIMEO_CONFIG) || [])[1]) || ref.mediaId);
    const assets = await vimeo.resolve({ ...ref, mediaId: id, pageUrl: "https://embed.vhx.tv/", data: { hash: "", inlineConfig: config } }, helpers);
    const title = mediaTitle(ownTitle(videoTitle, config && config.video && config.video.title), ref.title);
    const out = [];
    for (const asset of assets) {
      const split = asset && asset.delivery === "hls" && asset.inlinePlaylist ? await splitVimeoHls(asset, helpers) : [asset];
      out.push(...split.map((item) => ({ ...item, title })));
    }
    return out;
  }

  // The runtime's formats carry no title and the download is named after videoInfo.title (the page the
  // content script saw). Each format keeps its media's title (mediaTitle) and prepareDownload names the
  // file after the format actually picked.
  function withMediaTitles(adapter) {
    const getVideoFormats = adapter.getVideoFormats;
    const prepareDownload = adapter.prepareDownload;
    adapter.getVideoFormats = async function (options = {}) {
      const result = await getVideoFormats.call(this, options);
      if (!result || !Array.isArray(result.formats) || !Array.isArray(result.providerAssets)) return result;
      const titles = new Map();
      for (const asset of result.providerAssets) {
        if (asset && asset.mediaId && asset.title && !titles.has(asset.mediaId)) titles.set(asset.mediaId, str(asset.title));
      }
      const formats = result.formats.map((format) => {
        const title = format && titles.get(format.providerMediaId);
        return title ? { ...format, mediaTitle: title } : format;
      });
      const first = formats.find((format) => format && format.mediaTitle);
      return { ...result, formats, ...(first ? { apiTitle: first.mediaTitle } : {}) };
    };
    adapter.prepareDownload = async function (options = {}) {
      const prepared = (await prepareDownload.call(this, options)) || {};
      const videoInfo = prepared.videoInfo || options.videoInfo || {};
      const selectedFormat = prepared.selectedFormat || options.selectedFormat;
      const title = str(selectedFormat && selectedFormat.mediaTitle).trim();
      return { ...prepared, videoInfo: title ? { ...videoInfo, title } : videoInfo, selectedFormat };
    };
    return adapter;
  }

  // One master playlist that keeps the header, the variant's own audio group and that one variant.
  function singleVariantMaster(text, baseUrl, variant) {
    const lines = str(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const output = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const uriIndex = lines.findIndex((item, at) => at > index && !item.startsWith("#"));
        const uri = uriIndex >= 0 ? lines[uriIndex] : "";
        if ((R.safeUrl(uri, baseUrl) || uri) === variant.url) output.push(line, uri);
        if (uriIndex >= 0) index = uriIndex;
        continue;
      }
      if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) continue;
      if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(line)) {
        const group = (line.match(/GROUP-ID="([^"]*)"/) || [])[1] || "";
        if (variant.audioGroup && group !== variant.audioGroup) continue;
      }
      if (line.startsWith("#")) output.push(line);
    }
    return output.join("\n") + "\n";
  }

  // Vimeo's adaptive playlists sign every URI separately, so vimeo-v1 returns one HLS asset that the runtime
  // inlines as a whole master (one format, labelled by its top variant). Here every rendition becomes its own
  // self-contained single-variant master (a data: URL with the variant's audio), so the popup lists every
  // quality the player offers, highest first. Any failure keeps the original single asset.
  async function splitVimeoHls(asset, helpers) {
    const referer = asset.refererUrl || "https://player.vimeo.com/";
    const cache = new Map();
    const fetchText = (url, options) => {
      if (!cache.has(url)) cache.set(url, helpers.fetchText(url, options));
      return cache.get(url);
    };
    const cached = { ...helpers, fetchText };
    let text = "";
    try { text = await fetchText(asset.url, { referer }); } catch { return [asset]; }
    const info = R.inspectHls(text, asset.url);
    if (!info.valid || !info.isMaster || info.drm || info.variants.length < 2) return [asset];
    const seen = new Set();
    const out = [];
    for (const variant of info.variants) {
      if (!variant.url || !variant.height || seen.has(variant.height)) continue;
      seen.add(variant.height);
      try {
        const master = singleVariantMaster(text, asset.url, variant);
        const inlined = await R.inlineHls(asset.url, master, cached, { referer, maxVariants: 1 });
        out.push({
          ...asset,
          url: inlined.url,
          inlinePlaylist: false,
          quality: `${variant.height}p`,
          height: variant.height,
          width: variant.width,
          bitrate: variant.bandwidth,
        });
      } catch {}
    }
    return out.length ? out : [asset];
  }

  // ---- Nebula -----------------------------------------------------------------------------------
  // Only master playlists count: a rendition playlist is video-only (Nebula demuxes the audio).
  function detectNebula({ pageUrl, document: doc, helpers }) {
    const refs = [];
    const title = pageTitle(doc).replace(/\s*\|\s*Nebula\s*$/i, "");
    const slug = (str(pageUrl).match(/^https?:\/\/(?:www\.)?nebula\.tv\/videos\/([^/?#]+)/i) || [])[1] || "";
    const seen = new Set();
    for (const url of newestFirst(requested(helpers))) {
      if (!NEBULA_MANIFEST.test(url) && !(STARLIGHT_HLS.test(url) && !STARLIGHT_RENDITION.test(url))) continue;
      const key = url.split("?")[0];
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ mediaId: slug || R.hashString(key), embedUrl: pageUrl, pageUrl, title, data: { url } });
      break; // the newest master is the one the player is on
    }
    return refs;
  }

  async function resolveNebula(ref, helpers) {
    const asset = { url: ref.data.url, delivery: "hls", title: ref.title, refererUrl: "https://nebula.tv/", requirements: { referer: true } };
    return splitNebulaHls(asset, helpers);
  }

  // A starlight master (all.<hash>.m3u8) lists HEVC 360p-2160p and H.264 360p-1440p renditions that share
  // one demuxed audio group. The runtime does not expand a demuxed master into renditions, so the app used
  // to offer one format: the top variant, 2160p HEVC at 60 fps (about 15 Mbps, several GB per episode, and a
  // codec some players cannot open). Each height now becomes its own single-variant master with the audio,
  // inlined like the Vimeo split: H.264 where Nebula has it, HEVC only for a height without H.264 (2160p) or
  // when the H.264 rendition does not load. If no rendition loads, the master stays the single format.
  const AVC_CODEC = /(?:^|,)\s*avc1/i;

  // Subtitle and thumbnail (image) playlists are not part of the downloaded file.
  function nebulaDownloadMaster(text) {
    return str(text)
      .split(/\r?\n/)
      .filter((line) => !/^#EXT-X-IMAGE-STREAM-INF:/.test(line.trim()) && !(/^#EXT-X-MEDIA:/.test(line.trim()) && /TYPE=SUBTITLES/i.test(line)))
      .map((line) => (/^#EXT-X-STREAM-INF:/.test(line.trim()) ? line.replace(/,SUBTITLES="[^"]*"/, "") : line))
      .join("\n");
  }

  async function splitNebulaHls(asset, helpers) {
    if (!helpers || typeof helpers.fetchText !== "function") return [asset];
    const referer = asset.refererUrl || "https://nebula.tv/";
    const cache = new Map();
    const fetchText = (url, options) => {
      if (!cache.has(url)) cache.set(url, helpers.fetchText(url, options));
      return cache.get(url);
    };
    const cached = { ...helpers, fetchText };
    let text = "";
    try { text = await fetchText(asset.url, { referer }); } catch { return [asset]; }
    const info = R.inspectHls(text, asset.url);
    if (!info.valid || !info.isMaster || info.drm || info.variants.length < 2) return [asset];
    const master = nebulaDownloadMaster(text);
    const heights = [];
    const byHeight = new Map();
    for (const variant of info.variants) {
      if (!variant.url || !variant.height) continue;
      if (!byHeight.has(variant.height)) {
        byHeight.set(variant.height, []);
        heights.push(variant.height);
      }
      byHeight.get(variant.height).push(variant);
    }
    const out = [];
    for (const height of heights) {
      const candidates = byHeight.get(height).slice().sort((a, b) =>
        Number(AVC_CODEC.test(b.codecs)) - Number(AVC_CODEC.test(a.codecs)) || (b.bandwidth || 0) - (a.bandwidth || 0));
      for (const variant of candidates) {
        try {
          const single = singleVariantMaster(master, asset.url, variant);
          const inlined = await R.inlineHls(asset.url, single, cached, { referer, maxVariants: 1 });
          out.push({
            ...asset,
            url: inlined.url,
            inlinePlaylist: false,
            quality: `${height}p`,
            height,
            width: variant.width,
            bitrate: variant.bandwidth,
          });
          break;
        } catch {}
      }
    }
    return out.length ? out : [asset];
  }

  const PROFILES = {
    uscreen: { id: "uscreen-web-v1", provider: "uscreen", version: 1, detect: detectUscreen, resolve: resolveUscreen },
    "vimeo-ott": { id: "vhx-embed-v1", provider: "vimeo-ott", version: 1, detect: detectVhx, resolve: resolveVhx },
    nebula: { id: "nebula-web-v1", provider: "nebula", version: 1, detect: detectNebula, resolve: resolveNebula },
  };

  const profile = PROFILES[OTT_APP_ID];
  if (!profile) return;
  if (!R.get(profile.id)) R.register(profile);
  try {
    const adapter = R.createSiteAdapter({ profiles: [profile.id] });
    root.SerpSiteAdapter = OTT_APP_ID === "vimeo-ott" ? withMediaTitles(adapter) : adapter;
    root.SerpOttPlatformHooks = { appId: OTT_APP_ID, profile: profile.id, parseOttData, findConfigUrl, singleVariantMaster, mediaTitle };
  } catch {}
})("uscreen");
// SERP ott-platform END
