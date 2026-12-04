// Sweep: one click in the status bar removes the focused workspace's build output.
// "Deep" also removes dependencies (node_modules, .venv, Pods…) and asks for a second click.
import type { OrcaWorkerApi } from 'orca/worker'
import { formatBytes, removeTargets, type Result } from './remove.ts'
import type { Mode } from './rules.ts'
import { measure, plan } from './scan.ts'

type ItemId = 'sweep' | 'deep'
type Icon = 'delete' | 'package' | 'search' | 'refresh' | 'check' | 'warning' | 'error' | 'zap'
type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type Fields = { text?: string; icon?: Icon; tone?: Tone; tooltip?: string; visible?: boolean }
type Workspace = { name: string; path: string }
type Resolved = { ok: true; ws: Workspace } | { ok: false; reason: string; hide: boolean }

const CONFIRM_MS = 8000
const RESULT_MS = 8000
const LIGHT_HINT = 'dist, build, .next, target, __pycache__, bin/obj… Keeps dependencies.'
const DEEP_HINT = 'Build output plus node_modules, .venv, Pods, vendor, Unity Library… Click twice to confirm.'

export default function activate(orca: OrcaWorkerApi): void {
  let busy = false
  let armed: { root: string; until: number } | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null

  const update = async (id: ItemId, fields: Fields) => {
    try {
      await orca.host.call('statusBar.update', { id, ...fields })
    } catch (error) {
      orca.log(`statusBar.update failed: ${(error as Error).message}`)
    }
  }

  async function resolveWorkspace(): Promise<Resolved> {
    const ctx = await orca.host.call('workspace.readContext', {})
    if (!ctx) return { ok: false, reason: 'No workspace is open.', hide: true }
    const { workspaces } = await orca.host.call('workspace.list', {})
    let ws = workspaces.find((w) => w.id === ctx.workspaceId)
    if (!ws) {
      const same = workspaces.filter(
        (w) => w.name === ctx.displayName && (w.branch ?? '') === (ctx.branch ?? '')
      )
      if (same.length === 1) ws = same[0]
    }
    if (!ws) return { ok: false, reason: `Couldn't find the folder for ${ctx.displayName}.`, hide: false }
    if (ws.hostId && ws.hostId !== 'local') {
      return {
        ok: false,
        reason: `${ctx.displayName} lives on ${ws.hostId}; Sweep only cleans folders on this machine.`,
        hide: true
      }
    }
    // displayName is often just the branch ("main"); lead with the project so tooltips say where.
    const branchName = ctx.displayName || ws.name
    const project = ws.project || ws.path.split(/[\\/]/).filter(Boolean).pop() || branchName
    const name = project === branchName ? project : `${project} / ${branchName}`
    return { ok: true, ws: { name, path: ws.path } }
  }

  function clearHold() {
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
  }

  /** Puts both buttons back to rest, for whatever workspace is focused now. */
  async function rest() {
    clearHold()
    armed = null
    let resolved: Resolved
    try {
      resolved = await resolveWorkspace()
    } catch (error) {
      orca.log(`resolve failed: ${(error as Error).message}`)
      return
    }
    if (!resolved.ok) {
      await Promise.all([update('sweep', { visible: !resolved.hide }), update('deep', { visible: !resolved.hide })])
      if (!resolved.hide) await update('sweep', { text: 'Clean', icon: 'delete', tone: 'neutral', tooltip: resolved.reason })
      return
    }
    const { name } = resolved.ws
    await Promise.all([
      update('sweep', {
        visible: true,
        text: 'Clean',
        icon: 'delete',
        tone: 'neutral',
        tooltip: `Remove build output from ${name}: ${LIGHT_HINT}`
      }),
      update('deep', {
        visible: true,
        text: 'Deep',
        icon: 'package',
        tone: 'neutral',
        tooltip: `Deep clean ${name}. ${DEEP_HINT}`
      })
    ])
  }

  /** Shows a message on one button for a while, then rests. */
  async function hold(id: ItemId, fields: Fields, ms: number) {
    clearHold()
    await update(id, { visible: true, ...fields })
    holdTimer = setTimeout(() => void rest(), ms)
  }

  function describe(result: Result, name: string): { fields: Fields; summary: string } {
    const { removed, skipped, bytes, ms } = result
    const top = removed
      .slice(0, 6)
      .map((r) => `${r.rel} (${formatBytes(r.bytes)})`)
      .join(', ')
    const more = removed.length > 6 ? ` and ${removed.length - 6} more` : ''
    const skippedText = skipped.length
      ? ` Skipped ${skipped.map((s) => `${s.rel}: ${s.reason}`).join('; ')}.`
      : ''
    const seconds = (ms / 1000).toFixed(1)
    const summary = removed.length
      ? `Freed ${formatBytes(bytes)} in ${name} (${seconds}s): ${top}${more}.${skippedText}`
      : `Nothing removed from ${name}.${skippedText}`
    if (!removed.length) {
      return { summary, fields: { text: `${skipped.length} in use, skipped`, icon: 'warning', tone: 'warning', tooltip: summary } }
    }
    return {
      summary,
      fields: {
        text: skipped.length ? `Freed ${formatBytes(bytes)} · ${skipped.length} skipped` : `Freed ${formatBytes(bytes)}`,
        icon: skipped.length ? 'warning' : 'check',
        tone: skipped.length ? 'warning' : 'success',
        tooltip: summary
      }
    }
  }

  async function run(mode: Mode): Promise<string> {
    if (busy) return 'Sweep is already running.'
    const id: ItemId = mode === 'full' ? 'deep' : 'sweep'
    busy = true
    clearHold()
    try {
      const resolved = await resolveWorkspace()
      if (!resolved.ok) {
        await hold('sweep', { text: 'Sweep', icon: 'warning', tone: 'warning', tooltip: resolved.reason }, 5000)
        return resolved.reason
      }
      const { ws } = resolved
      const confirmed = mode === 'full' && armed?.root === ws.path && Date.now() < armed.until
      if (mode === 'light' || armed) armed = null

      await update(id, { text: 'Scanning…', icon: 'search', tone: 'accent' })
      const found = await plan(ws.path, mode)
      const count = found.targets.filter((t) => t.kind !== 'trash').length

      if (found.targets.length === 0) {
        await hold(id, { text: 'Already clean', icon: 'check', tone: 'success', tooltip: `Nothing to remove in ${ws.name}.` }, 3000)
        return `Nothing to remove in ${ws.name}.`
      }

      // Deep clean deletes dependencies: show what it found and wait for a second click.
      if (mode === 'full' && !confirmed) {
        const arming = { root: ws.path, until: Date.now() + CONFIRM_MS }
        armed = arming
        const names = found.targets.map((t) => t.rel)
        const list = names.slice(0, 8).join(', ') + (names.length > 8 ? ` +${names.length - 8} more` : '')
        const n = count || found.targets.length
        const label = `Confirm: delete ${n} folder${n === 1 ? '' : 's'}`
        const tooltip = `Click again within ${CONFIRM_MS / 1000}s to delete from ${ws.name}: ${list}`
        await hold('deep', { text: label, icon: 'warning', tone: 'danger', tooltip }, CONFIRM_MS)
        // Fill in how much that is while the person decides. Read-only; stops when disarmed.
        const stop = new AbortController()
        const watch = setInterval(() => armed !== arming && stop.abort(), 250)
        void measure(found.targets, undefined, stop.signal)
          .then(({ bytes, complete }) => {
            if (complete && armed === arming) {
              void update('deep', { text: `${label} · ${formatBytes(bytes)}`, tooltip })
            }
          })
          .finally(() => clearInterval(watch))
        return `Run Deep clean again within ${CONFIRM_MS / 1000}s to confirm: ${list}`
      }

      await update(id, { text: 'Cleaning…', icon: 'refresh', tone: 'accent', tooltip: `Cleaning ${ws.name}…` })
      const result = await removeTargets(found.targets, (bytes) =>
        void update(id, { text: `Cleaning… ${formatBytes(bytes)}` })
      )
      const { fields, summary } = describe(result, ws.name)
      orca.log(`[${mode}] ${ws.path}: ${summary}`)
      await hold(id, fields, RESULT_MS)
      return summary
    } catch (error) {
      const message = (error as Error).message
      orca.log(`[${mode}] failed: ${message}`)
      await hold(id, { text: 'Sweep failed', icon: 'error', tone: 'danger', tooltip: message }, RESULT_MS)
      return `Sweep failed: ${message}`
    } finally {
      busy = false
    }
  }

  orca.commands.register('sweep.clean', () => run('light'))
  orca.commands.register('sweep.deep', () => run('full'))

  // Follow focus so tooltips name the right workspace, and never carry a pending
  // deep-clean confirmation over to another workspace.
  orca.events.on('workspace.changed', async () => {
    if (busy) return
    if (!armed) {
      if (!holdTimer) await rest() // a result on screen keeps its few seconds
      return
    }
    const resolved = await resolveWorkspace().catch(() => null)
    if (!resolved?.ok || resolved.ws.path !== armed?.root) await rest()
  })

  void rest()
}
