#!/usr/bin/env node
// Esteira Mind1: fluxo único pedido → preview → "Publicar" para Claude Code e Codex.
// Núcleo versionado da Esteira Mind1, compartilhado com os repositórios piloto.
// Comandos: status | iniciar <nome> | verificar | preview -m "msg" | atualizar |
//           publicar | release [ios|android|todas] | limpar [--aplicar]
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, rmSync, appendFileSync, statSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {ENGINE, VERSION, verifyInstallation, selectBranchAlias, isDeployment, parseOpenPullRequests, findBranchPullRequests, mergeState} from './esteira-v21.mjs';
import {basename, delimiter, join, resolve, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectPrCi} from './esteira-ci.mjs';
import {recordManualCi, verifyManualCi} from './esteira-ci-manual.mjs';
import {pendingPublicationBranches, publicationJournal, reconcilePublication} from './esteira-publicacao.mjs';

export const ESTEIRA_VERSION = VERSION;

// ---------- configuração ----------
export const DEFAULTS = {
  remote: 'origin',
  baseBranch: 'main',
  worktreeRoot: '../_worktrees',
  worktreePrefix: '',
  branchPrefix: 'esteira/',
  backupRoot: '../_backups',
  artifactsDir: '.esteira',
  install: ['npm', 'ci', '--no-audit', '--no-fund'],
  verify: [],
  noReleasePaths: [],
  riskPaths: [],
  backendPaths: [],
  forbiddenPatterns: [
    '\\.(p8|p12|jks|keystore|pem|key|mobileprovision)$',
    '(^|/)google-services\\.json$',
    '(^|/)\\.env($|\\.(?!example$))',
  ],
  // Gates da esteira antiga (aposentada) que nunca concluem sem /ship: não bloqueiam o publicar.
  ignoreChecks: ['Production authorization'],
  versionFile: null,
  deploy: null, // {type: 'vercel-github', productionUrl?, timeoutMin?}
  release: null, // {type: 'eas-local', ios: {...}, android: {...}}
};

// ---------- utilidades puras ----------
export function slugify(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

const matchesPrefix = (file, prefixes) => prefixes.some(p => (p.endsWith('/') ? file.startsWith(p) : file === p));

export function classify(files, config) {
  const forbidden = files.filter(f => config.forbiddenPatterns.some(re => new RegExp(re).test(f)));
  const risk = files.filter(f => matchesPrefix(f, config.riskPaths));
  const backend = files.filter(f => matchesPrefix(f, config.backendPaths));
  const app = files.filter(f => !matchesPrefix(f, config.noReleasePaths) && !matchesPrefix(f, config.backendPaths));
  const requiresVerification = app.length > 0 || backend.length > 0 || risk.length > 0 ||
    files.some(f => f === 'esteira.config.json' || /^scripts\/esteira(?:[.-]|$)/.test(f));
  return {forbidden, risk, backend, app, requiresVerification, needsRelease: app.length > 0};
}

export function readVersion(source) {
  const version = source.match(/\bversion:\s*'(\d+)\.(\d+)\.(\d+)'/);
  const build = source.match(/\bbuildNumber:\s*'(\d+)'/);
  const code = source.match(/\bversionCode:\s*(\d+)/);
  if (!version || !build || !code) throw new Error('arquivo de versão: version/buildNumber/versionCode não encontrados');
  return {version: `${version[1]}.${version[2]}.${version[3]}`, buildNumber: Number(build[1]), versionCode: Number(code[1])};
}

export function compareVersions(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

// Garante versão acima da base: patch+1, buildNumber+1, versionCode+1 (a partir da base).
export function bumpVersion(source, base) {
  const current = readVersion(source);
  if (compareVersions(current.version, base.version) > 0 && current.buildNumber > base.buildNumber && current.versionCode > base.versionCode) {
    return {source, changed: false, version: current};
  }
  const [maj, min, pat] = base.version.split('.').map(Number);
  const next = {version: `${maj}.${min}.${pat + 1}`, buildNumber: base.buildNumber + 1, versionCode: base.versionCode + 1};
  const out = source
    .replace(/(\bversion:\s*')\d+\.\d+\.\d+(')/, `$1${next.version}$2`)
    .replace(/(\bbuildNumber:\s*')\d+(')/, `$1${next.buildNumber}$2`)
    .replace(/(\bversionCode:\s*)\d+/, `$1${next.versionCode}`);
  return {source: out, changed: true, version: next};
}

export function parseArgs(argv) {
  const args = {_: []};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) args[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-') && ['plataformas', 'ref', 'mensagem', 'titulo', 'supabase-artefatos', 'aplicar-supabase', 'supabase-bundles'].includes(k)) args[k] = argv[++i];
      else args[k] = true;
    } else if (a === '-m') args.mensagem = argv[++i];
    else args._.push(a);
  }
  return args;
}

export function parseWorktrees(porcelain) {
  const list = [];
  let cur = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) { cur = {path: line.slice(9)}; list.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}

// ---------- execução ----------
export class EsteiraError extends Error {}
const fail = msg => { throw new EsteiraError(msg); };
const log = msg => console.log(msg);
const step = msg => console.log(`\n▸ ${msg}`);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function run(cmd, args, {cwd = process.cwd(), allowFail = false, inherit = false, env, input} = {}) {
  const r = spawnSync(cmd, args, {cwd, encoding: 'utf8', env: env ? {...process.env, ...env} : process.env,
    stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'], input, maxBuffer: 256 * 1024 * 1024});
  if (r.error) { if (allowFail) return {ok: false, out: '', err: String(r.error)}; fail(`${cmd}: ${r.error.message}`); }
  const res = {ok: r.status === 0, status: r.status, out: (r.stdout || '').trimEnd(), err: (r.stderr || '').trim()};
  if (!res.ok && !allowFail) fail(`Falhou: ${cmd} ${args.join(' ')}\n${res.err || res.out}`);
  return res;
}
// Remotes SSH sem chave carregada: usa HTTPS com a credencial do gh só neste processo (não altera o repo).
const GIT_ENV = {GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_0: 'git@github.com:'};
export const git = (args, opts = {}) => run('git', args, {...opts, env: {...GIT_ENV, ...(opts.env || {})}});
const gh = (args, opts) => run('gh', args, opts);

export function loadConfig(dir) {
  const cfgPath = join(dir, 'esteira.config.json');
  const fileCfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};
  return {...DEFAULTS, ...fileCfg};
}

export function context(cwd = process.cwd(), overrides = {}) {
  const top = git(['rev-parse', '--show-toplevel'], {cwd}).out;
  const worktrees = parseWorktrees(git(['worktree', 'list', '--porcelain'], {cwd: top}).out);
  const mainCheckout = worktrees[0].path;
  const config = {...loadConfig(top), ...overrides};
  if (!config.worktreePrefix) config.worktreePrefix = `${slugify(basename(mainCheckout))}-`;
  const abs = p => (isAbsolute(p) ? p : resolve(mainCheckout, p));
  const branch = git(['branch', '--show-current'], {cwd: top}).out || null;
  return {top, mainCheckout, worktrees, config, branch, isMain: resolve(top) === resolve(mainCheckout),
    worktreeRoot: abs(config.worktreeRoot), backupRoot: abs(config.backupRoot), base: `${config.remote}/${config.baseBranch}`};
}

const gitPath = (ctx, name) => resolve(ctx.top, git(['rev-parse', '--git-path', name], {cwd: ctx.top}).out);
export const dirtyList = cwd => git(['status', '--porcelain', '--untracked-files=all'], {cwd}).out;
const fetchBase = ctx => git(['fetch', '--quiet', '--prune', ctx.config.remote], {cwd: ctx.top});

// Árvore do estado atual (inclui não rastreados), sem tocar no índice real.
export function workingTree(cwd) {
  const directory = mkdtempSync(join(tmpdir(), 'esteira-index-'));
  const env = {GIT_INDEX_FILE: join(directory, 'index')};
  try {
    git(['read-tree', 'HEAD'], {cwd, env});
    git(['add', '-A'], {cwd, env});
    return git(['write-tree'], {cwd, env}).out;
  } finally { rmSync(directory, {recursive: true, force: true}); }
}

function changedFiles(ctx) {
  const opts = {cwd: ctx.top};
  const committed = git(['diff', '--name-only', '--no-renames', '-z', `${ctx.base}...HEAD`], opts).out;
  const working = git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'], opts).out;
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], opts).out;
  return [...new Set([committed, working, untracked].flatMap(list => list.split('\0')).filter(Boolean))].sort();
}

