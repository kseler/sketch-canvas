// The VITE_* variables this app reads. Vite copies each one into the public bundle, so none of them
// may hold a secret (eslint.config.js refuses key-like names here; CLAUDE.md rule 1).
interface ImportMetaEnv {
  // Where the sync server is, e.g. wss://sketch.example.com. Defaults: ws://localhost:1234 in
  // development, the page's own address when built (sync/serverUrl.ts).
  readonly VITE_WS_URL?: string;
  // Set by Vite: true under `vite` (development), false in a build.
  readonly DEV: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
