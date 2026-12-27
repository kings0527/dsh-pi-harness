import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, listTopics } from '../lib/board.js'
import { buildDelta, buildReference, boardSnapshot, HARD_MAX_REFERENCE_BYTES } from '../lib/reference.js'
import { truncateBytes } from '../lib/util.js'
import { fixture } from './fixtures.js'

test('delta repeats the active old plan and new evidence exactly once, then goes quiet', (t) => {
  const f = fixture(t)
  f.topic('work', [{ content: 'OLD_PLAN', tags: ['plan'] }])
  const before = buildReference(f.root)
  f.post('work', { content: 'NEW_EVIDENCE', kind: 'evidence' })
  const built = buildDelta(f.root, before)
  for (const marker of ['OLD_PLAN', 'NEW_EVIDENCE']) assert.equal(built.text.split(marker).length - 1, 1)
  assert.match(built.text, /Goal for work/)
  assert.equal(buildDelta(f.root, built), null)
})

test('kind=plan is pinned without requiring a redundant tag', (t) => {
  const f = fixture(t)
  f.topic('work', [{ content: 'TYPED_PLAN', kind: 'plan' }])
  const before = buildReference(f.root)
  f.post('work', { content: 'evidence' })
  assert.match(buildDelta(f.root, before).text, /\[PLAN\].*TYPED_PLAN/)
})

test('a huge active plan keeps its head and tail inside the recovery ceiling', (t) => {
  const f = fixture(t)
  f.topic('large', [{ content: 'X'.repeat(180000), kind: 'plan' }, { content: 'LAST_NOTE' }])
  const built = buildReference(f.root)
  assert.equal(built.board.large, 2)
  assert.ok(Buffer.byteLength(built.text) <= HARD_MAX_REFERENCE_BYTES, 'the message stays under the hard ceiling')
  assert.ok(built.text.includes('X'.repeat(20000)), 'the plan head survives')
  assert.match(built.text, /read the complete source/, 'the omission is named, not silent')
  assert.match(built.text, /board read topic="large" limit=0/)
  assert.match(built.text, /LAST_NOTE/)
  assert.equal(buildDelta(f.root, built), null)
})