function assertTaskBranch(ctx) {
  if (ctx.isMain) fail('Use uma worktree dedicada da tarefa.');
  if (!ctx.branch) fail('HEAD destacado. Rode: node scripts/esteira.mjs iniciar <nome>');
  if (ctx.branch === ctx.config.baseBranch) fail(`Você está em ${ctx.branch}. Rode: node scripts/esteira.mjs iniciar <nome>`);
}

function assertNoForbidden(cls) {
  if (cls.forbidden.length) fail(`Arquivos sensíveis no diff (nunca versionar):\n  ${cls.forbidden.join('\n  ')}`);
}

function repoSlug(ctx) {
  return gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], {cwd: ctx.top}).out;
}

// ---------- comandos ----------
function cmdStatus() {
  const ctx = context();
  if (ctx.config.bootstrap) {
    log(`Esteira Mind1 ${VERSION} — bootstrap local em ${ctx.top}`);
    log('Preview e publicação aguardam vínculo com GitHub e Vercel.');
    return;
  }
  fetchBase(ctx);
  const files = changedFiles(ctx);
  const cls = classify(files, ctx.config);
  const att = readAttestation(ctx);
  const tree = workingTree(ctx.top);
  const pr = currentPr(ctx);
  log(`esteira ${ESTEIRA_VERSION}`);
  log(`worktree: ${ctx.top}${ctx.isMain ? ' (checkout principal)' : ''}`);
  log(`branch:   ${ctx.branch || '(destacado)'}  base: ${ctx.base}`);
  log(`mudanças: ${files.length} arquivo(s)${cls.needsRelease ? ' — muda o app' : ''}${cls.backend.length ? ' — toca backend' : ''}${cls.risk.length ? ' — RISCO' : ''}`);
  log(`verificação: ${att && att.tree === tree ? (att.skipped ? 'pulada (só ferramentas/docs)' : 'OK para o estado atual') : 'pendente'}`);
  log(`PR: ${pr ? `${pr.url} (${pr.state})` : 'nenhum'}`);
  showPrCi(ctx, pr);
}

export function cmdIniciar(args, cwd = process.cwd()) {
  const name = slugify(args._[1]);
  if (!name) fail('Uso: node scripts/esteira.mjs iniciar <nome-da-tarefa>');
  const ctx = context(cwd);
  fetchBase(ctx);
  const branch = `${ctx.config.branchPrefix}${name}`;
  // Worktree já isolada (criada pelo app do Claude/Codex): reaproveita.
  if (!ctx.isMain) {
    if (dirtyList(ctx.top)) fail(`Worktree ${ctx.top} tem mudanças. Termine a tarefa atual ou rode iniciar a partir do checkout principal.`);
    const own = git(['rev-list', '--count', `${ctx.base}..HEAD`], {cwd: ctx.top}).out;
    if (ctx.branch && ctx.branch !== ctx.config.baseBranch && own !== '0') fail(`Branch ${ctx.branch} já tem commits próprios: use outra worktree.`);
    git(['switch', '-q', '-c', branch, ctx.base], {cwd: ctx.top});
    markPrepared(ctx.top, branch, ctx.config.baseBranch);
    if (!args['sem-instalar']) ensureInstall(ctx.top, ctx);
    log(`\nESTEIRA_PRONTA worktree=${ctx.top} branch=${branch}`);
    return {path: ctx.top, branch};
  }
  const path = join(ctx.worktreeRoot, `${ctx.config.worktreePrefix}${name}`);
  if (existsSync(path)) fail(`Já existe ${path}. Escolha outro nome ou rode limpar.`);
  if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {cwd: ctx.top, allowFail: true}).ok) fail(`Branch ${branch} já existe.`);
  mkdirSync(ctx.worktreeRoot, {recursive: true});
  git(['worktree', 'add', '-q', '-b', branch, path, ctx.base], {cwd: ctx.top});
  git(['branch', '--unset-upstream', branch], {cwd: path, allowFail: true});
  markPrepared(path, branch, ctx.config.baseBranch);
  if (!args['sem-instalar']) ensureInstall(path, ctx);
  log(`\nESTEIRA_PRONTA worktree=${path} branch=${branch}`);
  log('Trabalhe SOMENTE nessa pasta (cd para ela antes de editar).');
  return {path, branch};
}

function markPrepared(cwd, branch, base) {
  const guard = join(cwd, 'scripts', 'worktree-lifecycle.mjs');
  if (existsSync(guard)) run(process.execPath, [guard, 'mark-prepared', '--root', cwd, '--branch', branch, '--base', base], {cwd});
}

function ensureInstall(cwd, ctx) {
  if (!ctx.config.install?.length || existsSync(join(cwd, 'node_modules')) || !existsSync(join(cwd, 'package.json'))) return;
  step('Instalando dependências');
  run(ctx.config.install[0], ctx.config.install.slice(1), {cwd, inherit: true});
}

