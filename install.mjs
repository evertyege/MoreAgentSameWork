#!/usr/bin/env node
/**
 * Cross-platform installer & parity checker for multi-agent-collab.
 * Syncs the canonical skill to Antigravity, Claude Code, and OpenAI Codex
 * at either project scope or machine-global scope, and optionally wires
 * hard-enforcement hooks (.agents/hooks.json, .claude/settings.json, Git pre-commit).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_NAME = 'multi-agent-collab';
const CANONICAL_DIR = path.join(__dirname, 'skills', SKILL_NAME);

const START_MARKER = '<!-- multi-agent-collab:start -->';
const END_MARKER = '<!-- multi-agent-collab:end -->';
const HOOK_START = '# multi-agent-collab:start';
const HOOK_END = '# multi-agent-collab:end';

const AGY_PRE_TOOL_CMD =
  'node ./skills/multi-agent-collab/scripts/guard.mjs --platform antigravity --event PreToolUse';
const AGY_SESSION_START_CMD =
  'node ./skills/multi-agent-collab/scripts/guard.mjs --platform antigravity --event SessionStart';
const CLAUDE_PRE_TOOL_CMD =
  'node .claude/skills/multi-agent-collab/scripts/guard.mjs --platform claude --event PreToolUse';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function collectFiles(rootDir, rel = '') {
  const full = path.join(rootDir, rel);
  const entries = fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const entryRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectFiles(rootDir, entryRel));
    } else if (entry.isFile()) {
      files.push(entryRel);
    }
  }
  return files;
}

function pruneEmptyDirs(dir, isRoot = true) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dir, entry.name), false);
    }
  }
  if (!isRoot && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir);
  }
}

function syncSkillTree(srcDir, destDir) {
  if (path.resolve(srcDir).toLowerCase() === path.resolve(destDir).toLowerCase()) {
    throw new Error(`Destination matches canonical source directory: ${destDir}`);
  }
  const srcFiles = collectFiles(srcDir);
  if (fs.existsSync(destDir)) {
    const destFiles = collectFiles(destDir);
    const srcSet = new Set(srcFiles);
    for (const staleRel of destFiles) {
      if (!srcSet.has(staleRel)) {
        fs.unlinkSync(path.join(destDir, staleRel));
      }
    }
    pruneEmptyDirs(destDir, true);
  }
  for (const rel of srcFiles) {
    const srcFile = path.join(srcDir, rel);
    const destFile = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.copyFileSync(srcFile, destFile);
  }
  return srcFiles.length;
}

function checkSkillParity(srcDir, destDir) {
  const issues = [];
  if (!fs.existsSync(destDir)) {
    issues.push(`Missing destination directory: ${destDir}`);
    return issues;
  }

  const srcFiles = collectFiles(srcDir);
  const destFiles = collectFiles(destDir);
  const srcSet = new Set(srcFiles);
  const destSet = new Set(destFiles);

  for (const rel of srcFiles) {
    if (!destSet.has(rel)) {
      issues.push(`Missing file in ${destDir}: ${rel}`);
      continue;
    }
    if (sha256(path.join(srcDir, rel)) !== sha256(path.join(destDir, rel))) {
      issues.push(`Hash mismatch in ${destDir}: ${rel}`);
    }
  }
  for (const rel of destFiles) {
    if (!srcSet.has(rel)) {
      issues.push(`Extra unexpected file in ${destDir}: ${rel}`);
    }
  }
  return issues;
}

function checkInstructionSnippet(filePath, snippetPath) {
  const expected = fs.readFileSync(snippetPath, 'utf8').trim().replace(/\r\n/g, '\n');
  if (!fs.existsSync(filePath)) {
    return `Missing instruction file: ${filePath}`;
  }
  const content = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return `Missing multi-agent-collab marker block in ${filePath}`;
  }
  const actualBlock = content.slice(startIdx, endIdx + END_MARKER.length).trim();
  if (actualBlock !== expected) {
    return `Outdated multi-agent-collab snippet in ${filePath}`;
  }
  return null;
}

function upsertMarkedBlock(filePath, snippetPath) {
  const snippet = fs.readFileSync(snippetPath, 'utf8').trim();
  if (!snippet.includes(START_MARKER) || !snippet.includes(END_MARKER)) {
    throw new Error(`Snippet ${snippetPath} is missing marker comments.`);
  }

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `${snippet}\n`, 'utf8');
    return 'created';
  }

  const existing = fs.readFileSync(filePath, 'utf8');
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + END_MARKER.length);
    const updated = `${before}${snippet}${after}`;
    fs.writeFileSync(filePath, updated.endsWith('\n') ? updated : `${updated}\n`, 'utf8');
    return 'updated';
  }

  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(filePath, `${existing}${sep}${snippet}\n`, 'utf8');
  return 'appended';
}

function buildAntigravityHookEntry() {
  return {
    SessionStart: [
      {
        type: 'command',
        command: AGY_SESSION_START_CMD,
        timeout: 10,
      },
    ],
    PreToolUse: [
      {
        matcher: 'write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file',
        hooks: [
          {
            type: 'command',
            command: AGY_PRE_TOOL_CMD,
            timeout: 10,
          },
        ],
      },
    ],
  };
}

function buildClaudeHookEntry() {
  return {
    matcher: 'Edit|Write|MultiEdit',
    hooks: [
      {
        type: 'command',
        command: CLAUDE_PRE_TOOL_CMD,
      },
    ],
  };
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function upsertAntigravityHooks(projectRoot) {
  const hooksPath = path.join(projectRoot, '.agents', 'hooks.json');
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  const existed = fs.existsSync(hooksPath);
  const data = readJsonOrEmpty(hooksPath);
  data[SKILL_NAME] = buildAntigravityHookEntry();
  fs.writeFileSync(hooksPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return existed ? 'updated' : 'created';
}

function upsertClaudeHooks(projectRoot) {
  const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const existed = fs.existsSync(settingsPath);
  const data = readJsonOrEmpty(settingsPath);
  if (!data.hooks || typeof data.hooks !== 'object') {
    data.hooks = {};
  }
  const existingPre = Array.isArray(data.hooks.PreToolUse) ? data.hooks.PreToolUse : [];
  const filtered = existingPre.filter(
    (group) =>
      !Array.isArray(group?.hooks) ||
      !group.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('multi-agent-collab/scripts/guard.mjs'))
  );
  filtered.push(buildClaudeHookEntry());
  data.hooks.PreToolUse = filtered;
  fs.writeFileSync(settingsPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return existed ? 'updated' : 'created';
}

function upsertGitPreCommitHook(projectRoot) {
  const gitRes = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (gitRes.status !== 0 || !gitRes.stdout.trim()) {
    return 'skipped (non-git)';
  }
  const gitCommonDir = path.resolve(projectRoot, gitRes.stdout.trim());
  const hookPath = path.join(gitCommonDir, 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });

  const block = [
    HOOK_START,
    'GUARD_SCRIPT=""',
    'if [ -f ".agents/skills/multi-agent-collab/scripts/guard.mjs" ]; then',
    '  GUARD_SCRIPT=".agents/skills/multi-agent-collab/scripts/guard.mjs"',
    'elif [ -f ".claude/skills/multi-agent-collab/scripts/guard.mjs" ]; then',
    '  GUARD_SCRIPT=".claude/skills/multi-agent-collab/scripts/guard.mjs"',
    'else',
    '  COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)"',
    '  if [ -n "$COMMON_DIR" ] && [ -f "$COMMON_DIR/../.agents/skills/multi-agent-collab/scripts/guard.mjs" ]; then',
    '    GUARD_SCRIPT="$COMMON_DIR/../.agents/skills/multi-agent-collab/scripts/guard.mjs"',
    '  fi',
    'fi',
    'if [ -n "$GUARD_SCRIPT" ]; then',
    '  node "$GUARD_SCRIPT" --platform git --event pre-commit || exit $?',
    'fi',
    HOOK_END,
  ].join('\n');

  let status;
  if (!fs.existsSync(hookPath)) {
    fs.writeFileSync(hookPath, `#!/bin/sh\n${block}\n`, 'utf8');
    status = 'created';
  } else {
    const existing = fs.readFileSync(hookPath, 'utf8').replace(/\r\n/g, '\n');
    const startIdx = existing.indexOf(HOOK_START);
    const endIdx = existing.indexOf(HOOK_END);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const updated = `${existing.slice(0, startIdx)}${block}${existing.slice(endIdx + HOOK_END.length)}`;
      fs.writeFileSync(hookPath, updated.endsWith('\n') ? updated : `${updated}\n`, 'utf8');
      status = 'updated';
    } else {
      const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
      fs.writeFileSync(hookPath, `${existing}${sep}${block}\n`, 'utf8');
      status = 'appended';
    }
  }

  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // Ignore chmod limitations on Windows filesystems.
  }
  return status;
}

function checkHooksConfigured(projectRoot) {
  const issues = [];
  const agyPath = path.join(projectRoot, '.agents', 'hooks.json');
  if (!fs.existsSync(agyPath)) {
    issues.push(`Missing Antigravity hooks file: ${agyPath}`);
  } else {
    try {
      const data = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
      const entry = data[SKILL_NAME];
      const hasPre =
        Array.isArray(entry?.PreToolUse) &&
        entry.PreToolUse.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => h.command === AGY_PRE_TOOL_CMD));
      if (!hasPre) {
        issues.push(`Missing or outdated ${SKILL_NAME} PreToolUse hook in ${agyPath}`);
      }
    } catch (err) {
      issues.push(`Invalid JSON in ${agyPath}: ${err.message}`);
    }
  }

  const claudePath = path.join(projectRoot, '.claude', 'settings.json');
  if (!fs.existsSync(claudePath)) {
    issues.push(`Missing Claude Code settings file: ${claudePath}`);
  } else {
    try {
      const data = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      const pre = data?.hooks?.PreToolUse;
      const hasPre =
        Array.isArray(pre) &&
        pre.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => h.command === CLAUDE_PRE_TOOL_CMD));
      if (!hasPre) {
        issues.push(`Missing or outdated ${SKILL_NAME} PreToolUse hook in ${claudePath}`);
      }
    } catch (err) {
      issues.push(`Invalid JSON in ${claudePath}: ${err.message}`);
    }
  }

  return issues;
}

function resolveTargets(targetKind, projectPath) {
  const home = os.homedir();
  if (targetKind === 'global') {
    return [
      { label: 'Antigravity (global)', dir: path.join(home, '.gemini', 'config', 'skills', SKILL_NAME) },
      { label: 'Claude Code (global)', dir: path.join(home, '.claude', 'skills', SKILL_NAME) },
      { label: 'Codex (.codex global)', dir: path.join(home, '.codex', 'skills', SKILL_NAME) },
      { label: 'Codex/Agents (.agents global)', dir: path.join(home, '.agents', 'skills', SKILL_NAME) },
    ];
  }

  if (targetKind === 'project') {
    if (!projectPath) {
      throw new Error('--target project requires a directory path (e.g. --target project .)');
    }
    const root = path.resolve(projectPath);
    return [
      { label: 'Antigravity & Codex (.agents)', dir: path.join(root, '.agents', 'skills', SKILL_NAME) },
      { label: 'Claude Code (.claude)', dir: path.join(root, '.claude', 'skills', SKILL_NAME) },
    ];
  }

  throw new Error('Specify --target project <path> or --target global.');
}

function parseArgs(argv) {
  let target = null;
  let projectPath = null;
  let withInstructions = false;
  let withHooks = false;
  let check = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      help = true;
    } else if (tok === '--with-instructions') {
      withInstructions = true;
    } else if (tok === '--with-hooks') {
      withHooks = true;
    } else if (tok === '--check') {
      check = true;
    } else if (tok.startsWith('--target=')) {
      target = tok.slice('--target='.length);
    } else if (tok === '--target') {
      if (i + 1 >= argv.length) {
        throw new Error('--target requires "project" or "global".');
      }
      target = argv[i + 1];
      i += 1;
    } else if (!tok.startsWith('-') && !projectPath) {
      projectPath = tok;
    } else {
      throw new Error(`Unknown argument: ${tok}`);
    }
  }
  return { target, projectPath, withInstructions, withHooks, check, help };
}

function printUsage() {
  console.log(`multi-agent-collab installer

Usage:
  node install.mjs --target project <path> [--with-instructions] [--with-hooks]
  node install.mjs --target global
  node install.mjs --check --target project <path> [--with-instructions] [--with-hooks]
  node install.mjs --check --target global
`);
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || !args.target) {
      printUsage();
      process.exit(args.help ? 0 : 1);
    }

    if (!fs.existsSync(CANONICAL_DIR)) {
      throw new Error(`Canonical skill directory not found: ${CANONICAL_DIR}`);
    }

    const targets = resolveTargets(args.target, args.projectPath);

    if (args.check) {
      let allIssues = [];
      for (const t of targets) {
        const issues = checkSkillParity(CANONICAL_DIR, t.dir);
        if (issues.length === 0) {
          console.log(`OK [${t.label}]: ${t.dir}`);
        } else {
          for (const issue of issues) {
            console.error(`DRIFT [${t.label}]: ${issue}`);
          }
          allIssues = allIssues.concat(issues);
        }
      }
      if (args.withInstructions) {
        if (args.target !== 'project') {
          throw new Error('--with-instructions is only valid with --target project <path>.');
        }
        const root = path.resolve(args.projectPath);
        const agentsIssue = checkInstructionSnippet(
          path.join(root, 'AGENTS.md'),
          path.join(CANONICAL_DIR, 'assets', 'AGENTS.snippet.md')
        );
        const claudeIssue = checkInstructionSnippet(
          path.join(root, 'CLAUDE.md'),
          path.join(CANONICAL_DIR, 'assets', 'CLAUDE.snippet.md')
        );
        for (const [label, issue] of [
          ['AGENTS.md', agentsIssue],
          ['CLAUDE.md', claudeIssue],
        ]) {
          if (issue) {
            console.error(`DRIFT [${label}]: ${issue}`);
            allIssues.push(issue);
          } else {
            console.log(`OK [${label}]`);
          }
        }
      }
      if (args.withHooks) {
        if (args.target !== 'project') {
          throw new Error('--with-hooks is only valid with --target project <path>.');
        }
        const root = path.resolve(args.projectPath);
        const hookIssues = checkHooksConfigured(root);
        if (hookIssues.length === 0) {
          console.log('OK [Hooks: .agents/hooks.json & .claude/settings.json]');
        } else {
          for (const issue of hookIssues) {
            console.error(`DRIFT [Hooks]: ${issue}`);
          }
          allIssues = allIssues.concat(hookIssues);
        }
      }
      process.exit(allIssues.length === 0 ? 0 : 2);
    }

    for (const t of targets) {
      const count = syncSkillTree(CANONICAL_DIR, t.dir);
      console.log(`Synced ${count} file(s) -> [${t.label}] ${t.dir}`);
    }

    if (args.withInstructions) {
      if (args.target !== 'project') {
        throw new Error('--with-instructions is only valid with --target project <path>.');
      }
      const root = path.resolve(args.projectPath);
      const agentsStatus = upsertMarkedBlock(
        path.join(root, 'AGENTS.md'),
        path.join(CANONICAL_DIR, 'assets', 'AGENTS.snippet.md')
      );
      const claudeStatus = upsertMarkedBlock(
        path.join(root, 'CLAUDE.md'),
        path.join(CANONICAL_DIR, 'assets', 'CLAUDE.snippet.md')
      );
      console.log(`AGENTS.md (${agentsStatus}), CLAUDE.md (${claudeStatus}) in ${root}`);
    }

    if (args.withHooks) {
      if (args.target !== 'project') {
        throw new Error('--with-hooks is only valid with --target project <path>.');
      }
      const root = path.resolve(args.projectPath);
      const agyStatus = upsertAntigravityHooks(root);
      const claudeStatus = upsertClaudeHooks(root);
      const gitStatus = upsertGitPreCommitHook(root);
      console.log(
        `Hooks wired: .agents/hooks.json (${agyStatus}), .claude/settings.json (${claudeStatus}), git pre-commit (${gitStatus})`
      );
    }

    process.exit(0);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

main();
