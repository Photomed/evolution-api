import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ENGINE, VERSION, verifyInstallation, mergeState, isDeployment, selectBranchAlias,
  parseOpenPullRequests, findBranchPullRequests} from './esteira-v21.mjs';

const sha = '1'.repeat(40);
const mergeSha = '2'.repeat(40);
const repo = 'mind1/project';

test('doctor rejeita versão divergente ou workflow concorrente', () => {
  const root = mkdtempSync(join(tmpdir(), 'esteira-test-'));
  try {
    const config = {engine: ENGINE, engineVersion: VERSION};
    verifyInstallation(root, config);
    assert.throws(() => verifyInstallation(root, {...config, engineVersion: '2.0.2'}), /incompatível/);
    const workflows = join(root, '.github', 'workflows');
    mkdirSync(workflows, {recursive: true});
    writeFileSync(join(workflows, 'observador.yml'), 'run: gh pr view 1\n');
    verifyInstallation(root, config);
    writeFileSync(join(workflows, 'legado.yml'), 'run: gh pr merge 1\n');
    assert.throws(() => verifyInstallation(root, config), /legado/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('só confirma merge do PR e destino aprovados', () => {
  const record = {head: sha, base: 'main', branch: 'esteira/x'};
  const pr = {state: 'MERGED', mergeCommit: {oid: mergeSha}, headRefOid: sha, baseRefName: 'main', headRefName: 'esteira/x'};
  assert.equal(mergeState(pr, record), 'merged');
  assert.equal(mergeState({...pr, state: 'OPEN'}, record), 'open');
  assert.equal(mergeState({...pr, baseRefName: 'release'}, record), 'changed');
  assert.equal(mergeState({...pr, mergeCommit: null}, record), 'unknown');
});

test('confirma ambiente, projeto e SHA da URL estável', () => {
  const d = {readyState: 'READY', projectId: 'prj_abc', project: 'x', gitSource: {sha, ref: 'esteira/x'},
    alias: ['project-git-esteira-x-team.vercel.app']};
  const expected = {sha, projectId: d.projectId, target: 'preview'};
  assert.equal(selectBranchAlias(d, 'esteira/x'), 'https://project-git-esteira-x-team.vercel.app');
  assert.throws(() => selectBranchAlias(d, 'esteira/y'), /outra branch/);
  assert.equal(isDeployment(d, expected), true);
  assert.equal(isDeployment(d, {...expected, target: 'production'}), false);
  assert.equal(isDeployment({...d, gitSource: {sha: mergeSha}}, expected), false);
  assert.equal(isDeployment({...d, projectId: 'prj_other'}, expected), false);
});

test('inventário paginado protege branches de origem e destino', () => {
  const pr = (number, head, base, name) => ({number, head: {ref: head, repo: {full_name: name}}, base: {ref: base}});
  const list = parseOpenPullRequests(JSON.stringify([
    [pr(1, 'esteira/x', 'main', repo)], [pr(2, 'fork', 'esteira/x', 'fork/project')],
  ]), repo);
  assert.deepEqual(findBranchPullRequests(list, 'esteira/x').map(item => item.number), [1, 2]);
  assert.throws(() => parseOpenPullRequests('null', repo), /inválido/);
  assert.throws(() => parseOpenPullRequests('[{}]', repo), /inválido/);
});
