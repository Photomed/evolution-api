import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function pendingPublicationBranches(directory) {
  const journalDir = join(directory, 'publicacoes');
  let files;
  try { files = readdirSync(journalDir); }
  catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
  const records = files.filter(file => /^[1-9]\d*\.json$/.test(file))
    .map(file => publicationJournal(directory, file.slice(0, -5)).read());
  return new Set(records.filter(record => !record.completedAt).map(record => record.branch));
}

export function publicationJournal(directory, number) {
  if (!/^[1-9]\d*$/.test(String(number))) throw new Error('Informe o número do PR.');
  const file = join(directory, 'publicacoes', `${number}.json`);
  return {
    read() {
      return JSON.parse(readFileSync(file, 'utf8'));
    },
    write(record, {create = false} = {}) {
      mkdirSync(join(directory, 'publicacoes'), {recursive: true});
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', {mode: 0o600});
        if (create) linkSync(temp, file);
        else renameSync(temp, file);
      } finally {
        rmSync(temp, {force: true});
      }
    },
  };
}

// Observe the destination again on each recovery. A process can stop after the
// operation commits and before its result is written to the local journal.
export async function reconcilePublication(record, journal, stages) {
  const pending = [];
  for (const {name, observe, apply} of stages) {
    let evidence = await observe();
    if (!evidence && apply && !pending.length) {
      await apply();
      evidence = await observe();
    }
    record.evidence[name] = evidence || null;
    journal.write(record);
    if (!evidence) pending.push(name);
  }
  return pending;
}
