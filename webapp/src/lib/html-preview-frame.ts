// Runs only inside the opaque-origin iframe. Keep the function self-contained.
// The parent accepts presentation signals only, never file reads or commands.
function observePreview() {
  const send = (kind: string, value = 0) => parent.postMessage({ htmlPreview: kind, value }, "*");
  const offset = (document.currentScript?.textContent ?? "").split("\n").length - 1;
  window.addEventListener("error", (event: Event) => {
    if (event instanceof ErrorEvent) send("script", event.filename === location.href ? event.lineno - offset : 0);
    else if (event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement ||
      event.target instanceof HTMLImageElement) send("resource");
  }, true);
  window.addEventListener("unhandledrejection", () => send("script"));

  window.addEventListener("DOMContentLoaded", () => {
    const visible = () => {
      const body = document.body;
      if (!body || !body.getClientRects().length) return false;
      if (body.innerText.trim()) return true;
      return [...body.querySelectorAll("img,svg,video,canvas,iframe,input,button,object,embed,audio,hr")]
        .some(node => node.getBoundingClientRect().width > 0) ||
        getComputedStyle(body).backgroundImage !== "none";
    };
    setTimeout(() => {
      if (visible()) return;
      send("empty");
      const changes = new MutationObserver(() => {
        if (!visible()) return;
        changes.disconnect();
        send("content");
      });
      changes.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      setTimeout(() => changes.disconnect(), 30000);
    }, 1200);
  }, { once: true });

  let initial = 0;
  const distance = (touches: TouchList) =>
    Math.hypot(touches[1].screenX - touches[0].screenX, touches[1].screenY - touches[0].screenY);
  window.addEventListener("touchstart", event => {
    if (event.touches.length !== 2) return;
    event.preventDefault();
    initial = distance(event.touches);
    send("start");
  }, { passive: false, capture: true });
  window.addEventListener("touchmove", event => {
    if (!initial || event.touches.length !== 2) return;
    event.preventDefault();
    send("pinch", distance(event.touches) / initial);
  }, { passive: false, capture: true });
  const finish = () => { initial = 0; };
  window.addEventListener("touchend", finish, true);
  window.addEventListener("touchcancel", finish, true);
}

export function frameDocument(html: string, staticAssets: boolean) {
  const nonce = staticAssets ? btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))) : "";
  const policy = staticAssets
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; script-src 'nonce-${nonce}'">`
    : "";
  const responsive = "<style>@layer previewDefaults{:where(img,video){max-width:100%;height:auto}}</style>";
  const probe = `<script nonce="${nonce}">(${observePreview.toString()})();</script>`;
  // Preserve standards mode. The original text is kept separately for copy/source.
  return html.replace(/^(\s*(?:<!doctype\s+html[^>]*>)?)/i, prefix => prefix + policy + responsive + probe);
}
