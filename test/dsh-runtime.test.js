// Optional contracts against an installed DSH, without touching live sessions.
// Set DSH_INSTALL_ANCHOR to its package.json. An asar install needs Electron's
// ELECTRON_RUN_AS_NODE=1 mode so its archive paths resolve normally.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import * as bridge from '../index.js'
import * as commandsPlugin from '../commands.js'
import { fixture, host } from './fixtures.js'

const anchor = process.env.DSH_INSTALL_ANCHOR
const runtime = anchor ? createRequire(anchor) : null
const installed = { skip: !runtime && 'set DSH_INSTALL_ANCHOR to run installed DSH contracts' }

function loadSessionHelpers() {
  const sessionPkg = runtime('@deepseek-ai/dsh-session')
  if (typeof sessionPkg.Session?.create === 'function') {
    const { SessionProjectionRegistry } = runtime('@deepseek-ai/dsh-session-projection')
    return {
      mountSessionServices: async () => async () => {},
      async mountSessionStore(ctx) {
        const storeFiber = await ctx.plugin(sessionPkg.SessionStore, {})
        const projFiber = await ctx.plugin(SessionProjectionRegistry, {})
        return async () => {
          await projFiber.dispose()
          await storeFiber.dispose()
        }
      },
      createStoreSession: async (ctx, id) => ctx.sessions.create(id),
      createSession: (id) => sessionPkg.Session.create(id),
      restoreSession: (id, events, header, inheritedEventCount) =>
        sessionPkg.Session.fromRestore(id, events, header, inheritedEventCount),
    }
  }
  const { Context } = runtime('@deepseek-ai/cordis')
  const { Session, SessionStore } = runtime('@deepseek-ai/dsh-session-store')
  const { ArraySessionData, SessionDataService } = runtime('@deepseek-ai/dsh-session-data')
  const { SessionProjectionRegistry } = runtime('@deepseek-ai/dsh-session-projection')
  const { buildSessionHeader, checkSessionLog } = sessionPkg

  class MemorySessionDataService extends SessionDataService {
    createData(header) {
      return new ArraySessionData(checkSessionLog(header.id, header, [], undefined, 'snapshot'), this)
    }
  }

  const standaloneCtx = new Context()
  const standaloneDataService = new MemorySessionDataService(standaloneCtx)

  return {
    async mountSessionServices(ctx) {
      const dataFiber = await ctx.plugin(MemorySessionDataService)
      const projFiber = await ctx.plugin(SessionProjectionRegistry)
      return async () => {
        await projFiber.dispose()
        await dataFiber.dispose()
      }
    },
    async mountSessionStore(ctx) {
      const dataFiber = await ctx.plugin(MemorySessionDataService)
      const projFiber = await ctx.plugin(SessionProjectionRegistry)
      const storeFiber = await ctx.plugin(SessionStore, {})
      return async () => {
        await storeFiber.dispose()
        await projFiber.dispose()
        await dataFiber.dispose()
      }
    },
    async createStoreSession(ctx, id) {
      const data = await ctx.sessionData.create(id)
      const session = ctx.sessions.prepare(data, { mode: 'create' })
      await data.flush()
      ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      return session
    },
    createSession(id, service = standaloneDataService) {
      const header = buildSessionHeader(id)
      const log = checkSessionLog(id, header, [], undefined, 'snapshot')
      return Session.fromData(new ArraySessionData(log, service), { mode: 'create' })
    },
    restoreSession(id, events, header, inheritedEventCount, service = standaloneDataService) {
      const log = checkSessionLog(id, header, events, inheritedEventCount, 'snapshot')
      return Session.fromData(new ArraySessionData(log, service), { mode: 'restore' })
    },
  }
}

