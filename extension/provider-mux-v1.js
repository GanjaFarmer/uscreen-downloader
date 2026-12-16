// provider profile: mux-v1
// Contract: docs/reference/media-provider-profile-contract.md
// Mux Video. Playback ids are 20+ alphanumeric characters. Playback: https://stream.mux.com/<id>.m3u8
// (?token=<jwt> for signed playback ids). Mux DRM playback ids carry a drm token; the HLS variant then
// signals FairPlay/Widevine key formats and is refused by the runtime's playlist inspection.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const R = root.SerpProviderRuntime;
  if (!R) return;

  const ID = "([A-Za-z0-9]{20,})";
  const PATTERNS = [
    new RegExp(`^https?://stream\\.mux\\.com/${ID}(?:\\.m3u8|/[^?#]*)?(?:\\?([^#]*))?`, "i"),
    new RegExp(`^https?://player\\.mux\\.com/${ID}(?:[/?#]|$)(?:[^?#]*\\?([^#]*))?`, "i"),
    new RegExp(`^https?://image\\.mux\\.com/${ID}/`, "i"),
  ];

  function tokenFrom(query) {
    try {
      return new URLSearchParams(query || "").get("token") || "";
    } catch {
      return "";
    }
  }

  R.register({
    id: "mux-v1",
    provider: "mux",
    version: 1,
    detect({ urls, pageUrl, document }) {
      const refs = [];
      const add = (mediaId, token) => {
        if (!mediaId || refs.some((ref) => ref.mediaId === mediaId)) return;
        refs.push({ mediaId, embedUrl: `https://player.mux.com/${mediaId}`, pageUrl, data: { token: token || "" } });
      };
      for (const url of urls) {
        for (const pattern of PATTERNS) {
          const match = url.match(pattern);
          if (match) add(match[1], tokenFrom(match[2]));
        }
      }
      if (document && document.querySelectorAll) {
        try {
          document.querySelectorAll("mux-player[playback-id], mux-video[playback-id], [data-playback-id]").forEach((node) => {
            const id = node.getAttribute("playback-id") || node.getAttribute("data-playback-id") || "";
            if (/^[A-Za-z0-9]{20,}$/.test(id)) add(id, node.getAttribute("playback-token") || "");
          });
        } catch {}
      }
      return refs;
    },
    async resolve(ref) {
      const query = ref.data && ref.data.token ? `?token=${encodeURIComponent(ref.data.token)}` : "";
      return [{ url: `https://stream.mux.com/${ref.mediaId}.m3u8${query}`, delivery: "hls", refererUrl: ref.pageUrl }];
    },
  });
})();
