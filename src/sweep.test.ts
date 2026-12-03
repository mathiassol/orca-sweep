// `orca plugin test .` runs this in plain Node against real temp folders and real git.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { formatBytes, removeTargets } from './remove'
import { assertSafeRoot, plan } from './scan'
import * as main from './worker'

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sweep-test-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    if (rel.endsWith('/')) mkdirSync(abs, { recursive: true })
    else writeFileSync(abs, content)
  }
  return root
}

function gitCommit(root: string, paths: string[]): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  git('init', '-q')
  git('add', '--', ...paths, ...(existsSync(path.join(root, '.gitignore')) ? ['.gitignore'] : []))
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
}

const rels = async (root: string, mode: 'light' | 'full') => (await plan(root, mode)).targets.map((t) => t.rel)

test('light mode removes untracked build output and keeps deps and tracked folders', async () => {
  const root = tree({
    'package.json': '{}',
    '.gitignore': 'dist/\n',
    'src/index.ts': 'x',
    'scripts/new-tool/out/notes.md': 'uncommitted work: untracked but NOT ignored, must survive',
    'scripts/new-tool/package.json': '{}',
    'build/icon.png': 'committed resource', // tracked: must survive
    'dist/app.js': 'built',
    '.next/cache/a': 'built',
    'node_modules/lib/package.json': '{}',
    'node_modules/lib/dist/index.js': 'dependency internals', // never looked into in light mode
    'packages/ui/package.json': '{}',
    'packages/ui/dist/ui.js': 'built',
    'packages/ui/src/__pycache__/x.pyc': 'cache'
  })
  gitCommit(root, ['package.json', 'src', 'build', 'packages/ui/package.json'])
  try {
    assert.deepEqual(await rels(root, 'light'), ['.next', 'dist', 'packages/ui/dist', 'packages/ui/src/__pycache__'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('full mode adds dependency folders', async () => {
  const root = tree({
    'package.json': '{}',
    '.gitignore': 'dist/\n',
    'dist/app.js': 'built',
    'node_modules/lib/index.js': 'dep',
    '.venv/pyvenv.cfg': 'home = /usr',
    'env/notes.txt': 'not a venv: no pyvenv.cfg'
  })
  gitCommit(root, ['package.json'])
  try {
    assert.deepEqual(await rels(root, 'light'), ['dist'])
    assert.deepEqual(await rels(root, 'full'), ['.venv', 'dist', 'node_modules'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('outside git, generic names need proof and are skipped; specific ones still go', async () => {
  const root = tree({
    'package.json': '{}',
    'dist/app.js': 'maybe source, no git to prove otherwise',
    'build/script.sh': 'maybe source',
    'crate/Cargo.toml': '',
    'crate/target/debug/app': 'built',
    'py/__pycache__/m.pyc': 'cache',
    'game/Assets/': '',
    'game/ProjectSettings/': '',
    'game/Library/big': 'unity cache',
    'game/Temp/t': 'unity temp'
  })
  try {
    assert.deepEqual(await rels(root, 'light'), ['crate/target', 'game/Temp', 'py/__pycache__'])
    assert.deepEqual(await rels(root, 'full'), ['crate/target', 'game/Library', 'game/Temp', 'py/__pycache__'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('never enters nested repositories or submodules', async () => {
  const root = tree({
    'package.json': '{}',
    'vendor-repo/.git/HEAD': 'ref: refs/heads/main',
    'vendor-repo/package.json': '{}',
    'vendor-repo/dist/committed-there.js': 'x'
  })
  gitCommit(root, ['package.json'])
  try {
    assert.deepEqual(await rels(root, 'full'), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('removes folders, counts bytes, leaves everything else', async () => {
  const root = tree({
    'package.json': '{}',
    '.gitignore': 'dist/\n',
    'dist/a.js': 'x'.repeat(1000),
    'dist/deep/b.js': 'y'.repeat(500),
    'src/keep.ts': 'keep'
  })
  gitCommit(root, ['package.json', 'src'])
  try {
    const found = await plan(root, 'light')
    const result = await removeTargets(found.targets)
    assert.equal(result.bytes, 1500)
    assert.deepEqual(result.removed, [{ rel: 'dist', bytes: 1500 }])
    assert.deepEqual(result.skipped, [])
    assert.equal(existsSync(path.join(root, 'dist')), false)
    assert.equal(existsSync(path.join(root, 'src/keep.ts')), true)
    assert.deepEqual((await plan(root, 'full')).targets, []) // no trash left behind
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refuses to sweep a home folder or drive root', () => {
  assert.throws(() => assertSafeRoot(os.homedir()))
  assert.throws(() => assertSafeRoot(path.parse(process.cwd()).root))
})

test('formats sizes', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(1024 ** 3 * 2.25), '2.3 GB')
})

test('worker: Clean runs at once, Deep asks for a second click', async () => {
  const root = tree({ 'package.json': '{}', '.gitignore': 'dist/\n', 'dist/a.js': 'x', 'node_modules/m/i.js': 'y' })
  gitCommit(root, ['package.json'])
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws1', branch: 'main', displayName: 'app', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws1', kind: 'folder', name: 'app', path: root, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const light = String(await worker.command('sweep.clean'))
    assert.match(light, /^Freed /)
    assert.equal(existsSync(path.join(root, 'dist')), false)
    assert.equal(existsSync(path.join(root, 'node_modules')), true)

    const ask = String(await worker.command('sweep.deep'))
    assert.match(ask, /again/)
    assert.equal(existsSync(path.join(root, 'node_modules')), true) // not yet

    const done = String(await worker.command('sweep.deep'))
    assert.match(done, /^Freed /)
    assert.equal(existsSync(path.join(root, 'node_modules')), false)
    assert.equal(existsSync(path.join(root, 'package.json')), true)

    assert.match(String(await worker.command('sweep.clean')), /Nothing to remove/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker: refuses remote workspaces', async () => {
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'r1', branch: 'main', displayName: 'srv', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'r1', kind: 'worktree', name: 'srv', path: '/home/x/srv', branch: 'main', hostId: 'ssh:box' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    assert.match(String(await worker.command('sweep.clean')), /only cleans folders on this machine/)
  } finally {
    await worker.deactivate()
  }
})