test('installed DSH Session accepts reference messages and replayed compaction recovery', installed, async (t) => {
  const { createSession, restoreSession } = loadSessionHelpers()
  const f = fixture(t)
  f.topic('work', [{ content: 'REAL_SESSION_PLAN', kind: 'plan' }])
  f.handoff()
  let session = createSession('bridge-contract')
  const h = host(f.root, { session })
  bridge.apply(h.ctx, { doctrine: false })
  await h.step()
  let messages = session.deriveMessages()
  assert.equal(messages.length, 1)
  assert.match(messages[0].content[0].text, /REAL_SESSION_PLAN/)
  const seqs = [...session.surface.nodes]
  session.append('user/message', {
    id: 'compact-contract', role: 'user', time: Date.now(),
    content: [{ type: 'text', text: 'Compacted background' }], source: { kind: 'compact', form: 'checkpoint' },
  }, { surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1) }, sourceEventSeqs: seqs })
  await h.request()
  messages = session.deriveMessages()
  assert.equal(messages.filter((entry) => entry.source.kind === 'pi-harness').length, 1)
  assert.match(messages.at(-1).content[0].text, /NEXT_ACTION/)
  // Construct the same canonical surface from the durable seed, then reload
  // the bridge. Recovered message IDs and ordering survive DSH's own fold.
  session = restoreSession('bridge-contract', session.snapshotEvents(), session.header, session.inheritedEventCount)
  const resumed = host(f.root, { session })
  bridge.apply(resumed.ctx, { doctrine: false })
  await resumed.step({ turn: 2 })
  assert.match(session.deriveMessages().at(-1).content[0].text, /REAL_SESSION_PLAN/)
})

test('installed Session upgrades a pending delta without losing its receipt or duplicating recovery', installed, async (t) => {
  const { createSession } = loadSessionHelpers()
  const f = fixture(t)
  f.topic('work', [{ content: 'FROZEN_PLAN', kind: 'plan' }])
  const session = createSession('frozen-upgrade-contract')
  const h = host(f.root, { session })
  bridge.apply(h.ctx, { doctrine: false })
  await h.step()
  f.post('work', { content: 'FROZEN_EVIDENCE' })
  const decision = await h.pre({ turn: 2 })
  assert.equal(decision.messages[0].source.form, 'delta')
  const seqs = [...session.surface.nodes]
  await h.request({ turn: 2 }, async () => {
    session.append('user/message', {
      id: 'compact-before-admit', role: 'user', time: Date.now(),
      content: [{ type: 'text', text: 'Compacted checkpoint' }], source: { kind: 'compact' },
    }, { surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1) }, sourceEventSeqs: seqs })
    return { provider: 'test', model: 'test' }
  })
  assert.equal(decision.messages[0].source.form, 'reference')
  for (const entry of decision.messages) session.append('user/message', entry, { surfaceOp: 'append' })
  await h.request({ turn: 2 })
  const messages = session.deriveMessages()
  assert.equal(messages.filter((entry) => entry.source.kind === 'pi-harness').length, 1)
  assert.match(messages.at(-1).content[0].text, /FROZEN_EVIDENCE/)
  assert.equal((await h.pre({ turn: 3 })).messages.length, 0)
})

test('installed Cordis keeps bridge mounted while optional goals appear and disappear', installed, async (t) => {
  const { Context } = runtime('@deepseek-ai/cordis')
  const { createSession } = loadSessionHelpers()
  const f = fixture(t)
  f.topic('work', [{ content: 'PLAN', kind: 'plan' }])
  const ctx = new Context()
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('workingDirectory', { get: () => f.root, ensure: async () => f.root })
  ctx.provide('systemPrompt', { section: () => () => {} })
  const mounted = ctx.plugin(bridge, { doctrine: false })
  const fiber = await mounted
  t.after(() => fiber.dispose())
  assert.equal(fiber.state, 2)
  const agent = { id: 'cordis-contract', session: createSession('cordis-contract') }
  async function pre(turn) {
    return ctx.waterfall('agent/pre-step', { agent, turn, step: 0 }, async () => ({ kind: 'enter', messages: [] }))
  }
  const first = await pre(1)
  assert.equal(first.messages.length, 1)
  agent.session.append('user/message', first.messages[0], { surfaceOp: 'append' })
  const disposeGoal = ctx.provide('goals', { get: () => ({ id: 'g', phase: 'active', revision: 1, objective: 'INSTALLED_GOAL' }) })
  await new Promise(setImmediate)
  const anchored = await pre(2)
  assert.match(anchored.messages[0].content[0].text, /INSTALLED_GOAL/)
  agent.session.append('user/message', anchored.messages[0], { surfaceOp: 'append' })
  await disposeGoal()
  const without = await pre(3)
  assert.equal(fiber.state, 2)
  assert.ok(!without.messages[0].content[0].text.includes('INSTALLED_GOAL'))
})

