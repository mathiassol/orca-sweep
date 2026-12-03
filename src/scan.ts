// Walks a workspace and lists the folders a sweep would remove. Read-only.
import { execFile } from 'node:child_process'
import { promises as fs, type Dirent } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { matchRules, modeIncludes, NEVER_ENTER, type Kind, type Mode } from './rules'

export type Target = { abs: string; rel: string; kind: Kind }
export type Plan = { root: string; git: boolean; targets: Target[] }

const MAX_DEPTH = 12

/** Every directory that holds a git-tracked file, relative to `root` ('' is root), or null when
 *  `root` is not in a git work tree (or git is missing). */
export function trackedDirs(root: string): Promise<Set<string> | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached'],
      { cwd: root, maxBuffer: 512 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return resolve(null)
        const dirs = new Set<string>([''])
        for (const file of stdout.split('\0')) {
          if (!file) continue
          let i = file.lastIndexOf('/')
          while (i > 0) {
            const dir = file.slice(0, i)
            if (dirs.has(dir)) break
            dirs.add(dir)
            i = dir.lastIndexOf('/')
          }
        }
        resolve(dirs)
      }
    )
  })
}

/** Whether the project's own ignore rules call this path output (`git check-ignore`). An
 *  untracked folder that is *not* ignored may be new work nobody committed yet. */
export function isIgnored(root: string, rel: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['check-ignore', '-q', '--', rel], { cwd: root, windowsHide: true }, (error) =>
      resolve(!error)
    )
  })
}

/** Refuses roots where a mistake would be catastrophic. */
export function assertSafeRoot(root: string): void {
  const resolved = path.resolve(root)
  const parsed = path.parse(resolved)
  const home = path.resolve(os.homedir())
  const same = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  if (same(resolved, parsed.root) || same(resolved, home) || same(resolved, path.dirname(home))) {
    throw new Error(`Refusing to sweep ${resolved}: that is not a project folder.`)
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return true
  } catch {
    return false
  }
}

export async function plan(root: string, mode: Mode): Promise<Plan> {
  root = path.resolve(root)
  assertSafeRoot(root)
  const stat = await fs.stat(root)
  if (!stat.isDirectory()) throw new Error(`${root} is not a folder.`)

  const tracked = await trackedDirs(root)
  const targets: Target[] = []

  async function walk(abs: string, rel: string, depth: number): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(abs, { withFileTypes: true })
    } catch {
      return // unreadable: leave it alone
    }
    // A nested repository, submodule or worktree: its files are not tracked by *our* git,
    // so we cannot prove anything inside it is safe. Don't enter.
    if (depth > 0 && entries.some((e) => e.name === '.git')) return

    const siblings = new Set(entries.map((e) => e.name))
    const parentName = path.basename(abs)
    const descend: Promise<void>[] = []

    for (const entry of entries) {
      // Never follow symlinks or junctions, never touch plain files.
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (NEVER_ENTER.has(entry.name)) continue
      const childAbs = path.join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name

      let decided: 'delete' | 'skip' | 'enter' = 'enter'
      for (const rule of matchRules(entry.name, parentName, siblings)) {
        if (rule.contains && !(await exists(path.join(childAbs, rule.contains)))) continue
        const isTracked = tracked?.has(childRel) ?? false
        if (isTracked) continue // holds committed files: it's source, not output
        // Generic name (build, dist, out…): only when git is here and ignores it.
        if (rule.needsGit && (!tracked || !(await isIgnored(root, childRel)))) continue
        if (modeIncludes(mode, rule.kind)) {
          targets.push({ abs: childAbs, rel: childRel, kind: rule.kind })
          decided = 'delete'
        } else {
          decided = 'skip' // a dependency folder in light mode: keep it, and don't look inside
        }
        break
      }
      if (decided === 'enter' && depth < MAX_DEPTH) descend.push(walk(childAbs, childRel, depth + 1))
    }
    await Promise.all(descend)
  }

  await walk(root, '', 0)
  targets.sort((a, b) => a.rel.localeCompare(b.rel))
  return { root, git: tracked !== null, targets }
}
