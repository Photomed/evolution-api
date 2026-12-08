import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ENGINE = 'mind1-esteira';
export const VERSION = '2.1.0';

export function verifyInstallation(root, config) {
  if (config.engine !== ENGINE || config.engineVersion !== VERSION) {
    throw new Error(`Instalação incompatível. Esperado ${ENGINE} ${VERSION} em esteira.config.json.`);
  }
  for (const entry of ['prepare-worktree.sh', 'ship.sh', 'publish.sh']) {
    const script = join(root, 'scripts', entry);
    if (existsSync(script) && !readFileSync(script, 'utf8').includes('Esteira Mind1: entrada legada desativada')) {
      throw new Error(`Entrada legada ativa em scripts/${entry}.`);
    }
  }
  const workflows = join(root, '.github', 'workflows');
  if (!existsSync(workflows)) return;
  for (const file of readdirSync(workflows).filter(name => /\.ya?ml$/.test(name))) {
    const contents = readFileSync(join(workflows, file), 'utf8');
    if (/\bgh\s+pr\s+merge\b|pulls\.merge\b/.test(contents)) {
      throw new Error(`Publicador legado ativo em .github/workflows/${file}.`);
    }
  }
}

export function selectBranchAlias(deployment, branch) {
  if ((deployment.gitSource?.ref ?? deployment.meta?.githubCommitRef) !== branch) {
    throw new Error('O deployment consultado pertence a outra branch.');
  }
  const aliases = (deployment.alias ?? []).filter(alias => typeof alias === 'string' &&
    /^[a-z0-9-]+-git-[a-z0-9-]+\.vercel\.app$/.test(alias));
  if (aliases.length !== 1) throw new Error('Não encontrei uma URL de branch inequívoca no Vercel.');
  return `https://${aliases[0]}`;
}

export function isDeployment(deployment, {sha, projectId, target}) {
  if (!projectId || !/^[a-f0-9]{40}$/.test(sha ?? '')) return false;
  const actualTarget = deployment.target ?? 'preview';
  return (deployment.readyState ?? deployment.state) === 'READY' &&
    deployment.projectId === projectId &&
    (deployment.gitSource?.sha ?? deployment.meta?.githubCommitSha) === sha &&
    actualTarget === target;
}

export function parseOpenPullRequests(output, repo) {
  const pages = JSON.parse(output);
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
    throw new Error('Inventário de PRs inválido.');
  }
  return pages.flat().map(pr => {
    if (!Number.isInteger(pr.number) || !pr.head?.ref || !pr.base?.ref) {
      throw new Error('Inventário de PRs incompleto.');
    }
    return {number: pr.number, head: pr.head.repo?.full_name === repo ? pr.head.ref : null, base: pr.base.ref};
  });
}

export function findBranchPullRequests(prs, branch) {
  return prs.filter(pr => pr.head === branch || pr.base === branch);
}

export function mergeState(pr, record) {
  if (pr.headRefOid !== record.head || pr.baseRefName !== record.base || pr.headRefName !== record.branch) return 'changed';
  if (pr.state === 'MERGED' && /^[a-f0-9]{40}$/.test(pr.mergeCommit?.oid ?? '')) return 'merged';
  if (pr.state === 'OPEN') return 'open';
  return 'unknown';
}
