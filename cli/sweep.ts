// Sweep from a terminal or the Windows Explorer right-click menu. Same engine and rules as the
// Orca plugin. Needs Node.js 22.18+ (runs this TypeScript directly).
//
//   node cli/sweep.ts clean   [folder]   remove build output (no prompt)
//   node cli/sweep.ts deep    [folder]   also remove dependencies (asks first; --yes skips)
//   node cli/sweep.ts preview [folder]   list what Clean and Deep would remove, with sizes
//
// --pause keeps the window open at the end (the Explorer menu passes it).
import path from 'node:path'
import { formatBytes, removeTargets, type Result } from '../src/remove.ts'
import { measure, plan, type Target } from '../src/scan.ts'

const tty = process.stdout.isTTY
const paint = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s)
const dim = paint('2')
const bold = paint('1')
const green = paint('32')
const yellow = paint('33')
const red = paint('31')
const cyan = paint('36')

const write = (s = '') => process.stdout.write(s + '\n')
const status = (s: string) => tty && process.stdout.write(`\r\x1b[2K  ${s}`)
const clearStatus = () => tty && process.stdout.write('\r\x1b[2K')

/** One key press, or null after `ms` (or when stdin isn't a terminal). */
function key(ms?: number): Promise<string | null> {
  const stdin = process.stdin
  if (!stdin.isTTY) return Promise.resolve(null)
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (value: string | null) => {
      if (timer) clearTimeout(timer)
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      resolve(value)
    }
    const onData = (data: Buffer) => done(data.toString())
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
    if (ms) timer = setTimeout(() => done(null), ms)
  })
}

async function closeSoon(seconds: number): Promise<void> {
  for (let left = seconds; left > 0; left--) {
    status(dim(`Closing in ${left}s · press any key to keep this open`))
    if ((await key(1000)) !== null) {
      clearStatus()
      write(dim('  Press any key to close.'))
      await key()
      return
    }
  }
  clearStatus()
}

function table(rows: { rel: string; bytes: number; tag?: string }[]): void {
  const shown = rows.slice(0, 30)
  for (const r of shown) {
    const size = formatBytes(r.bytes).padStart(9)
    write(`  ${cyan(size)}  ${r.rel}${r.tag ? dim(`  ${r.tag}`) : ''}`)
  }
  if (rows.length > shown.length) write(dim(`  … and ${rows.length - shown.length} more`))
}

async function sized(targets: Target[]) {
  const result = await measure(targets, (bytes) => status(`Measuring… ${formatBytes(bytes)}`))
  clearStatus()
  const rows = targets
    .map((t) => ({ rel: t.rel, bytes: result.each.get(t.rel) ?? 0, tag: t.kind === 'deps' ? 'dependency' : undefined }))
    .sort((a, b) => b.bytes - a.bytes)
  return { rows, bytes: result.bytes }
}

function report(result: Result): boolean {
  const { removed, skipped, bytes, ms } = result
  if (removed.length) {
    write(green(bold(`  ✓ Freed ${formatBytes(bytes)}`)) + dim(` in ${(ms / 1000).toFixed(1)}s`))
    table(removed)
  }
  for (const s of skipped) write(yellow(`  ! Skipped ${s.rel}: ${s.reason}`))
  return skipped.length === 0
}

function usage(): void {
  write(`${bold('Sweep')}: remove build output and dependencies from a project.

  ${bold('clean')}   [folder]   Remove build output (dist, build, .next, target, __pycache__…)
  ${bold('deep')}    [folder]   Also remove dependencies (node_modules, .venv, Pods…). Asks first.
  ${bold('preview')} [folder]   Show what each would remove, with sizes. Deletes nothing.

  --yes     deep: don't ask        --pause   keep the window open at the end

Never deletes git-tracked folders; generic names (build, dist, out) only when .gitignore
ignores them. Rules: https://github.com/mathiassol/orca-sweep`)
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const flags = new Set(args.filter((a) => a.startsWith('--')))
  const [command, rawFolder] = args.filter((a) => !a.startsWith('--'))
  if (!command || flags.has('--help') || !['clean', 'deep', 'preview'].includes(command)) {
    usage()
    return command ? 1 : 0
  }
  // Explorer passes "%V"; for a path ending in a backslash ("C:\") Windows argument parsing
  // turns the closing quote into a literal one.
  // A bare drive ("C:") would resolve to that drive's *current directory*, so make it the root,
  // which the engine then refuses to sweep.
  let given = (rawFolder ?? process.cwd()).replace(/"+$/, '')
  if (/^[A-Za-z]:$/.test(given)) given += path.sep
  const folder = path.resolve(given)
  process.title = `Sweep · ${path.basename(folder) || folder}`

  const title = { clean: 'Clean build output', deep: 'Deep clean', preview: 'Preview' }[command]
  write()
  write(`  ${bold('Sweep')} ${dim('·')} ${title}`)
  write(dim(`  ${folder}`))
  write()

  status('Scanning…')
  const found = await plan(folder, command === 'clean' ? 'light' : 'full')
  clearStatus()
  if (found.targets.length === 0) {
    write(green('  ✓ Already clean.') + dim(' Nothing to remove.'))
    return 0
  }

  if (command === 'preview') {
    const { rows, bytes } = await sized(found.targets)
    const light = rows.filter((r) => !r.tag).reduce((a, r) => a + r.bytes, 0)
    table(rows)
    write()
    write(`  ${bold('Clean')} frees ${cyan(formatBytes(light))}   ${bold('Deep')} frees ${cyan(formatBytes(bytes))}`)
    if (!found.git) write(dim('  Not a git repo: generic folders like build/ and dist/ are left alone.'))
    return 0
  }

  if (command === 'deep' && !flags.has('--yes')) {
    const { rows, bytes } = await sized(found.targets)
    table(rows)
    write()
    const what = rows.length === 1 ? 'this folder' : `these ${rows.length} folders`
    process.stdout.write(`  ${bold(red(`Delete ${what} (${formatBytes(bytes)})?`))} ${dim('[y/N]')} `)
    const answer = await key()
    write(answer?.toLowerCase() === 'y' ? 'y' : 'n')
    if (answer?.toLowerCase() !== 'y') {
      write(dim('  Cancelled. Nothing was deleted.'))
      return 2
    }
    write()
  } else {
    write(dim(`  Removing ${found.targets.length} folder${found.targets.length === 1 ? '' : 's'}…`))
  }

  status('Removing…')
  const result = await removeTargets(found.targets, (bytes) => status(`Removing… ${formatBytes(bytes)}`))
  clearStatus()
  return report(result) ? 0 : 3
}

let code = 1
try {
  code = await main()
} catch (error) {
  clearStatus()
  write(red(`  ✗ ${(error as Error).message}`))
}
if (process.argv.includes('--pause')) {
  write()
  if (code === 0) await closeSoon(5)
  else {
    write(dim('  Press any key to close.'))
    await key()
  }
}
process.exitCode = code
