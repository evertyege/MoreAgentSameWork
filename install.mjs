#!/usr/bin/env node
/**
 * Cross-platform installer & parity checker for multi-agent-collab.
 * Syncs the canonical skill to Antigravity, Claude Code, and OpenAI Codex
 * at either project scope or machine-global scope.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_NAME = 'multi-agent-collab';
const CANONICAL_DIR = path.join(__dirname, 'skills', SKILL_NAME);

const START_MARKER = '<!-- multi-agent-collab:start -->';
const END_MARKER = '<!-- multi-agent-collab:end -->';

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
  let check = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      help = true;
    } else if (tok === '--with-instructions') {
      withInstructions = true;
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
  return { target, projectPath, withInstructions, check, help };
}

function printUsage() {
  console.log(`multi-agent-collab installer

Usage:
  node install.mjs --target project <path> [--with-instructions]
  node install.mjs --target global
  node install.mjs --check --target project <path> [--with-instructions]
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

    process.exit(0);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

main();