function readAttestation(ctx) {
  const p = gitPath(ctx, 'esteira-verificacao.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

function writeAttestation(ctx, attestation) {
  writeFileSync(gitPath(ctx, 'esteira-verificacao.json'), JSON.stringify(attestation, null, 2));
}

function cmdVerificar(args, ctx = context()) {
  const tree = workingTree(ctx.top);
  const att = readAttestation(ctx);
  if (att && att.tree === tree && !att.skipped && !args.forcar) { log('Verificação já aprovada para este estado (use --forcar para repetir).'); return att; }
  if (!ctx.config.verify.length) fail('esteira.config.json não define "verify". Configure os comandos de validação do repo.');
  ensureInstall(ctx.top, ctx);
  const results = [];
  for (const [cmd, ...rest] of ctx.config.verify) {
    step(`${cmd} ${rest.join(' ')}`);
    const t0 = Date.now();
    const r = run(cmd, rest, {cwd: ctx.top, allowFail: true, inherit: true});
    results.push({cmd: [cmd, ...rest].join(' '), ok: r.ok, ms: Date.now() - t0});
    if (!r.ok) fail(`Verificação falhou em: ${[cmd, ...rest].join(' ')}. Corrija e rode de novo.`);
  }
  const attestation = {tree, branch: ctx.branch, at: new Date().toISOString(), results};
  writeAttestation(ctx, attestation);
  log('\nESTEIRA_VERIFICADO');
  return attestation;
}

function showPrCi(ctx, pr) {
  if (pr?.state !== 'OPEN') return;
  try { log(inspectPrCi(repoSlug(ctx), pr.number, pr.headRefOid).message); }
  catch (error) { log(`CI ainda não confirmado: ${error.message}`); }
}

function currentPr(ctx) {
  if (!ctx.branch) return null;
  const r = gh(['pr', 'view', ctx.branch, '--json', 'number,url,state,title,headRefOid,baseRefName,mergeable,isDraft'], {cwd: ctx.top, allowFail: true});
  return r.ok ? JSON.parse(r.out) : null;
}

export function cmdPreview(args, cwd = process.cwd()) {
  let ctx = context(cwd);
  assertTaskBranch(ctx);
  if (args['somente-local'] && (args['pular-verificacao'] || ctx.isMain ||
      !isAbsolute(git(['remote', 'get-url', ctx.config.remote], {cwd: ctx.top}).out))) {
    fail('--somente-local exige uma worktree dedicada, verificação completa e origem em disco.');
  }
  fetchBase(ctx);
  verifyInstallation(ctx.top, ctx.config);
  if (!changedFiles(ctx).length) fail('Nada mudou em relação à base.');
  let cls = classify(changedFiles(ctx), ctx.config);
  assertNoForbidden(cls);

  let version = null;
  const vf = ctx.config.versionFile && join(ctx.top, ctx.config.versionFile);
  if (vf && cls.needsRelease && existsSync(vf)) {
    const base = readVersion(git(['show', `${ctx.base}:${ctx.config.versionFile}`], {cwd: ctx.top}).out);
    const bumped = bumpVersion(readFileSync(vf, 'utf8'), base);
    if (bumped.changed) { writeFileSync(vf, bumped.source); step(`Versão ajustada para ${bumped.version.version} (iOS ${bumped.version.buildNumber}, Android ${bumped.version.versionCode})`); }
    version = bumped.version;
  }

  let att;
  if (args['pular-verificacao']) {
    if (cls.requiresVerification) fail('Esta mudança exige verificação local. Rode preview sem --pular-verificacao.');
    att = {tree: workingTree(ctx.top), branch: ctx.branch, at: new Date().toISOString(), skipped: true, reason: args.instalacao ? 'instalacao' : 'sem-app', results: []};
    writeAttestation(ctx, att);
  } else att = cmdVerificar(args, ctx);

  if (dirtyList(ctx.top)) {
    const msg = args.mensagem;
    if (!msg) fail('Informe a mensagem do commit: node scripts/esteira.mjs preview -m "o que mudou"');
    git(['add', '-A'], {cwd: ctx.top});
    git(['commit', '-q', '--no-verify', '-F', '-'], {cwd: ctx.top, input: msg.endsWith('\n') ? msg : `${msg}\n`});
  }
  if (git(['rev-parse', 'HEAD^{tree}'], {cwd: ctx.top}).out !== att.tree) fail('Árvore do commit difere da verificada. Rode preview de novo.');

  if (args['somente-local']) {
    log('ESTEIRA_PREVIEW_LOCAL commit=' + git(['rev-parse', 'HEAD'], {cwd: ctx.top}).out);
    return {pr: null, previewUrl: null};
  }
  step('Enviando branch');
  git(['push', '-q', '--no-verify', '-u', ctx.config.remote, ctx.branch], {cwd: ctx.top});

  ctx = context(cwd);
  cls = classify(changedFiles(ctx), ctx.config);
  let pr = currentPr(ctx);
  if (!pr || pr.state !== 'OPEN') {
    const title = args.titulo || git(['log', '-1', '--format=%s'], {cwd: ctx.top}).out;
    gh(['pr', 'create', '--base', ctx.config.baseBranch, '--head', ctx.branch, '--title', title, '--body', prBody(ctx, cls, att, version, null)], {cwd: ctx.top});
    pr = currentPr(ctx);
  }
  const previewUrl = args['sem-preview'] ? null : previewDeployment(ctx, git(['rev-parse', 'HEAD'], {cwd: ctx.top}).out);
  gh(['pr', 'edit', String(pr.number), '--body', prBody(ctx, cls, att, version, previewUrl)], {cwd: ctx.top});

  log('\nESTEIRA_PREVIEW_OK');
  log(`PR: ${pr.url}`);
  showPrCi(ctx, pr);
  log(previewUrl ? `Preview: ${previewUrl}` : 'Preview: sem preview hospedado — teste localmente nesta worktree.');
  if (version) log(`Versão do app: ${version.version} (iOS ${version.buildNumber}, Android ${version.versionCode})`);
  if (att.skipped) log('Verificação pulada (mudança só de ferramentas/docs).');
  if (cls.risk.length) log(`Escopo de risco apresentado para a aprovação: ${cls.risk.join(', ')}.`);
  if (cls.backend.length) log(`Escopo de backend: ${cls.backend.join(', ')}. Confirme o destino e a capacidade de publicação antes de pedir aprovação.`);
  if (previewUrl) log(`Para publicar o preview ${git(['rev-parse', 'HEAD'], {cwd: ctx.top}).out}, o usuário escreve "Publicar".`);
  return {pr, previewUrl};
}

// Vercel com integração GitHub cria "deployments" no GitHub para cada commit.
function githubDeployment(ctx, sha, envRe, timeoutMin) {
  const slug = repoSlug(ctx);
  const deadline = Date.now() + timeoutMin * 60_000;
  while (Date.now() < deadline) {
    const r = gh(['api', `repos/${slug}/deployments?sha=${sha}&per_page=20`], {cwd: ctx.top, allowFail: true});
    const deps = r.ok ? JSON.parse(r.out || '[]').filter(d => envRe.test(d.environment)) : [];
    for (const d of deps) {
      const s = gh(['api', `repos/${slug}/deployments/${d.id}/statuses?per_page=1`], {cwd: ctx.top, allowFail: true});
      const st = s.ok ? JSON.parse(s.out || '[]')[0] : null;
      if (st?.state === 'success') return {url: st.environment_url || st.target_url, environment: d.environment};
      if (st && ['failure', 'error'].includes(st.state)) fail(`Deploy ${d.environment} falhou: ${st.target_url || st.description || st.state}`);
    }
    sleep(15_000);
  }
  return null;
}

function vercelSettings(ctx) {
  const projectId = process.env.ESTEIRA_VERCEL_PROJECT_ID || ctx.config.deploy?.projectId;
  const scope = process.env.ESTEIRA_VERCEL_SCOPE || ctx.config.deploy?.scope;
  const productionUrl = process.env.ESTEIRA_PRODUCTION_URL || ctx.config.deploy?.productionUrl;
  if (!/^prj_[a-zA-Z0-9]+$/.test(projectId || '') || !scope) fail('Configure o projeto e o escopo do Vercel para esta instalação.');
  return {projectId, scope, productionUrl};
}

function vercelDeployment(ctx, url) {
  const hostname = new URL(url).hostname;
  const {scope} = vercelSettings(ctx);
  const result = run('vercel', ['api', `/v13/deployments/${encodeURIComponent(hostname)}`, '--scope', scope, '--non-interactive'], {cwd: ctx.top});
  return JSON.parse(result.out);
}

function anonymousPreview(ctx, url) {
  const result = run('curl', ['-q', '-sS', '-o', '/dev/null', '-w', '%{http_code} %{redirect_url}', '--max-time', '15', url], {cwd: ctx.top});
  const [status, redirect] = result.out.split(' ');
  return /^2/.test(status) ||
    (/^3/.test(status) && redirect && new URL(redirect).hostname === new URL(url).hostname);
}

function confirmedPreview(ctx, sha, url) {
  const {projectId} = vercelSettings(ctx);
  if (!isDeployment(vercelDeployment(ctx, url), {sha, projectId, target: 'preview'}) || !anonymousPreview(ctx, url)) {
    fail('O link fixo ainda não está público no commit exato. Verifique o alias e a proteção do preview no Vercel.');
  }
}

function previewDeployment(ctx, sha) {
  if (!ctx.config.deploy) return null;
  step('Aguardando preview da Vercel');
  const deployment = githubDeployment(ctx, sha, /^preview/i, ctx.config.deploy.previewTimeoutMin || 8);
  if (!deployment?.url) fail('Preview Vercel ainda sem deployment confirmado para este commit.');
  const url = selectBranchAlias(vercelDeployment(ctx, deployment.url), ctx.branch);
  confirmedPreview(ctx, sha, url);
  writeFileSync(gitPath(ctx, 'esteira-preview.json'), JSON.stringify({sha, url}) + '\n', {mode: 0o600});
  return url;
}

function prBody(ctx, cls, att, version, previewUrl) {
  const verification = att.skipped ? 'pulada (só ferramentas/docs)' : att.results.map(r => `\`${r.cmd}\` ${r.ok ? '✅' : '❌'}`).join(', ');
  const lines = ['## Esteira', '',
    `- Verificação: ${verification}`,
    `- Árvore verificada: \`${att.tree.slice(0, 12)}\``,
    `- Muda o app: ${cls.needsRelease ? `sim${version ? ` — versão ${version.version} (iOS ${version.buildNumber}, Android ${version.versionCode})` : ''}` : 'não (só docs/testes/ferramentas)'}`,
    `- Backend: ${cls.backend.length ? 'alterado — deploy manual' : 'sem mudança'}`,
    `- Risco: ${cls.risk.length ? cls.risk.map(f => `\`${f}\``).join(', ') : 'nenhum'}`,
    `- Preview: ${previewUrl || 'local'}`, '',
    'Publicação: o usuário escreve **Publicar** e o agente registra o SHA apresentado no comando de publicação.', '',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code) / Codex'];
  return lines.join('\n');
}

function cmdAtualizar() {
  const ctx = context();
  assertTaskBranch(ctx);
  if (dirtyList(ctx.top)) fail('Commit ou descarte as mudanças antes de atualizar (rode preview).');
  fetchBase(ctx);
  const r = git(['rebase', ctx.base], {cwd: ctx.top, allowFail: true});
  if (!r.ok) { git(['rebase', '--abort'], {cwd: ctx.top, allowFail: true}); fail(`Conflito ao atualizar com ${ctx.base}. Resolva manualmente.\n${r.err || r.out}`); }
  git(['push', '-q', '--no-verify', '--force-with-lease', ctx.config.remote, ctx.branch], {cwd: ctx.top, allowFail: true});
  log(`Branch atualizada sobre ${ctx.base}. Rode preview para verificar de novo.`);
}

function prChecks(ctx, number) {
  const r = gh(['pr', 'checks', String(number), '--json', 'name,bucket'], {cwd: ctx.top, allowFail: true});
  if (!r.ok && !r.out.startsWith('[')) {
    if (/no checks reported/i.test(r.err + r.out)) return [];
    fail(`Não consegui ler os checks do PR: ${r.err || r.out}`);
  }
  return JSON.parse(r.out || '[]');
}

function manualCiIdentity(ctx, pr, repo) {
  const head = git(['rev-parse', 'HEAD'], {cwd: ctx.top}).out;
  const base = git(['rev-parse', ctx.base], {cwd: ctx.top}).out;
  if (pr?.state !== 'OPEN' || pr.isDraft || pr.headRefOid !== head || pr.baseRefName !== ctx.config.baseBranch ||
    !git(['merge-base', '--is-ancestor', base, head], {cwd: ctx.top, allowFail: true}).ok || dirtyList(ctx.top)) {
    fail('O CI manual exige worktree limpa, PR aberto no SHA local e base atualizada.');
  }
  return {repo, pr: pr.number, head, baseRef: pr.baseRefName, base, tree: git(['rev-parse', 'HEAD^{tree}'], {cwd: ctx.top}).out};
}

function manualCiDirectory(ctx) {
  return gitPath(ctx, 'esteira-ci-manual');
}

function cmdValidarCiManual() {
  const ctx = context();
  assertTaskBranch(ctx);
  fetchBase(ctx);
  const repo = repoSlug(ctx);
  const identity = manualCiIdentity(ctx, currentPr(ctx), repo);
  const scratch = mkdtempSync(join(tmpdir(), 'esteira-ci-manual-'));
  const checkout = join(scratch, 'checkout');
  try {
    git(['worktree', 'add', '--detach', checkout, identity.head], {cwd: ctx.top});
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true',
      PYTHONDONTWRITEBYTECODE: '1', PLAYWRIGHT_HTML_OPEN: 'never',
    };
    const execute = (command, args, stream, jobEnv = env) => {
      const result = spawnSync(command, args, {
        cwd: checkout, env: jobEnv, stdio: ['ignore', stream, stream], timeout: 25 * 60_000,
      });
      if (result.error) throw result.error;
      return result.status;
    };
    const checked = (command, args, stream, jobEnv) => {
      if (execute(command, args, stream, jobEnv) !== 0) throw new Error(`Preparação do CI manual falhou: ${command} ${args.join(' ')}.`);
    };
    const receipt = recordManualCi(manualCiDirectory(ctx), identity, (id, file) => {
      step(`CI manual: ${id}`);
      const stream = openSync(file, 'w', 0o600);
      try {
        if (id === 'ci' && existsSync(join(checkout, 'package-lock.json'))) checked('npm', ['ci'], stream);
        else if (id === 'ci' && ['bun.lock', 'bun.lockb'].some(file => existsSync(join(checkout, file)))) {
          checked('bun', ['install', '--frozen-lockfile'], stream);
        }
        if (id === 'jurisprudencia-frontend' && existsSync(join(checkout, 'playwright.config.ts'))) {
          checked('node', ['node_modules/@playwright/test/cli.js', 'install', 'chromium'], stream);
        }
        const service = {'jurisprudencia-ratio-api': 'ratio-api', 'private-rag-api': 'private-rag-api'}[id];
        const requirements = service && `services/${service}/requirements.txt`;
        let jobEnv = env;
        if (requirements && existsSync(join(checkout, requirements))) {
          const venv = join(scratch, service);
          checked('python3', ['-m', 'venv', venv], stream);
          const bin = join(venv, 'bin');
          jobEnv = {...env, PATH: bin + delimiter + env.PATH};
          checked(join(bin, 'python'), ['-m', 'pip', 'install', '-r', requirements], stream, jobEnv);
        }
        const status = execute('bash', ['scripts/esteira-ci-job.sh', id], stream, jobEnv);
        if (status === 0 && dirtyList(checkout)) throw new Error('Um job do CI alterou arquivos da árvore validada.');
        return status;
      } catch (error) { throw new Error(`${error.message} Consulte ${file}.`); }
      finally { closeSync(stream); }
    }, () => {
      fetchBase(ctx);
      const end = manualCiIdentity(ctx, currentPr(ctx), repo);
      if (JSON.stringify(end) !== JSON.stringify(identity)) fail('O commit, o PR ou a base mudou durante o CI manual.');
    });
    log(`ESTEIRA_CI_MANUAL_OK ${identity.head} — ${receipt}`);
  } catch (error) {
    fail(error.message);
  } finally {
    git(['worktree', 'remove', '--force', checkout], {cwd: ctx.top, allowFail: true});
    rmSync(scratch, {recursive: true, force: true});
  }
}

function waitChecks(ctx, number, head, args = {}, timeoutMin = 20) {
  const repo = args['ci-manual'] ? null : repoSlug(ctx);
  const deadline = Date.now() + timeoutMin * 60_000;
  let announced = false;
  for (;;) {
    let ci;
    if (!args['ci-manual']) {
      try { ci = inspectPrCi(repo, number, head); }
      catch (error) { fail(`Falha consultando o CI do PR #${number}: ${error.message}`); }
      if (ci.state === 'blocked') fail(ci.message);
    }
    const ignored = new Set(ctx.config.ignoreChecks || []);
    const checks = prChecks(ctx, number).filter(c => !ignored.has(c.name));
    if (ci?.state === 'pending') checks.push({name: ci.message, bucket: 'pending'});
    if (ci?.state === 'failed') checks.push({name: ci.message, bucket: 'fail'});
    const required = new Set(ctx.config.requiredChecks || []);
    const mandatory = checks.filter(c => required.has(c.name) || c.name === ci?.message);
    const failed = mandatory.filter(c => ['fail', 'cancel'].includes(c.bucket));
    if (failed.length) fail(`Checks obrigatórios falharam: ${failed.map(c => c.name).join(', ')}.`);
    const missing = [...required].filter(name => !checks.some(c => c.name === name && c.bucket === 'pass'));
    const pending = [...mandatory.filter(c => c.bucket === 'pending'), ...missing.map(name => ({name}))];
    if (!pending.length) return checks;
    if (Date.now() > deadline) fail(`Checks ainda pendentes após ${timeoutMin} min: ${pending.map(c => c.name).join(', ')}`);
    if (!announced) { step(`Aguardando checks: ${pending.map(c => c.name).join(', ')}`); announced = true; }
    sleep(20_000);
  }
}

