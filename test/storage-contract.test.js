import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import * as core from '../dist/core.js'
import * as engine from '../lib/engine.js'
import { knowledgeRoot } from '../lib/knowledge.js'
import { boardTool, knowledgeTool } from '../lib/tools.js'
import { prepareCore } from '../scripts/prepare-core.mjs'
import { fixture } from './fixtures.js'

test('Windows project/workspace/global readers and writers resolve identical roots', (t) => {
  const f = fixture(t)
  const sub = join(f.root, 'subproject')
  mkdirSync(sub)
  for (const scope of ['project', 'workspace', 'global']) {
    assert.equal(core.runWithProjectRoot(sub, () => core.getKnowledgeRoot(scope)), knowledgeRoot(sub, scope))
  }
})

test('both WSL UNC spellings use the same Linux home for global reads and writes', () => {
  for (const project of [String.raw`\\wsl.localhost\Ubuntu-26.04\home\audit\git\project`, String.raw`\\wsl$\Ubuntu-26.04\home\audit\git\project`]) {
    const readRoot = knowledgeRoot(project, 'global')
    const writeRoot = core.runWithProjectRoot(project, () => core.getKnowledgeRoot('global'))
    assert.equal(writeRoot, readRoot)
    assert.match(writeRoot, /home[\\/]audit[\\/]\.pi-harness[\\/]knowledge$/)
    assert.ok(!writeRoot.startsWith(homedir()))
  }
})

test('unscoped core home resolution remains unchanged', () => {
  assert.equal(core.getKnowledgeRoot('global'), join(homedir(), '.pi-harness', 'knowledge'))
})

test('overlapping async project scopes do not share storage roots', async (t) => {
  const a = fixture(t)
  const b = fixture(t)
  const roots = await Promise.all([a.root, b.root].map((root) => core.runWithProjectRoot(root, async () => {
    await Promise.resolve()
    return core.getKnowledgeRoot('project')
  })))
  assert.deepEqual(roots, [knowledgeRoot(a.root), knowledgeRoot(b.root)])
})

test('core build patch is reproducible, idempotent and rejects unknown resolver layouts', () => {
  const source = 'function getKnowledgeRoot(scope = "project") {\n  assertScope(scope);\n  return legacy(scope);\n}\n'
  const patched = prepareCore(source)
  assert.match(patched, /return dshKnowledgeRoot\(dshRoot, scope\)/)
  assert.equal(prepareCore(patched), patched)
  const actual = readFileSync(new URL('../dist/core.js', import.meta.url), 'utf-8')
  assert.equal(prepareCore(actual), actual)
  const gate = 'function assessCloseReadiness(topicId) { const active = activeNotes(topicId, notes); }'
  const rebuilt = prepareCore(`${source}\n${gate}`)
  assert.match(rebuilt, /dshCloseNotes\(notes, topicId, activeNotes\(topicId, notes\)\)/)
  assert.equal(prepareCore(rebuilt), rebuilt)
  assert.throws(() => prepareCore(`${source}\n${gate.replace('activeNotes', 'changed')}`), /Unknown pi core close gate/)
  assert.throws(() => prepareCore('unknown'), /Unknown pi core/)
})

