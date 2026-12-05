import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SKILL_DIR = path.join(ROOT_DIR, 'skills', 'multi-agent-collab');
const COLLAB_CLI = path.join(SKILL_DIR, 'scripts', 'collab.mjs');
const GUARD_CLI = path.join(SKILL_DIR, 'scripts', 'guard.mjs');
const INSTALL_CLI = path.join(ROOT_DIR, 'install.mjs');

const tempDirs = [];

function makeTempDir(prefix = 'mac-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCollab(args, cwd) {
  const res = spawnSync(process.execPath, [COLLAB_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  let parsed = null;
  if (args.includes('--json') && res.stdout.trim()) {
    parsed = JSON.parse(res.stdout);
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: parsed };
}

function spawnCollabAsync(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COLLAB_CLI, ...args], {
      cwd,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function initGitRepo(dir) {
  const run = (args, cwd = dir) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'auth', 'login.ts'), 'export const login = () => true;\n');
  fs.writeFileSync(path.join(dir, 'src', 'ui', 'button.tsx'), 'export const Button = () => null;\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
  run(['add', '.']);
  run(['commit', '-m', 'Initial commit']);
  return run;
}

test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup on Windows.
    }
  }
});

test('1. Basic lifecycle: status -> claim -> renew -> decide -> complete -> handoffs/decisions', () => {
  const dir = makeTempDir('mac-life-');
  const st0 = runCollab(['status', '--json'], dir);
  assert.equal(st0.status, 0);
  assert.equal(st0.json.activeClaims.length, 0);

  const cl = runCollab(
    ['claim', '--agent', 'claude', '--task', 'api', '--scope', 'src/api/', '--summary', 'Build API', '--json'],
    dir
  );
  assert.equal(cl.status, 0);
  assert.equal(cl.json.ok, true);
  assert.deepEqual(cl.json.claim.scopes, ['src/api']);

  const rn = runCollab(['renew', '--agent', 'claude', '--task', 'api', '--ttl', '60', '--json'], dir);
  assert.equal(rn.status, 0);
  assert.equal(rn.json.claim.ttlMinutes, 60);

  const dec = runCollab(
    [
      'decide',
      '--agent',
      'claude',
      '--area',
      'src/api/',
      '--title',
      'Use JSON responses',
      '--details',
      'All endpoints return application/json.',
      '--json',
    ],
    dir
  );
  assert.equal(dec.status, 0);

  const comp = runCollab(
    [
      'complete',
      '--agent',
      'claude',
      '--task',
      'api',
      '--summary',
      'API done',
      '--verified',
      'npm test ok',
      '--next',
      'Wire frontend',
      '--json',
    ],
    dir
  );
  assert.equal(comp.status, 0);
  assert.equal(comp.json.claimReleased, true);

  const decs = runCollab(['decisions', '--json'], dir);
  assert.equal(decs.json.decisions.length, 1);
  assert.equal(decs.json.decisions[0].title, 'Use JSON responses');

  const hos = runCollab(['handoffs', '--json'], dir);
  assert.equal(hos.json.handoffs.length, 1);
  assert.equal(hos.json.handoffs[0].summary, 'API done');

  const st1 = runCollab(['status', '--json'], dir);
  assert.equal(st1.json.activeClaims.length, 0);
});

test('2. Collision shield: exact, case-insensitive, directory-to-file, glob precision, and whole-repo', () => {
  const dir = makeTempDir('mac-collide-');

  // Exact & case-insensitive file collision
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 't1', '--scope', 'src/Auth.ts'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't2', '--scope', 'src/auth.ts'], dir).status, 2);

  // Non-overlapping sibling prefix must NOT falsely collide (src/auth vs src/auth-admin)
  assert.equal(runCollab(['claim', '--agent', 'antigravity', '--task', 't3', '--scope', 'src/auth/'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't4', '--scope', 'src/auth-admin/'], dir).status, 0);

  // Directory-to-file & reverse collisions
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't5', '--scope', 'src/auth/login.ts'], dir).status, 2);
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 't6', '--scope', 'src/ui/button.tsx'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't7', '--scope', 'src/ui/'], dir).status, 2);

  // Disjoint globs in same folder allowed; overlapping globs blocked
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 't8', '--scope', 'lib/*.test.ts'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't9', '--scope', 'lib/*.spec.ts'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'antigravity', '--task', 't10', '--scope', 'lib/app.ts'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't11', '--scope', 'lib/*.ts'], dir).status, 2);

  // Whole-repo claim overlaps existing active claims
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 't12', '--scope', '.'], dir).status, 2);
});

