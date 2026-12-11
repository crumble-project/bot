# Bundled default skills

The base workspace image installs this directory at `/usr/local/share/crumble/skills`. The desktop image inherits these defaults.
The production server image doesn't contain default skills.

Each skill has a `SKILL.md` file with YAML frontmatter:

```markdown
---
name: example
description: When to use this skill.
---

# Example

Instructions for the bot.
```

Bots discover names and descriptions from these files and read instructions with their existing file tools.
A bot stores its own skills in `~/.agents/skills/<name>/SKILL.md`, using the home directory of the user running workspace tools.
Every boot links that directory to `/workspace/.agents/skills` on the persistent workspace volume, including boots of existing machines.
Existing home skills are copied without overwriting persistent files, and their original directory is retained as `~/.agents/skills.before-persistence`.
An own skill with the same name overrides a default.

Every boot bind-mounts the image's defaults read-only. Ordinary file tools cannot modify them. This is not a security boundary against root deliberately remounting the directory.

## Develop default skills

Development uses the same published workspace images as production, not bare base images.
To change default skills, rebuild the workspace image and set `CRUMBLE_WORKSPACE_IMAGE` to the rebuilt image.
For desktop workspaces, rebuild the desktop image from that base and set `CRUMBLE_WORKSPACE_DESKTOP_IMAGE` too.
Restart the workspace to use the rebuilt image.