test('project/global writes read back from the same tool and retain global provenance', async (t) => {
  const f = fixture(t)
  const tool = knowledgeTool({ getProjectRoot: () => f.root })
  for (const scope of ['project', 'global']) {
    const path = `roundtrip-${scope}.md`
    await tool.execute({ action: 'add', path, scope, content: `FACT_${scope}`, source: 'audit#1', description: 'Round trip' })
    assert.match((await tool.execute({ action: 'read', path, scope })).text, new RegExp(`FACT_${scope}`))
    assert.equal((await tool.execute({ action: 'audit', scope })).text.includes('no dead rows'), true)
  }
  const events = readFileSync(join(f.root, '.pi-board', 'events.jsonl'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(events.some((event) => event.details?.scope === 'global'))
})

test('verification errors never write a note; evidence and targeted claim verification succeed', async (t) => {
  const f = fixture(t)
  const tool = boardTool({ getProjectRoot: () => f.root })
  const exec = { agent: { id: 'audit', session: {} } }
  await tool.execute({ action: 'open', topic: 'audit', goal: 'Verify validation contracts' }, exec)
  await tool.execute({ action: 'post', topic: 'audit', kind: 'evidence', content: 'Observed test result' }, exec)
  const path = join(f.root, '.pi-board', 'topics', 'audit.jsonl')
  const before = readFileSync(path, 'utf-8')
  await assert.rejects(tool.execute({ action: 'post', topic: 'audit', kind: 'verification', content: 'Invalid' }, exec), /requires at least one target/)
  await assert.rejects(tool.execute({ action: 'post', topic: 'audit', kind: 'verification', targets: [{ topic: 'audit', seq: 1 }], content: 'Invalid' }, exec), /target must be claim/)
  assert.equal(readFileSync(path, 'utf-8'), before)
  await tool.execute({ action: 'post', topic: 'audit', kind: 'claim', content: 'A proposition', material: true }, exec)
  const receipt = await tool.execute({ action: 'post', topic: 'audit', kind: 'verification', targets: [{ topic: 'audit', seq: 2 }], content: 'Verified' }, exec)
  assert.match(receipt.text, /Posted #3/)
  assert.equal(engine.readTopicCore_(f.root, 'audit').topic.status, 'open')
})

test('close receipt names what the convergence rests on and only asks for evidence-backed distillation', async (t) => {
  const f = fixture(t)
  const tool = boardTool({ getProjectRoot: () => f.root })
  const exec = { agent: { id: 'audit', session: {} } }
  const post = (topic, args) => tool.execute({ action: 'post', topic, ...args }, exec)

  await tool.execute({ action: 'open', topic: 'evidence-only', goal: 'g' }, exec)
  await post('evidence-only', { kind: 'evidence', content: 'Observed X' })
  await post('evidence-only', { kind: 'convergence', verdict: 'X holds', content: 'Converged on the evidence' })
  const evidenceOnly = await tool.execute({ action: 'close', topic: 'evidence-only' }, exec)
  assert.match(evidenceOnly.text, /\[basis=evidence-only: 0 material claims/)
  assert.doesNotMatch(evidenceOnly.text, /distill the durable conclusions/)

  await tool.execute({ action: 'open', topic: 'verified', goal: 'g' }, exec)
  await post('verified', { kind: 'claim', content: 'C', material: true })
  await post('verified', { kind: 'verification', targets: [{ topic: 'verified', seq: 1 }], content: 'V' })
  await post('verified', { kind: 'convergence', verdict: 'C verified', content: 'Converged' })
  const verified = await tool.execute({ action: 'close', topic: 'verified' }, exec)
  assert.match(verified.text, /\[basis=verified-claims: 1 verified material claim/)
  assert.match(verified.text, /distill the durable conclusions/)

  await tool.execute({ action: 'open', topic: 'accepted', goal: 'g' }, exec)
  await post('accepted', { kind: 'claim', content: 'C2', material: true })
  await post('accepted', {
    kind: 'convergence',
    verdict: 'Accepted as unknown',
    content: 'Converged with an open claim',
    unresolved: [{ topic: 'accepted', seq: 1 }],
  })
  const accepted = await tool.execute({ action: 'close', topic: 'accepted' }, exec)
  assert.match(accepted.text, /\[basis=accepted-unresolved-only: 0 verified material claims, 1 accepted/)
})

test('withdrawing the last support blocks a verified close, including under the archive lock', async (t) => {
  const f = fixture(t)
  const tool = boardTool({ getProjectRoot: () => f.root })
  const topic = 'withdrawn'
  const exec = { agent: { id: 'audit', session: {} } }
  const ref = (seq) => ({ topic, seq })
  const post = (kind, seqs, extra) => tool.execute({
    action: 'post', topic, kind, content: kind, targets: seqs.map(ref), ...extra,
  }, exec)
  await tool.execute({ action: 'open', topic, goal: 'Check evidence' }, exec)
  await post('evidence', [])
  await post('claim', [1], { material: true })
  await post('verification', [2])
  await post('convergence', [], { verdict: 'passed' })
  assert.equal(engine.assessCloseReadiness(f.root, topic).ready, true)
  await post('retraction', [1])
  assert.match((await tool.execute({ action: 'close', topic }, exec)).text, /Close blocked/)
  assert.throws(() => engine.closeTopic(f.root, topic), /close blocked/)
  assert.equal(engine.hasArchivedTopic(f.root, topic), false)
  await post('convergence', [], { verdict: 'unknown', unresolved: [ref(2)] })
  const receipt = await tool.execute({ action: 'close', topic }, exec)
  assert.match(receipt.text, /basis=accepted-unresolved-only: 0 verified/)
  assert.doesNotMatch(receipt.text, /distill the durable conclusions/)
})

test('claim chains keep alternative support and recover when a retraction is undone', async (t) => {
  const f = fixture(t)
  const topic = 'chain'
  const actor = { id: 'audit' }
  const post = (kind, seqs, extra) => engine.postNote(f.root, topic, {
    actor, kind, content: kind, targets: seqs.map(seq => ({ topic, seq })), ...extra,
  })
  engine.openTopic(f.root, topic, 'Track evidence', { actor })
  post('evidence', [])
  post('evidence', [])
  post('claim', [1, 2])
  post('claim', [3], { material: true })
  post('claim', [], { material: true })
  post('verification', [4, 5])
  post('convergence', [], { verdict: 'passed' })
  post('retraction', [1])
  assert.equal(engine.assessCloseReadiness(f.root, topic).ready, true)
  post('retraction', [2])
  assert.deepEqual(engine.assessCloseReadiness(f.root, topic).openMaterialClaims, [{ topic, seq: 4 }])
  post('retraction', [9])
  assert.equal(engine.assessCloseReadiness(f.root, topic).ready, true)
  post('retraction', [2])
  post('convergence', [], { verdict: 'partial', unresolved: [{ topic, seq: 4 }] })
  const tool = boardTool({ getProjectRoot: () => f.root })
  const receipt = await tool.execute({ action: 'close', topic }, { agent: actor })
  assert.match(receipt.text, /1 verified material claim\(s\), 1 accepted as unresolved/)
  assert.doesNotMatch(receipt.text, /distill the durable conclusions/)
})

test('a corrupted archive entry keeps its row in board list status=closed and stays out of status=open', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, '.pi-board', 'topics', 'archive'), { recursive: true })
  writeFileSync(join(f.root, '.pi-board', 'topics', 'archive', 'broken.jsonl'), '#META#{"id":"broken","goal":"g","status":"closed","createdAt":1000}\nnot-json\n')
  const tool = boardTool({ getProjectRoot: () => f.root })
  const closed = await tool.execute({ action: 'list', status: 'closed' })
  assert.match(closed.text, /- broken \[error, archived\]/)
  const open = await tool.execute({ action: 'list', status: 'open' })
  assert.doesNotMatch(open.text, /broken/)
})