test('3. Parallel concurrency race test: 4 simultaneous processes claiming identical scope', async () => {
  const dir = makeTempDir('mac-race-');
  const agents = ['claude', 'antigravity', 'codex', 'claude-2'];
  const results = await Promise.all(
    agents.map((agent) =>
      spawnCollabAsync(
        ['claim', '--agent', agent, '--task', 'race', '--scope', 'src/core/engine.ts', '--json'],
        dir
      )
    )
  );

  const successes = results.filter((r) => r.status === 0);
  const conflicts = results.filter((r) => r.status === 2);
  assert.equal(successes.length, 1, `Expected 1 winner, got ${JSON.stringify(results)}`);
  assert.equal(conflicts.length, 3, `Expected 3 conflicts, got ${JSON.stringify(results)}`);

  const statePath = path.join(dir, '.agent-collab', 'state.json');
  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(parsed.claims).length, 1);
});

test('4. Git worktree cross-visibility, idempotent reuse, and clean git status', () => {
  const parentDir = makeTempDir('mac-wt-');
  const repoDir = path.join(parentDir, 'demo-repo');
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  const wtClaude = runCollab(['worktree', 'create', '--agent', 'claude', '--task', 'auth', '--json'], repoDir);
  assert.equal(wtClaude.status, 0);
  assert.equal(wtClaude.json.reused, false);

  // Re-running worktree create for same agent/task is idempotent
  const wtClaudeReuse = runCollab(['worktree', 'create', '--agent', 'claude', '--task', 'auth', '--json'], repoDir);
  assert.equal(wtClaudeReuse.status, 0);
  assert.equal(wtClaudeReuse.json.reused, true);

  const wtCodex = runCollab(['worktree', 'create', '--agent', 'codex', '--task', 'ui', '--json'], repoDir);
  assert.equal(wtCodex.status, 0);

  const claudeDir = wtClaude.json.path;
  const codexDir = wtCodex.json.path;

  // Claiming from mainRepoRoot after worktree create still inherits worktree & branch!
  const cClaim = runCollab(['claim', '--agent', 'claude', '--task', 'auth', '--scope', 'src/auth/', '--json'], repoDir);
  assert.equal(cClaim.status, 0);
  assert.equal(path.resolve(cClaim.json.claim.worktree), path.resolve(claudeDir));
  assert.equal(cClaim.json.claim.branch, 'agent/claude/auth');
  assert.equal(cClaim.json.claim.mode, 'worktree');

  // Codex sees Claude's claim from inside Codex's worktree
  const codexStatus = runCollab(['status', '--json'], codexDir);
  assert.equal(codexStatus.status, 0);
  assert.equal(codexStatus.json.activeClaims.length, 1);

  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 'ui', '--scope', 'src/auth/login.ts'], codexDir).status, 2);
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 'ui', '--scope', 'src/ui/'], codexDir).status, 0);

  for (const d of [repoDir, claudeDir, codexDir]) {
    const gs = spawnSync('git', ['status', '--porcelain'], { cwd: d, encoding: 'utf8', windowsHide: true });
    assert.equal(gs.stdout.trim(), '', `Expected clean git status in ${d}, got: ${gs.stdout}`);
  }
});