function cmdPublicar(args) {
  const ctx = context();
  verifyInstallation(ctx.top, ctx.config);
  assertTaskBranch(ctx);
  fetchBase(ctx);
  const dirty = dirtyList(ctx.top);
  if (dirty) fail(`Worktree com mudanças não enviadas. Rode preview antes de publicar.\n${dirty}`);
  const pr = currentPr(ctx);
  if (!pr || pr.state !== 'OPEN') fail('Nenhum PR aberto para esta branch. Rode preview.');
  if (pr.isDraft) fail('PR está em rascunho.');
  if (pr.baseRefName !== ctx.config.baseBranch) fail(`O destino do PR deve ser ${ctx.config.baseBranch}.`);
  const head = git(['rev-parse', 'HEAD'], {cwd: ctx.top}).out;
  if (pr.headRefOid !== head) fail('O PR não está no mesmo commit local. Rode preview.');
  if (!git(['merge-base', '--is-ancestor', ctx.base, 'HEAD'], {cwd: ctx.top, allowFail: true}).ok) fail('A base andou. Rode: node scripts/esteira.mjs atualizar && node scripts/esteira.mjs preview');
  const files = changedFiles(ctx);
  const cls = classify(files, ctx.config);
  const att = readAttestation(ctx);
  if (!att || att.tree !== git(['rev-parse', 'HEAD^{tree}'], {cwd: ctx.top}).out) fail('Sem verificação válida para este commit. Rode preview.');
  if (att.skipped && cls.requiresVerification) fail('Esta mudança exige verificação local. Rode preview sem --pular-verificacao.');
  assertNoForbidden(cls);
  if (!args['dry-run'] && args['sha-aprovado'] !== head) fail('O agente deve informar em --sha-aprovado o SHA que o usuário autorizou com Publicar.');
  const previewPath = gitPath(ctx, 'esteira-preview.json');
  if (!args['dry-run'] && cls.needsRelease) {
    if (!ctx.config.deploy) fail('Configure o destino de produção do projeto antes do merge.');
    const {productionUrl, projectId} = vercelSettings(ctx);
    if (!productionUrl || vercelDeployment(ctx, productionUrl).projectId !== projectId) {
      fail('O domínio de produção precisa pertencer ao projeto Vercel configurado antes do merge.');
    }
    const preview = existsSync(previewPath) ? JSON.parse(readFileSync(previewPath, 'utf8')) : null;
    if (preview?.sha !== head) fail('O preview público do SHA aprovado precisa ser entregue antes do merge.');
    confirmedPreview(ctx, head, preview.url);
  }
  if (!args['dry-run'] && changedFiles(ctx).some(file =>
    /(?:^|\/)supabase\/(?:migrations\/|functions\/|config\.toml$)/.test(file))) {
    fail('A publicação web não inclui mutações Supabase. Valide o destino e prepare o processo de backend aprovado antes do merge.');
  }
  if (pr.mergeable === 'CONFLICTING') fail('PR com conflito. Rode atualizar.');
  // PR de instalação da esteira só troca ferramentas: não dispara deploy nem release.
  if (att.reason === 'instalacao') cls.needsRelease = false;

  const plan = {pr: pr.url, branch: ctx.branch, worktree: ctx.top, deploy: ctx.config.deploy?.type || null,
    release: Boolean(ctx.config.release && cls.needsRelease && !args['sem-release']), backend: cls.backend.length > 0};
  const repo = repoSlug(ctx);
  const confirmManualCi = () => {
    if (!args['ci-manual']) return null;
    try {
      const identity = manualCiIdentity(ctx, currentPr(ctx), repo);
      if (identity.head !== head) throw new Error('O SHA do PR mudou durante a publicação.');
      const report = verifyManualCi(manualCiDirectory(ctx), identity);
      log(`CI manual aprovado para ${identity.head} na base ${identity.base}.`);
      return {...identity, ...report};
    } catch (error) { fail(error.message); }
  };
  let manualCi = confirmManualCi();
  if (args['dry-run']) { log(`ESTEIRA_PUBLICAR_DRY_RUN ${JSON.stringify(plan)}`); return; }

  waitChecks(ctx, pr.number, head, args);
  if (args['ci-manual']) {
    fetchBase(ctx);
    manualCi = confirmManualCi();
  }
  const latest = currentPr(ctx);
  if (latest?.state !== 'OPEN' || latest.headRefOid !== head || latest.baseRefName !== ctx.config.baseBranch || latest.isDraft) {
    fail('O PR mudou durante as verificações. Confira o preview antes de publicar.');
  }
  const others = findBranchPullRequests(openPullRequests(ctx), ctx.branch).filter(item => item.number !== pr.number);
  if (others.length) fail(`A branch ainda está ligada aos PRs ${others.map(item => `#${item.number}`).join(', ')}. Resolva as dependências antes do merge.`);
  const journal = openPublication(ctx, pr.number);
  const record = {
    repo, number: pr.number, pr: pr.url, base: ctx.config.baseBranch,
    ...(manualCi ? {manualCi} : {}),
    head, tree: att.tree, branch: ctx.branch, worktree: ctx.top,
    at: new Date().toISOString(), mergeSha: null, evidence: {},
    backend: cls.backend,
    migrations: files.filter(file => /^supabase\/migrations\/\d{14}_.+\.sql$/.test(file)),
    backendConfig: files.includes('supabase/config.toml'),
    deployRequired: ctx.config.deploy?.type === 'vercel-github' && cls.needsRelease,
    platforms: plan.release ? parsePlatforms(args.plataformas) : [],
    keepWorktree: Boolean(args['manter-worktree']),
  };
  try { journal.write(record, {create: true}); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    fail(`Já houve uma tentativa para o PR #${pr.number}. Consulte o GitHub e use retomar para reconciliar o estado.`);
  }
  step(`Merge do PR #${pr.number}`);
  const outcome = gh(['pr', 'merge', String(pr.number), '--repo', repo, '--squash', '--match-head-commit', head], {cwd: ctx.top, allowFail: true});
  const state = publicationPr(ctx, record);
  if (mergeState(state, record) !== 'merged') {
    fail(`Merge do PR #${pr.number} ainda não confirmado. ${outcome.err || 'Consulte o GitHub antes de repetir.'}`);
  }
  return finishPublication(ctx, journal, record, {initial: true});
}

function publicationPr(ctx, record) {
  return JSON.parse(gh(['pr', 'view', String(record.number), '--repo', record.repo,
    '--json', 'state,mergeCommit,headRefName,headRefOid,baseRefName'], {cwd: ctx.top}).out);
}

function openPullRequests(ctx) {
  const repo = repoSlug(ctx);
  const response = gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls?state=open&per_page=100`], {cwd: ctx.top});
  return parseOpenPullRequests(response.out, repo);
}

function openPublication(ctx, number) {
  return publicationJournal(join(ctx.mainCheckout, ctx.config.artifactsDir), number);
}

function cmdRetomar(args) {
  const ctx = context();
  const number = args._[1];
  if (!/^[1-9]\d*$/.test(number || '')) fail('Uso: node scripts/esteira.mjs retomar <número-do-pr>');
  const journal = openPublication(ctx, number);
  let record;
  try { record = journal.read(); }
  catch (error) {
    if (error.code === 'ENOENT') fail(`Publicação do PR #${number} sem registro nesta máquina.`);
    throw error;
  }
  return finishPublication(ctx, journal, record);
}

