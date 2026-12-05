# Platform Adapters: Antigravity, Codex, and Claude Code

`multi-agent-collab` follows the open **Agent Skills (`SKILL.md`)** standard so all three platforms read identical workflow rules and invoke the exact same `scripts/collab.mjs` CLI.

---

## 1. Discovery Locations

| Platform | Project-Level Skill Path | Global (Machine-Local) Skill Path | Instruction File | Explicit Trigger |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity** | `.agents/skills/multi-agent-collab/` | `~/.gemini/config/skills/multi-agent-collab/` | `AGENTS.md` or `GEMINI.md` | Automatic via description or skill mention |
| **OpenAI Codex** | `.agents/skills/multi-agent-collab/` | `~/.codex/skills/multi-agent-collab/` and `~/.agents/skills/multi-agent-collab/` | `AGENTS.md` | `$multi-agent-collab` (uses `agents/openai.yaml`) |
| **Claude Code** | `.claude/skills/multi-agent-collab/` | `~/.claude/skills/multi-agent-collab/` | `CLAUDE.md` | `/multi-agent-collab` |

> **Important:** Antigravity and Codex share `.agents/skills/` at the repository level, while Claude Code reads `.claude/skills/`. Always keep both project folders (or all global folders) synchronized via `install.mjs`.

---

## 2. Shared State Guarantee Across Platforms

Regardless of which copy of `collab.mjs` an agent executes (`.agents/skills/...`, `.claude/skills/...`, or a global `~/.codex/skills/...` install):
1. `collab.mjs` resolves the target workspace's Git common directory (`git rev-parse --git-common-dir`).
2. All platforms write to `<git-common-dir>/agent-collab/state.json` (or `<project>/.agent-collab/state.json` when not in Git), guarded by an atomic `O_CREAT | O_EXCL` file lock (`state.lock`).
3. Therefore, **Claude using `~/.claude/skills/...`**, **Codex using `.agents/skills/...`**, and **Antigravity using `~/.gemini/config/skills/...`** all read and mutate the exact same live project ledger.

---

## 3. Hard Enforcement Hooks (`scripts/guard.mjs`)

To enforce claims mechanically even across long compacted sessions, install the guard hooks with `--with-hooks`:

| Platform | Hook Config File | Enforcement Mechanism |
| :--- | :--- | :--- |
| **Antigravity** | `.agents/hooks.json` | `PreToolUse` returns `{"decision":"deny"}` before `write_file`/`edit_file` on unclaimed or conflicting workspace files; `SessionStart` injects active claim status. |
| **Claude Code** | `.claude/settings.json` | `PreToolUse` exits with code `2` before `Edit`/`Write`/`MultiEdit` on unclaimed or conflicting files and prints the required `collab.mjs claim` command to stderr. |
| **Codex & All Tools** | `.git/hooks/pre-commit` | Blocks `git commit` if any staged file overlaps another agent's active claim or falls outside the committing agent's active claim scope. |

Set `AGENT_COLLAB_POLICY=conflict-only` to allow solo unclaimed edits while still blocking cross-agent collisions, or `AGENT_COLLAB_GUARD=0` for an emergency bypass.

---

## 4. Installing and Checking Parity

From the `MoreAgentSameWork` repository root:

- **Install into any target project (creates `.agents/skills/`, `.claude/skills/`, `AGENTS.md`, `CLAUDE.md`, and hard-enforcement hooks):**
  ```bash
  node install.mjs --target project /path/to/repo --with-instructions --with-hooks
  ```
- **Install globally for Antigravity, Claude Code, and Codex:**
  ```bash
  node install.mjs --target global
  ```
- **Verify zero drift across installed copies:**
  ```bash
  node install.mjs --check --target project /path/to/repo --with-instructions --with-hooks
  node install.mjs --check --target global
  ```
