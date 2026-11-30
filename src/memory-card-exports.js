import fs from 'node:fs';
import path from 'node:path';

export function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export const memoryExportStateFile = markdown => `${markdown}.export-state`;

const completed = withdrawalRevision => withdrawalRevision === 'absent' ? 'complete\n' : `complete:${withdrawalRevision}\n`;

export function setMemoryExportState(markdown, complete, withdrawalRevision = 'absent') {
  writeTextAtomic(memoryExportStateFile(markdown), complete ? completed(withdrawalRevision) : 'pending\n');
}

export function memoryExportsComplete(markdown, otherFiles = [], withdrawalRevision = 'absent') {
  try {
    return fs.readFileSync(memoryExportStateFile(markdown), 'utf8') === completed(withdrawalRevision) &&
      [markdown, ...otherFiles].every(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}
