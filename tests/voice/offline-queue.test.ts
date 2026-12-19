import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Item 5: voice writes are persisted at tap time and held for the undo window.

type Mod = typeof import('../../src/lib/offline-queue');
let q: Mod;
const sent: Array<{ url: string; body: unknown }> = [];
let status = 200;

beforeEach(async () => {
  // A fresh database and a fresh module (it caches its connection).
  globalThis.indexedDB = new IDBFactory();
  vi.resetModules();
  q = await import('../../src/lib/offline-queue');
  sent.length = 0;
  status = 200;
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: status < 300 }), { status });
    }),
  );
});

const soon = () => Date.now() + 60_000;

describe('held writes (undo window)', () => {
  it('are stored at once but a flush leaves them alone until the window ends', async () => {
    await q.enqueueHeld('/set', { setNumber: 1 }, soon());
    expect(await q.flushQueue()).toBe(0);
    expect(sent).toEqual([]);
    // Not "pending sync" while held, so the offline banner stays quiet.
    expect(await q.pendingCount()).toBe(0);
    expect(await q.nextHoldExpiry()).toEqual(expect.any(Number));
  });

  it('an app closed inside the window still sends them on the next open', async () => {
    await q.enqueueHeld('/set', { setNumber: 1 }, Date.now() - 1); // window already over
    await q.enqueueHeld('/voice/logged', { final: {} }, Date.now() - 1);
    // Next open: a new page, a new module, the same database.
    vi.resetModules();
    const reopened: Mod = await import('../../src/lib/offline-queue');
    expect(await reopened.flushQueue()).toBe(2);
    expect(sent.map((s) => s.url)).toEqual(['/set', '/voice/logged']);
    expect(await reopened.pendingCount()).toBe(0);
  });

  it('undo removes them: nothing is ever sent', async () => {
    const a = await q.enqueueHeld('/set', { setNumber: 1 }, Date.now() - 1);
    const b = await q.enqueueHeld('/pain', { note: 'Knee pain' }, Date.now() - 1);
    await q.cancelHeld([a, b]);
    expect(await q.flushQueue()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('sendHeld sends once and leaves the queue', async () => {
    const w = await q.enqueueHeld('/set', { setNumber: 2 }, soon());
    const res = await q.sendHeld(w);
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ url: '/set', body: { setNumber: 2 } }]);
    expect(await q.flushQueue()).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it('a permanent 4xx comes back to the caller and is dropped', async () => {
    status = 400;
    const w = await q.enqueueHeld('/set', { setNumber: 2 }, soon());
    expect((await q.sendHeld(w)).status).toBe(400);
    status = 200;
    expect(await q.flushQueue()).toBe(0);
  });

  it('offline: answers 202 and stays queued as a normal pending write', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const w = await q.enqueueHeld('/set', { setNumber: 2 }, soon());
    expect((await q.sendHeld(w)).status).toBe(202);
    expect(sent).toEqual([]);
    expect(await q.pendingCount()).toBe(1); // hold released
    vi.stubGlobal('navigator', { onLine: true });
    expect(await q.flushQueue()).toBe(1);
  });

  it('a 5xx answers 202 and stays queued for the next flush', async () => {
    status = 503;
    const w = await q.enqueueHeld('/set', { setNumber: 2 }, soon());
    expect((await q.sendHeld(w)).status).toBe(202);
    status = 200;
    expect(await q.flushQueue()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it('a flush never re-sends a write sendHeld sent while the flush was busy (no double push)', async () => {
    await q.enqueueHeld('/set', { setNumber: 1 }, Date.now() - 1);
    const b = await q.enqueueHeld('/voice/logged', { final: {} }, Date.now() - 1);
    // The first request of the flush hangs until we let it go.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        sent.push({ url, body: JSON.parse(init.body) });
        if (url === '/set') await gate;
        return new Response('{}', { status: 200 });
      }),
    );
    const flushing = q.flushQueue(); // snapshot holds both writes
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect((await q.sendHeld(b)).status).toBe(200); // the page sends it itself
    release();
    await flushing;
    expect(sent.map((s) => s.url)).toEqual(['/set', '/voice/logged']);
    expect(await q.pendingCount()).toBe(0);
  });

  it('a write already sent (or cancelled) answers 202 and is not sent again', async () => {
    const w = await q.enqueueHeld('/set', { setNumber: 2 }, soon());
    await q.cancelHeld([w]);
    expect((await q.sendHeld(w)).status).toBe(202);
    expect(sent).toEqual([]);
  });
});
