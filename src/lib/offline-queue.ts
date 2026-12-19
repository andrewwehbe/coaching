/* IndexedDB-backed write queue for workout endpoints.
   Calls go through enqueueAndSend(): if the network is up we POST immediately
   and return the response; if it fails we persist the request and return a
   synthetic 202 so the UI can advance. A flush runs on online + on demand.

   Held writes (voice logging's undo window): enqueueHeld() persists a write
   the moment the client taps Log but keeps it back until holdUntil, so an
   app closed during the window still sends it on the next open. Undo
   removes it with cancelHeld(); the page sends it early with sendHeld(). */

const DB_NAME = 'coaching-offline';
const STORE = 'queue';
const DB_VERSION = 1;

export type QueuedRequest = {
  id?: number;
  url: string;
  body: unknown;
  /** Idempotency hint so repeated flushes don't double-write. */
  idempotencyKey: string;
  createdAt: number;
  /** Epoch ms: a flush leaves the write alone until then (undo window). */
  holdUntil?: number;
};

/**
 * Queue ids this page is sending right now. A flush skips them, so a held
 * write the page sends itself is never sent twice by an overlapping flush.
 */
const claimed = new Set<number>();

const isHeld = (r: QueuedRequest, now = Date.now()) => r.holdUntil != null && r.holdUntil > now;

/**
 * Fired on window after every queue write (add, send, drop, release), so
 * the "Syncing N pending sets" count refreshes at once instead of on its
 * next poll.
 */
export const QUEUE_CHANGED_EVENT = 'coaching:queue-changed';

function notifyChanged(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(QUEUE_CHANGED_EVENT));
    }
  } catch {
    /* no window (tests, workers) */
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('no-idb'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => Promise<T> | T
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    Promise.resolve(fn(store)).then((v) => {
      tx.oncomplete = () => resolve(v);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }, reject);
  });
}

async function add(req: QueuedRequest): Promise<number> {
  const id = await withStore('readwrite', (store) => {
    return new Promise<number>((resolve, reject) => {
      const r = store.add(req);
      r.onsuccess = () => resolve(r.result as number);
      r.onerror = () => reject(r.error);
    });
  });
  notifyChanged();
  return id;
}

async function listAll(): Promise<QueuedRequest[]> {
  return withStore('readonly', (store) => {
    return new Promise<QueuedRequest[]>((resolve, reject) => {
      const r = store.getAll();
      r.onsuccess = () => resolve((r.result ?? []) as QueuedRequest[]);
      r.onerror = () => reject(r.error);
    });
  });
}

async function getOne(id: number): Promise<QueuedRequest | undefined> {
  return withStore('readonly', (store) => {
    return new Promise<QueuedRequest | undefined>((resolve, reject) => {
      const r = store.get(id);
      r.onsuccess = () => resolve(r.result as QueuedRequest | undefined);
      r.onerror = () => reject(r.error);
    });
  });
}

async function put(req: QueuedRequest): Promise<void> {
  await withStore('readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const r = store.put(req);
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
  });
  notifyChanged();
}

async function remove(id: number): Promise<void> {
  await withStore('readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const r = store.delete(id);
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
  });
  notifyChanged();
}

export async function pendingCount(): Promise<number> {
  try {
    const all = await listAll();
    // Writes still in an undo window are not "pending sync" yet.
    const now = Date.now();
    return all.filter((r) => !isHeld(r, now)).length;
  } catch {
    return 0;
  }
}

function isNetworkError(err: unknown): boolean {
  return err instanceof TypeError; // fetch throws TypeError on network failure
}

const queued202 = () =>
  new Response(JSON.stringify({ queued: true }), {
    status: 202,
    headers: { 'content-type': 'application/json' },
  });

function makeKey(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** POST a JSON body. If offline / network fails, queue and return synthetic 202. */
export async function enqueueAndSend(
  url: string,
  body: unknown
): Promise<Response> {
  const idempotencyKey = makeKey();
  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;

  if (isOnline) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-idempotency-key': idempotencyKey,
        },
        body: JSON.stringify(body),
      });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408)) {
        return res;
      }
      // Server transient error: queue and pretend-accept.
      await add({ url, body, idempotencyKey, createdAt: Date.now() });
      return queued202();
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      // Fall through to queue.
    }
  }

  await add({ url, body, idempotencyKey, createdAt: Date.now() });
  return queued202();
}

