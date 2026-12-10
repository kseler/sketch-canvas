import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app';
import type { RoomJobs } from './roomJobs';

const jobs: RoomJobs = { open: () => {}, start: () => 'job', finish: () => {} };

// A built web app in a temp folder, next to a file that must never be served.
let dir: string;
let webDir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'web-app-test-'));
  webDir = path.join(dir, 'dist');
  await mkdir(path.join(webDir, 'assets'), { recursive: true });
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>Sketch Canvas</title>');
  await writeFile(path.join(webDir, 'assets', 'index-abc123.js'), 'console.log(1)');
  await writeFile(path.join(dir, 'secret.txt'), 'KEY=nope');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createApp with webDir (the deployed page)', () => {
  it('serves the page at / with security headers, checked again on every load', async () => {
    const res = await createApp({ jobs, webDir }).request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<title>Sketch Canvas</title>');
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    // Turnstile only: its script and its checkbox frame.
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
  });

  it('answers HEAD for the page too, with no body', async () => {
    const res = await createApp({ jobs, webDir }).request('/', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('lets browsers keep the content-named files in assets/ for good', async () => {
    const res = await createApp({ jobs, webDir }).request('/assets/index-abc123.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('keeps the API in front of the page', async () => {
    const res = await createApp({ jobs, webDir }).request('/api/health');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('never serves a file outside the web folder', async () => {
    const app = createApp({ jobs, webDir });
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '//secret.txt']) {
      const res = await app.request(url);
      expect(await res.text(), url).not.toContain('KEY=');
    }
  });

  it('answers 404 for a file that does not exist, and for a POST to the page', async () => {
    const app = createApp({ jobs, webDir });
    expect((await app.request('/nope.js')).status).toBe(404);
    expect((await app.request('/', { method: 'POST' })).status).toBe(404);
  });
});

describe('createApp without webDir (development: Vite serves the page)', () => {
  it('serves no page', async () => {
    expect((await createApp({ jobs }).request('/')).status).toBe(404);
  });
});
