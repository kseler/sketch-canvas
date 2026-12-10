// Where the room server is. VITE_WS_URL wins when set. In development the page comes from Vite
// (localhost:5173) and the server runs apart, on localhost:1234. Deployed, the server serves the
// page itself, so it is at the page's own address: wss:// on https, ws:// on http.
export function syncServerUrl(
  configured: string | undefined,
  dev: boolean,
  page: { protocol: string; host: string },
): string {
  if (configured) return configured;
  if (dev) return 'ws://localhost:1234';
  return `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}`;
}
