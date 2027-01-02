// Automatic copies of the library, kept beside it. Restoring only ever adds things back.
const KINDS = ['characters', 'worlds', 'scenarios', 'chats'];
const DAY = 864e5;

export function createBackups({ db, disk, snapshot }) {
  const list = () => db.settings.backups ?? [];
  const day = (t) => new Date(t).toDateString();

  function prune(all) {
    const [newest, days] = disk.roomy ? [5, 14] : [2, 3];
    const seen = new Set();
    return all.filter((b, i) => {
      const first = !seen.has(day(b.at));
      seen.add(day(b.at));
      return i < newest || (first && seen.size <= days);
    });
  }

  async function make() {
    const data = snapshot();
    const id = `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${crypto.randomUUID().slice(0, 4)}`;
    disk.write(`backups/${id}`, data);
    await disk.flush?.();
    const all = [{ id, at: Date.now(), ...Object.fromEntries(KINDS.map((k) => [k, data[k].length])) }, ...list()];
    const keep = prune(all);
    for (const b of all) if (!keep.includes(b)) disk.remove(`backups/${b.id}`);
    db.settings.backups = keep;
    db.saveSettings();
  }

  let making = null;
  return {
    list,
    // Before anything is changed: once a day, and before a deletion if the last copy is over an hour old.
    async before(deleting) {
      const age = Date.now() - (list()[0]?.at ?? 0);
      if (making) return making;
      if (age < (deleting ? DAY / 24 : DAY) && age >= 0) return;
      making = make().catch((e) => console.error(`The automatic backup did not work. ${e.message}`)).finally(() => { making = null; });
      return making;
    },
    make,
    read: (id) => (list().some((b) => b.id === id) ? disk.read(`backups/${id}`) : null),
  };
}

const bare = ({ updatedAt, createdAt, usage, ...x }) => JSON.stringify(x);
// What a backup has that the library does not.
export function compare(db, snapshot, data) {
  const here = snapshot();
  return KINDS.flatMap((k) => (data[k] ?? []).map((x) => {
    const now = db[k].has(x.id) && here[k].find((y) => y.id === x.id);
    return { coll: k, id: x.id, name: x.name ?? x.title ?? '', state: !now ? 'missing' : bare(now) === bare(x) ? 'same' : 'changed', at: x.updatedAt };
  })).filter((x) => x.state !== 'same');
}

export function restore(db, data, wanted) {
  let n = 0;
  for (const { coll, id } of wanted) {
    const x = KINDS.includes(coll) && data[coll]?.find((y) => y.id === id);
    if (!x) continue;
    if (!db[coll].has(id)) db.put(coll, x);
    else { // keep what is here and add the older one beside it
      const label = coll === 'chats' ? 'title' : 'name';
      const { id: _, createdAt, updatedAt, ...copy } = x;
      db.put(coll, { ...copy, [label]: `${x[label]} (from backup)` });
    }
    n++;
  }
  return n;
}
