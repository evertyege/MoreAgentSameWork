# MoreAgentSameWork — `multi-agent-collab`

[![CI](https://github.com/evertyege/MoreAgentSameWork/actions/workflows/ci.yml/badge.svg)](https://github.com/evertyege/MoreAgentSameWork/actions/workflows/ci.yml)

Zero-dependency **Agent Skills (`SKILL.md`)** coordination protocol, CLI, and **hard-enforcement hook guard** that lets **Claude Code**, **Google Antigravity**, and **OpenAI Codex** work concurrently or sequentially on the same repository without file overwrites, Git conflicts, or lost context.

## Key Features

- **Hard Enforcement Hooks (`guard.mjs` + `--with-hooks`):** Do not rely on LLM memory alone. Even in long, compacted sessions, deterministic hooks physically block unclaimed or conflicting edits **before** files are modified:
  - **Antigravity (`.agents/hooks.json`):** `PreToolUse` denies `write_file`/`edit_file` on unclaimed or colliding workspace paths; `SessionStart` injects live active-claim status.
  - **Claude Code (`.claude/settings.json`):** `PreToolUse` exits with code `2` to block `Edit`/`Write`/`MultiEdit` on unclaimed or colliding files and returns the exact `collab.mjs claim` command.
  - **Git `pre-commit` Hook (Codex & all tools):** Blocks commits whose staged files overlap another agent's active claim or fall outside the committing agent's claimed scope.
- **Shared Atomic Ledger (`.git/agent-collab/state.json`):** Stored inside `git rev-parse --git-common-dir` so every Git worktree shares one live lock table without polluting `git status`, guarded by OS-level `O_CREAT | O_EXCL` file locks (`state.lock`) and atomic `rename`.
- **Git Worktree Isolation (`worktree create`):** Isolates parallel agents into dedicated worktrees (`../.worktrees/<repo>/<agent>-<task>`) and branches (`agent/<agent>/<task>`), with idempotent reuse.
- **Collision Shield (`claim`):** Reserves exact file, directory, or glob scopes before editing. Case-insensitive path matching and segment-level glob intersection reject overlapping claims with **exit code `2`**.
- **Hot-File Guard:** Automatically flags shared manifests, lockfiles, configs, schemas, migrations, and root entrypoints (`package.json`, `tsconfig.json`, `migrations/*`, etc.) as `[HOT]` with a short **15-minute** default lease.
- **Boundary Verification (`check-diff`):** Audits both uncommitted working-tree edits and committed branch changes (`baseBranch...HEAD`)—even after rebasing onto an updated `main`—to guarantee zero out-of-scope edits.
- **Serialized Integration & Handoffs (`lock-merge`, `decide`, `complete`):** Serializes merges to the target branch and records architectural decisions plus verified handoff summaries for other models.

## Installation

### Install Into a Project (Recommended: With Instructions + Hard-Enforcement Hooks)
Syncs `.agents/skills/multi-agent-collab` (Antigravity & Codex) and `.claude/skills/multi-agent-collab` (Claude Code), adds coordination pointers to `AGENTS.md` and `CLAUDE.md`, and wires `.agents/hooks.json`, `.claude/settings.json`, and `.git/hooks/pre-commit`:

```bash
node install.mjs --target project /path/to/repo --with-instructions --with-hooks
```

### Install Globally (All Projects)
Installs into `~/.gemini/config/skills`, `~/.claude/skills`, `~/.codex/skills`, and `~/.agents/skills`:

```bash
node install.mjs --target global
```

### Verify Parity (`--check`)
Checks SHA-256 parity across all installed skill copies, snippets, and hook configs:

```bash
node install.mjs --check --target project /path/to/repo --with-instructions --with-hooks
node install.mjs --check --target global
```

### Enforcement Policy Controls
- `AGENT_COLLAB_POLICY=require-claim` (default for `PreToolUse` hooks): blocks edits until the agent holds an active claim covering the target file.
- `AGENT_COLLAB_POLICY=conflict-only` (default for Git `pre-commit`): allows solo edits/commits when free, while still blocking any conflict with another agent's active claim or out-of-scope edits on a claimed task.
- `AGENT_COLLAB_GUARD=0`: emergency bypass for a single command.

## Example Parallel Workflow (Claude + Antigravity + Codex)

```bash
# 1. Inspect active claims, merge locks, decisions, and handoffs
node .agents/skills/multi-agent-collab/scripts/collab.mjs status

# 2. Isolate parallel work & claim exact scope
node .claude/skills/multi-agent-collab/scripts/collab.mjs worktree create --agent claude --task auth-api
node .claude/skills/multi-agent-collab/scripts/collab.mjs claim --agent claude --task auth-api --scope src/auth/ tests/auth/

# 3. Another agent claims a disjoint scope in parallel (overlapping paths exit 2)
node .agents/skills/multi-agent-collab/scripts/collab.mjs worktree create --agent codex --task login-ui
node .agents/skills/multi-agent-collab/scripts/collab.mjs claim --agent codex --task login-ui --scope src/components/login/

# 4. Verify boundaries, serialize merge, and publish handoff
node .claude/skills/multi-agent-collab/scripts/collab.mjs check-diff --agent claude --task auth-api
node .claude/skills/multi-agent-collab/scripts/collab.mjs lock-merge --agent claude --task auth-api
# (rebase/merge + run project tests)
node .claude/skills/multi-agent-collab/scripts/collab.mjs unlock-merge --agent claude
node .claude/skills/multi-agent-collab/scripts/collab.mjs complete --agent claude --task auth-api --summary "JWT refresh endpoint ready" --verified "npm test passed"
```

## Running Tests

Verified on Ubuntu, macOS, and Windows via GitHub Actions:

```bash
npm test
```

## License

[MIT](./LICENSE)
