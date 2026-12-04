// Walks a workspace and lists the folders a sweep would remove. Read-only.
import { execFile } from 'node:child_process'
import { promises as fs, type Dirent } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { matchRules, modeIncludes, NEVER_ENTER, type Kind, type Mode } from './rules.ts'

export type Target = { abs: string; rel: string; kind: Kind }
export type Plan = { root: string; git: boolean; targets: Target[] }
type Repo = { root: string; tracked: Set<string> | null }

const MAX_DEPTH = 12

/** Every tracked path and every directory holding one, relative to `root` ('' is root), or null
 *  when `root` is not in a git work tree (or git is missing). Tracked paths include submodule
 *  gitlinks, which git lists as single entries. */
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
          dirs.add(file)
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

  const rootRepo: Repo = { root, tracked: await trackedDirs(root) }
  const targets: Target[] = []

  // `rel` is relative to the swept root (for display); `repoRel` to the repo that owns the
  // folder (for git checks). A nested repository, submodule or worktree becomes its own repo:
  // the folder holding .git is never deleted, and what's inside is judged by *its* git.
  async function walk(abs: string, rel: string, depth: number, repo: Repo, repoRel: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(abs, { withFileTypes: true })
    } catch {
      return // unreadable: leave it alone
    }
    if (depth > 0 && entries.some((e) => e.name === '.git')) {
      repo = { root: abs, tracked: await trackedDirs(abs) }
      repoRel = ''
    }
    const { tracked } = repo

    const siblings = new Set(entries.map((e) => e.name))
    const parentName = path.basename(abs)
    const descend: Promise<void>[] = []

    for (const entry of entries) {
      // Never follow symlinks or junctions, never touch plain files.
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (NEVER_ENTER.has(entry.name)) continue
      const childAbs = path.join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const childRepoRel = repoRel ? `${repoRel}/${entry.name}` : entry.name

      let decided: 'delete' | 'skip' | 'enter' = 'enter'
      const rules = matchRules(entry.name, parentName, siblings)
      // A matching name that is itself a repository (a clone, a submodule) is never output.
      if (rules.length && (await exists(path.join(childAbs, '.git')))) rules.length = 0
      for (const rule of rules) {
        if (rule.contains && !(await exists(path.join(childAbs, rule.contains)))) continue
        // Holds committed files (or is a submodule's gitlink): it's source, not output.
        if (tracked?.has(childRepoRel)) continue
        // Generic name (build, dist, out…): only when git is here and ignores it.
        if (rule.needsGit && (!tracked || !(await isIgnored(repo.root, childRepoRel)))) continue
        if (modeIncludes(mode, rule.kind)) {
          targets.push({ abs: childAbs, rel: childRel, kind: rule.kind })
          decided = 'delete'
        } else {
          decided = 'skip' // a dependency folder in light mode: keep it, and don't look inside
        }
        break
      }
      if (decided === 'enter' && depth < MAX_DEPTH) {
        descend.push(walk(childAbs, childRel, depth + 1, repo, childRepoRel))
      }
    }
    await Promise.all(descend)
  }

  await walk(root, '', 0, rootRepo, '')
  targets.sort((a, b) => a.rel.localeCompare(b.rel))
  return { root, git: rootRepo.tracked !== null, targets }
}

/** Total size of the planned folders, without following links. Read-only. Stops early (and
 *  returns what it has, `complete: false`) when `signal` aborts. */
export async function measure(
  targets: readonly Target[],
  onProgress: (bytes: number) => void = () => {},
  signal?: AbortSignal
): Promise<{ bytes: number; each: Map<string, number>; complete: boolean }> {
  let total = 0
  let last = 0
  const each = new Map<string, number>()
  async function size(dir: string): Promise<number> {
    if (signal?.aborted) return 0
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    const parts = await Promise.all(
      entries.map(async (e) => {
        const p = path.join(dir, e.name)
        if (e.isDirectory() && !e.isSymbolicLink()) return size(p)
        try {
          const n = (await fs.lstat(p)).size
          total += n
          if (Date.now() - last > 200) {
            last = Date.now()
            onProgress(total)
          }
          return n
        } catch {
          return 0
        }
      })
    )
    return parts.reduce((a, b) => a + b, 0)
  }
  for (const t of targets) each.set(t.rel, await size(t.abs))
  onProgress(total)
  return { bytes: total, each, complete: !signal?.aborted }
}