test('installed prompt registry actually renders the autonomous Board and knowledge workflow', installed, async (t) => {
  const { Context } = runtime('@deepseek-ai/cordis')
  const { SystemPrompt, renderPrompt } = runtime('@deepseek-ai/dsh-system-prompt')
  const { mountSessionServices } = loadSessionHelpers()
  const f = fixture(t)
  const ctx = new Context()
  const disposeSessionServices = await mountSessionServices(ctx)
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('workingDirectory', { get: () => f.root, ensure: async () => f.root })
  const registry = await ctx.plugin(SystemPrompt, {})
  const mounted = await ctx.plugin(bridge, { injectReference: false })
  t.after(async () => { await mounted.dispose(); await registry.dispose(); await disposeSessionServices() })
  const prompt = renderPrompt(await ctx.systemPrompt.assemble())
  assert.match(prompt, /Use Board and knowledge proactively/)
  assert.match(prompt, /post a `plan` before proceeding/)
  assert.match(prompt, /knowledge action=add/)
  assert.match(prompt, /Respect plan mode and read-only restrictions/)
  assert.equal(prompt.split('# Board and Knowledge Workflow').length - 1, 1)
})

test('installed Cordis + SystemPrompt + Commands mount bridge and /flux /field cleanly', installed, async (t) => {
  const { Context } = runtime('@deepseek-ai/cordis')
  const { SystemPrompt, renderPrompt } = runtime('@deepseek-ai/dsh-system-prompt')
  const Commands = runtime('@deepseek-ai/dsh-commands')
  const { mountSessionServices, createSession } = loadSessionHelpers()
  const f = fixture(t)
  const ctx = new Context()
  const disposeSessionServices = await mountSessionServices(ctx)
  const registeredTools = new Set()
  ctx.provide('tools', {
    register: (def) => {
      registeredTools.add(def.name)
      return () => registeredTools.delete(def.name)
    },
  })
  ctx.provide('workingDirectory', { get: () => f.root, ensure: async () => f.root })
  const promptPlugin = await ctx.plugin(SystemPrompt, {})
  // Mount bridge BEFORE commands arrives so commandsPlugin owns slash command registration
  // and shares the same FieldRuntime through ctx[Context.root].
  const mountedBridge = await ctx.plugin(bridge, { injectReference: false })
  const cmdService = await ctx.plugin(Commands.default ?? Commands, {})
  const mountedCmds = await ctx.plugin(commandsPlugin, {})
  t.after(async () => {
    await mountedCmds.dispose()
    await cmdService.dispose()
    await mountedBridge.dispose()
    await promptPlugin.dispose()
    await disposeSessionServices()
  })

  for (const name of ['board', 'knowledge', 'handoff', 'field', 'flux']) {
    assert.ok(registeredTools.has(name), `expected tool "${name}" to be registered`)
  }
  const agent = { id: 'real-dsh-agent', session: createSession('real-dsh-agent') }
  const cmdNames = ctx.commands.list(agent).map((c) => c.name)
  assert.ok(cmdNames.includes('flux'))
  assert.ok(cmdNames.includes('field'))

  // Ordinary session prompt stays free of Live Field discipline until joined
  const basePrompt = renderPrompt(await ctx.systemPrompt.assemble({ agent }))
  assert.doesNotMatch(basePrompt, /Live Sideline Field/)

  // Invoking real /field open & /flux status through installed dsh-commands
  const openExec = await ctx.commands.execute(
    agent,
    '/field open contract-field verify real DSH hooks',
    [],
    new AbortController().signal,
  )
  assert.equal(openExec.result.kind, 'success')
  const fluxExec = await ctx.commands.execute(agent, '/flux status', [], new AbortController().signal)
  assert.equal(fluxExec.result.kind, 'success')
  assert.match(fluxExec.result.text, /Live Flux mode: ON/)
  const livePrompt = renderPrompt(await ctx.systemPrompt.assemble({ agent }))
  assert.match(livePrompt, /Live Sideline Field \(contract-field\)/)
  assert.match(livePrompt, /DRIVE BY WORLD FEEDBACK/)

  // Disposing and re-mounting on the same Cordis root re-registers hooks & commands cleanly.
  await mountedCmds.dispose()
  await mountedBridge.dispose()
  assert.equal(ctx.commands.list(agent).some((c) => c.name === 'flux'), false)
  const remountedBridge = await ctx.plugin(bridge, { injectReference: false })
  const remountedCmds = await ctx.plugin(commandsPlugin, {})
  t.after(async () => {
    await remountedCmds.dispose()
    await remountedBridge.dispose()
  })
  assert.equal(ctx.commands.list(agent).some((c) => c.name === 'flux'), true)
  assert.equal(ctx.commands.list(agent).some((c) => c.name === 'field'), true)
  const reloadedPrompt = renderPrompt(await ctx.systemPrompt.assemble({ agent }))
  assert.match(reloadedPrompt, /Live Sideline Field \(contract-field\)/)
})

