# Multi-Agent Collaboration Protocol Reference

Detailed playbook for conflict resolution, Git worktree isolation, hot-file micro-claims, and serialized merge integration across **Claude**, **Antigravity**, and **OpenAI Codex**.

---

## 1. Worktree Mode vs. Shared-Tree Mode

### Worktree Mode (Default for Parallel Git Work)
Use isolated Git worktrees whenever two or more agents work concurrently or touch overlapping dependencies/tests:
- `worktree create --agent <agent> --task <task>` creates `../.worktrees/<repo>/<agent>-<task>` on branch `agent/<agent>/<task>`.
- Because `collab.mjs` stores `state.json` inside the repository's shared Git common directory (`git rev-parse --git-common-dir`), **every worktree reads and writes the exact same atomic ledger** while keeping `git status` clean.
- Even in separate worktrees, agents MUST still run `claim --scope ...` before editing so two agents never implement conflicting changes to the same files before merge time.

### Shared-Tree Mode (Sequential or Non-Git Projects)
Use shared-tree mode only when:
- Only one agent is actively editing at a time (sequential handoffs), OR
- The project is not yet a Git repository.

In shared-tree mode:
- **Never** run `git add -A`, `git reset --hard`, `git clean -fd`, or `git stash`.
- Always stage explicit file paths (`git add src/auth/login.ts`).
- Rely strictly on `claim` + `check-diff` (for Git repos) so you never touch another agent's uncommitted files.

---

## 2. Hot-File Discipline

Certain files sit on the critical path of every agent (package manifests, lockfiles, shared configs, database schemas, migrations, route registries, root barrels).

`collab.mjs` automatically flags these paths as `hot: true` and caps default lease TTL to **15 minutes** (instead of 45 minutes):
- `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`
- `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum`, `pyproject.toml`, `poetry.lock`, `requirements.txt`
- `tsconfig.json`, `Dockerfile`, `docker-compose.yml`, `.env.example`
- `migrations/*`, `schema.prisma`, `schema.sql`, `schema.graphql`, `routes.*`, `index.*`, `src/index.*`

**Hot-file rules:**
1. Claim the specific hot file alone or with its immediate change—never lock `package.json` for a 2-hour feature branch.
2. Make the dependency/schema edit, regenerate the lockfile if applicable, verify, integrate, and `complete` or `release` immediately.
3. Log a `decide` entry whenever a shared dependency, env var, or schema contract changes.

---

## 3. Conflict Resolution Matrix

| Situation | Exit Code / Signal | Required Action |
| :--- | :--- | :--- |
| Another agent holds an **active** overlapping claim | `claim` exits `2` | **Stop.** Do not edit those files. Choose disjoint files, wait/ask the user, or inspect `handoffs` to see if the task is already wrapping up. |
| Another agent holds an **expired (stale)** claim | `claim` exits `2` with `stale` warning | Check `status` and recent file mtimes / git commits. If truly abandoned, run `claim ... --takeover-stale` to take over cleanly. |
| You need to edit a file **outside** your claimed scope | Self-check or `check-diff` exits `2` | Run `claim --agent <agent> --task <task> --scope <extra-path>` to expand your active claim (re-claiming an active task appends non-conflicting paths automatically; pass `--replace` to overwrite). If another agent owns that path (`exit 2`), revert the extra edit and list it under `--next` in `complete`. |
| Merge lock held by another agent | `lock-merge` exits `2` | Wait briefly and re-check `status`. Only use `unlock-merge --force` if the lock has expired (`stale`) or the user explicitly instructs an override. |
| Rebase conflict during integration | `git rebase` stops | Resolve only within your claimed scope (or re-verify after resolving), run full build/tests again, and never force-push shared main branches. |

---

## 4. Verification & Merge Choreography

Follow this exact sequence when ready to land a worktree branch into `main` (or the target integration branch):

1. **Inside your worktree:**
   - Run project build, typecheck, lint, and test suite.
   - Run `node <skill-dir>/scripts/collab.mjs check-diff --agent <agent> --task <task> --base main`.
2. **Acquire serialized merge lock:**
   - `node <skill-dir>/scripts/collab.mjs lock-merge --agent <agent> --task <task>`
3. **Rebase & fast-forward / merge cleanly:**
   - Fetch/update target branch, rebase your feature branch onto target inside your worktree (`git rebase main`), and re-run tests after rebase!
   - Fast-forward or merge into target branch (`git merge --ff-only agent/<agent>/<task>` or `--no-ff`).
4. **Release merge lock & publish handoff:**
   - `node <skill-dir>/scripts/collab.mjs unlock-merge --agent <agent>`
   - `node <skill-dir>/scripts/collab.mjs complete --agent <agent> --task <task> --summary "..." --verified "..."`
   - Optionally remove the temporary worktree: `node <skill-dir>/scripts/collab.mjs worktree remove --agent <agent> --task <task> --delete-branch`.

---

## 5. Non-Git Project Protocol

When the project directory is not a Git repository:
- `collab.mjs` stores the ledger at `<project>/.agent-collab/state.json`.
- `worktree` and `check-diff` require Git and are skipped; `status`, `claim`, `renew`, `release`, `lock-merge`, `unlock-merge`, `decide`, `decisions`, `complete`, `handoffs`, and `prune` work identically.
- Agents must strictly obey their `claim` paths and manually double-check modified files before calling `complete`.
