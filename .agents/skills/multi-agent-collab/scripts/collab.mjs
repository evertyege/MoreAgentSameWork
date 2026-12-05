#!/usr/bin/env node
/**
 * multi-agent-collab CLI
 * Zero-dependency coordination ledger, Git worktree manager, scope boundary
 * verifier, and serialized merge lock for Claude, Antigravity, and Codex.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_CONFLICT = 2;

const DEFAULT_TTL_MINUTES = 45;
const HOT_TTL_MINUTES = 15;
const DEFAULT_MERGE_TTL_MINUTES = 10;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;
const MAX_HISTORY_EVENTS = 100;
const MAX_DECISIONS = 100;
const MAX_HANDOFFS = 100;

const HOT_FILE_PATTERNS = [
  /(^|\/)package\.json$/i,
  /(^|\/)package-lock\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)yarn\.lock$/i,
  /(^|\/)bun\.lockb?$/i,
  /(^|\/)Cargo\.(toml|lock)$/i,
  /(^|\/)go\.(mod|sum)$/i,
  /(^|\/)pyproject\.toml$/i,
  /(^|\/)poetry\.lock$/i,
  /(^|\/)requirements\.txt$/i,
  /(^|\/)tsconfig(\.[^/]+)?\.json$/i,
  /(^|\/)Dockerfile(\.[^/]+)?$/i,
  /(^|\/)docker-compose(\.[^/]+)?\.ya?ml$/i,
  /(^|\/)\.env\.example$/i,
  /(^|\/)migrations(\/|$)/i,
  /(^|\/)schema\.(prisma|sql|graphql)$/i,
  /(^|\/)routes?\.(ts|tsx|js|jsx|py)$/i,
  /^(src\/)?index\.(ts|tsx|js|jsx)$/i,
];

class CliError extends Error {
  constructor(message, exitCode = EXIT_ERROR, payload = null) {
    super(message);
    this.exitCode = exitCode;
    this.payload = payload;
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function sanitizeSegment(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function parseMinutes(val, flagName) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliError(`${flagName} must be a positive number of minutes.`);
  }
  return num;
}

function parsePositiveInt(val, flagName) {
  const num = Number.parseInt(String(val), 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliError(`${flagName} must be a positive integer.`);
  }
  return num;
}

function runGit(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function canonicalizeFsPath(inputPath) {
  const resolved = path.resolve(inputPath);
  const tail = [];
  let cur = resolved;
  while (true) {
    if (fs.existsSync(cur)) {
      try {
        const realBase = fs.realpathSync.native(cur);
        return tail.length > 0 ? path.join(realBase, ...tail.reverse()) : realBase;
      } catch {
        return resolved;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return resolved;
    }
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function findNonGitProjectRoot(startDir) {
  const homeLower = canonicalizeFsPath(os.homedir()).toLowerCase();
  const tmpLower = canonicalizeFsPath(os.tmpdir()).toLowerCase();
  const ancestors = [];
  let cur = canonicalizeFsPath(startDir);
  while (true) {
    const curLower = cur.toLowerCase();
    if (ancestors.length > 0 && (curLower === homeLower || curLower === tmpLower)) {
      break;
    }
    const parent = path.dirname(cur);
    if (ancestors.length > 0 && parent === cur) {
      break;
    }
    ancestors.push(cur);
    if (parent === cur) break;
    cur = parent;
  }

  for (const dir of ancestors) {
    if (fs.existsSync(path.join(dir, '.agent-collab'))) {
      return dir;
    }
  }
  for (const dir of ancestors) {
    if (
      fs.existsSync(path.join(dir, '.agents', 'skills')) ||
      fs.existsSync(path.join(dir, '.claude', 'skills'))
    ) {
      return dir;
    }
  }
  return canonicalizeFsPath(startDir);
}

function resolveProjectContext(cwdInput, explicitStateDir) {
  const rawCwd = path.resolve(cwdInput || process.cwd());
  if (!fs.existsSync(rawCwd)) {
    throw new CliError(`Working directory does not exist: ${rawCwd}`);
  }
  const cwd = canonicalizeFsPath(rawCwd);

  const commonRes = runGit(cwd, ['rev-parse', '--git-common-dir']);
  const topRes = runGit(cwd, ['rev-parse', '--show-toplevel']);
  const isGit = commonRes.status === 0 && Boolean(commonRes.stdout.trim());

  let gitCommonDir = null;
  let worktreeRoot = cwd;
  let mainRepoRoot = cwd;

  if (isGit) {
    gitCommonDir = canonicalizeFsPath(path.resolve(cwd, commonRes.stdout.trim()));
    if (topRes.status === 0 && topRes.stdout.trim()) {
      worktreeRoot = canonicalizeFsPath(path.resolve(cwd, topRes.stdout.trim()));
    }
    if (path.basename(gitCommonDir).toLowerCase() === '.git') {
      mainRepoRoot = canonicalizeFsPath(path.dirname(gitCommonDir));
    } else {
      mainRepoRoot = worktreeRoot;
    }
  } else {
    const nonGitRoot = findNonGitProjectRoot(cwd);
    worktreeRoot = nonGitRoot;
    mainRepoRoot = nonGitRoot;
  }

  let stateDir;
  if (explicitStateDir) {
    stateDir = path.resolve(explicitStateDir);
  } else if (process.env.AGENT_COLLAB_DIR && process.env.AGENT_COLLAB_DIR.trim()) {
    stateDir = path.resolve(process.env.AGENT_COLLAB_DIR.trim());
  } else if (isGit && gitCommonDir) {
    stateDir = path.join(gitCommonDir, 'agent-collab');
  } else {
    stateDir = path.join(mainRepoRoot, '.agent-collab');
  }

  return {
    cwd,
    isGit,
    gitCommonDir,
    worktreeRoot,
    mainRepoRoot,
    stateDir,
  };
}

function createEmptyState() {
  return {
    version: 1,
    claims: {},
    worktrees: {},
    mergeLock: null,
    decisions: [],
    handoffs: [],
    events: [],
  };
}

function readStateFile(statePath) {
  if (!fs.existsSync(statePath)) {
    return createEmptyState();
  }
  const raw = fs.readFileSync(statePath, 'utf8');
  if (!raw.trim()) {
    return createEmptyState();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(`Corrupted ledger JSON at ${statePath}: ${err.message}`);
  }
  return {
    version: 1,
    claims: parsed.claims && typeof parsed.claims === 'object' ? parsed.claims : {},
    worktrees: parsed.worktrees && typeof parsed.worktrees === 'object' ? parsed.worktrees : {},
    mergeLock: parsed.mergeLock ?? null,
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
    handoffs: Array.isArray(parsed.handoffs) ? parsed.handoffs : [],
    events: Array.isArray(parsed.events) ? parsed.events : [],
  };
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSync(20);
        continue;
      }
      break;
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // Ignore cleanup errors.
  }
  throw new CliError(`Failed to atomically write ${targetPath}: ${lastErr?.message || 'unknown error'}`);
}

function withStateLock(stateDir, mutator) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, 'state.lock');
  const statePath = path.join(stateDir, 'state.json');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try {
              fs.unlinkSync(lockPath);
              continue;
            } catch {
              // Another process unlinked it first.
            }
          }
        } catch {
          // Lock vanished between EEXIST and stat.
          continue;
        }
      } else if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
        throw new CliError(`Unable to acquire state lock at ${lockPath}: ${err.message}`);
      }

      if (Date.now() >= deadline) {
        throw new CliError(`Timed out waiting for state lock at ${lockPath}`);
      }
      sleepSync(10 + Math.floor(Math.random() * 25));
    }
  }

  try {
    const state = readStateFile(statePath);
    const outcome = mutator(state);
    const shouldCommit = outcome?.commit !== false;
    if (shouldCommit) {
      writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    }
    return outcome?.result;
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore if already removed.
    }
  }
}

function isRealOsAbsolutePath(trimmed, rootDir) {
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return true;
  }
  if (process.platform !== 'win32' && trimmed.startsWith('/') && rootDir) {
    const canonRoot = canonicalizeFsPath(rootDir);
    const wildcardMatch = trimmed.match(/(\/[^/]*[*?].*)$/);
    const basePart = wildcardMatch ? trimmed.slice(0, trimmed.length - wildcardMatch[1].length) || '/' : trimmed;
    const canonInput = canonicalizeFsPath(basePart);
    if (canonInput === canonRoot || canonInput.startsWith(`${canonRoot}${path.sep}`)) {
      return true;
    }
    const repoRelativeCandidate = path.join(canonRoot, trimmed.replace(/^\/+/, ''));
    if (!fs.existsSync(repoRelativeCandidate) && fs.existsSync(basePart)) {
      return true;
    }
  }
  return false;
}

function normalizeScopePath(raw, rootDir = null) {
  if (raw == null) {
    throw new CliError('Scope path cannot be empty.');
  }
  let p = String(raw).trim();
  if (p === '' || p === '.') {
    return '';
  }

  if (rootDir && isRealOsAbsolutePath(p, rootDir)) {
    const resolvedRoot = canonicalizeFsPath(rootDir);
    // Preserve trailing wildcard suffix if caller passed e.g. E:\repo\src\*
    const wildcardMatch = p.match(/([\\/][^\\/]*[*?].*)$/);
    const basePart = wildcardMatch ? p.slice(0, p.length - wildcardMatch[1].length) : p;
    const suffixPart = wildcardMatch ? wildcardMatch[1] : '';
    const resolvedBase = canonicalizeFsPath(basePart || resolvedRoot);
    const rel = path.relative(resolvedRoot, resolvedBase);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new CliError(`Scope path "${raw}" is outside repository root "${resolvedRoot}".`);
    }
    p = rel ? `${rel}${suffixPart}` : suffixPart.replace(/^[\\/]+/, '') || '.';
  }

  p = p.replace(/\\/g, '/');
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  p = p.replace(/^\/+/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '');

  if (p === '' || p === '.') {
    return '';
  }

  const segments = p.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new CliError(`Invalid scope path "${raw}": parent directory traversal ("..") is not allowed.`);
    }
  }
  return segments.filter((s) => s !== '.').join('/');
}

function globToRegex(pattern, flags = 'i') {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.+/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex, flags);
}

function segmentLiteralPrefix(seg) {
  const idx = seg.search(/[*?]/);
  return idx === -1 ? seg : seg.slice(0, idx);
}

function segmentLiteralSuffix(seg) {
  let last = -1;
  for (let i = 0; i < seg.length; i += 1) {
    if (seg[i] === '*' || seg[i] === '?') last = i;
  }
  return last === -1 ? seg : seg.slice(last + 1);
}

function segmentsCanOverlap(segA, segB) {
  const aWild = segA.includes('*') || segA.includes('?');
  const bWild = segB.includes('*') || segB.includes('?');
  if (!aWild && !bWild) {
    return segA === segB;
  }
  if (aWild && !bWild) {
    return globToRegex(segA, 'i').test(segB);
  }
  if (!aWild && bWild) {
    return globToRegex(segB, 'i').test(segA);
  }
  const preA = segmentLiteralPrefix(segA);
  const preB = segmentLiteralPrefix(segB);
  if (!(preA.startsWith(preB) || preB.startsWith(preA))) {
    return false;
  }
  const sufA = segmentLiteralSuffix(segA);
  const sufB = segmentLiteralSuffix(segB);
  if (!(sufA.endsWith(sufB) || sufB.endsWith(sufA))) {
    return false;
  }
  return true;
}

function scopesOverlap(scopeA, scopeB) {
  const a = scopeA.toLowerCase();
  const b = scopeB.toLowerCase();
  if (a === '' || b === '') return true;
  if (a === b) return true;

  const segsA = a.split('/');
  const segsB = b.split('/');
  const minLen = Math.min(segsA.length, segsB.length);

  for (let i = 0; i < minLen; i += 1) {
    const sa = segsA[i];
    const sb = segsB[i];
    if (sa === '**' || sb === '**') {
      return true;
    }
    if (!segmentsCanOverlap(sa, sb)) {
      return false;
    }
  }
  return true;
}

function pathMatchesScope(filePath, scope) {
  if (scope === '' || scope === '.') return true;
  const normFile = normalizeScopePath(filePath).toLowerCase();
  const normScope = normalizeScopePath(scope).toLowerCase();
  if (normScope === '') return true;
  if (normScope.includes('*') || normScope.includes('?')) {
    return globToRegex(normScope, 'i').test(normFile);
  }
  return normFile === normScope || normFile.startsWith(`${normScope}/`);
}

function isHotPath(normalizedScope) {
  if (normalizedScope === '') return false;
  return HOT_FILE_PATTERNS.some((rx) => rx.test(normalizedScope));
}

function claimKey(agent, task) {
  return `${agent}::${task}`;
}

function isExpired(isoString, nowMs = Date.now()) {
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return true;
  return ts <= nowMs;
}

function pushBounded(list, item, maxLen) {
  list.push(item);
  if (list.length > maxLen) {
    list.splice(0, list.length - maxLen);
  }
}

function appendEvent(state, type, actor, detail) {
  pushBounded(
    state.events,
    {
      at: new Date().toISOString(),
      type,
      actor,
      detail,
    },
    MAX_HISTORY_EVENTS
  );
}

function classifyClaims(state, nowMs = Date.now()) {
  const active = [];
  const stale = [];
  for (const claim of Object.values(state.claims)) {
    const expired = isExpired(claim.expiresAt, nowMs);
    const enriched = { ...claim, stale: expired };
    if (expired) {
      stale.push(enriched);
    } else {
      active.push(enriched);
    }
  }
  return { active, stale };
}

function parseScopes(rawList, rootDir = null) {
  const out = [];
  const seenLower = new Set();
  for (const item of rawList) {
    const parts = String(item)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const part of parts) {
      const norm = normalizeScopePath(part, rootDir);
      const lower = norm.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        out.push(norm);
      }
    }
  }
  if (out.length === 0) {
    throw new CliError('--scope requires at least one valid path.');
  }
  return out;
}

function mergeScopeLists(existingScopes, addedScopes) {
  const merged = [];
  const seenLower = new Set();
  for (const s of [...existingScopes, ...addedScopes]) {
    const lower = s.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      merged.push(s);
    }
  }
  return merged;
}

function formatScopeLabel(scope) {
  return scope === '' ? '.' : scope;
}

function detectGitBranchAndHead(gitDir) {
  let branch = null;
  let headCommit = null;
  const brRes = runGit(gitDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (brRes.status === 0 && brRes.stdout.trim()) {
    branch = brRes.stdout.trim();
  }
  const revRes = runGit(gitDir, ['rev-parse', '--verify', 'HEAD']);
  if (revRes.status === 0 && revRes.stdout.trim()) {
    headCommit = revRes.stdout.trim();
  }
  return { branch, headCommit };
}

function listGitWorktrees(mainRepoRoot) {
  const listRes = runGit(mainRepoRoot, ['worktree', 'list', '--porcelain']);
  if (listRes.status !== 0) {
    throw new CliError(`git worktree list failed: ${listRes.stderr.trim()}`);
  }
  const entries = [];
  let current = {};
  for (const line of listRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.path) entries.push(current);
      current = {};
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice(9).trim();
    else if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '').trim();
    else if (line === 'bare') current.bare = true;
    else if (line === 'detached') current.detached = true;
  }
  if (current.path) entries.push(current);
  return entries;
}

function handleStatus(ctx, opts) {
  const staleOnly = Boolean(opts.flags['stale-only']);
  const data = withStateLock(ctx.stateDir, (state) => {
    const { active, stale } = classifyClaims(state);
    const mergeLock = state.mergeLock
      ? { ...state.mergeLock, stale: isExpired(state.mergeLock.expiresAt) }
      : null;
    return {
      commit: false,
      result: {
        ok: true,
        isGit: ctx.isGit,
        mainRepoRoot: ctx.mainRepoRoot,
        worktreeRoot: ctx.worktreeRoot,
        stateDir: ctx.stateDir,
        activeClaims: staleOnly ? [] : active,
        staleClaims: stale,
        mergeLock,
        recentDecisions: state.decisions.slice(-5),
        recentHandoffs: state.handoffs.slice(-5),
      },
    };
  });

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return EXIT_OK;
  }

  console.log(`Ledger: ${data.stateDir} (${data.isGit ? 'git' : 'non-git'})`);
  console.log(`Repo Root: ${data.mainRepoRoot}`);
  if (!staleOnly) {
    console.log(`Active Claims (${data.activeClaims.length}):`);
    if (data.activeClaims.length === 0) {
      console.log('  (none)');
    } else {
      for (const c of data.activeClaims) {
        const scopes = c.scopes.map(formatScopeLabel).join(', ');
        const hotTag = c.hot ? ' [HOT]' : '';
        console.log(
          `  - ${c.agent} / ${c.task}${hotTag}: [${scopes}] (expires ${c.expiresAt})${c.summary ? ` — ${c.summary}` : ''}`
        );
      }
    }
  }
  if (data.staleClaims.length > 0) {
    console.log(`Stale Claims (${data.staleClaims.length}):`);
    for (const c of data.staleClaims) {
      console.log(`  - ${c.agent} / ${c.task}: [${c.scopes.map(formatScopeLabel).join(', ')}] (expired ${c.expiresAt})`);
    }
  }
  if (data.mergeLock) {
    console.log(
      `Merge Lock: ${data.mergeLock.agent}${data.mergeLock.task ? `/${data.mergeLock.task}` : ''} (${data.mergeLock.stale ? 'STALE' : 'ACTIVE'}, expires ${data.mergeLock.expiresAt})`
    );
  } else {
    console.log('Merge Lock: free');
  }
  if (data.recentDecisions.length > 0) {
    console.log(`Recent Decisions (${data.recentDecisions.length}):`);
    for (const d of data.recentDecisions) {
      console.log(`  - [${d.at}] ${d.agent}: ${d.title}`);
    }
  }
  if (data.recentHandoffs.length > 0) {
    console.log(`Recent Handoffs (${data.recentHandoffs.length}):`);
    for (const h of data.recentHandoffs) {
      console.log(`  - [${h.at}] ${h.agent}/${h.task}: ${h.summary}`);
    }
  }
  return EXIT_OK;
}

function handleClaim(ctx, opts) {
  const agent = opts.single.agent;
  const task = opts.single.task;
  if (!agent || !task) {
    throw new CliError('claim requires --agent <name> and --task <id>.');
  }
  if (!opts.scopes || opts.scopes.length === 0) {
    throw new CliError('claim requires --scope <path1> [path2 ...].');
  }

  const requestedScopes = parseScopes(opts.scopes, ctx.worktreeRoot);
  const replaceScopes = Boolean(opts.flags.replace);
  const takeoverStale = Boolean(opts.flags['takeover-stale']);
  const explicitTtl = opts.single.ttl !== undefined;

  const detectedGit = ctx.isGit ? detectGitBranchAndHead(ctx.worktreeRoot) : { branch: null, headCommit: null };

  const key = claimKey(agent, task);
  const result = withStateLock(ctx.stateDir, (state) => {
    const nowMs = Date.now();
    const prev = state.claims[key];
    const prevActive = prev && !isExpired(prev.expiresAt, nowMs);
    const savedWt = state.worktrees[key] || null;

    const scopes = prevActive && !replaceScopes
      ? mergeScopeLists(prev.scopes, requestedScopes)
      : requestedScopes;

    const hotScopes = scopes.filter((s) => isHotPath(s));
    const hot = hotScopes.length > 0;
    const ttlMinutes = explicitTtl
      ? parseMinutes(opts.single.ttl, '--ttl')
      : hot
        ? HOT_TTL_MINUTES
        : DEFAULT_TTL_MINUTES;

    const inferredMode = opts.single.mode
      || (prevActive ? prev.mode : null)
      || (savedWt ? 'worktree' : null)
      || (ctx.isGit && path.resolve(ctx.worktreeRoot).toLowerCase() !== path.resolve(ctx.mainRepoRoot).toLowerCase()
        ? 'worktree'
        : 'shared');

    if (inferredMode !== 'worktree' && inferredMode !== 'shared') {
      throw new CliError('--mode must be "worktree" or "shared".');
    }

    const conflicts = [];
    const staleTakeovers = [];

    for (const [otherKey, existing] of Object.entries(state.claims)) {
      if (otherKey === key) continue;
      const overlapping = [];
      for (const sA of scopes) {
        for (const sB of existing.scopes) {
          if (scopesOverlap(sA, sB)) {
            overlapping.push({ requested: formatScopeLabel(sA), held: formatScopeLabel(sB) });
          }
        }
      }
      if (overlapping.length === 0) continue;

      const stale = isExpired(existing.expiresAt, nowMs);
      if (stale && takeoverStale) {
        staleTakeovers.push({ key: otherKey, agent: existing.agent, task: existing.task, overlapping });
      } else {
        conflicts.push({
          agent: existing.agent,
          task: existing.task,
          stale,
          expiresAt: existing.expiresAt,
          overlapping,
        });
      }
    }

    if (conflicts.length > 0) {
      return {
        commit: false,
        result: {
          ok: false,
          conflict: true,
          conflicts,
        },
      };
    }

    for (const st of staleTakeovers) {
      delete state.claims[st.key];
      appendEvent(state, 'claim.takeover', agent, `Took over stale claim ${st.agent}/${st.task}`);
    }

    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60000).toISOString();
    const resolvedWorktree = opts.single.worktree
      ? path.resolve(opts.single.worktree)
      : (prevActive && prev.worktree) || savedWt?.path || (ctx.isGit ? ctx.worktreeRoot : null);
    const resolvedBranch = opts.single.branch
      ?? (prevActive && prev.branch ? prev.branch : null)
      ?? savedWt?.branch
      ?? detectedGit.branch
      ?? null;
    const resolvedBaseBranch = (prevActive && prev.baseBranch ? prev.baseBranch : null)
      ?? savedWt?.baseBranch
      ?? null;
    const resolvedBaseCommit = (prevActive && prev.baseCommit ? prev.baseCommit : null)
      ?? savedWt?.baseCommit
      ?? detectedGit.headCommit
      ?? null;

    const claimRecord = {
      agent,
      task,
      scopes,
      hot,
      hotScopes: hotScopes.map(formatScopeLabel),
      mode: inferredMode,
      summary: opts.single.summary ?? (prevActive ? prev.summary : '') ?? '',
      branch: resolvedBranch,
      worktree: resolvedWorktree,
      baseBranch: resolvedBaseBranch,
      baseCommit: resolvedBaseCommit,
      ttlMinutes,
      createdAt: prevActive ? prev.createdAt : nowIso,
      updatedAt: nowIso,
      expiresAt,
    };

    state.claims[key] = claimRecord;
    appendEvent(state, 'claim.set', agent, `${task}: ${scopes.map(formatScopeLabel).join(', ')}`);

    return {
      commit: true,
      result: {
        ok: true,
        conflict: false,
        claim: claimRecord,
        takenOverStale: staleTakeovers,
        warnings: hot
          ? [
              `Hot file(s) claimed (${hotScopes.map(formatScopeLabel).join(', ')}). Keep changes minimal and release quickly (TTL=${ttlMinutes}m).`,
            ]
          : [],
      },
    };
  });

  if (!result.ok) {
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`CONFLICT: Scope overlaps existing claim(s):`);
      for (const c of result.conflicts) {
        const pairs = c.overlapping.map((o) => `${o.requested} <-> ${o.held}`).join('; ');
        console.error(
          `  - ${c.agent}/${c.task} (${c.stale ? 'STALE - pass --takeover-stale if abandoned' : 'ACTIVE'}, expires ${c.expiresAt}): ${pairs}`
        );
      }
    }
    return EXIT_CONFLICT;
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Claimed ${agent}/${task} for [${result.claim.scopes.map(formatScopeLabel).join(', ')}] (expires ${result.claim.expiresAt}).`
    );
    for (const w of result.warnings) {
      console.warn(`WARNING: ${w}`);
    }
  }
  return EXIT_OK;
}

function handleRenew(ctx, opts) {
  const agent = opts.single.agent;
  const task = opts.single.task;
  if (!agent || !task) {
    throw new CliError('renew requires --agent <name> and --task <id>.');
  }

  const result = withStateLock(ctx.stateDir, (state) => {
    const key = claimKey(agent, task);
    const existing = state.claims[key];
    if (!existing) {
      throw new CliError(`No claim found for ${agent}/${task}.`, EXIT_CONFLICT);
    }
    const ttlMinutes = opts.single.ttl !== undefined
      ? parseMinutes(opts.single.ttl, '--ttl')
      : existing.ttlMinutes || (existing.hot ? HOT_TTL_MINUTES : DEFAULT_TTL_MINUTES);
    const nowMs = Date.now();
    existing.ttlMinutes = ttlMinutes;
    existing.updatedAt = new Date(nowMs).toISOString();
    existing.expiresAt = new Date(nowMs + ttlMinutes * 60000).toISOString();
    appendEvent(state, 'claim.renew', agent, `${task} renewed for ${ttlMinutes}m`);
    return { commit: true, result: { ok: true, claim: existing } };
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Renewed ${agent}/${task} until ${result.claim.expiresAt}.`);
  }
  return EXIT_OK;
}

function handleRelease(ctx, opts) {
  const agent = opts.single.agent;
  const task = opts.single.task;
  if (!agent || !task) {
    throw new CliError('release requires --agent <name> and --task <id>.');
  }
  const force = Boolean(opts.flags.force);

  const result = withStateLock(ctx.stateDir, (state) => {
    const key = claimKey(agent, task);
    const existing = state.claims[key];
    if (!existing && !force) {
      throw new CliError(`No active claim found for ${agent}/${task}.`, EXIT_CONFLICT);
    }
    if (existing) {
      delete state.claims[key];
      appendEvent(state, 'claim.release', agent, `Released ${task}`);
    }
    return { commit: Boolean(existing), result: { ok: true, released: Boolean(existing), agent, task } };
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Released claim ${agent}/${task}.`);
  }
  return EXIT_OK;
}

function handleWorktree(ctx, subAction, opts) {
  if (!ctx.isGit) {
    throw new CliError('worktree commands require a Git repository.');
  }

  if (subAction === 'list') {
    const entries = listGitWorktrees(ctx.mainRepoRoot);
    const claims = withStateLock(ctx.stateDir, (state) => ({
      commit: false,
      result: Object.values(state.claims),
    }));

    const enriched = entries.map((wt) => {
      const normWt = canonicalizeFsPath(wt.path).toLowerCase();
      const matching = claims.filter(
        (c) =>
          (c.worktree && canonicalizeFsPath(c.worktree).toLowerCase() === normWt) ||
          (c.branch && c.branch === wt.branch)
      );
      return { ...wt, claims: matching.map((m) => `${m.agent}/${m.task}`) };
    });

    if (opts.json) {
      console.log(JSON.stringify({ ok: true, worktrees: enriched }, null, 2));
    } else {
      for (const wt of enriched) {
        const claimTag = wt.claims.length > 0 ? ` [claims: ${wt.claims.join(', ')}]` : '';
        console.log(`${wt.path} (${wt.branch || (wt.detached ? 'detached' : 'unknown')})${claimTag}`);
      }
    }
    return EXIT_OK;
  }

  const agent = opts.single.agent;
  const task = opts.single.task;
  if (!agent || !task) {
    throw new CliError(`worktree ${subAction} requires --agent <name> and --task <id>.`);
  }

  const safeAgent = sanitizeSegment(agent, 'agent');
  const safeTask = sanitizeSegment(task, 'task');
  const repoName = sanitizeSegment(path.basename(ctx.mainRepoRoot), 'repo');
  const defaultPath = path.resolve(ctx.mainRepoRoot, '..', '.worktrees', repoName, `${safeAgent}-${safeTask}`);
  const defaultBranch = `agent/${safeAgent}/${safeTask}`;
  const key = claimKey(agent, task);

  if (subAction === 'create') {
    const headCheck = runGit(ctx.mainRepoRoot, ['rev-parse', '--verify', 'HEAD']);
    if (headCheck.status !== 0) {
      throw new CliError(
        'Cannot create a Git worktree because the repository has no commits yet. Make an initial commit first.'
      );
    }

    const targetPath = canonicalizeFsPath(opts.single.path || defaultPath);
    const branch = opts.single.branch || defaultBranch;
    const mainGitInfo = detectGitBranchAndHead(ctx.mainRepoRoot);
    const baseRef = opts.single.base || mainGitInfo.branch || 'HEAD';

    const existingWorktrees = listGitWorktrees(ctx.mainRepoRoot);
    const normTarget = targetPath.toLowerCase();
    const existingByPath = existingWorktrees.find(
      (w) => canonicalizeFsPath(w.path).toLowerCase() === normTarget
    );
    const existingByBranch = existingWorktrees.find((w) => w.branch === branch);

    let reused = false;
    if (existingByPath) {
      if (existingByPath.branch === branch) {
        reused = true;
      } else {
        throw new CliError(
          `Worktree path "${targetPath}" is already checked out on branch "${existingByPath.branch || 'detached'}".`,
          EXIT_CONFLICT
        );
      }
    } else if (existingByBranch) {
      throw new CliError(
        `Branch "${branch}" is already checked out in another worktree: ${existingByBranch.path}`,
        EXIT_CONFLICT
      );
    }

    const baseRevRes = runGit(ctx.mainRepoRoot, ['rev-parse', '--verify', baseRef]);
    if (baseRevRes.status !== 0) {
      throw new CliError(`Invalid --base reference "${baseRef}": ${baseRevRes.stderr.trim()}`);
    }
    const baseCommit = baseRevRes.stdout.trim();
    const baseIsLocalBranch =
      runGit(ctx.mainRepoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseRef}`]).status === 0;
    const baseBranch = baseIsLocalBranch ? baseRef : mainGitInfo.branch || null;

    if (!reused) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const branchExists =
        runGit(ctx.mainRepoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
      const gitArgs = branchExists
        ? ['worktree', 'add', targetPath, branch]
        : ['worktree', 'add', '-b', branch, targetPath, baseRef];

      const addRes = runGit(ctx.mainRepoRoot, gitArgs);
      if (addRes.status !== 0) {
        throw new CliError(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
      }
    }

    withStateLock(ctx.stateDir, (state) => {
      const prevWt = state.worktrees[key];
      state.worktrees[key] = {
        agent,
        task,
        path: targetPath,
        branch,
        baseBranch: prevWt?.baseBranch ?? baseBranch,
        baseCommit: prevWt?.baseCommit ?? baseCommit,
        createdAt: prevWt?.createdAt ?? new Date().toISOString(),
      };
      if (state.claims[key]) {
        state.claims[key].worktree = targetPath;
        state.claims[key].branch = branch;
        state.claims[key].mode = 'worktree';
        state.claims[key].baseBranch = state.claims[key].baseBranch || baseBranch;
        state.claims[key].baseCommit = state.claims[key].baseCommit || baseCommit;
        state.claims[key].updatedAt = new Date().toISOString();
      }
      appendEvent(
        state,
        reused ? 'worktree.reuse' : 'worktree.create',
        agent,
        `${task} -> ${targetPath} (${branch})`
      );
      return { commit: true, result: null };
    });

    if (opts.json) {
      console.log(JSON.stringify({ ok: true, reused, agent, task, path: targetPath, branch, baseBranch, baseCommit }, null, 2));
    } else {
      console.log(`${reused ? 'Reused' : 'Created'} worktree: ${targetPath} (branch ${branch})`);
    }
    return EXIT_OK;
  }

  if (subAction === 'remove') {
    const force = Boolean(opts.flags.force);
    const deleteBranch = Boolean(opts.flags['delete-branch']);

    const saved = withStateLock(ctx.stateDir, (state) => ({
      commit: false,
      result: {
        claim: state.claims[key] || null,
        wt: state.worktrees[key] || null,
      },
    }));

    const targetPath = path.resolve(opts.single.path || saved.claim?.worktree || saved.wt?.path || defaultPath);
    const branch = opts.single.branch || saved.claim?.branch || saved.wt?.branch || defaultBranch;

    const rmArgs = ['worktree', 'remove'];
    if (force) rmArgs.push('--force');
    rmArgs.push(targetPath);

    const rmRes = runGit(ctx.mainRepoRoot, rmArgs);
    if (rmRes.status !== 0) {
      throw new CliError(`git worktree remove failed: ${rmRes.stderr.trim() || rmRes.stdout.trim()}`);
    }

    let branchDeleted = false;
    if (deleteBranch) {
      const delFlag = force ? '-D' : '-d';
      const brRes = runGit(ctx.mainRepoRoot, ['branch', delFlag, branch]);
      if (brRes.status !== 0) {
        throw new CliError(`Worktree removed, but failed to delete branch "${branch}": ${brRes.stderr.trim()}`);
      }
      branchDeleted = true;
    }

    withStateLock(ctx.stateDir, (state) => {
      delete state.worktrees[key];
      if (state.claims[key]) {
        state.claims[key].worktree = null;
        state.claims[key].updatedAt = new Date().toISOString();
      }
      appendEvent(state, 'worktree.remove', agent, `${task} removed (${targetPath})`);
      return { commit: true, result: null };
    });

    if (opts.json) {
      console.log(JSON.stringify({ ok: true, agent, task, path: targetPath, branchDeleted }, null, 2));
    } else {
      console.log(`Removed worktree: ${targetPath}${branchDeleted ? ` (deleted branch ${branch})` : ''}`);
    }
    return EXIT_OK;
  }

  throw new CliError(`Unknown worktree subcommand "${subAction}". Use create, remove, or list.`);
}

function collectTouchedGitFiles(cwd, diffBaseRef) {
  const touched = new Set();

  const statusRes = spawnSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (statusRes.status !== 0) {
    throw new CliError(`git status failed: ${statusRes.stderr.trim()}`);
  }

  const tokens = statusRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) touched.add(normalizeScopePath(filePath));
    if (statusCode.includes('R') || statusCode.includes('C')) {
      const origPath = tokens[i + 1];
      if (origPath) touched.add(normalizeScopePath(origPath));
      i += 1;
    }
  }

  if (diffBaseRef) {
    const diffRes = spawnSync('git', ['diff', '--name-only', '-z', `${diffBaseRef}...HEAD`], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (diffRes.status !== 0) {
      throw new CliError(`git diff against "${diffBaseRef}" failed: ${diffRes.stderr.trim()}`);
    }
    for (const f of diffRes.stdout.split('\0')) {
      if (f) touched.add(normalizeScopePath(f));
    }
  }

  return Array.from(touched).sort();
}

function resolveImplicitDiffBase(checkDir, claim) {
  if (claim.mode !== 'worktree') {
    return null;
  }
  if (claim.baseBranch && claim.baseBranch !== claim.branch) {
    const verifyBranch = runGit(checkDir, ['rev-parse', '--verify', '--quiet', claim.baseBranch]);
    if (verifyBranch.status === 0) {
      return claim.baseBranch;
    }
  }
  if (claim.baseCommit) {
    const verifyCommit = runGit(checkDir, ['rev-parse', '--verify', '--quiet', `${claim.baseCommit}^{commit}`]);
    if (verifyCommit.status === 0) {
      return claim.baseCommit;
    }
  }
  return null;
}

function handleCheckDiff(ctx, opts) {
  if (!ctx.isGit) {
    throw new CliError('check-diff requires a Git repository.');
  }
  const agent = opts.single.agent;
  const task = opts.single.task;
  if (!agent || !task) {
    throw new CliError('check-diff requires --agent <name> and --task <id>.');
  }

  const claim = withStateLock(ctx.stateDir, (state) => ({
    commit: false,
    result: state.claims[claimKey(agent, task)] || null,
  }));

  if (!claim) {
    const msg = `No active claim found for ${agent}/${task}; cannot validate diff boundaries.`;
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: msg, violations: [] }, null, 2));
    } else {
      console.error(`VIOLATION: ${msg}`);
    }
    return EXIT_CONFLICT;
  }

  if (isExpired(claim.expiresAt)) {
    const msg = `Claim for ${agent}/${task} expired at ${claim.expiresAt}; renew or re-claim before verifying.`;
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, expired: true, error: msg, violations: [] }, null, 2));
    } else {
      console.error(`VIOLATION: ${msg}`);
    }
    return EXIT_CONFLICT;
  }

  const checkDir = claim.worktree && fs.existsSync(claim.worktree) ? claim.worktree : ctx.worktreeRoot;
  const diffBaseRef = opts.single.base || resolveImplicitDiffBase(checkDir, claim);
  const touched = collectTouchedGitFiles(checkDir, diffBaseRef);
  const violations = touched.filter((file) => !claim.scopes.some((scope) => pathMatchesScope(file, scope)));
  const ok = violations.length === 0;

  const payload = {
    ok,
    agent,
    task,
    checkedDir: checkDir,
    diffBase: diffBaseRef,
    scopes: claim.scopes.map(formatScopeLabel),
    touchedFiles: touched,
    violations,
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (ok) {
    console.log(
      `check-diff OK: ${touched.length} touched file(s) all within [${payload.scopes.join(', ')}].`
    );
  } else {
    console.error(`VIOLATION: ${violations.length} file(s) outside claimed scope [${payload.scopes.join(', ')}]:`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
  }

  return ok ? EXIT_OK : EXIT_CONFLICT;
}

function handleLockMerge(ctx, opts) {
  const agent = opts.single.agent;
  if (!agent) {
    throw new CliError('lock-merge requires --agent <name>.');
  }
  const task = opts.single.task || null;
  const ttlMinutes = opts.single.ttl !== undefined
    ? parseMinutes(opts.single.ttl, '--ttl')
    : DEFAULT_MERGE_TTL_MINUTES;

  const result = withStateLock(ctx.stateDir, (state) => {
    const nowMs = Date.now();
    const existing = state.mergeLock;
    if (existing && !isExpired(existing.expiresAt, nowMs) && existing.agent !== agent) {
      return {
        commit: false,
        result: { ok: false, heldBy: existing },
      };
    }

    const lock = {
      agent,
      task,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMinutes * 60000).toISOString(),
      ttlMinutes,
    };
    state.mergeLock = lock;
    appendEvent(state, 'merge.lock', agent, `Acquired merge lock${task ? ` for ${task}` : ''}`);
    return { commit: true, result: { ok: true, mergeLock: lock } };
  });

  if (!result.ok) {
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(
        `CONFLICT: Merge lock held by ${result.heldBy.agent}${result.heldBy.task ? `/${result.heldBy.task}` : ''} until ${result.heldBy.expiresAt}.`
      );
    }
    return EXIT_CONFLICT;
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Merge lock acquired by ${agent} (expires ${result.mergeLock.expiresAt}).`);
  }
  return EXIT_OK;
}

function handleUnlockMerge(ctx, opts) {
  const agent = opts.single.agent;
  const force = Boolean(opts.flags.force);
  if (!agent && !force) {
    throw new CliError('unlock-merge requires --agent <name> (or --force).');
  }

  const result = withStateLock(ctx.stateDir, (state) => {
    const existing = state.mergeLock;
    if (!existing) {
      return { commit: false, result: { ok: true, released: false } };
    }
    if (!force && existing.agent !== agent) {
      return {
        commit: false,
        result: { ok: false, heldBy: existing },
      };
    }
    state.mergeLock = null;
    appendEvent(state, 'merge.unlock', agent || 'force', `Released merge lock (was ${existing.agent})`);
    return { commit: true, result: { ok: true, released: true, previousHolder: existing.agent } };
  });

  if (!result.ok) {
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`CONFLICT: Merge lock belongs to ${result.heldBy.agent}; pass --force only if abandoned.`);
    }
    return EXIT_CONFLICT;
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.released ? 'Merge lock released.' : 'Merge lock was already free.');
  }
  return EXIT_OK;
}

function handleDecide(ctx, opts) {
  const agent = opts.single.agent;
  const title = opts.single.title;
  const details = opts.single.details;
  if (!agent || !title || !details) {
    throw new CliError('decide requires --agent <name>, --title "...", and --details "...".');
  }
  const area = opts.single.area ? formatScopeLabel(normalizeScopePath(opts.single.area, ctx.worktreeRoot)) : null;

  const decision = withStateLock(ctx.stateDir, (state) => {
    const entry = {
      id: `dec-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      at: new Date().toISOString(),
      agent,
      area,
      title,
      details,
    };
    pushBounded(state.decisions, entry, MAX_DECISIONS);
    appendEvent(state, 'decision.add', agent, title);
    return { commit: true, result: entry };
  });

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, decision }, null, 2));
  } else {
    console.log(`Logged decision ${decision.id}: ${decision.title}`);
  }
  return EXIT_OK;
}

function handleDecisions(ctx, opts) {
  const limit = opts.single.limit !== undefined ? parsePositiveInt(opts.single.limit, '--limit') : 20;
  const decisions = withStateLock(ctx.stateDir, (state) => ({
    commit: false,
    result: state.decisions.slice(-limit),
  }));

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, decisions }, null, 2));
  } else if (decisions.length === 0) {
    console.log('No decisions logged.');
  } else {
    for (const d of decisions) {
      console.log(`[${d.at}] ${d.agent}${d.area ? ` (${d.area})` : ''}: ${d.title}`);
      console.log(`  ${d.details}`);
    }
  }
  return EXIT_OK;
}

function handleComplete(ctx, opts) {
  const agent = opts.single.agent;
  const task = opts.single.task;
  const summary = opts.single.summary;
  if (!agent || !task || !summary) {
    throw new CliError('complete requires --agent <name>, --task <id>, and --summary "...".');
  }

  const res = withStateLock(ctx.stateDir, (state) => {
    const key = claimKey(agent, task);
    const existing = state.claims[key];
    const savedWt = state.worktrees[key];
    const handoff = {
      id: `ho-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      at: new Date().toISOString(),
      agent,
      task,
      scopes: existing ? existing.scopes.map(formatScopeLabel) : [],
      branch: existing?.branch || savedWt?.branch || null,
      summary,
      verified: opts.single.verified || '',
      next: opts.single.next || '',
    };
    pushBounded(state.handoffs, handoff, MAX_HANDOFFS);
    if (existing) {
      delete state.claims[key];
    }
    if (state.mergeLock && state.mergeLock.agent === agent && (!state.mergeLock.task || state.mergeLock.task === task)) {
      state.mergeLock = null;
    }
    appendEvent(state, 'task.complete', agent, `${task}: ${summary}`);
    return { commit: true, result: { handoff, claimReleased: Boolean(existing) } };
  });

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  } else {
    console.log(`Completed ${agent}/${task}${res.claimReleased ? ' (claim released)' : ''}: ${summary}`);
  }
  return EXIT_OK;
}

function handleHandoffs(ctx, opts) {
  const limit = opts.single.limit !== undefined ? parsePositiveInt(opts.single.limit, '--limit') : 10;
  const handoffs = withStateLock(ctx.stateDir, (state) => ({
    commit: false,
    result: state.handoffs.slice(-limit),
  }));

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, handoffs }, null, 2));
  } else if (handoffs.length === 0) {
    console.log('No handoffs logged.');
  } else {
    for (const h of handoffs) {
      console.log(`[${h.at}] ${h.agent}/${h.task}: ${h.summary}`);
      if (h.verified) console.log(`  verified: ${h.verified}`);
      if (h.next) console.log(`  next: ${h.next}`);
    }
  }
  return EXIT_OK;
}

function handlePrune(ctx, opts) {
  const res = withStateLock(ctx.stateDir, (state) => {
    const nowMs = Date.now();
    const removedClaims = [];
    for (const [k, c] of Object.entries(state.claims)) {
      if (isExpired(c.expiresAt, nowMs)) {
        removedClaims.push(`${c.agent}/${c.task}`);
        delete state.claims[k];
      }
    }
    let removedMergeLock = false;
    if (state.mergeLock && isExpired(state.mergeLock.expiresAt, nowMs)) {
      state.mergeLock = null;
      removedMergeLock = true;
    }
    if (removedClaims.length > 0 || removedMergeLock) {
      appendEvent(
        state,
        'ledger.prune',
        'system',
        `Pruned ${removedClaims.length} stale claim(s)${removedMergeLock ? ' and stale merge lock' : ''}`
      );
    }
    return {
      commit: removedClaims.length > 0 || removedMergeLock,
      result: { ok: true, removedClaims, removedMergeLock },
    };
  });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `Pruned ${res.removedClaims.length} stale claim(s)${res.removedMergeLock ? ' + stale merge lock' : ''}.`
    );
  }
  return EXIT_OK;
}

function parseCliArgs(argv) {
  const booleanFlags = new Set([
    'json',
    'stale-only',
    'takeover-stale',
    'force',
    'delete-branch',
    'append',
    'replace',
    'help',
    'h',
  ]);
  const multiFlags = new Set(['scope']);
  const singleFlags = new Set([
    'cwd',
    'state-dir',
    'agent',
    'task',
    'summary',
    'ttl',
    'branch',
    'worktree',
    'mode',
    'base',
    'path',
    'title',
    'details',
    'area',
    'limit',
    'verified',
    'next',
  ]);

  const positionals = [];
  const flags = {};
  const single = {};
  const scopes = [];

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (tok.startsWith('-') && !tok.startsWith('--')) {
      throw new CliError(`Unknown short flag "${tok}". Use full --flag names (or -h / --help).`);
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }

    const eqIdx = tok.indexOf('=');
    const name = eqIdx >= 0 ? tok.slice(2, eqIdx) : tok.slice(2);
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : null;

    if (booleanFlags.has(name)) {
      flags[name] = inlineVal !== null ? inlineVal !== 'false' : true;
      continue;
    }

    if (multiFlags.has(name)) {
      if (inlineVal !== null) {
        scopes.push(inlineVal);
      } else {
        let consumed = 0;
        while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          i += 1;
          scopes.push(argv[i]);
          consumed += 1;
        }
        if (consumed === 0) {
          throw new CliError(`Flag --${name} requires at least one value.`);
        }
      }
      continue;
    }

    if (singleFlags.has(name)) {
      if (inlineVal !== null) {
        single[name] = inlineVal;
      } else {
        if (i + 1 >= argv.length) {
          throw new CliError(`Flag --${name} requires a value.`);
        }
        i += 1;
        single[name] = argv[i];
      }
      continue;
    }

    throw new CliError(`Unknown flag --${name}.`);
  }

  return {
    positionals,
    flags,
    single,
    scopes,
    json: Boolean(flags.json),
  };
}

function printHelp() {
  console.log(`multi-agent-collab CLI (collab.mjs)

Usage:
  node collab.mjs <command> [options]

Commands:
  status [--stale-only]
  claim --agent <name> --task <id> --scope <p1> [p2 ...] [--replace] [--summary "..."] [--ttl <min>] [--mode worktree|shared] [--takeover-stale]
  renew --agent <name> --task <id> [--ttl <min>]
  release --agent <name> --task <id> [--force]
  worktree create --agent <name> --task <id> [--base <ref>] [--path <dir>] [--branch <name>]
  worktree remove --agent <name> --task <id> [--path <dir>] [--force] [--delete-branch]
  worktree list
  check-diff --agent <name> --task <id> [--base <ref>]
  lock-merge --agent <name> [--task <id>] [--ttl <min>]
  unlock-merge --agent <name> [--force]
  decide --agent <name> --title "..." --details "..." [--area <scope>]
  decisions [--limit <n>]
  complete --agent <name> --task <id> --summary "..." [--verified "..."] [--next "..."]
  handoffs [--limit <n>]
  prune

Global options:
  --cwd <dir>         Target repository/workspace directory
  --state-dir <dir>   Override shared ledger directory
  --json              Machine-readable JSON output
`);
}

function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const cmd = opts.positionals[0];

    if (opts.flags.help || !cmd) {
      printHelp();
      process.exit(cmd ? EXIT_OK : EXIT_ERROR);
    }

    const ctx = resolveProjectContext(opts.single.cwd, opts.single['state-dir']);
    let code = EXIT_OK;

    switch (cmd) {
      case 'status':
        code = handleStatus(ctx, opts);
        break;
      case 'claim':
        code = handleClaim(ctx, opts);
        break;
      case 'renew':
        code = handleRenew(ctx, opts);
        break;
      case 'release':
        code = handleRelease(ctx, opts);
        break;
      case 'worktree': {
        const sub = opts.positionals[1];
        if (!sub) {
          throw new CliError('worktree requires a subcommand: create, remove, or list.');
        }
        code = handleWorktree(ctx, sub, opts);
        break;
      }
      case 'check-diff':
        code = handleCheckDiff(ctx, opts);
        break;
      case 'lock-merge':
        code = handleLockMerge(ctx, opts);
        break;
      case 'unlock-merge':
        code = handleUnlockMerge(ctx, opts);
        break;
      case 'decide':
        code = handleDecide(ctx, opts);
        break;
      case 'decisions':
        code = handleDecisions(ctx, opts);
        break;
      case 'complete':
        code = handleComplete(ctx, opts);
        break;
      case 'handoffs':
        code = handleHandoffs(ctx, opts);
        break;
      case 'prune':
        code = handlePrune(ctx, opts);
        break;
      default:
        throw new CliError(`Unknown command "${cmd}". Run with --help for usage.`);
    }

    process.exit(code);
  } catch (err) {
    const exitCode = err instanceof CliError ? err.exitCode : EXIT_ERROR;
    const msg = err?.message || String(err);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.error(`ERROR: ${msg}`);
    }
    process.exit(exitCode);
  }
}

main();
