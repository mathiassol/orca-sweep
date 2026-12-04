// `orca plugin test .` runs this in plain Node against real temp folders and real git.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { formatBytes, removeTargets } from './remove.ts'
import { assertSafeRoot, measure, plan } from './scan.ts'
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

test('a folder of projects: each nested repo is judged by its own git', async () => {
  // Like right-clicking ~/projects: not a repo itself, full of repos.
  const root = tree({
    'a/package.json': '{}',
    'a/.gitignore': 'dist/\n',
    'a/dist/x.js': 'ignored output in repo a',
    'b/package.json': '{}',
    'b/dist/committed.js': 'repo b commits its dist'
  })
  gitCommit(path.join(root, 'a'), ['package.json'])
  gitCommit(path.join(root, 'b'), ['package.json', 'dist'])
  try {
    assert.deepEqual(await rels(root, 'light'), ['a/dist'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('never deletes a submodule or a repository that sits under an output-like name', async () => {
  const root = tree({
    'mix.exs': '',
    'deps/lib/x.ex': 'submodule checkout', // a gitlink in the index: must survive
    'package.json': '{}',
    '.gitignore': 'build/\n',
    'build/README.md': 'someone cloned a repo into build/' // has its own .git: must survive
  })
  gitCommit(path.join(root, 'build'), ['README.md'])
  gitCommit(root, ['mix.exs', 'package.json'])
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(root, 'build') }).toString().trim()
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${sha},deps`], { cwd: root })
  try {
    assert.deepEqual(await rels(root, 'full'), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('measures planned folders without deleting them', async () => {
  const root = tree({ 'Cargo.toml': '', 'target/a': 'x'.repeat(300), 'target/b/c': 'y'.repeat(200) })
  try {
    const found = await plan(root, 'light')
    const sized = await measure(found.targets)
    assert.equal(sized.bytes, 500)
    assert.equal(sized.each.get('target'), 500)
    assert.equal(existsSync(path.join(root, 'target/a')), true)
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

// The CLI behind the Explorer menu, run exactly as Explorer runs it (minus --pause).
const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../cli/sweep.ts'), ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return { code: r.status, out: r.stdout + r.stderr }
}

test('cli: clean removes output; deep without a keyboard deletes nothing; --yes does', () => {
  const root = tree({
    'package.json': '{}',
    '.gitignore': 'dist/\nnode_modules/\n',
    'dist/a.js': 'x',
    'node_modules/m/i.js': 'y'
  })
  gitCommit(root, ['package.json'])
  try {
    const clean = cli(['clean', root])
    assert.equal(clean.code, 0, clean.out)
    assert.match(clean.out, /Freed/)
    assert.equal(existsSync(path.join(root, 'dist')), false)

    const ask = cli(['deep', root])
    assert.equal(ask.code, 2, ask.out)
    assert.match(ask.out, /Delete this folder/)
    assert.equal(existsSync(path.join(root, 'node_modules')), true)

    assert.equal(cli(['deep', root, '--yes']).code, 0)
    assert.equal(existsSync(path.join(root, 'node_modules')), false)
    assert.equal(existsSync(path.join(root, 'package.json')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli: preview deletes nothing; Explorer drive-root quirk is refused', () => {
  const root = tree({ 'Cargo.toml': '', 'target/a': 'x'.repeat(2048) })
  try {
    const preview = cli(['preview', root])
    assert.equal(preview.code, 0, preview.out)
    assert.match(preview.out, /Clean frees 2\.0 KB/)
    assert.equal(existsSync(path.join(root, 'target/a')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  if (process.platform === 'win32') {
    const drive = path.parse(process.cwd()).root.slice(0, 2) // "C:"
    const quirk = cli(['clean', `${drive}"`]) // what "%V" becomes for C:\
    assert.equal(quirk.code, 1)
    assert.match(quirk.out, /Refusing to sweep/)
  }
})
