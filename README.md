# Sweep for Orca

One click to clean the open project. No settings, no panel.

```
… 🗑 Clean   📦 Deep …            ← your Orca status bar
```

- **Clean** removes build output and caches from the focused workspace: `dist`, `build`, `out`,
  `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `target`, `bin`/`obj`, `__pycache__`, `.pytest_cache`,
  `.gradle`, Unreal `Intermediate`/`Binaries`, Unity `Temp`, `.godot` and more. It runs at once.
- **Deep** removes all of that **plus dependencies**: `node_modules`, `.venv`, `.tox`, `Pods`,
  `vendor`, `.dart_tool`, `.terraform`, Unity `Library`, Unreal `DerivedDataCache` and more.
  The first click shows how many folders it found. Click again within 6 seconds to delete them.

When it finishes, the button shows how much it freed (`✓ Freed 1.2 GB`). Hover over it to see
what it removed. Both actions are also in the command palette as **Sweep: Clean build output**
and **Sweep: Deep clean**.

## Install

In Orca: **Settings → Plugins → Add plugin → From a Git URL…**, then paste:

```
https://github.com/mathiassol/orca-sweep
```

Or from a terminal: `orca plugin install mathiassol/orca-sweep`

Sweep needs one permission: reading your workspaces, so it knows which folder is open. It runs
as a worker because deleting files needs Node.

## What it will never delete

Sweep is built to be safe to click without thinking:

- **Anything git tracks.** A folder holding even one committed file is left alone.
- **Generic names unless git ignores them.** `build`, `dist`, `out`, `coverage`, `.cache` and Go
  `vendor` are removed only in a git repo whose `.gitignore` ignores them. An untracked `build/`
  you haven't committed yet is safe.
- **Folders without proof of what they are.** `target` needs a `Cargo.toml`, `pom.xml` or
  `build.sbt` beside it. `bin`/`obj` need a `.csproj`. A venv needs its `pyvenv.cfg`. Unity
  folders need `Assets/` and `ProjectSettings/`.
- **Nested repositories and submodules.** It never goes inside them.
- **Files, symlinks and junctions.** It only removes real directories and never follows links.
- **Folders in use.** Each folder is renamed aside before it's deleted. If a dev server or editor
  holds it open, it is skipped whole instead of half-deleted, and the button says so.
- **Dependencies in Clean mode.** Clean never looks inside `node_modules`, virtualenvs and similar.
- **Remote workspaces** (SSH, paired hosts). Sweep only cleans folders on this machine.
- **Your home folder or a drive root.** It refuses outright.

## Develop

```sh
orca plugin dev watch .   # load this folder into Orca and stream logs
orca plugin test .        # run the tests against real temp folders and git
orca plugin validate .
```

The rules are in [`src/rules.ts`](src/rules.ts). One line per folder type, so adding one is easy.
