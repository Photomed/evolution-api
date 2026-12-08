import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ci.yml runs on every PR to main. Path-filtered workflows keep their own checks.
export const requiredJobs = [
  'Validate',
  'Jurisprudência / frontend',
  'Jurisprudência / Ratio API',
  'Private RAG / extração',
  'Jurisprudência / Edge Function',
];

function readPages(endpoint, key) {
  const output = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(output).flatMap(page => page[key]);
}

export function inspectPrCi(repo, number, sha, read = readPages) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(number) || number < 1 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('Informe o repositório, o número do PR e o SHA completo.');
  }
  const api = `repos/${repo}/actions/runs`;
  const runs = read(`${api}?event=pull_request&head_sha=${sha}&per_page=100`, 'workflow_runs');
  // GitHub can record a startup failure before it assigns a workflow or creates a check.
  const run = runs.filter(item =>
    item.event === 'pull_request' && item.head_sha === sha &&
    item.pull_requests.some(pr => pr.number === number) &&
    (item.path === '.github/workflows/ci.yml' || (item.path === 'BuildFailed' && item.conclusion === 'startup_failure'))
  ).sort((a, b) => b.id - a.id)[0];
  if (!run) return {state: 'pending', message: `CI ausente para o PR #${number} no commit ${sha.slice(0, 12)}.`};
  const message = `CI do PR #${number}: ${run.html_url}`;
  if (run.conclusion === 'startup_failure') return {state: 'blocked', message: `${message} — startup_failure. Consulte as anotações do run.`};
  if (run.status !== 'completed') return {state: 'pending', message: `${message} — ${run.status}.`};

  const jobs = read(`${api}/${run.id}/jobs?filter=all&per_page=100`, 'jobs');
  // A retry may execute only failed jobs. Keep the last result of each job in this run.
  const latest = new Map(jobs.sort((a, b) => a.run_attempt - b.run_attempt || a.id - b.id).map(job => [job.name, job]));
  const incomplete = requiredJobs.filter(name => {
    const job = latest.get(name);
    return job?.status !== 'completed' || !['success', 'failure'].includes(job.conclusion);
  });
  if (incomplete.length) return {state: 'blocked', message: `${message} — jobs obrigatórios sem resultado: ${incomplete.join(', ')}.`};
  const failed = requiredJobs.filter(name => latest.get(name).conclusion === 'failure');
  if (run.conclusion === 'failure' && failed.length) {
    return {state: 'failed', message: `${message} — falharam: ${failed.join(', ')}.`};
  }
  if (run.conclusion !== 'success' || failed.length) return {state: 'blocked', message: `${message} — resultados inconsistentes ou execução incompleta (${run.conclusion}).`};
  return {state: 'success', message: `${message} — ${requiredJobs.length} jobs obrigatórios aprovados.`};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [repo, number, sha] = process.argv.slice(2);
    const result = inspectPrCi(repo, Number(number), sha);
    console.log(result.message);
    if (result.state !== 'success') process.exitCode = 1;
  } catch (error) {
    console.error(`Falha consultando o CI: ${error.message}`);
    process.exitCode = 1;
  }
}
