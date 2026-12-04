# Sweep

One click to clean a project's build output, or its dependencies too. It's an Orca plugin and
also a Windows Explorer right-click menu. Both use the same engine and the same safety rules.

```
… 🗑 Clean   📦 Deep …            ← your Orca status bar
```

- **Clean** removes build output and caches: `dist`, `build`, `out`, `.next`, `.nuxt`,
  `.svelte-kit`, `.turbo`, `target`, `bin`/`obj`, Visual Studio `x64`/`Debug`/`Release`,
  `__pycache__`, `.pytest_cache`, `.gradle`, vcpkg `buildtrees`, Unreal `Intermediate`/`Binaries`,
  Unity `Temp`, `.godot` and more. It runs at once.
- **Deep** removes all of that **plus dependencies**: `node_modules`, `.venv`, `.tox`, `Pods`,
  `vendor`, `.dart_tool`, `.terraform`, `.vs`, vcpkg `downloads`, Unity `Library`, Unreal
  `DerivedDataCache` and more. It always asks first and shows how much it will free.

## In Orca

**Settings → Plugins → Add plugin → From a Git URL…**, then paste
`https://github.com/mathiassol/orca-sweep`. From a terminal it's
`orca plugin install mathiassol/orca-sweep`.

Two buttons appear in the status bar and work on the focused workspace. Deep's first click turns
red and shows what it found, for example `Confirm: delete 3 folders · 2.1 GB`. Click again within
8 seconds to go ahead. When it finishes the button shows `✓ Freed 1.2 GB`, and hovering over it
lists what was removed. Both actions are also in the command palette.

Sweep asks for one permission: reading your workspaces, so it knows which folder is open.

## In Windows Explorer

Paste this into PowerShell. It needs no admin and installs for your user only:

```powershell
irm https://raw.githubusercontent.com/mathiassol/orca-sweep/main/windows/install.ps1 | iex
```

Then right-click any folder, or the empty space inside one, and pick **Sweep**:

- **Clean build output**: runs at once. A small window shows progress and what it freed, then
  closes by itself.
- **Deep clean (also dependencies)…**: lists every folder with its size, then asks `[y/N]`.
- **Preview what would be removed**: deletes nothing. It shows what Clean and Deep would free.

Right-clicking a folder that holds many projects (such as `~/projects`) cleans all of them, and
each project is protected by its own git.

**On Windows 11 it sits in the main right-click menu**, next to *Open in Terminal*, with no "Show
more options" needed. Like Zed and VS Code, Sweep registers a small app package that hosts a
native menu handler (`windows/menu`, written in Rust). The handler runs in its own process, so
it can never crash Explorer. GitHub Actions builds it from the tagged source for every release.
This needs **Developer Mode** (Settings → System → For developers), because the package isn't
signed with a paid certificate. Without Developer Mode, or with `-Classic`, Sweep uses the
classic menu instead: **Show more options**, or Shift + right-click.

It needs Node.js 22.18 or newer; the installer offers to install it with winget when it's missing.
To remove it, go to **Settings → Apps → Sweep → Uninstall**.

The same tool works in any terminal, on any OS:
`node cli/sweep.ts clean|deep|preview [folder]`. On Windows the installed copy is also
`%LOCALAPPDATA%\Sweep\windows\sweep.exe clean .`.

## What it will never delete

Sweep is built to be safe to click without thinking:

- **Anything git tracks.** A folder holding even one committed file is left alone.
- **Generic names unless git ignores them.** `build`, `dist`, `out`, `coverage`, `Debug`,
  `Release`, `packages` and Go `vendor` are removed only in a git repo whose `.gitignore`
  ignores them. A `build/` folder you haven't committed yet is safe.
- **Folders without proof of what they are.** `target` needs a `Cargo.toml`, `pom.xml` or
  `build.sbt` beside it. `bin`/`obj` need a `.csproj`. A venv needs its `pyvenv.cfg`. vcpkg
  folders need `.vcpkg-root`. Unity folders need `Assets/` and `ProjectSettings/`.
- **Repositories and submodules.** A folder that is itself a repo is never deleted, even when
  it's named `build`. A nested repo is cleaned by its own git's rules.
- **Files, symlinks and junctions.** It only removes real directories and never follows links.
- **Folders in use.** Each folder is renamed aside before it's deleted. If a dev server or editor
  holds it open, it is skipped whole instead of half-deleted, and Sweep says so.
- **Dependencies in Clean mode.** Clean never looks inside `node_modules`, virtualenvs and similar.
- **Remote workspaces** (SSH, paired hosts) in Orca. Sweep only cleans folders on this machine.
- **Your home folder or a drive root.** It refuses outright.

## Develop

```sh
orca plugin dev watch .     # load this folder into Orca and stream logs
orca plugin test .          # tests run against real temp folders, real git and the real CLI
orca plugin validate .
node cli/sweep.ts preview . # try the engine from a terminal
```

The rules are in [`src/rules.ts`](src/rules.ts). One line per folder type, so adding one is easy.
`node scripts/make-icon.mjs` regenerates the icons. The Windows menu handler builds with
`cargo build --release --manifest-path windows/menu/Cargo.toml`; `windows/install.ps1` run from a
checkout uses that local build, and `cargo run --release --example probe -- com <folder>`
exercises it through the registered package, the same way Explorer does.