test('a board with hundreds of large notes indexes instead of re-injecting its history', (t) => {
  const f = fixture(t)
  const notes = [{ content: 'PLAN_HEAD' + 'p'.repeat(4000) + 'PLAN_TAIL', kind: 'plan' }]
  for (let i = 0; i < 80; i++) notes.push({ content: `NOTE_${i}_` + 'n'.repeat(4000) })
  f.topic('bulk', notes)
  const built = buildReference(f.root)
  assert.ok(Buffer.byteLength(built.text) <= HARD_MAX_REFERENCE_BYTES, 'the message stays under the hard ceiling')
  assert.ok(Buffer.byteLength(built.text) < 64 * 1024, 'one topic cannot dominate the reference')
  assert.match(built.text, /PLAN_HEAD/)
  assert.match(built.text, /PLAN_TAIL/)
  assert.match(built.text, /NOTE_79_/, 'the newest note is indexed')
  assert.match(built.text, /earlier note\(s\) through #\d+ are indexed but not expanded/)
  assert.match(built.text, /board read topic="bulk"/)
  assert.equal(buildDelta(f.root, built), null)
})

test('unrendered topics never advance receipts and later deltas deliver the backlog', (t) => {
  const f = fixture(t)
  for (let i = 0; i < 200; i++) f.topic(`t${String(i).padStart(3, '0')}`, [{ content: `MARKER_${i}_` }])
  let built = buildReference(f.root)
  assert.equal(Object.hasOwn(built.board, 't199'), false)
  assert.equal(buildDelta(f.root, built) === null, false)
  const delivered = new Set()
  for (let page = 0; built && page < 30; page++) {
    const board = built.omitted.find((group) => group.key === 'board')
    assert.equal(built.text.split('MARKER_').length - 1, board.shown)
    for (const id of Object.keys(built.board)) delivered.add(id)
    built = buildDelta(f.root, built)
  }
  assert.equal(built, null)
  assert.equal(delivered.size, 200)
})

test('complete XML-escaped goal, plan and handoff survive while note bodies become index rows', (t) => {
  const f = fixture(t)
  const objective = '<&>😀'.repeat(10000) + 'GOAL_CRITICAL_END'
  f.handoff('handoff detail '.repeat(1000) + 'HANDOFF_CRITICAL_END')
  const goal = { id: 'g', revision: 1, phase: 'active', objective }
  f.topic('work', [{ content: 'PLAN_BEGIN' + 'plan '.repeat(10000) + 'PLAN_END', kind: 'plan' }], { goal: 'topic '.repeat(1000) + 'TOPIC_END' })
  const first = buildReference(f.root, { maxBytes: 4000, goal })
  for (const marker of ['GOAL_CRITICAL_END', 'PLAN_BEGIN', 'PLAN_END', 'HANDOFF_CRITICAL_END', 'TOPIC_END']) assert.ok(first.text.includes(marker), marker)
  assert.ok(first.text.includes('&lt;&amp;&gt;😀'))
  assert.ok(Buffer.byteLength(first.text) <= HARD_MAX_REFERENCE_BYTES, 'the message stays under the hard ceiling')
  f.post('work', { content: '<&>'.repeat(20000) + 'EVIDENCE_END' })
  const next = buildDelta(f.root, first, { maxBytes: 1, goal })
  for (const marker of ['GOAL_CRITICAL_END', 'PLAN_END', 'HANDOFF_CRITICAL_END', 'TOPIC_END']) assert.ok(next.text.includes(marker), marker)
  assert.match(next.text, /board read topic="work" limit=0/, 'the full evidence body is named, not inlined')
  assert.ok(!next.text.includes('EVIDENCE_END'), 'a fresh note body is an index row, not inlined history')
  assert.ok(Buffer.byteLength(next.text) <= HARD_MAX_REFERENCE_BYTES, 'the delta stays under the hard ceiling')
})

test('legacy byte limits are ignored but fallback rows do not advance boardSnapshot receipts', (t) => {
  const f = fixture(t)
  f.topic('work', [{ content: 'COMPLETE_NOTE_' + 'x'.repeat(3000) }], { goal: 'G'.repeat(4000) })
  const built = buildReference(f.root, { maxBytes: 0 })
  assert.match(built.text, /board read topic="work"/)
  assert.equal(built.board.work, undefined)
  assert.equal(boardSnapshot(f.root, { totalBytes: 1, budgetTokens: 2048 }).seqs.work, undefined)
  const delivered = buildDelta(f.root, built, { budgetTokens: 10000 })
  assert.equal(delivered.board.work, 1)
  assert.equal(buildDelta(f.root, delivered, { budgetTokens: 10000 }), null)
})

test('structured targets, verdicts, actor identity and unknowns remain visible', (t) => {
  const f = fixture(t)
  f.topic('work', [
    { content: 'Claim', kind: 'claim', actor: { id: 'actor-exact' }, material: true },
    { content: 'Verified', kind: 'verification', targets: [{ topic: 'work', seq: 1 }] },
    { content: 'Settled', kind: 'convergence', verdict: 'EXACT_VERDICT', unresolved: [{ topic: 'work', seq: 1 }] },
  ])
  const built = buildReference(f.root)
  for (const marker of ['actor-exact', 'EXACT_VERDICT', 'targets', 'unresolved', 'material']) assert.ok(built.text.includes(marker), marker)
})

test('knowledge indexes page without clipping rows and invalidate when rewritten', (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'))
  const path = join(f.root, 'knowledge', 'index.md')
  writeFileSync(path, Array.from({ length: 500 }, (_, i) => `row-${i}.md | description ${i} ` + 'd'.repeat(500)).join('\n'))
  const indexed = buildReference(f.root)
  assert.match(indexed.text, /knowledge list scope=project offset=/)
  assert.ok(indexed.text.includes('whole row(s) remain'), 'a 500-row index still pages')
  writeFileSync(path, Array.from({ length: 180 }, (_, i) => `Free form line ${i}`).join('\n'))
  const free = buildDelta(f.root, indexed)
  assert.match(free.text, /Project knowledge index/)
  assert.equal(buildDelta(f.root, free), null)
})

test('knowledge rows spend the budget an empty Board leaves unused', (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'))
  writeFileSync(
    join(f.root, 'knowledge', 'index.md'),
    Array.from({ length: 30 }, (_, i) => `kb-${String(i).padStart(2, '0')}.md | reusable finding ${i}`).join('\n'),
  )
  const built = buildReference(f.root, { budgetTokens: 4096 })
  const group = built.omitted.find((candidate) => candidate.key === 'knowledge-project')
  // Each row is ~120 units, so the 4096-unit envelope has room for all 30 once
  // the unused Board/archive/context allocations flow back in pass 2.
  assert.ok(group.shown >= 20, `knowledge rows should use the leftover budget (shown ${group.shown} of ${group.total})`)
  assert.ok(Buffer.byteLength(built.text, 'utf-8') <= 4096 + 700, 'and still stay inside the index envelope')
  assert.equal(buildDelta(f.root, built), null)
})

test('a replaced topic and a new handoff are detected without new sequence numbers', (t) => {
  const f = fixture(t)
  f.topic('work', [{ content: 'OLD' }])
  const before = buildReference(f.root)
  f.topic('work', [{ content: 'REPLACED' }], { createdAt: 2000 })
  const replaced = buildDelta(f.root, before)
  assert.match(replaced.text, /REPLACED/)
  f.handoff('NEW_HANDOFF')
  assert.match(buildDelta(f.root, replaced).text, /NEW_HANDOFF/)
})

test('unreadable topics degrade to an index warning without receipts or exceptions', (t) => {
  const f = fixture(t)
  const path = join(f.root, '.pi-board', 'topics', 'broken.jsonl')
  mkdirSync(join(f.root, '.pi-board', 'topics'), { recursive: true })
  writeFileSync(path, '#META#{"id":"broken","goal":"recover later","status":"open","createdAt":1000}\nnot-json\n')
  const before = buildReference(f.root)
  assert.match(before.text, /Board topic broken is unreadable/)
+  // The warning itself is the delivery: it takes a receipt, so it is not repeated.
+  assert.equal(before.board.broken, 0)
  // The warning is delivered once per state; an unchanged corrupted file must
  // not produce a delta on every step.
  assert.equal(buildDelta(f.root, before), null)
  mkdirSync(join(f.root, '.pi-board', 'topics', 'archive'), { recursive: true })
  writeFileSync(join(f.root, '.pi-board', 'topics', 'archive', 'old.jsonl'), '#META#{"id":"old","goal":"old","status":"closed","createdAt":1000}\nnot-json\n')
  // A corrupted archive entry is not read for the reference: the archive
  // pointer counts it, and the listing still shows it.
  const archived = buildDelta(f.root, before)
  assert.match(archived.text, /Archive \(1 of 1 rows shown\)/)
  assert.match(archived.text, /- 1 closed topic lives under \.pi-board\/topics\/archive\//)
  assert.ok(!/Board topic old/.test(archived.text))
  assert.equal(buildDelta(f.root, archived), null)
  assert.ok(listTopics(f.root).some((row) => row.id === 'old' && row.status === 'error' && row.archived === true))
})

/** Write a well-formed closed topic straight into the archive directory. */
function archivedTopic(f, id, notes = 2) {
  mkdirSync(join(f.root, '.pi-board', 'topics', 'archive'), { recursive: true })
  const records = Array.from({ length: notes }, (_, i) => JSON.stringify({ seq: i + 1, author: 'test', timestamp: 1000 + i, content: `NOTE_${id}_${i}` }))
  const meta = { id, goal: `Goal for ${id}`, status: 'closed', createdAt: 1000, closedAt: 2000, integrityVersion: 1, finalSeq: notes }
  writeFileSync(join(f.root, '.pi-board', 'topics', 'archive', `${id}.jsonl`), [`#META#${JSON.stringify(meta)}`, ...records].join('\n') + '\n')
}

test('closed topics are one always-present pointer and are never re-delivered as rows', (t) => {
  const f = fixture(t)
  f.topic('work', [{ content: 'OPEN_NOTE' }])
  for (const id of ['done-a', 'done-b', 'done-c']) archivedTopic(f, id)
  const first = buildReference(f.root, { budgetTokens: 4096 })
  assert.match(first.text, /Archive \(1 of 1 rows shown\):\n\n- 3 closed topics live under \.pi-board\/topics\/archive\//)
  assert.match(first.text, /board list status=closed/)
  assert.ok(!/Archived Board topic/.test(first.text), 'no closed topic is rendered as a row')
  assert.equal(first.archiveCount, 3)
  assert.equal(buildDelta(f.root, first, { budgetTokens: 4096 }), null, 'nothing about the archive is re-delivered')

  // A topic closed during the session is announced once and the pointer's count follows.
  const open = join(f.root, '.pi-board', 'topics', 'work.jsonl')
  const body = readFileSync(open, 'utf-8').replace('"status":"open"', '"status":"closed"')
  rmSync(open)
  writeFileSync(join(f.root, '.pi-board', 'topics', 'archive', 'work.jsonl'), body)
  const delta = buildDelta(f.root, first, { budgetTokens: 4096 })
  assert.match(delta.text, /Board topic work is no longer open/)
  assert.match(delta.text, /- 4 closed topics live under/)
  assert.equal(buildDelta(f.root, delta, { budgetTokens: 4096 }), null)
})

test('withdrawn plans are not repinned; historical records keep their retraction metadata', (t) => {
  const f = fixture(t)
  const notes = f.topic('work', [
    { content: 'WITHDRAWN_PLAN', kind: 'plan' },
    { content: 'Withdraw', kind: 'retraction', targets: [{ topic: 'work', seq: 1 }] },
  ])
  const before = buildReference(f.root)
  assert.match(before.text, /\[RETRACTED\]\[PLAN\]/)
  f.post('work', { content: 'NEW_EVIDENCE' })
  const next = buildDelta(f.root, before)
  assert.ok(!next.text.includes('WITHDRAWN_PLAN'))
  assert.ok(!digest({ id: 'work' }, notes, { sinceSeq: 2 }).text.includes('WITHDRAWN_PLAN'))
})

test('retracting a retraction restores the plan, cross-topic seqs do not retract local plans', (t) => {
  const f = fixture(t)
  f.topic('work', [
    { content: 'RESTORED_PLAN', kind: 'plan' },
    { content: 'Withdraw', kind: 'retraction', targets: [{ topic: 'work', seq: 1 }] },
    { content: 'Undo withdrawal', kind: 'retraction', targets: [{ topic: 'work', seq: 2 }] },
    { content: 'Withdraw remote', kind: 'retraction', targets: [{ topic: 'other', seq: 1 }] },
  ])
  const first = buildReference(f.root)
  f.post('work', { content: 'NEW_EVIDENCE' })
  assert.match(buildDelta(f.root, first).text, /RESTORED_PLAN/)
})

test('valid prototype-like topic IDs retain own receipts and do not repeat forever', (t) => {
  const f = fixture(t)
  for (const id of ['__proto__', 'constructor', 'toString']) f.topic(id, [{ content: `${id}_NOTE` }])
  const before = buildReference(f.root)
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.ok(Object.hasOwn(before.board, id))
    assert.equal(before.board[id], 1)
  }
  assert.equal(buildDelta(f.root, before), null)
})

test('UTF-8 utility truncation still counts markers for explicit non-reference uses', () => {
  for (let cap = 0; cap < 100; cap++) {
    const clipped = truncateBytes('😀<&>中'.repeat(100), cap)
    assert.ok(Buffer.byteLength(clipped) <= cap)
    assert.ok(!/[\uD800-\uDBFF]$/.test(clipped))
  }
})

test('large pinned goal and plans do not starve knowledge rows or cause infinite empty deltas', (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'))
  writeFileSync(
    join(f.root, 'knowledge', 'index.md'),
    Array.from({ length: 20 }, (_, i) => `kb-${i}.md | reusable finding ${i}`).join('\n'),
  )
  f.topic('pinned-plan', [{ content: 'P'.repeat(12000), kind: 'plan' }])
  f.topic('unpinned-open', [{ content: 'UNPINNED_EVIDENCE_ROW' }])
  const goal = { id: 'g1', revision: 1, phase: 'active', objective: '长目标说明'.repeat(800) }

  const first = buildReference(f.root, { budgetTokens: 4096, goal })
  const kbGroup = first.omitted.find((group) => group.key === 'knowledge-project')
  assert.ok(kbGroup.shown > 0, 'project knowledge index must not be starved to 0 by pinned blocks')
  assert.match(first.text, /kb-0\.md/)
  assert.match(first.text, /UNPINNED_EVIDENCE_ROW/)
  assert.equal(first.board['unpinned-open'], 1)
  assert.equal(buildDelta(f.root, first, { budgetTokens: 4096, goal }), null)
})

test('unpinned board topic exceeding initial group slice upgrades via unused sibling budget and converges', (t) => {
  const f = fixture(t)
  // ~2400B topic row exceeds board's 43% slice of 4096B (~1480B) in Pass 1,
  // but fits cleanly within the total 4096B envelope once unused archive/context budget is shared.
  const notes = Array.from({ length: 18 }, (_, i) => ({ content: `evidence_item_${i}_` + 'e'.repeat(60), kind: 'evidence' }))
  f.topic('mid-sized-open', notes, { goal: 'verify mid-sized unpinned topic receipt convergence' })
  f.topic('closed-old', [{ content: 'archived note' }], { status: 'closed' })

  const first = buildReference(f.root, { budgetTokens: 4096 })
  assert.equal(first.board['mid-sized-open'], 18, 'topic upgrades from fallback to full row using unused sibling budget')
  assert.equal(buildDelta(f.root, first, { budgetTokens: 4096 }), null, 'subsequent delta converges to null')
})

test('oversized unpinned topics each get their full row over a few deltas, then deltas go quiet', (t) => {
  const f = fixture(t)
  // Long goals make rows of ~3.6 KB, ~3.0 KB and ~2.0 KB: none fits a delta's
  // first Board slice next to the others, each fits once it is on its own.
  for (const [id, size] of [['big-a', 3300], ['big-b', 2700], ['big-c', 1700]]) {
    f.topic(id, [{ content: `NOTE_${id}` }], { goal: `G${id}_`.repeat(Math.ceil(size / 7)) })
  }
  let built = buildReference(f.root, { budgetTokens: 4096 })
  let deltas = 0
  while (deltas < 12) {
    const delta = buildDelta(f.root, built, { budgetTokens: 4096 })
    if (delta === null) break
    built = delta
    deltas += 1
  }
  assert.ok(deltas <= 4, `the backlog should be delivered in a handful of deltas (took ${deltas})`)
  assert.equal(buildDelta(f.root, built, { budgetTokens: 4096 }), null, 'and then deltas go quiet')
  for (const id of ['big-a', 'big-b', 'big-c']) assert.equal(built.board[id], 1, `${id} gets its full row`)
})

test('a row too large for any delta is pointed at once with its goal, then the topic goes quiet until it changes', (t) => {
  const f = fixture(t)
  f.topic('huge', [{ content: 'NOTE_huge' }], { goal: 'GOAL_MARKER_' + 'G'.repeat(9000) })
  const first = buildReference(f.root, { budgetTokens: 4096 })
  assert.match(first.text, /Board topic huge is open for GOAL_MARKER_/)
  const second = buildDelta(f.root, first, { budgetTokens: 4096 })
  assert.ok(second, 'the delta re-offers the row once')
  assert.match(second.text, /Board topic huge is open for GOAL_MARKER_/, 'the pointer still names the goal')
  assert.equal(buildDelta(f.root, second, { budgetTokens: 4096 }), null, 'then the topic goes quiet')
  f.post('huge', { content: 'changed after all' })
  assert.notEqual(buildDelta(f.root, second, { budgetTokens: 4096 }), null, 'a new note makes it fresh again')
})