test('5. Boundary check (check-diff) catches uncommitted AND committed branch changes even after rebase', () => {
  const parentDir = makeTempDir('mac-diff-');
  const repoDir = path.join(parentDir, 'repo');
  fs.mkdirSync(repoDir);
  const git = initGitRepo(repoDir);

  const wt = runCollab(['worktree', 'create', '--agent', 'antigravity', '--task', 'auth', '--json'], repoDir);
  const wtDir = wt.json.path;
  assert.equal(runCollab(['claim', '--agent', 'antigravity', '--task', 'auth', '--scope', 'src/auth/'], wtDir).status, 0);

  // Another agent commits a UI change directly onto main
  fs.writeFileSync(path.join(repoDir, 'src', 'ui', 'button.tsx'), 'export const Button = () => "main-v2";\n');
  git(['add', 'src/ui/button.tsx'], repoDir);
  git(['commit', '-m', 'UI update on main'], repoDir);

  // Antigravity commits an IN-SCOPE change on its worktree branch and rebases onto main
  fs.writeFileSync(path.join(wtDir, 'src', 'auth', 'login.ts'), 'export const login = () => "auth-v2";\n');
  git(['add', 'src/auth/login.ts'], wtDir);
  git(['commit', '-m', 'Auth update'], wtDir);
  git(['rebase', 'main'], wtDir);

  // check-diff (without --base!) must include committed src/auth/login.ts AND ignore main's src/ui/button.tsx
  const okDiff = runCollab(['check-diff', '--agent', 'antigravity', '--task', 'auth', '--json'], repoDir);
  assert.equal(okDiff.status, 0, JSON.stringify(okDiff.json));
  assert.deepEqual(okDiff.json.touchedFiles, ['src/auth/login.ts']);
  assert.deepEqual(okDiff.json.violations, []);

  // Now commit an OUT-OF-SCOPE file on the worktree branch (clean working tree!)
  fs.writeFileSync(path.join(wtDir, 'package.json'), '{"name":"demo","version":"2.0.0"}\n');
  git(['add', 'package.json'], wtDir);
  git(['commit', '-m', 'Accidental out-of-scope commit'], wtDir);

  const badCommitted = runCollab(['check-diff', '--agent', 'antigravity', '--task', 'auth', '--json'], wtDir);
  assert.equal(badCommitted.status, 2);
  assert.deepEqual(badCommitted.json.violations, ['package.json']);

  // Whole-repo scope ('.') passes check-diff on all touched files
  assert.equal(runCollab(['claim', '--agent', 'antigravity', '--task', 'auth', '--scope', '.', '--replace'], wtDir).status, 0);
  const wholeRepoDiff = runCollab(['check-diff', '--agent', 'antigravity', '--task', 'auth', '--json'], wtDir);
  assert.equal(wholeRepoDiff.status, 0);
  assert.deepEqual(wholeRepoDiff.json.violations, []);
});

test('6. Hot-file guard flags package.json and caps default TTL at 15 minutes', () => {
  const dir = makeTempDir('mac-hot-');
  const res = runCollab(['claim', '--agent', 'codex', '--task', 'deps', '--scope', 'package.json', '--json'], dir);
  assert.equal(res.status, 0);
  assert.equal(res.json.claim.hot, true);
  assert.equal(res.json.claim.ttlMinutes, 15);
  assert.ok(res.json.warnings.length > 0);
});

test('7. Merge lock serialization across agents', () => {
  const dir = makeTempDir('mac-merge-');
  assert.equal(runCollab(['lock-merge', '--agent', 'claude', '--task', 'auth', '--json'], dir).status, 0);
  assert.equal(runCollab(['lock-merge', '--agent', 'antigravity', '--task', 'ui', '--json'], dir).status, 2);
  assert.equal(runCollab(['unlock-merge', '--agent', 'antigravity', '--json'], dir).status, 2);
  assert.equal(runCollab(['unlock-merge', '--agent', 'claude', '--json'], dir).status, 0);
  assert.equal(runCollab(['lock-merge', '--agent', 'antigravity', '--task', 'ui', '--json'], dir).status, 0);
});

test('8. Stale lease detection, check-diff rejection on expired claim, takeover, and prune', () => {
  const parentDir = makeTempDir('mac-stale-');
  const repoDir = path.join(parentDir, 'repo');
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 'old', '--scope', 'src/auth/'], repoDir).status, 0);

  const st = runCollab(['status', '--json'], repoDir);
  const statePath = path.join(st.json.stateDir, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.claims['claude::old'].expiresAt = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  // Expired claim must fail check-diff with exit 2
  const expiredDiff = runCollab(['check-diff', '--agent', 'claude', '--task', 'old', '--json'], repoDir);
  assert.equal(expiredDiff.status, 2);
  assert.equal(expiredDiff.json.expired, true);

  // Normal overlapping claim fails with exit 2 and stale=true
  const blocked = runCollab(['claim', '--agent', 'codex', '--task', 'new', '--scope', 'src/auth/', '--json'], repoDir);
  assert.equal(blocked.status, 2);
  assert.equal(blocked.json.conflicts[0].stale, true);

  // Takeover succeeds
  const takeover = runCollab(
    ['claim', '--agent', 'codex', '--task', 'new', '--scope', 'src/auth/', '--takeover-stale', '--json'],
    repoDir
  );
  assert.equal(takeover.status, 0);
  assert.equal(takeover.json.takenOverStale.length, 1);

  // Prune cleans expired entries
  const state2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state2.claims['codex::new'].expiresAt = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(statePath, JSON.stringify(state2, null, 2));

  const pruned = runCollab(['prune', '--json'], repoDir);
  assert.equal(pruned.status, 0);
  assert.deepEqual(pruned.json.removedClaims, ['codex/new']);
});

