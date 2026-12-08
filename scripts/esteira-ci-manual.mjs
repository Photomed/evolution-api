import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const manualJobs = [
  'ci', 'jurisprudencia-frontend', 'jurisprudencia-ratio-api', 'private-rag-api', 'jurisprudencia-edge',
];

const receiptName = 'resultado.json';
const digest = buffer => createHash('sha256').update(buffer).digest('hex');

export function recordManualCi(directory, identity, execute, confirm) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const receipt = join(directory, receiptName);
  rmSync(receipt, {force: true});

  const jobs = manualJobs.map(id => {
    const file = join(directory, `${id}.log`);
    const exitCode = execute(id, file);
    if (exitCode !== 0) throw new Error(`Job manual ${id} falhou. Consulte ${file}.`);
    const output = readFileSync(file);
    if (output.length === 0) throw new Error(`Job manual ${id} terminou sem registro de execução.`);
    return {id, exitCode, sha256: digest(output)};
  });
  confirm();
  const record = {version: 1, ...identity, at: new Date().toISOString(), jobs};
  const temp = `${receipt}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', {mode: 0o600});
    renameSync(temp, receipt);
  } finally { rmSync(temp, {force: true}); }
  return receipt;
}

export function verifyManualCi(directory, identity) {
  try {
    const record = JSON.parse(readFileSync(join(directory, receiptName), 'utf8'));
    if (record.version !== 1 || !Number.isFinite(Date.parse(record.at)) ||
      Object.entries(identity).some(([key, value]) => record[key] !== value)) {
      throw new Error('O registro não corresponde ao repositório, PR, SHA, árvore ou base atuais.');
    }
    if (!Array.isArray(record.jobs) || record.jobs.length !== manualJobs.length) {
      throw new Error('O registro não contém os cinco jobs obrigatórios.');
    }
    for (const [index, id] of manualJobs.entries()) {
      const job = record.jobs[index];
      const output = readFileSync(join(directory, `${id}.log`));
      if (job?.id !== id || job.exitCode !== 0 || !output.length || job.sha256 !== digest(output)) {
        throw new Error(`Resultado inválido ou log divergente para ${id}.`);
      }
    }
    return {at: record.at, jobs: manualJobs};
  } catch (error) {
    throw new Error(`Evidência de CI manual inválida. Rode validar-ci-manual. ${error.code === 'ENOENT' ? 'Registro ou log ausente.' : error.message}`);
  }
}
