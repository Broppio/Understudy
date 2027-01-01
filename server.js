// Runs Understudy with Node.js: node server.js
import path from 'node:path';
import { serve, folderFiles } from './app.js';

const here = import.meta.dirname;
try {
  const { url, already } = await serve({
    dataDir: process.env.UNDERSTUDY_DATA || path.join(here, 'data'), files: folderFiles(path.join(here, 'public')),
  }, Number(process.env.PORT) || 4747);
  console.log(already ? `Understudy is already running at ${url}` : `Understudy is running at ${url}\nKeep this window open. Press Ctrl+C to stop.`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