test('9. Non-Git subdirectory discovery, OS absolute scope normalization, and safe scope append/replace', () => {
  const dir = makeTempDir('mac-nongit-');
  const subDir = path.join(dir, 'packages', 'web');
  fs.mkdirSync(subDir, { recursive: true });

  // Claim from root
  const absAuthPath = path.join(dir, 'packages', 'web', 'src');
  const c1 = runCollab(['claim', '--agent', 'claude', '--task', 'web', '--scope', absAuthPath, '--json'], dir);
  assert.equal(c1.status, 0);
  assert.deepEqual(c1.json.claim.scopes, ['packages/web/src']);

  // Running from nested subdirectory in non-Git project discovers parent .agent-collab!
  const subStatus = runCollab(['status', '--json'], subDir);
  assert.equal(subStatus.status, 0);
  assert.equal(subStatus.json.activeClaims.length, 1);

  // Re-claiming same active task appends scope by default instead of dropping previous scope
  const c2 = runCollab(['claim', '--agent', 'claude', '--task', 'web', '--scope', 'shared/types.ts', '--json'], subDir);
  assert.equal(c2.status, 0);
  assert.deepEqual(c2.json.claim.scopes, ['packages/web/src', 'shared/types.ts']);

  // Passing --replace explicitly narrows scope
  const c3 = runCollab(
    ['claim', '--agent', 'claude', '--task', 'web', '--scope', 'shared/types.ts', '--replace', '--json'],
    subDir
  );
  assert.equal(c3.status, 0);
  assert.deepEqual(c3.json.claim.scopes, ['shared/types.ts']);

  // Outside-repo absolute path is rejected
  const outside = makeTempDir('mac-outside-');
  const badAbs = runCollab(['claim', '--agent', 'claude', '--task', 'bad', '--scope', outside], dir);
  assert.equal(badAbs.status, 1);
});

test('10. Installer idempotency, parity check, and Open Agent Skills / Codex schema compliance', () => {
  const projDir = makeTempDir('mac-inst-');
  const r1 = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--target', 'project', projDir, '--with-instructions'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r1.status, 0, r1.stderr);

  const r2 = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--with-instructions', '--target=project', projDir],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r2.status, 0, r2.stderr);

  const agentsMd = fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8');
  const claudeMd = fs.readFileSync(path.join(projDir, 'CLAUDE.md'), 'utf8');
  assert.equal(agentsMd.match(/<!-- multi-agent-collab:start -->/g)?.length, 1);
  assert.equal(claudeMd.match(/<!-- multi-agent-collab:start -->/g)?.length, 1);

  const chk = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--check', '--target', 'project', projDir, '--with-instructions'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);

  // Validate SKILL.md and agents/openai.yaml constraints across platforms
  const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const fmMatch = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, 'SKILL.md must start with YAML frontmatter');
  assert.match(fmMatch[1], /^name:\s*multi-agent-collab\s*$/m);
  const descOnly = fmMatch[1].replace(/^name:.*$/m, '').replace(/^\s*description:\s*[>|][-+]?\s*/m, '').trim();
  assert.ok(descOnly.length > 20 && descOnly.length <= 1024, 'Description length must be 21..1024 chars');
  assert.ok(!descOnly.includes('<') && !descOnly.includes('>'), 'Description value must not contain < or >');

  const openaiYaml = fs.readFileSync(path.join(SKILL_DIR, 'agents', 'openai.yaml'), 'utf8');
  const shortDescMatch = openaiYaml.match(/short_description:\s*"([^"]+)"/);
  assert.ok(shortDescMatch, 'openai.yaml must define quoted short_description');
  assert.ok(
    shortDescMatch[1].length >= 25 && shortDescMatch[1].length <= 64,
    `short_description length (${shortDescMatch[1].length}) must be 25..64 chars`
  );
  assert.match(openaiYaml, /default_prompt:\s*"[^"]*\$multi-agent-collab[^"]*"/);
});