async function finishPublication(ctx, journal, record, {initial = false} = {}) {
  if (record.repo !== repoSlug(ctx) || record.base !== ctx.config.baseBranch) fail('Registro pertence a outro repositório ou branch de destino.');
  const pr = publicationPr(ctx, record);
  const sha = pr.mergeCommit?.oid;
  if (mergeState(pr, record) !== 'merged' || (record.mergeSha && record.mergeSha !== sha)) {
    fail('Merge do PR e do commit aprovado não confirmado. A retomada de publicação não faz merge.');
  }
  fetchBase(ctx);
  if (!git(['merge-base', '--is-ancestor', sha, ctx.base], {cwd: ctx.top, allowFail: true}).ok ||
    git(['rev-parse', `${sha}^{tree}`], {cwd: ctx.top}).out !== record.tree) {
    fail('O commit mesclado não corresponde à árvore aprovada na branch de destino.');
  }
  if (record.completedAt) {
    log(`ESTEIRA_PUBLICADO PR #${record.number} → ${sha.slice(0, 12)} (já concluído)`);
    return;
  }
  record.mergeSha = sha;
  journal.write(record);

  const stages = [];
  if (record.deployRequired) stages.push({name: 'Vercel', observe: () => verifyProduction(ctx, sha)});

  const mobileStages = [];
  if (record.platforms.length) mobileStages.push({
    name: 'release mobile',
    observe: () => record.evidence['release mobile'],
    apply: initial ? () => {
      record.evidence['release mobile'] = release(ctx, record.platforms, sha);
      journal.write(record);
    } : undefined,
  });
  let pending;
  try {
    stages.push(...mobileStages);
    pending = await reconcilePublication(record, journal, stages);
  }
  catch (error) {
    fail(`PR #${record.number} integrado em ${sha.slice(0, 12)}. Rode retomar ${record.number}. ${error.message}`);
  }
  if (pending.length) {
    fail(`PR #${record.number} integrado em ${sha.slice(0, 12)}. Publicação pendente: ${pending.join(', ')}. Confirme o escopo manual antes de executar.`);
  }

  const remaining = findBranchPullRequests(openPullRequests(ctx), record.branch);
  if (remaining.length) fail(`PRs ainda abertos com a branch da tarefa: ${remaining.map(pr => `#${pr.number}`).join(', ')}.`);
  record.cleanup = cleanupTask(ctx, record);
  record.completedAt = new Date().toISOString();
  journal.write(record);
  saveRecord(ctx, {...record, deploy: record.evidence.Vercel ?? null, release: record.evidence['release mobile'] ?? null});
  log(`\nESTEIRA_PUBLICADO PR ${record.pr} → ${record.base} ${sha.slice(0, 12)}`);
  if (record.evidence.Vercel?.url) log(`Produção: ${record.evidence.Vercel.url}`);
}

function verifyProduction(ctx, sha) {
  const {projectId, productionUrl} = vercelSettings(ctx);
  if (!productionUrl) fail('Destino de produção não configurado.');
  step('Aguardando produção da Vercel no SHA integrado');
  const dep = githubDeployment(ctx, sha, /^production/i, ctx.config.deploy.timeoutMin || 15);
  if (!dep?.url || !isDeployment(vercelDeployment(ctx, dep.url), {sha, projectId, target: 'production'})) {
    fail(`Sem deployment de produção READY para ${sha.slice(0, 12)} no projeto configurado.`);
  }
  const expected = {sha, projectId, target: 'production'};
  const assigned = vercelDeployment(ctx, productionUrl);
  if (!isDeployment(assigned, expected)) {
    if (assigned.projectId !== projectId || ctx.config.deploy.promotion !== 'vercel-cli') {
      fail('O domínio de produção ainda não aponta para o SHA integrado e a promoção via CLI não está autorizada nesse projeto.');
    }
    const {scope} = vercelSettings(ctx);
    const promoted = run('vercel', ['promote', new URL(dep.url).hostname, '--scope', scope, '--yes', '--non-interactive'],
      {cwd: ctx.top, allowFail: true});
    if (!isDeployment(vercelDeployment(ctx, productionUrl), expected)) {
      fail(`Promoção ainda não confirmada no domínio. ${promoted.err || 'Retome a verificação.'}`);
    }
  }
  run('curl', ['-q', '-fsSL', '--max-time', '30', '-o', '/dev/null', productionUrl], {cwd: ctx.top});
  return {...dep, productionUrl, sha};
}

function saveRecord(ctx, record) {
  const dir = join(ctx.mainCheckout, ctx.config.artifactsDir);
  mkdirSync(dir, {recursive: true});
  const file = join(dir, 'publicacoes.jsonl');
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  log(`Registro: ${file}`);
}

function cleanupTask(ctx, record) {
  const cwd = ctx.mainCheckout;
  const options = {cwd};
  const ref = `refs/heads/${record.branch}`;
  const worktree = context(ctx.top).worktrees.find(item => item.path === record.worktree);
  if (worktree && (worktree.path === cwd || worktree.locked || worktree.branch !== record.branch ||
      worktree.head !== record.head || dirtyList(worktree.path) || hasLocalFiles(worktree.path, ctx.config))) {
    fail('Publicação confirmada; worktree preservada por conter arquivos locais, alteração ou bloqueio.');
  }
  if (worktree && (record.keepWorktree || pathInUse(worktree.path, [process.pid, process.ppid]))) {
    fail('Publicação confirmada; a worktree está em uso ou foi marcada para preservação.');
  }
  const local = git(['show-ref', '--verify', '--hash', ref], {...options, allowFail: true});
  if (local.ok && local.out !== record.head) fail('Branch local divergiu do commit aprovado.');
  if (findBranchPullRequests(openPullRequests(ctx), record.branch).length) fail('Branch preservada: existe PR aberto vinculado.');
  const remoteHead = () => git(['ls-remote', '--heads', ctx.config.remote, ref], options).out;
  const remote = remoteHead();
  if (remote && remote !== `${record.head}\t${ref}`) fail('Branch remota divergiu do commit aprovado.');
  if (remote) git(['push', `--force-with-lease=${ref}:${record.head}`, ctx.config.remote, '--delete', record.branch], options);
  if (remoteHead()) fail('A branch remota ainda existe.');
  if (worktree) {
    process.chdir(cwd);
    git(['worktree', 'remove', worktree.path], options);
  }
  if (local.ok) git(['update-ref', '-d', ref, record.head], options);
  if (git(['show-ref', '--verify', '--hash', ref], {...options, allowFail: true}).ok ||
      context(cwd).worktrees.some(item => item.path === record.worktree)) fail('Limpeza local ainda não confirmada.');
  syncMainCheckout(ctx);
  return {remoteBranch: 'absent', localBranch: 'absent', worktree: 'absent'};
}

function hasLocalFiles(path, config) {
  const outputs = config.generatedDirectories || [];
  return Boolean(git(['ls-files', '--others', '--ignored', '--exclude-standard',
    '--', '.', ...outputs.map(dir => `:(exclude,glob)${dir}/**`)], {cwd: path}).out);
}

function syncMainCheckout(ctx) {
  git(['fetch', '--quiet', ctx.config.remote], {cwd: ctx.mainCheckout});
  const branch = git(['branch', '--show-current'], {cwd: ctx.mainCheckout}).out;
  if (branch === ctx.config.baseBranch && !dirtyList(ctx.mainCheckout)) git(['merge', '-q', '--ff-only', ctx.base], {cwd: ctx.mainCheckout, allowFail: true});
}

function parsePlatforms(value) {
  if (!value || value === true || value === 'todas') return ['ios', 'android'];
  const list = String(value).split(',').map(s => s.trim());
  for (const p of list) if (!['ios', 'android'].includes(p)) fail(`Plataforma inválida: ${p}`);
  return list;
}

function cmdRelease(args) {
  const ctx = context();
  if (!ctx.config.release) fail('Este repo não tem release configurado (esteira.config.json → release).');
  fetchBase(ctx);
  const ref = args.ref || ctx.base;
  const sha = git(['rev-parse', ref], {cwd: ctx.top}).out;
  if (!git(['merge-base', '--is-ancestor', sha, ctx.base], {cwd: ctx.top, allowFail: true}).ok) fail(`${ref} não está na base: release só sai de código publicado.`);
  const res = release(ctx, parsePlatforms(args._[1] || args.plataformas), sha, args);
  saveRecord(ctx, {release: res, mergeSha: sha, at: new Date().toISOString()});
  log('\nESTEIRA_RELEASE_OK');
  for (const r of res.platforms) log(`${r.platform}: ${r.status}${r.artifact ? ` — ${r.artifact}` : ''}`);
}

function sha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }

function nativeEnv() {
  const env = {};
  const java = '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home';
  const sdk = '/opt/homebrew/share/android-commandlinetools';
  if (!process.env.JAVA_HOME && existsSync(java)) env.JAVA_HOME = java;
  if (!process.env.ANDROID_HOME && existsSync(sdk)) { env.ANDROID_HOME = sdk; env.ANDROID_SDK_ROOT = sdk; }
  return env;
}

// Build local (nunca na nuvem) + envio às lojas, a partir de um commit da base numa worktree descartável.
function release(ctx, platforms, sha, args = {}) {
  const rel = ctx.config.release;
  if (rel?.type !== 'eas-local') fail(`Tipo de release não suportado: ${rel?.type}`);
  const dir = join(ctx.worktreeRoot, `${ctx.config.worktreePrefix}release-${sha.slice(0, 8)}`);
  const result = {sha, platforms: []};
  rmSync(dir, {recursive: true, force: true});
  git(['worktree', 'prune'], {cwd: ctx.mainCheckout});
  git(['worktree', 'add', '-q', '--detach', dir, sha], {cwd: ctx.mainCheckout});
  try {
    ensureInstall(dir, ctx);
    const v = readVersion(readFileSync(join(dir, ctx.config.versionFile), 'utf8'));
    result.version = v;
    const outDir = join(ctx.mainCheckout, ctx.config.artifactsDir, v.version);
    mkdirSync(outDir, {recursive: true});
    const env = nativeEnv();
    const app = rel.artifactName || slugify(basename(ctx.mainCheckout));
    for (const platform of platforms) {
      const cfg = rel[platform];
      if (!cfg) fail(`Sem configuração de release para ${platform} em esteira.config.json`);
      const ext = platform === 'ios' ? 'ipa' : 'aab';
      const build = platform === 'ios' ? v.buildNumber : v.versionCode;
      const artifact = join(outDir, `${app}-${v.version}-${build}.${ext}`);
      step(`Build local ${platform} ${v.version} (${build})`);
      if (!existsSync(artifact) || args.rebuild) {
        run('npx', ['eas-cli', 'build', '--platform', platform, '--profile', cfg.profile, '--local', '--non-interactive', '--freeze-credentials', '--output', artifact], {cwd: dir, inherit: true, env});
      } else log(`Reaproveitando ${artifact}`);
      const entry = {platform, artifact, sha256: sha256(artifact), status: 'build ok'};
      if (args['sem-envio']) { entry.status = 'build ok (envio pulado)'; result.platforms.push(entry); continue; }
      const submit = ['eas-cli', 'submit', '--platform', platform, '--profile', cfg.submitProfile, '--path', artifact, '--non-interactive', '--wait'];
      if (platform === 'ios') {
        for (const g of cfg.groups || []) submit.push('--groups', g);
        step('Enviando iOS (EAS Submit → TestFlight)');
        run('npx', submit, {cwd: dir, inherit: true});
        entry.status = `enviado ao TestFlight (${(cfg.groups || []).join(', ')})`;
      } else {
        const eas = JSON.parse(readFileSync(join(dir, 'eas.json'), 'utf8'));
        const key = eas.submit?.[cfg.submitProfile]?.android?.serviceAccountKeyPath;
        if (key && existsSync(resolve(dir, key))) {
          step('Enviando Android (EAS Submit → Google Play)');
          run('npx', submit, {cwd: dir, inherit: true});
          entry.status = `enviado ao Google Play (${eas.submit[cfg.submitProfile].android.track || 'internal'})`;
        } else {
          entry.status = 'AAB pronto — envio ao Google Play pendente (sem service account configurada)';
        }
      }
      result.platforms.push(entry);
    }
    return result;
  } finally {
    git(['worktree', 'remove', '--force', dir], {cwd: ctx.mainCheckout, allowFail: true});
    git(['worktree', 'prune'], {cwd: ctx.mainCheckout, allowFail: true});
  }
}

