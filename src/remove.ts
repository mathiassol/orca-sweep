// Deletes planned folders. Each folder is first renamed aside (instant, atomic), so the project
// is clean at once and a folder another program holds open is skipped whole instead of being
// left half-deleted. The renamed copy is then deleted while its bytes are counted.
import { randomBytes } from 'node:crypto'
import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import { TRASH_PREFIX } from './rules.ts'
import type { Target } from './scan.ts'

export type Removed = { rel: string; bytes: number }
export type Skipped = { rel: string; reason: string }
export type Result = { removed: Removed[]; skipped: Skipped[]; bytes: number; ms: number }

const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST'])

function limiter(max: number) {
  let active = 0
  const queue: (() => void)[] = []
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve))
    active++
    try {
      return await task()
    } finally {
      active--
      queue.shift()?.()
    }
  }
}

const io = limiter(64)

async function deleteTree(dir: string, onBytes: (n: number) => void): Promise<void> {
  let entries: Dirent[] = []
  try {
    entries = await io(() => fs.readdir(dir, { withFileTypes: true }))
  } catch {
    // Not a directory any more, or unreadable: the final rm below handles it.
  }
  await Promise.all(
    entries.map(async (entry) => {
      const child = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) return deleteTree(child, onBytes)
      await io(async () => {
        try {
          onBytes((await fs.lstat(child)).size)
        } catch {}
        // Symlinks and junctions are unlinked, never followed.
        await fs.rm(child, { force: true, maxRetries: 2 }).catch(() => {})
      })
    })
  )
  await io(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })).catch(() => {})
}

// Antivirus and indexers briefly lock fresh files on Windows; a real holder keeps the lock.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 3 || !IN_USE.has(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
}

export async function removeTargets(
  targets: readonly Target[],
  onProgress: (bytes: number) => void = () => {}
): Promise<Result> {
  const started = Date.now()
  const removed: Removed[] = []
  const skipped: Skipped[] = []
  let total = 0
  let lastReport = 0
  const add = (n: number) => {
    total += n
    const now = Date.now()
    if (now - lastReport > 200) {
      lastReport = now
      onProgress(total)
    }
  }

  // Phase 1: move every target aside. Fast, and the project is clean after it.
  const moved: { target: Target; trash: string }[] = []
  for (const target of targets) {
    if (target.kind === 'trash') {
      moved.push({ target, trash: target.abs })
      continue
    }
    const trash = path.join(
      path.dirname(target.abs),
      `${TRASH_PREFIX}${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    )
    try {
      await renameWithRetry(target.abs, trash)
      moved.push({ target, trash })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (code === 'ENOENT') continue // already gone
      skipped.push({
        rel: target.rel,
        reason: IN_USE.has(code) ? 'in use (is a dev server or editor holding it open?)' : code || String(error)
      })
    }
  }

  // Phase 2: delete the moved folders, counting what was freed.
  await Promise.all(
    moved.map(async ({ target, trash }) => {
      const before = total
      await deleteTree(trash, add)
      const freed = total - before
      try {
        await fs.lstat(trash)
        skipped.push({ rel: target.rel, reason: `partly removed; the rest is in ${path.basename(trash)}` })
      } catch {
        if (target.kind !== 'trash') removed.push({ rel: target.rel, bytes: freed })
      }
    })
  )

  onProgress(total)
  removed.sort((a, b) => b.bytes - a.bytes)
  return { removed, skipped, bytes: total, ms: Date.now() - started }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}