test('11. Antigravity PreToolUse and SessionStart hard-enforcement hooks', () => {
  const dir = makeTempDir('mac-agy-guard-');
  const outsideFile = path.join(makeTempDir('mac-agy-out-'), 'note.md');
  const targetFile = path.join(dir, 'src', 'auth.ts');

  const runAgyGuard = (event, payload) =>
    spawnSync(process.execPath, [GUARD_CLI, '--platform', 'antigravity', '--event', event], {
      cwd: dir,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      windowsHide: true,
    });

  // Unclaimed workspace file is DENIED
  const denied = runAgyGuard('PreToolUse', {
    cwd: dir,
    toolCall: { name: 'edit_file', args: { Path: targetFile } },
  });
  assert.equal(denied.status, 0);
  assert.equal(JSON.parse(denied.stdout).decision, 'deny');

  // File outside workspace (e.g. Obsidian vault / artifacts) is ALWAYS ALLOWED
  const outside = runAgyGuard('PreToolUse', {
    cwd: dir,
    toolCall: { name: 'write_file', args: { Path: outsideFile } },
  });
  assert.equal(outside.status, 0);
  assert.equal(JSON.parse(outside.stdout).decision, 'allow');

  // Claimed by antigravity -> ALLOWED
  assert.equal(runCollab(['claim', '--agent', 'antigravity', '--task', 'auth', '--scope', 'src/auth.ts'], dir).status, 0);
  const allowed = runAgyGuard('PreToolUse', {
    cwd: dir,
    toolCall: { name: 'edit_file', args: { Path: targetFile } },
  });
  assert.equal(allowed.status, 0);
  assert.equal(JSON.parse(allowed.stdout).decision, 'allow');

  // Claimed by another agent (claude) -> DENIED for antigravity
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 'ui', '--scope', 'src/ui/'], dir).status, 0);
  const blockedOther = runAgyGuard('PreToolUse', {
    cwd: dir,
    toolCall: { name: 'write_file', args: { Path: path.join(dir, 'src', 'ui', 'modal.tsx') } },
  });
  assert.equal(blockedOther.status, 0);
  assert.equal(JSON.parse(blockedOther.stdout).decision, 'deny');
  assert.match(JSON.parse(blockedOther.stdout).reason, /claude\/ui/);

  // SessionStart injects active claim summary
  const sess = runAgyGuard('SessionStart', { cwd: dir });
  assert.equal(sess.status, 0);
  const sessJson = JSON.parse(sess.stdout);
  assert.ok(Array.isArray(sessJson.injectSteps) && sessJson.injectSteps.length === 1);
  assert.match(sessJson.injectSteps[0].systemMessage.systemMessage, /2 active claim/);
});

test('12. Claude Code PreToolUse hard-enforcement hook blocks with exit code 2', () => {
  const dir = makeTempDir('mac-claude-guard-');
  const targetFile = path.join(dir, 'src', 'api.ts');

  const runClaudeGuard = (filePath) =>
    spawnSync(process.execPath, [GUARD_CLI, '--platform', 'claude', '--event', 'PreToolUse'], {
      cwd: dir,
      input: JSON.stringify({ cwd: dir, tool_name: 'Edit', tool_input: { file_path: filePath } }),
      encoding: 'utf8',
      windowsHide: true,
    });

  // Unclaimed -> exit 2 with actionable stderr
  const r1 = runClaudeGuard(targetFile);
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /claim --agent claude/);

  // Owned by codex -> exit 2 naming codex
  assert.equal(runCollab(['claim', '--agent', 'codex', '--task', 'api', '--scope', 'src/api.ts'], dir).status, 0);
  const r2 = runClaudeGuard(targetFile);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /codex\/api/);

  // Release codex, claim as claude -> exit 0
  assert.equal(runCollab(['release', '--agent', 'codex', '--task', 'api'], dir).status, 0);
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 'api', '--scope', 'src/api.ts'], dir).status, 0);
  const r3 = runClaudeGuard(targetFile);
  assert.equal(r3.status, 0);
});