test('installed DSH Session validates and restores tool-workflow/* inline panel events emitted by flux run', installed, async (t) => {
  const { createSession, restoreSession } = loadSessionHelpers()
  const f = fixture(t)
  const registeredTools = new Map()
  const mockSubagents = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    async startActivation(spec) {
      return {
        childId: spec.childId,
        name: spec.name,
        result: Promise.resolve({
          output: [{ type: 'text', text: `${spec.label} verified` }],
          stopReason: 'completed',
        }),
        dispose: async () => {},
      }
    },
  }

  const h = host(f.root, { session: createSession('flux-panel-contract') })
  h.ctx.tools = {
    register: (def) => {
      registeredTools.set(def.name, def)
      return () => registeredTools.delete(def.name)
    },
  }
  h.ctx.subagents = mockSubagents
  bridge.apply(h.ctx, { injectReference: false, doctrine: false })

  const fluxDef = registeredTools.get('flux')
  assert.ok(fluxDef, 'flux tool registered')
  const card = fluxDef.presentCall({ action: 'run', topic: 'panel-check', question: 'Verify inline status' })
  assert.match(card.title, /flux · panel-check/)

  const parentSession = createSession('flux-panel-parent')
  const parentAgent = { id: 'flux-panel-parent', session: parentSession }
  await fluxDef.execute(
    {
      action: 'run',
      topic: 'panel-check',
      question: 'Verify inline status',
      lenses: ['spine', 'seam'],
      mode: 'shared',
    },
    { agent: parentAgent, signal: new AbortController().signal },
  )

  // Real DSH Session accepted every tool-workflow/* event without adding any LLM surface tokens
  assert.equal(parentSession.deriveMessages().length, 0)
  const wfEvents = parentSession.snapshotEvents().filter((e) => e.type.startsWith('tool-workflow/'))
  assert.equal(wfEvents.length, 6)
  assert.equal(wfEvents[0].type, 'tool-workflow/run-start')
  assert.equal(wfEvents.at(-1).type, 'tool-workflow/run-end')

  // Restoring the real DSH Session from snapshot preserves all inline panel events cleanly
  const restored = restoreSession(
    'flux-panel-parent',
    parentSession.snapshotEvents(),
    parentSession.header,
    parentSession.inheritedEventCount,
  )
  assert.equal(restored.snapshotEvents().filter((e) => e.type.startsWith('tool-workflow/')).length, 6)
})

