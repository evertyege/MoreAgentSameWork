<!-- multi-agent-collab:start -->
## Multi-Agent Collaboration (`multi-agent-collab`)
Multiple AI agents (Claude, Antigravity, Codex) may work on this repository concurrently or sequentially.
Before planning or editing any file:
1. Activate `/multi-agent-collab` (`.claude/skills/multi-agent-collab/SKILL.md`).
2. Run `node .claude/skills/multi-agent-collab/scripts/collab.mjs status` to inspect active claims, merge locks, and recent handoffs.
3. For parallel work in Git, create an isolated worktree via `worktree create`, claim your exact file/folder scope via `claim` before editing, verify with `check-diff`, serialize merges with `lock-merge` / `unlock-merge`, and close with `complete`.
<!-- multi-agent-collab:end -->
