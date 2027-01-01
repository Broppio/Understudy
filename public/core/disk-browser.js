// Saves everything in this browser's own database (used on a phone).
export async function openDisk(name = 'understudy') {
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(new Error('This browser would not open its storage. Private browsing can cause that.'));
  });
  const run = (mode, work) => new Promise((ok, no) => {
    const tx = db.transaction('files', mode);
    const req = work(tx.objectStore('files'));
    tx.oncomplete = () => ok(req.result);
    tx.onerror = tx.onabort = () => no(new Error('This phone could not save. Its storage may be full.'));
  });
  const keys = await run('readonly', (s) => s.getAllKeys());
  const values = await run('readonly', (s) => s.getAll());
  const all = new Map(keys.map((k, i) => [k, values[i]]));
  let pending = [];
  return {
    saved: { library: all.get('library'), settings: all.get('settings'), chats: [...all].filter(([k]) => k.startsWith('chats/')).map(([, v]) => v) },
    write(key, value) { pending.push(run('readwrite', (s) => s.put(structuredClone(value), key))); },
    remove(key) { pending.push(run('readwrite', (s) => s.delete(key))); },
    // Resolves once everything is really saved.
    async flush() { const p = pending; pending = []; await Promise.all(p); },
  };
}