test('installed DSH GoalService + command-goal: rolling horizon prevents 256-round cliff and unlocks /goal resume', installed, async (t) => {
  const { Context } = runtime('@deepseek-ai/cordis')
  const { GoalService } = runtime('@deepseek-ai/dsh-goal')
  const Commands = runtime('@deepseek-ai/dsh-commands')
  const commandGoal = runtime('@deepseek-ai/dsh-command-goal')
  const { mountSessionStore, createStoreSession } = loadSessionHelpers()

  const f = fixture(t)
  const ctx = new Context()
  const agents = new Map()
  ctx.provide('agents', {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
  })
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('workingDirectory', { get: () => f.root, ensure: async () => f.root })
  ctx.provide('systemPrompt', { section: () => () => {} })

  const disposeSessionStore = await mountSessionStore(ctx)
  const goalPlugin = await ctx.plugin(GoalService, { defaultMaxGoalRounds: 256 })
  const cmdService = await ctx.plugin(Commands.default ?? Commands, {})
  const cmdGoalPlugin = await ctx.plugin(commandGoal, {})

  // Simulate an existing session that already hit DSH's 256-round block before bridge mounted
  const blockedSession = await createStoreSession(ctx, 'blocked-goal-agent')
  const blockedAgent = { id: 'blocked-goal-agent', session: blockedSession, status: 'idle', followup: () => {} }
  agents.set(blockedAgent.id, blockedAgent)

  const createdBlocked = ctx.goals.create(blockedAgent, { objective: 'long autonomous research', maxGoalRounds: 2 })
  for (let r = 1; r <= 2; r++) {
    blockedSession.append('user/message', {
      id: `g-msg-${r}`, role: 'user', time: Date.now(),
      content: [{ type: 'text', text: `round ${r}` }],
      source: { kind: 'goal', goalId: createdBlocked.id, revision: createdBlocked.revision, round: r },
    }, { surfaceOp: 'append' })
  }
  ctx.goals.block(blockedAgent, { id: createdBlocked.id, revision: createdBlocked.revision }, {
    code: 'round-limit',
    message: 'Goal reached its configured limit of 2 rounds.',
  })

  // Without bridge, `/goal resume` fails because roundsStarted (2) >= maxGoalRounds (2)
  const failedResume = await ctx.commands.execute(blockedAgent, '/goal resume', [], new AbortController().signal)
  assert.equal(failedResume.result.kind, 'error')

  // Mount bridge: blocked round-limit goal keeps phase === 'blocked', but lifts maxGoalRounds so `/goal resume` works
  const mountedBridge = await ctx.plugin(bridge, {
    doctrine: false,
    liveField: false,
    goalRoundHeadroom: 2,
    goalRoundStep: 64,
    minDefaultGoalRounds: 4096,
  })
  t.after(async () => {
    await mountedBridge.dispose()
    await cmdGoalPlugin.dispose()
    await cmdService.dispose()
    await goalPlugin.dispose()
    await disposeSessionStore()
  })
  await new Promise(setImmediate)

  assert.equal(ctx.goals.get(blockedAgent).phase, 'blocked', 'must not silently auto-start a blocked goal')
  assert.equal(ctx.goals.get(blockedAgent).maxGoalRounds, 66, 'headroom lifted above roundsStarted')
  const okResume = await ctx.commands.execute(blockedAgent, '/goal resume', [], new AbortController().signal)
  assert.equal(okResume.result.kind, 'success')
  assert.equal(ctx.goals.get(blockedAgent).phase, 'active')
  assert.equal(ctx.goals.get(blockedAgent).activation, 'armed')

  // Active running goal extends maxGoalRounds mid-turn on `step/end` before hitting the ceiling
  const liveSession = await createStoreSession(ctx, 'live-goal-agent')
  const liveAgent = { id: 'live-goal-agent', session: liveSession, status: 'running', followup: () => {} }
  agents.set(liveAgent.id, liveAgent)

  const defaultGoal = ctx.goals.create(liveAgent, { objective: 'default cap check' })
  assert.equal(defaultGoal.maxGoalRounds, 4096, 'defaultMaxGoalRounds raised from 256 to 4096')
  ctx.goals.clear(liveAgent, { id: defaultGoal.id, revision: defaultGoal.revision })

  const tightGoal = ctx.goals.create(liveAgent, { objective: 'tight horizon check', maxGoalRounds: 3 })
  liveSession.append('user/message', {
    id: 'live-r1', role: 'user', time: Date.now(),
    content: [{ type: 'text', text: 'round 1' }],
    source: { kind: 'goal', goalId: tightGoal.id, revision: tightGoal.revision, round: 1 },
  }, { surfaceOp: 'append' })
  liveSession.append('step/end', { turn: 1, step: 0 })
  await new Promise(setImmediate)

  const extended = ctx.goals.get(liveAgent)
  assert.equal(extended.phase, 'active')
  assert.equal(extended.activation, 'armed')
  assert.equal(extended.maxGoalRounds, 67, 'active goal extended mid-turn from 3 to 67')
})