test('13. Git pre-commit hook blocks conflicting and out-of-scope commits', () => {
  const parentDir = makeTempDir('mac-precommit-');
  const repoDir = path.join(parentDir, 'repo');
  fs.mkdirSync(repoDir);
  const git = initGitRepo(repoDir);

  // Install skill + hooks into repoDir
  const inst = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--target', 'project', repoDir, '--with-instructions', '--with-hooks'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(inst.status, 0, inst.stderr);

  // Claude claims src/auth/ in a worktree
  const wtClaude = runCollab(['worktree', 'create', '--agent', 'claude', '--task', 'auth', '--json'], repoDir);
  assert.equal(wtClaude.status, 0);
  assert.equal(runCollab(['claim', '--agent', 'claude', '--task', 'auth', '--scope', 'src/auth/'], wtClaude.json.path).status, 0);

  // Another developer/agent on main tries to commit src/auth/login.ts -> BLOCKED by pre-commit!
  fs.writeFileSync(path.join(repoDir, 'src', 'auth', 'login.ts'), 'export const login = () => "collision";\n');
  git(['add', 'src/auth/login.ts'], repoDir);
  const blockedCommit = spawnSync('git', ['commit', '-m', 'Should be blocked'], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(blockedCommit.status, 0);
  assert.match(blockedCommit.stderr, /claude\/auth/);

  // Inside Claude's worktree, staging an OUT-OF-SCOPE file (src/ui/button.tsx) -> BLOCKED!
  fs.writeFileSync(path.join(wtClaude.json.path, 'src', 'ui', 'button.tsx'), 'export const Button = () => "bad";\n');
  git(['add', 'src/ui/button.tsx'], wtClaude.json.path);
  const outOfScopeCommit = spawnSync('git', ['commit', '-m', 'Out of scope'], {
    cwd: wtClaude.json.path,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(outOfScopeCommit.status, 0);
  assert.match(outOfScopeCommit.stderr, /outside your active claim scope/);

  // Unstage out-of-scope file, stage IN-SCOPE file -> ALLOWED!
  git(['reset', 'HEAD', '--', 'src/ui/button.tsx'], wtClaude.json.path);
  fs.writeFileSync(path.join(wtClaude.json.path, 'src', 'auth', 'login.ts'), 'export const login = () => "ok";\n');
  git(['add', 'src/auth/login.ts'], wtClaude.json.path);
  const okCommit = spawnSync('git', ['commit', '-m', 'In scope auth fix'], {
    cwd: wtClaude.json.path,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(okCommit.status, 0, okCommit.stderr);
});

test('14. Installer --with-hooks preserves existing user settings/hooks and passes --check', () => {
  const projDir = makeTempDir('mac-hooks-inst-');
  initGitRepo(projDir);

  // Pre-seed user settings & pre-commit hook
  fs.mkdirSync(path.join(projDir, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(projDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '.agents', 'hooks.json'), JSON.stringify({ 'my-linter': { enabled: true } }, null, 2));
  fs.writeFileSync(path.join(projDir, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: {} }, null, 2));
  const hookFile = path.join(projDir, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hookFile), { recursive: true });
  fs.writeFileSync(hookFile, '#!/bin/sh\necho "existing hook"\n');

  // Install twice to test idempotency
  for (let i = 0; i < 2; i += 1) {
    const r = spawnSync(
      process.execPath,
      [INSTALL_CLI, '--target', 'project', projDir, '--with-instructions', '--with-hooks'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(r.status, 0, r.stderr);
  }

  const agyHooks = JSON.parse(fs.readFileSync(path.join(projDir, '.agents', 'hooks.json'), 'utf8'));
  assert.equal(agyHooks['my-linter'].enabled, true);
  assert.ok(agyHooks['multi-agent-collab'].PreToolUse);

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(projDir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.theme, 'dark');
  assert.equal(claudeSettings.hooks.PreToolUse.length, 1);

  const preCommit = fs.readFileSync(hookFile, 'utf8');
  assert.match(preCommit, /existing hook/);
  assert.equal(preCommit.match(/# multi-agent-collab:start/g)?.length, 1);

  const chk = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--check', '--target', 'project', projDir, '--with-instructions', '--with-hooks'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});
