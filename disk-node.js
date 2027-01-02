// Saves everything as plain JSON files in one folder.
import fs from 'node:fs';
import path from 'node:path';

export function openDisk(dir) {
  for (const d of ['chats', 'pictures', 'backups']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
  const at = (name) => path.join(dir, `${name}.json`);
  const read = (name) => {
    const file = at(name);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Never overwrite a damaged file: set it aside so it can be repaired by hand.
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`Could not read ${file}. It was moved to ${aside}.`);
      return null;
    }
  };
  return {
    saved: {
      library: read('library'), settings: read('settings'),
      chats: fs.readdirSync(path.join(dir, 'chats')).filter((f) => f.endsWith('.json')).map((f) => read(`chats/${f.slice(0, -5)}`)).filter(Boolean),
    },
    // Write to a temporary file, then rename, so a crash can't leave half a file.
    write(name, value) {
      fs.writeFileSync(`${at(name)}.tmp`, JSON.stringify(value, null, 1), { mode: 0o600 });
      fs.renameSync(`${at(name)}.tmp`, at(name));
    },
    roomy: true, folder: dir,
    read, // pictures and backups are read only when shown
    remove(name) { fs.rmSync(at(name), { force: true }); },
  };
}
