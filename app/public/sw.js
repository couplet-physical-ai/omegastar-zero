// The home-screen app's service worker. It caches nothing: every page and every request comes from the server, so
// an installed app never runs an old copy after a server update. It does one thing: when a page cannot load
// because there is no connection, it shows a short page that says so instead of the browser's error.
// Chrome also needs a worker that answers page loads before it offers to install the app.

const OFFLINE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f4f1eb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#090807" media="(prefers-color-scheme: dark)">
<title>Omegastar Zero</title>
<style>
  :root { color-scheme: light dark; --bg: #f4f1eb; --text: #1d1c1a; --muted: #6e6a64; --accent: #4675bd; }
  @media (prefers-color-scheme: dark) { :root { --bg: #090807; --text: #ede9e3; --muted: #8f8a83; } }
  body { display: grid; min-height: 100vh; min-height: 100dvh; margin: 0; place-items: center; padding: 24px;
    box-sizing: border-box; background: var(--bg); color: var(--text);
    font: 16px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 22rem; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0 0 24px; color: var(--muted); }
  button { min-width: 44px; height: 44px; padding: 0 20px; border: 0; border-radius: 8px; background: var(--accent);
    color: #fff; font: inherit; font-weight: 500; cursor: pointer; }
</style>
</head>
<body>
<main>
  <h1>No connection</h1>
  <p>Omegastar Zero needs its server. Check your connection, then try again.</p>
  <button type="button" onclick="location.reload()">Try again</button>
</main>
</body>
</html>`;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  // Starts each page load at once while this worker wakes up.
  event.waitUntil(Promise.all([self.clients.claim(), self.registration.navigationPreload?.enable()]));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  // Only page loads of the app. Everything else, the API included, goes to the server as if there were no worker.
  if (request.mode !== "navigate" || new URL(request.url).pathname.startsWith("/api/")) return;
  event.respondWith(
    (async () => {
      try {
        return (await event.preloadResponse) ?? (await fetch(request));
      } catch {
        return new Response(OFFLINE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
    })(),
  );
});
