import { describe, expect, it } from 'vitest';
import { syncServerUrl } from './serverUrl';

describe('syncServerUrl', () => {
  const page = { protocol: 'https:', host: 'sketch.fly.dev' };

  it('uses VITE_WS_URL when it is set, in development or not', () => {
    expect(syncServerUrl('wss://other.test', true, page)).toBe('wss://other.test');
    expect(syncServerUrl('wss://other.test', false, page)).toBe('wss://other.test');
  });

  it('uses the local server in development', () => {
    expect(syncServerUrl(undefined, true, page)).toBe('ws://localhost:1234');
  });

  it("uses the page's own address when deployed: wss on https, ws on http, port kept", () => {
    expect(syncServerUrl(undefined, false, page)).toBe('wss://sketch.fly.dev');
    expect(syncServerUrl(undefined, false, { protocol: 'http:', host: 'localhost:1234' })).toBe('ws://localhost:1234');
  });

  it('treats an empty VITE_WS_URL as not set', () => {
    expect(syncServerUrl('', false, page)).toBe('wss://sketch.fly.dev');
  });
});