// ---------- limpeza de worktrees/branches antigas ----------
function integrated(ref, ctx) {
  const r = git(['merge-tree', '--write-tree', ctx.base, ref], {cwd: ctx.mainCheckout, allowFail: true});
  if (!r.ok) return false;
  return r.out.split('\n')[0] === git(['rev-parse', `${ctx.base}^{tree}`], {cwd: ctx.mainCheckout}).out;
}

export function cmdLimpar(args, cwd = process.cwd(), overrides = {}) {
  const ctx = context(cwd, overrides);
  const options = {cwd: ctx.mainCheckout};
  const branchesInUse = new Set(ctx.worktrees.map(wt => wt.branch).filter(Boolean));
  const pending = pendingPublicationBranches(join(ctx.mainCheckout, ctx.config.artifactsDir));
  const prs = openPullRequests(ctx);
  fetchBase(ctx);

  const inventory = ctx.worktrees.slice(1).map(wt => {
    const exists = existsSync(wt.path);
    const dirty = exists && Boolean(dirtyList(wt.path) || hasLocalFiles(wt.path, ctx.config));
    const blocked = !exists || wt.locked || wt.prunable || !wt.branch || pending.has(wt.branch) ||
      findBranchPullRequests(prs, wt.branch).length > 0 || resolve(wt.path) === resolve(ctx.top);
    const archived = resolve(wt.path).startsWith(`${resolve(ctx.backupRoot)}/`);
    const eligible = !blocked && !archived && !dirty && integrated(wt.head, ctx);
    const canArchive = !blocked && !archived && dirty && existsSync(ctx.worktreeRoot) &&
      realpathSync(wt.path).startsWith(`${realpathSync(ctx.worktreeRoot)}/`);
    return {...wt, dirty, action: eligible ? 'remover' : canArchive ? 'arquivar' : 'preservar'};
  });
  const localBranches = git(['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads'], options)
    .out.split('\n').filter(Boolean).map(line => {
      const [branch, head] = line.split('\t');
      const active = [ctx.config.baseBranch, 'main', 'master', 'HEAD'].includes(branch) ||
        branchesInUse.has(branch) || pending.has(branch) || findBranchPullRequests(prs, branch).length > 0 ||
        /^(?:backup|arquivo)\//.test(branch);
      return {branch, head, action: !active && integrated(head, ctx) ? 'remover' : 'preservar'};
    });
  log(JSON.stringify({worktrees: inventory, branches: localBranches}, null, 2));
  if (!args.aplicar) return {inventory, localBranches};

  if (args.pr && !args.worktree && !args.branch) {
    const number = Number(args.pr);
    const successor = Number(args.substituto);
    if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(successor) || successor < 1 || number === successor) {
      fail('Informe o PR redundante e o número do PR substituto integrado.');
    }
    const repo = repoSlug(ctx);
    const lookup = pr => JSON.parse(gh(['pr', 'view', String(pr), '--repo', repo,
      '--json', 'state,mergeCommit,headRefOid,baseRefName'], options).out);
    const original = lookup(number);
    const replacement = lookup(successor);
    if (original.state !== 'OPEN' || original.headRefOid !== args['sha-aprovado'] ||
        original.baseRefName !== ctx.config.baseBranch || replacement.state !== 'MERGED' ||
        replacement.baseRefName !== ctx.config.baseBranch || !replacement.mergeCommit?.oid ||
        !git(['merge-base', '--is-ancestor', replacement.mergeCommit.oid, ctx.base], {...options, allowFail: true}).ok ||
        !integrated(original.headRefOid, ctx)) {
      fail('O PR original, SHA aprovado ou integração do substituto não está confirmado.');
    }
    gh(['pr', 'close', String(number), '--repo', repo], options);
    if (lookup(number).state !== 'CLOSED') fail('O fechamento do PR ainda não foi confirmado.');
    log(`PR #${number} fechado; conteúdo integrado pelo PR #${successor}.`);
  } else if (args.arquivar && typeof args.worktree === 'string' && !args.branch) {
    const selected = inventory.find(wt => wt.path === args.worktree && wt.action === 'arquivar');
    if (!selected || pathInUse(selected.path) || findBranchPullRequests(openPullRequests(ctx), selected.branch).length) {
      fail('Selecione uma worktree suja elegível e fora de uso, pelo caminho exato do inventário.');
    }
    const directory = statSync(selected.path);
    const original = {head: selected.head, status: dirtyList(selected.path)};
    const current = context(ctx.mainCheckout).worktrees.find(wt => wt.path === selected.path);
    if (current?.locked || current?.head !== original.head || current?.branch !== selected.branch) fail('A worktree mudou.');
    mkdirSync(ctx.backupRoot, {recursive: true, mode: 0o700});
    const archive = mkdtempSync(join(ctx.backupRoot, 'esteira-'));
    const destination = join(archive, basename(selected.path));
    git(['worktree', 'move', selected.path, destination], options);
    try {
      const moved = statSync(destination);
      if (moved.dev !== directory.dev || moved.ino !== directory.ino ||
          git(['rev-parse', 'HEAD'], {cwd: destination}).out !== original.head ||
          dirtyList(destination) !== original.status) {
        fail('A verificação do conteúdo arquivado falhou.');
      }
    } catch (error) {
      git(['worktree', 'move', destination, selected.path], options);
      rmSync(archive, {recursive: true, force: true});
      throw error;
    }
    log(`Worktree arquivada: ${destination}. Restauração: git worktree move <arquivo> <caminho-original>.`);
  } else if (typeof args.worktree === 'string' && !args.branch) {
    const selected = inventory.find(wt => wt.path === args.worktree && wt.action === 'remover');
    if (!selected) fail('Selecione uma worktree elegível pelo caminho exato do inventário.');
    if (dirtyList(selected.path) || hasLocalFiles(selected.path, ctx.config) ||
        git(['rev-parse', 'HEAD'], {cwd: selected.path}).out !== selected.head ||
        pathInUse(selected.path) || findBranchPullRequests(openPullRequests(ctx), selected.branch).length) {
      fail('O estado da worktree mudou ou ela está em uso. Refaça o inventário.');
    }
    git(['worktree', 'remove', selected.path], options);
    if (existsSync(selected.path) || context(ctx.mainCheckout).worktrees.some(wt => wt.path === selected.path)) {
      fail('Remoção da worktree não confirmada.');
    }
    log(`Worktree removida: ${selected.path}`);
  } else if (typeof args.branch === 'string' && !args.worktree) {
    const selected = localBranches.find(item => item.branch === args.branch && item.action === 'remover');
    if (!selected) fail('Selecione uma branch local elegível pelo nome exato do inventário.');
    if (findBranchPullRequests(openPullRequests(ctx), selected.branch).length ||
        context(ctx.mainCheckout).worktrees.some(wt => wt.branch === selected.branch)) {
      fail('A branch está em uso. Refaça o inventário.');
    }
    const ref = `refs/heads/${selected.branch}`;
    if (args.remota) {
      const remote = git(['ls-remote', '--heads', ctx.config.remote, ref], options).out;
      if (remote && remote !== `${selected.head}\t${ref}`) fail('A branch remota divergiu da branch integrada.');
      if (remote) git(['push', `--force-with-lease=${ref}:${selected.head}`, ctx.config.remote, '--delete', selected.branch], options);
      if (git(['ls-remote', '--heads', ctx.config.remote, ref], options).out) fail('Remoção remota não confirmada.');
    }
    git(['update-ref', '-d', ref, selected.head], options);
    if (git(['show-ref', '--verify', '--quiet', `refs/heads/${selected.branch}`], {...options, allowFail: true}).ok) {
      fail('Remoção da branch local não confirmada.');
    }
    log(`Branch local removida: ${selected.branch}`);
  } else fail('Use --aplicar com --worktree <caminho>, --branch <nome> ou --pr <número> para um item elegível.');
}

