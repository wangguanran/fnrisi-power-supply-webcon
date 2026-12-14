// Long-run sampling & session persistence on IndexedDB (no dependencies).
// Record rows are {ts, vin?, vout?, iout?, pout?, temp?, ah?, wh?, out, prot, mode}
// Sessions are chunked per ~N points to keep writes fast; metadata kept separately.

export interface SampleRow {
  ts: number;
  /** Exact relative seconds for imported/selected traces (no device epoch). */
  relativeS?: number;
  vin?: number;
  vout?: number;
  iout?: number;
  pout?: number;
  temp?: number;
  ah?: number;
  wh?: number;
  out: number; // 0 STOP 1 RUN
  prot: number;
  mode: number;
}

export interface SessionMeta {
  id: string;
  name: string;
  createdAt: number;
  endedAt?: number;
  count: number;
  samplePeriodMs: number;
  device?: { model?: string; hw?: string; fw?: string };
  recipeName?: string;
  /** Saved power windows keep the original samples that bracket both edges. */
  power?: { origin: string; duration: number; range: [number, number] | null };
}

const DB = 'dps150.sessions';
const META = 'meta';
const DATA = 'data';
const CHUNK = 10000;

const updates = new EventTarget();
export function onSessionsChanged(fn: () => void): () => void {
  updates.addEventListener('change', fn);
  return () => updates.removeEventListener('change', fn);
}
function changed(): void {
  updates.dispatchEvent(new Event('change'));
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DATA)) db.createObjectStore(DATA, { keyPath: 'chunkId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function listSessions(): Promise<SessionMeta[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META, 'readonly');
    const all = tx.objectStore(META).getAll() as IDBRequest<SessionMeta[]>;
    all.onsuccess = () => {
      const arr = all.result ?? [];
      arr.sort((a, b) => b.createdAt - a.createdAt);
      resolve(arr);
    };
    all.onerror = () => reject(all.error);
  });
}

export async function getSessionMeta(id: string): Promise<SessionMeta | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META, 'readonly');
    const r = tx.objectStore(META).get(id) as IDBRequest<SessionMeta>;
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  });
}

export interface SessionRecorder {
  append(rows: SampleRow[]): Promise<void>;
  checkpoint(): Promise<void>;
  finish(): Promise<void>;
  readonly id: string;
}

const active = new Set<string>();
export function isRecordingHere(id: string): boolean { return active.has(id); }

export async function startSession(
  meta: Omit<SessionMeta, 'id' | 'createdAt' | 'count'> & { id?: string },
): Promise<SessionRecorder> {
  const db = await openDb();
  const id = meta.id ?? `s${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const full: SessionMeta = { ...meta, id, createdAt: Date.now(), count: 0 };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(META, 'readwrite');
    tx.objectStore(META).add(full);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  active.add(id);
  changed();
  const batch = 64;
  let tail: SampleRow[] = [];
  let block = 0, written = 0;
  let closing: Promise<void> | undefined;

  // Write the current short tail and its count atomically. IndexedDB captures each
  // put synchronously, so even pagehide can enqueue the last rows before yielding.
  function checkpoint(final = false): Promise<void> {
    const count = block * batch + tail.length;
    if (!final && count === written) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([META, DATA], 'readwrite');
      tx.oncomplete = () => {
        // Keep uncommitted data available for retry on failure. Concurrent
        // checkpoints on this store complete in transaction order.
        const next = Math.floor(count / batch);
        tail = tail.slice((next - block) * batch);
        block = next;
        written = count;
        resolve();
      };
      tx.onabort = () => reject(tx.error);
      for (let i = 0; i < tail.length; i += batch) {
        const chunkId = `${id}:${block + i / batch}`;
        tx.objectStore(DATA).put({ chunkId, id, rows: tail.slice(i, i + batch) });
      }
      tx.objectStore(META).put({ ...full, count, endedAt: final ? Date.now() : undefined });
    });
  }

  return {
    id,
    async append(rows) {
      if (closing) throw new Error('本次录制已结束');
      for (const row of rows) tail.push(row);
      if (!written || tail.length >= batch) await checkpoint();
    },
    checkpoint: () => closing ?? checkpoint(),
    finish() {
      return closing ??= checkpoint(true).finally(() => {
        active.delete(id);
        changed();
      });
    },
  };
}

/** Preserve the original if another page may still be appending. Never infer
 * ownership from timestamps because background tabs may be suspended. */
export async function recoverSession(meta: SessionMeta): Promise<SessionMeta> {
  if (meta.endedAt || active.has(meta.id)) throw new Error('只能恢复未正常结束的记录');
  const rows: SampleRow[] = [];
  await loadSessionRows(meta.id, row => rows.push(row));
  if (!rows.length) throw new Error('未找到已保存的采样点');
  return saveCompleted({
    ...meta, id: crypto.randomUUID(), name: meta.name + ' · 恢复副本',
    endedAt: Math.max(meta.createdAt, rows[rows.length - 1].ts), count: rows.length,
  }, rows);
}

/** Import a completed capture atomically, so a failed import leaves no partial session. */
export async function savePowerSession(
  name: string, power: NonNullable<SessionMeta['power']>, rows: SampleRow[],
): Promise<SessionMeta> {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const meta: SessionMeta = {
    id, name, power, createdAt, endedAt: createdAt, count: rows.length, samplePeriodMs: 0,
  };
  return saveCompleted(meta, rows);
}

async function saveCompleted(meta: SessionMeta, rows: SampleRow[]): Promise<SessionMeta> {
  const db = await openDb();
  const id = meta.id;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([META, DATA], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore(META).add(meta);
    for (let i = 0; i < rows.length; i += CHUNK) {
      tx.objectStore(DATA).add({ chunkId: `${id}:${i / CHUNK}`, id, rows: rows.slice(i, i + CHUNK) });
    }
  });
  changed();
  return meta;
}

export async function loadSessionRows(id: string, cb: (row: SampleRow) => void): Promise<number> {
  const db = await openDb();
  let count = 0;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DATA, 'readonly');
    const store = tx.objectStore(DATA);
    // String keys sort as :1, :10, :2. Read in numeric order, including legacy recordings.
    const keys = store.getAllKeys(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
    keys.onsuccess = () => {
      const index = (key: IDBValidKey) => Number(String(key).slice(id.length + 1));
      for (const key of keys.result.sort((a, b) => index(a) - index(b))) {
        const part = store.get(key);
        part.onsuccess = () => {
          for (const row of part.result.rows as SampleRow[]) {
            cb(row);
            count++;
          }
        };
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  return count;
}

async function changeFinishedSession(id: string, name?: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([META, DATA], 'readwrite');
    const store = tx.objectStore(META);
    const read = store.get(id) as IDBRequest<SessionMeta | undefined>;
    read.onsuccess = () => {
      const meta = read.result;
      if (!meta || !meta.endedAt) {
        reject(new Error(meta ? '请先结束录制' : '记录不存在'));
        return;
      }
      if (name === undefined) {
        store.delete(id);
        tx.objectStore(DATA).delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
      } else {
        store.put({ ...meta, name });
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  changed();
}

export async function renameSession(id: string, name: string): Promise<void> {
  if (!name.trim()) throw new Error('记录名称不能为空');
  await changeFinishedSession(id, name.trim());
}

export async function deleteSession(id: string): Promise<void> {
  await changeFinishedSession(id);
}
