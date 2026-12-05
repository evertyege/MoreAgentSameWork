#!/usr/bin/env node
/**
 * multi-agent-collab Hard Enforcement Guard (guard.mjs)
 *
 * Mechanically enforces scope claims before edits or commits so agents cannot
 * bypass or forget the collaboration protocol even after context compaction.
 *
 * Supported integrations:
 *   - Antigravity:  .agents/hooks.json       (--platform antigravity --event PreToolUse|SessionStart)
 *   - Claude Code:  .claude/settings.json    (--platform claude --event PreToolUse)
 *   - Git hook:     .git/hooks/pre-commit    (--platform git --event pre-commit)
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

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
    if (parent === cur) return resolved;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function findNonGitProjectRoot(startDir) {
  const homeLower = canonicalizeFsPath(os.homedir()).toLowerCase();
  const tmpLower = canonicalizeFsPath(os.tmpdir()).toLowerCase();
  const ancestors = [];
  let cur = canonicalizeFsPath(startDir);
  while (true) {
    const curLower = cur.toLowerCase();
    if (ancestors.length > 0 && (curLower === homeLower || curLower === tmpLower)) break;
    const parent = path.dirname(cur);
    if (ancestors.length > 0 && parent === cur) break;
    ancestors.push(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const dir of ancestors) {
    if (fs.existsSync(path.join(dir, '.agent-collab'))) return dir;
  }
  for (const dir of ancestors) {
    if (fs.existsSync(path.join(dir, '.agents', 'skills')) || fs.existsSync(path.join(dir, '.claude', 'skills'))) {
      return dir;
    }
  }
  return canonicalizeFsPath(startDir);
}

function resolveProjectContext(cwdInput, explicitStateDir) {
  const cwd = canonicalizeFsPath(cwdInput || process.cwd());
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
    mainRepoRoot =
      path.basename(gitCommonDir).toLowerCase() === '.git'
        ? canonicalizeFsPath(path.dirname(gitCommonDir))
        : worktreeRoot;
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

  return { cwd, isGit, gitCommonDir, worktreeRoot, mainRepoRoot, stateDir };
}

function readStateReadOnly(stateDir) {
  const statePath = path.join(stateDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    return { version: 1, claims: {}, worktrees: {}, mergeLock: null, decisions: [], handoffs: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      version: 1,
      claims: parsed.claims && typeof parsed.claims === 'object' ? parsed.claims : {},
      worktrees: parsed.worktrees && typeof parsed.worktrees === 'object' ? parsed.worktrees : {},
      mergeLock: parsed.mergeLock ?? null,
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
      handoffs: Array.isArray(parsed.handoffs) ? parsed.handoffs : [],
    };
  } catch {
    return { version: 1, claims: {}, worktrees: {}, mergeLock: null, decisions: [], handoffs: [] };
  }
}

function isExpired(isoString, nowMs = Date.now()) {
  const ts = Date.parse(isoString);
  return !Number.isFinite(ts) || ts <= nowMs;
}

function normalizeRelPath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\/+/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return s === '.' ? '' : s;
}

function globToRegex(pattern) {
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
  return new RegExp(regex, 'i');
}

function pathMatchesScope(filePath, scope) {
  if (scope === '' || scope === '.') return true;
  const normFile = normalizeRelPath(filePath).toLowerCase();
  const normScope = normalizeRelPath(scope).toLowerCase();
  if (normScope === '') return true;
  if (normScope.includes('*') || normScope.includes('?')) {
    return globToRegex(normScope).test(normFile);
  }
  return normFile === normScope || normFile.startsWith(`${normScope}/`);
}

function agentMatches(claimAgent, callerAgent) {
  if (!claimAgent || !callerAgent) return false;
  const ca = claimAgent.toLowerCase();
  const caller = callerAgent.toLowerCase();
  return ca === caller || ca.startsWith(`${caller}-`) || caller.startsWith(`${ca}-`);
}

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function extractTargetFile(platform, payload) {
  const args =
    platform === 'antigravity'
      ? payload?.toolCall?.args || payload?.args || {}
      : payload?.tool_input || payload?.input || {};
  return (
    args.Path ||
    args.path ||
    args.TargetFile ||
    args.target_file ||
    args.file_path ||
    args.filePath ||
    null
  );
}

function toWorkspaceRelative(targetFile, worktreeRoot) {
  if (!targetFile) return null;
  const canonRoot = canonicalizeFsPath(worktreeRoot);
  const resolvedTarget = path.isAbsolute(targetFile)
    ? canonicalizeFsPath(targetFile)
    : canonicalizeFsPath(path.resolve(canonRoot, targetFile));
  const rel = path.relative(canonRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null; // Outside workspace (e.g., artifacts, Obsidian vault, temp files)
  }
  const norm = normalizeRelPath(rel);
  if (norm === '.git' || norm.startsWith('.git/') || norm === '.agent-collab' || norm.startsWith('.agent-collab/')) {
    return null; // Internal Git / ledger metadata
  }
  return norm;
}

function evaluateFileWrite(ctx, relFile, callerAgent, policy) {
  const state = readStateReadOnly(ctx.stateDir);
  const nowMs = Date.now();
  const activeClaims = Object.values(state.claims).filter((c) => !isExpired(c.expiresAt, nowMs));

  // 1. Always block if ANOTHER agent holds an active claim covering this file
  for (const claim of activeClaims) {
    if (agentMatches(claim.agent, callerAgent)) continue;
    if (claim.scopes.some((s) => pathMatchesScope(relFile, s))) {
      return {
        allow: false,
        reason: `BLOCKED by multi-agent-collab: "${relFile}" is actively claimed by ${claim.agent}/${claim.task} (expires ${claim.expiresAt}). Do not edit it; pick a disjoint scope or wait for handoff.`,
      };
    }
  }

  // 2. Allow if THIS agent holds an active claim covering this file
  const ownClaim = activeClaims.find(
    (c) => agentMatches(c.agent, callerAgent) && c.scopes.some((s) => pathMatchesScope(relFile, s))
  );
  if (ownClaim) {
    return { allow: true };
  }

  // 3. In conflict-only mode, allow unclaimed edits when no other agent conflicts
  if (policy === 'conflict-only') {
    return { allow: true };
  }

  // 4. Default require-claim policy: block unclaimed edits so agents cannot skip/forget claim
  const cliPath =
    callerAgent === 'claude'
      ? '.claude/skills/multi-agent-collab/scripts/collab.mjs'
      : '.agents/skills/multi-agent-collab/scripts/collab.mjs';
  return {
    allow: false,
    reason: `BLOCKED by multi-agent-collab: No active claim by "${callerAgent}" covers "${relFile}". Run:\n  node ${cliPath} claim --agent ${callerAgent} --task <task-id> --scope ${relFile}`,
  };
}

function handleAntigravitySessionStart(ctx) {
  const state = readStateReadOnly(ctx.stateDir);
  const nowMs = Date.now();
  const activeClaims = Object.values(state.claims).filter((c) => !isExpired(c.expiresAt, nowMs));
  const mergeLockActive = state.mergeLock && !isExpired(state.mergeLock.expiresAt, nowMs);

  const lines = [
    `[multi-agent-collab] Guard active (${activeClaims.length} active claim(s), merge lock: ${mergeLockActive ? state.mergeLock.agent : 'free'}).`,
  ];
  for (const c of activeClaims.slice(0, 5)) {
    lines.push(`- Claimed: ${c.agent}/${c.task} -> [${c.scopes.map((s) => s || '.').join(', ')}]`);
  }
  lines.push('Remember: claim your exact scope via collab.mjs before editing files (PreToolUse guard enforces active claims).');

  console.log(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: lines.join('\n'),
          },
        },
      ],
    })
  );
  process.exit(EXIT_ALLOW);
}

function handleGitPreCommit(ctx, policy) {
  if (!ctx.isGit) {
    process.exit(EXIT_ALLOW);
  }
  const stagedRes = runGit(ctx.worktreeRoot, ['diff', '--cached', '--name-only', '-z']);
  if (stagedRes.status !== 0) {
    process.exit(EXIT_ALLOW);
  }
  const stagedFiles = stagedRes.stdout
    .split('\0')
    .map((f) => normalizeRelPath(f))
    .filter((f) => f.length > 0);
  if (stagedFiles.length === 0) {
    process.exit(EXIT_ALLOW);
  }

  const state = readStateReadOnly(ctx.stateDir);
  const nowMs = Date.now();
  const activeClaims = Object.values(state.claims).filter((c) => !isExpired(c.expiresAt, nowMs));
  if (activeClaims.length === 0 && policy !== 'require-claim') {
    process.exit(EXIT_ALLOW);
  }

  const branchRes = runGit(ctx.worktreeRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const currentBranch = branchRes.status === 0 ? branchRes.stdout.trim() : null;
  const branchMatch = currentBranch ? currentBranch.match(/^agent\/([^/]+)\/(.+)$/) : null;
  const callerAgent = process.env.AGENT_COLLAB_AGENT || (branchMatch ? branchMatch[1] : null);
  const normWt = canonicalizeFsPath(ctx.worktreeRoot).toLowerCase();

  // Identify claims belonging to this worktree / branch / callerAgent
  const ownClaims = activeClaims.filter((c) => {
    if (callerAgent && agentMatches(c.agent, callerAgent)) {
      if (!branchMatch || c.task.toLowerCase() === branchMatch[2].toLowerCase()) return true;
      if (c.branch && c.branch === currentBranch) return true;
      return true;
    }
    if (c.branch && currentBranch && c.branch === currentBranch && currentBranch.startsWith('agent/')) return true;
    if (c.worktree && canonicalizeFsPath(c.worktree).toLowerCase() === normWt && ctx.worktreeRoot !== ctx.mainRepoRoot) {
      return true;
    }
    return false;
  });

  const ownSet = new Set(ownClaims.map((c) => `${c.agent}::${c.task}`));
  const otherClaims = activeClaims.filter((c) => !ownSet.has(`${c.agent}::${c.task}`));

  const errors = [];
  for (const file of stagedFiles) {
    for (const other of otherClaims) {
      if (other.scopes.some((s) => pathMatchesScope(file, s))) {
        errors.push(`"${file}" overlaps active claim ${other.agent}/${other.task} (expires ${other.expiresAt})`);
      }
    }
    if (ownClaims.length > 0) {
      const covered = ownClaims.some((c) => c.scopes.some((s) => pathMatchesScope(file, s)));
      if (!covered) {
        const label = ownClaims.map((c) => `${c.agent}/${c.task}`).join(', ');
        errors.push(`"${file}" is outside your active claim scope (${label})`);
      }
    } else if (policy === 'require-claim') {
      errors.push(`"${file}" has no active claim (AGENT_COLLAB_POLICY=require-claim)`);
    }
  }

  if (errors.length > 0) {
    console.error('BLOCKED by multi-agent-collab pre-commit guard:');
    for (const e of errors) {
      console.error(`  - ${e}`);
    }
    console.error('Claim the required scope via collab.mjs (or bypass in emergencies with --no-verify).');
    process.exit(EXIT_BLOCK);
  }

  process.exit(EXIT_ALLOW);
}

function parseArgs(argv) {
  const opts = { platform: null, event: null, policy: null, cwd: null, stateDir: null, agent: null };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--platform') opts.platform = argv[++i];
    else if (tok === '--event') opts.event = argv[++i];
    else if (tok === '--policy') opts.policy = argv[++i];
    else if (tok === '--cwd') opts.cwd = argv[++i];
    else if (tok === '--state-dir') opts.stateDir = argv[++i];
    else if (tok === '--agent') opts.agent = argv[++i];
  }
  return opts;
}

function main() {
  if (process.env.AGENT_COLLAB_GUARD === '0') {
    if (process.argv.includes('antigravity') && process.argv.includes('PreToolUse')) {
      console.log(JSON.stringify({ decision: 'allow' }));
    } else if (process.argv.includes('antigravity') && process.argv.includes('SessionStart')) {
      console.log(JSON.stringify({}));
    }
    process.exit(EXIT_ALLOW);
  }

  const opts = parseArgs(process.argv.slice(2));
  const platform = opts.platform || 'git';
  const event = opts.event || (platform === 'git' ? 'pre-commit' : 'PreToolUse');

  if (platform === 'git' && event === 'pre-commit') {
    const policy = opts.policy || process.env.AGENT_COLLAB_POLICY || 'conflict-only';
    const ctx = resolveProjectContext(opts.cwd || process.cwd(), opts.stateDir);
    handleGitPreCommit(ctx, policy);
    return;
  }

  const payload = readStdinJson();
  const payloadCwd =
    opts.cwd ||
    payload.cwd ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    path.resolve(process.cwd(), '..');
  const ctx = resolveProjectContext(payloadCwd, opts.stateDir);

  if (platform === 'antigravity' && event === 'SessionStart') {
    handleAntigravitySessionStart(ctx);
    return;
  }

  const policy = opts.policy || process.env.AGENT_COLLAB_POLICY || 'require-claim';
  const callerAgent = opts.agent || process.env.AGENT_COLLAB_AGENT || platform;
  const targetFile = extractTargetFile(platform, payload);
  const relFile = toWorkspaceRelative(targetFile, ctx.worktreeRoot);

  if (!relFile) {
    if (platform === 'antigravity') {
      console.log(JSON.stringify({ decision: 'allow' }));
    }
    process.exit(EXIT_ALLOW);
  }

  const verdict = evaluateFileWrite(ctx, relFile, callerAgent, policy);

  if (platform === 'antigravity') {
    console.log(
      JSON.stringify(verdict.allow ? { decision: 'allow' } : { decision: 'deny', reason: verdict.reason })
    );
    process.exit(EXIT_ALLOW);
  }

  // Claude Code PreToolUse contract: exit 0 allows, exit 2 blocks with stderr feedback
  if (!verdict.allow) {
    console.error(verdict.reason);
    process.exit(EXIT_BLOCK);
  }
  process.exit(EXIT_ALLOW);
}

main();
