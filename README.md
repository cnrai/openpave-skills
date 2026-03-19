# openpave-skills

**OpenPAVE Skills Bridge** -- Import and manage SKILL.md-based agent skills from GitHub repositories within PAVE.

Bridges the [`npx skills`](https://github.com/vercel-labs/skills) ecosystem (used by Cursor, Claude Code, Gemini CLI, etc.) with PAVE's context system.

## What are Agent Skills?

Agent Skills are markdown instruction files (`SKILL.md`) that guide AI agent behavior. Unlike OpenPAVE executable skills (which run code), agent skills provide **context and instructions** that shape how the AI thinks and responds.

Examples:
- [impeccable](https://github.com/pbakaus/impeccable) -- Frontend design skills for AI agents
- [vercel-labs/skills](https://github.com/vercel-labs/skills) -- The skills registry

## Installation

```bash
pave install cnrai/openpave-skills
```

## Usage

### Add skills from a GitHub repo

```bash
pave run skills add pbakaus/impeccable
```

This will:
1. Scan the repository for all `SKILL.md` files
2. Download each skill and its reference files
3. Store them in `~/.pave/agent-skills/`

### List installed skills

```bash
pave run skills list
```

### Show skill details

```bash
pave run skills info frontend-design
```

### Output skill context (for PAVE injection)

```bash
# All skills
pave run skills context

# Specific skill
pave run skills context --skill frontend-design
```

### Remove skills

```bash
# Remove entire repo
pave run skills remove pbakaus/impeccable

# Remove single skill
pave run skills remove frontend-design
```

## How It Works

1. **`skills add`** fetches the GitHub repo tree via API, finds all `SKILL.md` files, downloads them along with companion reference files (`.md`, `.yaml`, `.json`, `.txt`)

2. Skills are stored locally at `~/.pave/agent-skills/<owner>--<repo>/<skillName>/`

3. **`skills context`** outputs all skill instructions as formatted markdown, ready for PAVE to inject into the AI's system prompt

4. A manifest file at `~/.pave/agent-skills/manifest.json` tracks all installed repos and skills

## Storage Structure

```
~/.pave/agent-skills/
  manifest.json
  pbakaus--impeccable/
    frontend-design/
      SKILL.md
      reference/
        color-and-contrast.md
        layout-and-spacing.md
        motion.md
        polish.md
        typography.md
        ux.md
        visual-hierarchy.md
    adapt/
      SKILL.md
    polish/
      SKILL.md
```

## Compatible Repositories

Any GitHub repository containing `SKILL.md` files with YAML frontmatter:

```markdown
---
name: my-skill
description: What this skill does
license: MIT
---

Instructions for the AI agent...
```

## License

MIT License - Copyright (c) 2025 C&R Wise AI Limited