function pathInUse(path, ignoredPids = []) {
  const result = run('lsof', ['-nP', '-d', 'cwd', '-Fpn'], {cwd: tmpdir(), allowFail: true});
  if (!result.ok) return true;
  let pid;
  for (const line of result.out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (!ignoredPids.includes(pid) && (line === `n${path}` || line.startsWith(`n${path}/`))) return true;
  }
  return false;
}

export function snapshotCommit(path, parent, message = 'esteira: snapshot de mudanças não commitadas antes da limpeza') {
  const tree = workingTree(path);
  return git(['commit-tree', tree, '-p', parent, '-m', message], {cwd: path}).out;
}

// ---------- entrada ----------
const HELP = `Esteira Mind1 ${ESTEIRA_VERSION} — uso: node scripts/esteira.mjs <comando>
  doctor                       verifica versão e rotas de merge concorrentes
  status                       estado da worktree, verificação e PR
  iniciar <nome>               cria worktree limpa a partir da base (ou adota a atual)
  verificar [--forcar]         roda os comandos "verify" do esteira.config.json
  preview -m "mensagem"        versão (se app mobile), verificação, commit, push, PR e preview
  preview --somente-local      preserva o fluxo do fork local sem push
  atualizar                    rebase da branch sobre a base
  validar-ci-manual            executa os cinco jobs e registra evidências do PR e da base
  publicar --sha-aprovado <sha> [--ci-manual] [--sem-release] [--plataformas ios,android] [--dry-run]
                               checks, merge, limpeza, confirmação da produção e release mobile
  retomar <número-do-pr>
                               reconcilia uma publicação após o merge
  release [ios|android|todas] [--ref <sha>] [--sem-envio]
                               release mobile de um commit já na base
  limpar [--aplicar [--arquivar] --worktree <caminho> | --aplicar --branch <nome>]
                               inventaria ou remove um item local limpo e integrado`;

async function main(argv) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (argv.length === 1 && argv[0] === '--version') { log(`Esteira Mind1 ${VERSION} (${ENGINE})`); return; }
  if (cmd === 'doctor') { const ctx = context(); verifyInstallation(ctx.top, ctx.config); log(`ESTEIRA_OK ${ENGINE} ${VERSION}`); return; }
  if (['iniciar', 'verificar', 'preview', 'atualizar', 'publicar', 'retomar', 'release', 'limpar'].includes(cmd)) {
    const ctx = context();
    verifyInstallation(ctx.top, ctx.config);
    if (ctx.config.bootstrap && !['status', 'verificar'].includes(cmd)) fail('Instalação local. Configure o remoto, a base e o ambiente de preview antes de habilitar a entrega.');
  }
  const table = {status: cmdStatus, iniciar: a => cmdIniciar(a), verificar: a => cmdVerificar(a), preview: a => cmdPreview(a),
    atualizar: cmdAtualizar, 'validar-ci-manual': cmdValidarCiManual, publicar: cmdPublicar, retomar: cmdRetomar, release: cmdRelease, limpar: a => cmdLimpar(a)};
  if (!cmd || args.help || !table[cmd]) { log(HELP); process.exit(cmd && !table[cmd] ? 2 : 0); }
  try { await table[cmd](args); }
  catch (e) {
    if (e instanceof EsteiraError) { console.error(`\nESTEIRA_BLOQUEADO: ${e.message}`); process.exit(1); }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
