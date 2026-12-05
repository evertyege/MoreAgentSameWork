# MoreAgentSameWork — `multi-agent-collab`

[Türkçe](#türkçe) | [English](#english)

---

## Türkçe

**Claude (Claude Code)**, **Google Antigravity** ve **OpenAI Codex** modellerinin aynı kod tabanı üzerinde dosya ezmeden, Git çalışma ağacını bozmadan ve bağlam kaybetmeden eşzamanlı veya sıralı çalışmasını sağlayan sıfır bağımlılıklı **Agent Skills (`SKILL.md`)** koordinasyon kiti.

### Temel Özellikler

- **Tek Paylaşılan Atomik Defter (`.git/agent-collab/state.json`):** Git projelerinde `git rev-parse --git-common-dir` altında tutulur; tüm Git worktree'leri aynı canlı kilitleri anında görür ve `git status` asla kirlenmez. `O_CREAT | O_EXCL` (`state.lock`) mutex ve atomik `rename` ile yarış durumlarını engeller.
- **Worktree İzolasyonu (`worktree create`):** Paralel çalışan ajanları `../.worktrees/<repo>/<agent>-<task>` altında ayrı dallara ayırır; idempotent çalışır.
- **Çakışma Kalkanı (`claim`):** Düzenleme öncesi dosya/klasör/glob kapsamını kilitler. Büyük/küçük harf duyarsız yol eşleştirme ve segment bazlı glob kesişimi ile çakışma anında **çıkış kodu `2`** döner.
- **Hot-File Koruması:** `package.json`, lockfile, `tsconfig.json`, `migrations/*`, şema ve kök `index.*` dosyalarını otomatik `[HOT]` işaretleyip 15 dakikalık kısa kira uygular.
- **Sınır Denetimi (`check-diff`):** Hem çalışma ağacındaki değişiklikleri hem de worktree dalında alınmış commit'leri (`baseBranch...HEAD`) denetleyerek kapsam dışı tek bir dosyanın bile sızmasını önler.
- **Serileştirilmiş Merge & Handoff (`lock-merge`, `decide`, `complete`):** `main` birleştirmelerini sıraya alır; mimari kararları ve test kanıtlı devir notlarını diğer ajanlara aktarır.

### Kurulum

```bash
# Belirli bir projeye kur (.agents/skills + .claude/skills + AGENTS.md + CLAUDE.md)
node install.mjs --target project /yol/proje --with-instructions

# Tüm makineye global kur (Antigravity + Claude Code + Codex)
node install.mjs --target global

# Kurulum bütünlüğünü SHA-256 ile doğrula
node install.mjs --check --target project /yol/proje --with-instructions
```

---

## English

Zero-dependency **Agent Skills (`SKILL.md`)** coordination protocol and CLI that lets **Claude Code**, **Google Antigravity**, and **OpenAI Codex** work concurrently or sequentially on the same repository without file overwrites, Git conflicts, or lost context.

### Highlights

- **Shared Atomic Ledger:** Uses `<git-common-dir>/agent-collab/state.json` so every Git worktree shares one live lock table without polluting `git status`, guarded by OS-level `O_CREAT | O_EXCL` file locks.
- **Physical + Logical Isolation:** Pairs `git worktree` isolation (`worktree create`) with pre-edit path/glob scope claims (`claim`, exit code `2` on conflict).
- **Boundary & Schema Verification:** `check-diff` verifies both uncommitted files and committed branch diffs (`baseBranch...HEAD`) stay strictly inside claimed scopes, even after rebasing onto `main`.
- **Serialized Integration & Handoffs:** `lock-merge` / `unlock-merge` prevent concurrent `main` races; `decide` and `complete` keep cross-model context aligned.

### Quick Start

```bash
# 1. Inspect active claims, merge locks, decisions, and handoffs
node .agents/skills/multi-agent-collab/scripts/collab.mjs status

# 2. Isolate parallel work & claim exact scope
node .agents/skills/multi-agent-collab/scripts/collab.mjs worktree create --agent claude --task auth-api
node .agents/skills/multi-agent-collab/scripts/collab.mjs claim --agent claude --task auth-api --scope src/auth/ tests/auth/

# 3. Verify scope boundaries, serialize merge, and publish handoff
node .agents/skills/multi-agent-collab/scripts/collab.mjs check-diff --agent claude --task auth-api
node .agents/skills/multi-agent-collab/scripts/collab.mjs lock-merge --agent claude --task auth-api
# (rebase/merge + run project tests)
node .agents/skills/multi-agent-collab/scripts/collab.mjs unlock-merge --agent claude
node .agents/skills/multi-agent-collab/scripts/collab.mjs complete --agent claude --task auth-api --summary "JWT refresh endpoint ready" --verified "npm test passed"
```

### Run Tests

```bash
npm test
```
