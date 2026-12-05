# MoreAgentSameWork — `multi-agent-collab`

Zero-dependency **Agent Skills (`SKILL.md`)** coordination protocol and CLI that lets **Claude Code**, **Google Antigravity**, and **OpenAI Codex** work concurrently or sequentially on the same repository without file overwrites, Git conflicts, or lost context.

## Key Features

- **Shared Atomic Ledger (`.git/agent-collab/state.json`):** Stored inside `git rev-parse --git-common-dir` so every Git worktree shares one live lock table without polluting `git status`, guarded by OS-level `O_CREAT | O_EXCL` file locks (`state.lock`) and atomic `rename`.
- **Git Worktree Isolation (`worktree create`):** Isolates parallel agents into dedicated worktrees (`../.worktrees/<repo>/<agent>-<task>`) and branches (`agent/<agent>/<task>`), with idempotent reuse.
- **Collision Shield (`claim`):** Reserves exact file, directory, or glob scopes before editing. Case-insensitive path matching and segment-level glob intersection reject overlapping claims with **exit code `2`**.
- **Hot-File Guard:** Automatically flags shared manifests, lockfiles, configs, schemas, migrations, and root entrypoints (`package.json`, `tsconfig.json`, `migrations/*`, etc.) as `[HOT]` with a short **15-minute** default lease.
- **Boundary Verification (`check-diff`):** Audits both uncommitted working-tree edits and committed branch changes (`baseBranch...HEAD`)—even after rebasing onto an updated `main`—to guarantee zero out-of-scope edits.
- **Serialized Integration & Handoffs (`lock-merge`, `decide`, `complete`):** Serializes merges to the target branch and records architectural decisions plus verified handoff summaries for other models.

## Installation

### Install Into a Project
Syncs `.agents/skills/multi-agent-collab` (Antigravity & Codex) and `.claude/skills/multi-agent-collab` (Claude Code), and idempotently adds coordination pointers to `AGENTS.md` and `CLAUDE.md`:

```bash
node install.mjs --target project /path/to/repo --with-instructions
```

### Install Globally (All Projects)
Installs into `~/.gemini/config/skills`, `~/.claude/skills`, `~/.codex/skills`, and `~/.agents/skills`:

```bash
node install.mjs --target global
```

### Verify Parity (`--check`)
Checks SHA-256 parity across all installed skill copies:

```bash
node install.mjs --check --target project /path/to/repo --with-instructions
node install.mjs --check --target global
```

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

```bash
npm test
```

## License

[MIT](./LICENSE)