/** Flush queued writes. Returns number successfully sent. */
export async function flushQueue(): Promise<number> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
  let sent = 0;
  let items: QueuedRequest[];
  try {
    items = await listAll();
  } catch {
    return 0;
  }
  // Send in insertion order so set N is logged before set N+1.
  items.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const now = Date.now();
  for (const item of items) {
    if (item.id == null || claimed.has(item.id) || isHeld(item, now)) continue;
    claimed.add(item.id);
    try {
      // The list is a snapshot: while this flush awaited earlier items,
      // sendHeld (or another flush) may have sent and removed this one.
      // Re-read it after claiming; gone = already sent, never send twice.
      let fresh: QueuedRequest | undefined;
      try {
        fresh = await getOne(item.id);
      } catch {
        continue;
      }
      if (!fresh || isHeld(fresh)) continue;
      const res = await fetch(item.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-idempotency-key': item.idempotencyKey,
        },
        body: JSON.stringify(item.body),
      });
      if (res.ok || (res.status >= 400 && res.status < 500)) {
        // 4xx is permanent — drop it so we don't retry forever.
        if (item.id != null) await remove(item.id);
        if (res.ok) sent++;
      }
      // 5xx / network transient: leave queued for next flush.
    } catch {
      // Network died mid-flush — bail; we'll retry next event.
      break;
    } finally {
      claimed.delete(item.id);
    }
  }
  return sent;
}

/** Soonest end of an undo window still in the queue, or null. */
export async function nextHoldExpiry(): Promise<number | null> {
  try {
    const now = Date.now();
    const held = (await listAll()).filter((r) => isHeld(r, now)).map((r) => r.holdUntil!);
    return held.length ? Math.min(...held) : null;
  } catch {
    return null;
  }
}

/** A write persisted at tap time and held for the undo window. */
export type HeldWrite = {
  url: string;
  body: unknown;
  /** IndexedDB id; null when IndexedDB is unavailable (kept in memory only). */
  id: number | null;
};

/**
 * Persists a write now, to be sent after the undo window. If IndexedDB is
 * unavailable the write is only kept in memory (sendHeld still sends it).
 */
export async function enqueueHeld(url: string, body: unknown, holdUntil: number): Promise<HeldWrite> {
  try {
    const id = await add({ url, body, idempotencyKey: makeKey(), createdAt: Date.now(), holdUntil });
    return { url, body, id };
  } catch {
    return { url, body, id: null };
  }
}

/** Undo: drops held writes so no flush ever sends them. */
export async function cancelHeld(writes: HeldWrite[]): Promise<void> {
  for (const w of writes) {
    if (w.id == null) continue;
    try {
      await remove(w.id);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Sends a held write now, with enqueueAndSend's contract: the real response
 * for a success or a permanent 4xx (the write leaves the queue), or a
 * synthetic 202 when it stays queued for a later flush (offline, 5xx). A
 * write a flush already sent (or that was cancelled) also answers 202.
 */
export async function sendHeld(w: HeldWrite): Promise<Response> {
  if (w.id == null) return enqueueAndSend(w.url, w.body);
  const id = w.id;
  if (claimed.has(id)) return queued202();
  claimed.add(id);
  try {
    let item: QueuedRequest | undefined;
    try {
      item = await getOne(id);
    } catch {
      return enqueueAndSend(w.url, w.body);
    }
    if (!item) return queued202();
    const release = async () => {
      // Stays queued, now as an ordinary pending write.
      try {
        await put({ ...item!, holdUntil: undefined });
      } catch {
        /* the flush will still find it once the hold passes */
      }
    };
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await release();
      return queued202();
    }
    try {
      const res = await fetch(item.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-idempotency-key': item.idempotencyKey,
        },
        body: JSON.stringify(item.body),
      });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408)) {
        await remove(id).catch(() => {});
        return res;
      }
      await release();
      return queued202();
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      await release();
      return queued202();
    }
  } finally {
    claimed.delete(id);
  }
}
