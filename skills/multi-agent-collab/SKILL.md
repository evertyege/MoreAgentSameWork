---
name: multi-agent-collab
description: >-
  Coordinate multiple AI coding agents and models (Claude, Antigravity, Codex,
  or subagents) working concurrently or sequentially on the same project without
  file overwrites, Git conflicts, or context loss. Use before starting edits on
  any multi-agent, parallel, or handoff workflow, or whenever another agent
  may be active in the repository.
---

# Multi-Agent Collaboration Protocol (`multi-agent-collab`)

Tool-agnostic coordination protocol for **Claude (Claude Code)**, **Antigravity**, and **OpenAI Codex** sharing one codebase. Every agent uses the same deterministic ledger CLI (`scripts/collab.mjs`) stored in the repository's shared Git common directory (`.git/agent-collab/`), so all worktrees and agents see identical live state without polluting `git status`.

---

## Agent Identity Convention

Always identify yourself consistently across commands:
- Claude Code: `--agent claude` (or `claude-1`, `claude-2` for parallel sessions)
- Antigravity: `--agent antigravity` (or `antigravity-1`, ...)
- OpenAI Codex: `--agent codex` (or `codex-1`, ...)
- Always pair `--agent` with a short kebab-case `--task <id>` (e.g. `auth-api`, `fix-navbar`).

Locate `collab.mjs` relative to this skill directory (for example `.agents/skills/multi-agent-collab/scripts/collab.mjs` or `.claude/skills/multi-agent-collab/scripts/collab.mjs`).

---

## Mandatory 6-Step Lifecycle

### 1. Inspect Shared Ledger First
Before planning edits or touching any file, inspect active claims, merge locks, recent decisions, and handoffs:
```bash
node <skill-dir>/scripts/collab.mjs status
```
Read recent decisions/handoffs if picking up another agent's work:
```bash
node <skill-dir>/scripts/collab.mjs decisions --limit 10
node <skill-dir>/scripts/collab.mjs handoffs --limit 5
```

### 2. Isolate Parallel Work in a Git Worktree
Whenever another agent is active or you are running parallel tasks in a Git repository, create an isolated worktree instead of sharing a working tree:
```bash
node <skill-dir>/scripts/collab.mjs worktree create --agent <agent> --task <task>
```
Run your edits, builds, and tests inside the created worktree directory. (Non-Git projects skip this step and use shared-folder mode with strict scope claims.)

### 3. Claim Exact Scope Before Editing
Claim the exact files or directories you will modify **before** writing a single line:
```bash
node <skill-dir>/scripts/collab.mjs claim \
  --agent <agent> --task <task> \
  --scope src/auth/ tests/auth/ \
  --summary "Implement JWT refresh endpoint"
```
- **Exit code `2` = hard stop (collision).** Never edit conflicting paths. Pick a disjoint scope, coordinate via handoff, or take over only genuinely expired leases (`--takeover-stale`).
- Directory scopes (`src/auth/`) cover all nested files recursively; `*` matches direct children (`src/auth/*.ts`); `**` matches across subdirectories (`src/**/*.test.ts`).
- Re-running `claim` with the same active `--agent` and `--task` **appends** new paths to your existing claim (pass `--replace` only when intentionally narrowing scope).
- Hot/shared files (`package.json`, lockfiles, `tsconfig.json`, schemas, migrations, root `index.*`) automatically receive a short **15-minute** micro-claim TTL—edit, verify, integrate, and release them immediately.

### 4. Stay in Scope, Renew Leases, Log Decisions
- Edit **only** files inside your claimed `--scope`. If you discover a needed edit outside your scope, claim it first (if free) or record it in your handoff.
- Renew before expiry on longer tasks (`renew --agent <agent> --task <task>`).
- Record cross-cutting API, schema, env, or architecture decisions immediately so other agents do not invent incompatible contracts:
```bash
node <skill-dir>/scripts/collab.mjs decide \
  --agent <agent> --area src/api/ \
  --title "Token endpoint returns 204 on logout" \
  --details "Changed POST /auth/logout to return 204 instead of 200 JSON."
```

### 5. Verify Quality and Scope Boundaries
Before integrating or handing off:
1. Run the repository's build, typecheck, lint, and test suite inside your worktree.
2. Run the boundary audit to prove zero accidental edits outside your claimed scope:
```bash
node <skill-dir>/scripts/collab.mjs check-diff --agent <agent> --task <task>
```
If `check-diff` exits `2`, revert or move out-of-scope changes before proceeding.

### 6. Serialize Integration and Publish Handoff
Serialize merges into the target branch using the merge lock so two agents never race `main`:
```bash
node <skill-dir>/scripts/collab.mjs lock-merge --agent <agent> --task <task>
# Rebase/merge onto target branch, re-run verification, then:
node <skill-dir>/scripts/collab.mjs unlock-merge --agent <agent>
```
Finish by publishing a structured handoff (which also releases your claim):
```bash
node <skill-dir>/scripts/collab.mjs complete \
  --agent <agent> --task <task> \
  --summary "Added JWT refresh endpoint and unit tests" \
  --verified "npm test (18/18 passed); check-diff clean" \
  --next "Frontend agent can wire refresh interceptor in src/client/http.ts"
```

---

## The 6 Non-Negotiable Safety Laws

1. **No destructive shared-tree Git commands:** Never run `git add -A`, `git reset --hard`, `git clean -fd`, or `git stash` in a shared working directory where another agent may have uncommitted work.
2. **Claim before edit:** Never modify a file without an active claim covering its path.
3. **Never steal active leases:** Only `--takeover-stale` after a claim's TTL has expired and no active process owns it.
4. **Hot-file micro-claims:** Keep claims on dependency manifests, lockfiles, configs, schemas, and entrypoints minimal and short-lived.
5. **Never merge unverified code:** Always pass project checks and `check-diff` before acquiring `lock-merge` or running `complete`.
6. **Shared ledger over chat memory:** Other models cannot read your chat window. Put contracts, breaking changes, and next steps into `decide` and `complete`.

---

## Reference Material (Read Only When Needed)

- Detailed conflict resolution, hot-file rules, and merge choreography: [references/protocol.md](./references/protocol.md)
- Platform discovery paths, hard-enforcement hooks (`guard.mjs`), and setup for Antigravity, Codex, and Claude Code: [references/platform-adapters.md](./references/platform-adapters.md)
- Drop-in instruction snippets: [assets/AGENTS.snippet.md](./assets/AGENTS.snippet.md) and [assets/CLAUDE.snippet.md](./assets/CLAUDE.snippet.md)
