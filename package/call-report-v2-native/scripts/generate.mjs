// Nitro0.16 expects Dirent.path (renamed parentPath on Node26); normalize in this process only.
import { promises } from 'node:fs';
const readdir = promises.readdir;
promises.readdir = async function (...args) {
  const entries = await readdir.apply(this, args);
  for (const entry of entries)
    if (typeof entry === 'object' && entry.path === undefined) entry.path = entry.parentPath;
  return entries;
};
await import('nitro-codegen');
