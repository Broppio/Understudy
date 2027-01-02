// The whole library, held in memory. A "disk" does the saving: files on a computer
// (disk-node.js), or the browser's own database on a phone (disk-browser.js).
// A disk has: saved {library, settings, chats}, write(name, value), remove(name).
import { starterContent } from './starter.js';

const COLLECTIONS = ['characters', 'worlds', 'scenarios', 'connections', 'chats'];

export const defaultSettings = () => ({
  connectionId: null,
  adult: { enabled: false, connectionId: null },
  images: null, // {kind, baseUrl, model, apiKey}
  speech: null, // {baseUrl, model, apiKey}
  usage: {}, // month -> totals
  backups: [], // newest first
  exportedAt: null,
  theme: 'dark',
});

export class Store {
  constructor(disk) {
    this.disk = disk;
    for (const c of COLLECTIONS) this[c] = new Map();
    this.settings = defaultSettings();
    const { library, settings, chats = [] } = disk.saved;
    const source = library ?? starterContent();
    for (const c of ['characters', 'worlds', 'scenarios']) for (const x of source[c] ?? []) this[c].set(x.id, x);
    let changed = !library;
    // Bring starter content up to date, unless it was edited or deleted.
    if (library) {
      const fresh = starterContent();
      for (const c of ['characters', 'worlds', 'scenarios']) for (const x of fresh[c]) {
        const old = this[c].get(x.id);
        if (!old || old.updatedAt !== old.createdAt) continue;
        const next = { ...x, createdAt: old.createdAt, updatedAt: old.updatedAt };
        if (JSON.stringify(next) !== JSON.stringify(old)) { this[c].set(x.id, next); changed = true; }
      }
    }
    if (changed) this.#writeLibrary();
    if (settings) {
      this.settings = { ...this.settings, ...settings.settings, adult: { ...this.settings.adult, ...settings.settings?.adult } };
      for (const x of settings.connections ?? []) this.connections.set(x.id, x);
    }
    for (const c of chats) if (c?.id) this.chats.set(c.id, c);
  }

  #writeLibrary() {
    this.disk.write('library', Object.fromEntries(
      ['characters', 'worlds', 'scenarios'].map((c) => [c, [...this[c].values()]])));
  }

  saveSettings() {
    this.disk.write('settings', { settings: this.settings, connections: [...this.connections.values()] });
  }

  #persist(coll, item) {
    if (coll === 'chats') this.disk.write(`chats/${item.id}`, item);
    else if (coll === 'connections') this.saveSettings();
    else this.#writeLibrary();
  }

  put(coll, item) {
    const now = Date.now();
    const saved = { ...item, id: item.id ?? crypto.randomUUID(), createdAt: item.createdAt ?? now, updatedAt: now };
    this[coll].set(saved.id, saved);
    this.#persist(coll, saved);
    return saved;
  }

  // Save a chat that was changed in place.
  saveChat(chat) {
    if (!this.chats.has(chat.id)) return;
    chat.updatedAt = Date.now();
    this.#persist('chats', chat);
  }

  remove(coll, id) {
    if (!this[coll].delete(id)) return false;
    if (coll === 'chats') this.disk.remove(`chats/${id}`);
    else this.#persist(coll);
    return true;
  }
}
