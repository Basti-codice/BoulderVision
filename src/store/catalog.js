// The imported board pack in its own IndexedDB database, so profiles.js and its DB stay untouched. One record, replaced on import.
const DB = 'bv-catalog', STORE = 'pack', KEY = 'pack';

function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const tx = async (mode, fn) => {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode), req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); res(req?.result); };
    t.onerror = () => { db.close(); rej(t.error); };
    t.onabort = () => { db.close(); rej(t.error || new Error('Storage refused the board data (full?).')); };
  });
};

/** Replace the stored pack (an already validated pack object). */
export const savePack = (pack) => tx('readwrite', (s) => s.put({ id: KEY, pack, importedAt: Date.now() }));
/** {pack, importedAt} or null. */
export const loadPack = async () => (await tx('readonly', (s) => s.get(KEY))) || null;
export const clearPack = () => tx('readwrite', (s) => s.delete(KEY));
