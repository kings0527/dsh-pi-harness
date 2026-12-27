// Index-first, budgeted references. Full Board notes and knowledge entries are read on demand.
import { join } from 'node:path'
import { activeNotes, digest, latestPlan, listTopicIds, readTopic } from './board.js'
import { handoffPointer } from './handoff.js'
import { knowledgeIndexEntries, knowledgeScopeRoots, scopeRoots } from './knowledge.js'
import { clampEscapedBytes, estimateTokens, exists, mtimeOf, oneLine, sha256 } from './util.js'

export const POLICY =
  'This is a compact index, not the source material. Read the referenced Board note or knowledge file before relying on details. ' +
  'Entries omitted for budget are available through the paged tools; omission does not mean absence.'

export const DEFAULT_REFERENCE_BUDGET_TOKENS = 4096
export const MIN_REFERENCE_BUDGET_TOKENS = 2048

/**
 * The knowledge index is navigation, not content (pi-harness ADR-0017): it is
 * delivered complete and never trimmed to the index budget, which ADR-0012
 * rejects as a fixed byte cap. Only this hard ceiling applies, and when it does
 * the remainder of an index becomes one explicit retrieval marker (ADR-0030),
 * never a silent cut.
 */
export const KNOWLEDGE_INDEX_MAX_BYTES = 64 * 1024
/** Above this size the index carries a one-line notice, as ADR-0012 asks. */
export const KNOWLEDGE_INDEX_NOTICE_BYTES = 24 * 1024
/** Longest description kept on one index row; longer ones end with an ellipsis. */
const KNOWLEDGE_ROW_MAX_CHARS = 400

/**
 * Escaped-byte ceiling for one required recovery block (active goal, handoff
 * pointer, changed Board topic row). Required state is never dropped or turned
 * into a bare pointer, but it is held to its head and tail so one historical
 * note body cannot re-inject megabytes after a compaction or a fresh session.
 */
export const MAX_PINNED_ITEM_BYTES = 64 * 1024
/**
 * Escaped-byte ceiling for one whole injected message. Recovery blocks are
 * shortened head-and-tail until the envelope fits, which keeps the reference
 * far below any provider context window even when several blocks are large.
 */
export const HARD_MAX_REFERENCE_BYTES = 128 * 1024
/** Shrink ladder applied to pinned blocks only when the hard ceiling is exceeded. */
const PINNED_SHRINK_LADDER = [16 * 1024, 8192, 2048]


const escapeXml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const record = () => Object.create(null)
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const stateKey = (entry) => entry.scope + '\0' + entry.path
const quoted = (value) => JSON.stringify(String(value))

export function knowledgeBytes(projectRoot, { activeScopes = [] } = {}) {
  const all = knowledgeIndexEntries(projectRoot, { activeScopes })
  // A retired row is history, not navigation: it leaves the automatic index
  // (the next delta announces it as removed) and stays reachable through the
  // knowledge tools. One disclosure line per scope keeps it from being a
  // black hole.
  const entries = all.filter((entry) => entry.kind !== 'entry' || entry.status === 'active')
  const retired = {}
  for (const entry of all) {
    if (entry.kind !== 'entry' || entry.status === 'active') continue
    const key = knowledgeGroupKey(entry.scope)
    retired[key] = (retired[key] ?? 0) + 1
  }
  // The retired counts take part in the signature: retiring or restoring rows
  // changes what the next delta must say even when no active row changed.
  const content = entries.map((entry) => [entry.scope, entry.path, entry.sourcePath, entry.status, entry.description, entry.revision].join('\t')).join('\n') +
    `\nretired ${JSON.stringify(retired)}`
  let latest = 0
  for (const { root } of scopeRoots(projectRoot)) {
    latest = Math.max(latest, mtimeOf(join(root, 'index.md')), mtimeOf(join(root, 'KNOWLEDGE.md')), mtimeOf(root))
  }
  for (const root of new Set([...knowledgeScopeRoots(projectRoot), ...activeScopes])) {
    latest = Math.max(latest, mtimeOf(join(root, 'KNOWLEDGE.md')))
  }
  return { content, entries, retired, signature: sha256(content), latest }
}
export function activeGoalSignature(goal) {
  return goal?.phase === 'active' ? sha256(JSON.stringify([goal.id, goal.revision, goal.objective])) : ''
}

function topicIndexEntry(projectRoot, id, known = null) {
  try {
    const { topic, notes, cursor = 0 } = known ?? readTopic(projectRoot, id)
    const last = notes.at(-1)
    const plan = latestPlan(notes, id)
    const live = activeNotes(notes, id)
    const convergence = [...live].reverse().find((note) => note.kind === 'convergence' && note.actor)
    const state = convergence ? 'has a convergence note at #' + convergence.seq : 'has no convergence note yet'
    return {
      id,
      // A sequence-only plan pointer cannot restore the task after compaction,
      // but the row still has a ceiling: the plan body keeps its head and tail
      // and every other note renders as a one-line index row.
      text: 'Board topic ' + id + ' is open for ' + flat(topic.goal) + '; it has ' + notes.length + ' notes through #' +
        (last?.seq ?? 0) + ', latest plan ' + (plan ? '#' + plan.seq : 'none') + ', and ' + state +
        '; read details with board read topic=' + quoted(id) + '.' +
        '\nActive plan and fresh notes:\n' + digest(topic, notes, { sinceSeq: cursor }).text,
      // The pointer keeps the goal: a delta that cannot expand the row must
      // still say what the topic is about, not only where it lives.
      fallback: 'Board topic ' + id + ' is open for ' + oneLine(topic.goal, 160) +
        '; its notes are not expanded here; read it with board read topic=' + quoted(id) + '.',
      pinned: Boolean(plan),
      hint: 'board read topic=' + quoted(id) + ' limit=0',
    }
  } catch (error) {
    return {
      id,
      text: 'Board topic ' + id + ' is unreadable (' + flat(error?.message ?? error) + '); inspect it with board read topic=' + quoted(id) + '.',
      fallback: 'Board topic ' + id + ' is unreadable; inspect it with board read topic=' + quoted(id) + '.',
    }
  }
}

function topicStates(projectRoot, previous) {
  const ids = listTopicIds(projectRoot)
  const active = ids.active.sort((a, b) => a.localeCompare(b)).map((id) => {
    try {
      const { topic, notes } = readTopic(projectRoot, id)
      const same = Object.hasOwn(previous?.incarnations ?? {}, id) && previous.incarnations[id] === topic.createdAt
      const cursor = same ? previous.board?.[id] ?? 0 : 0
      return {
        id, topic, notes, cursor,
        fresh: !same || cursor !== (notes.at(-1)?.seq ?? 0),
        index: topicIndexEntry(projectRoot, id, { topic, notes, cursor }),
      }
    } catch (error) {
      // A corrupted topic is reported, not hidden. The report is keyed by the
      // error text so it is delivered once per state, not on every step.
      const message = String(error?.message ?? error)
      const signature = 'unreadable:' + message
      return {
        id,
        error: message,
        signature,
        fresh: previous?.incarnations?.[id] !== signature,
        index: topicIndexEntry(projectRoot, id),
      }
    }
  })
  // Closed topics are not read here: they are disclosed by one pointer (see
  // archivePointer) and reached through `board list` / `board read`.
  return { active, archiveCount: ids.archived.length }
}

/**
 * The archive is never delivered as rows. One always-present line says that
 * it exists, how many topics it holds, where they live and which two commands
 * reach them; a delta repeats it only when the count changes.
 */
function archivePointer(count) {
  const text = count > 0
    ? `${count} closed topic${count === 1 ? ' lives' : 's live'} under .pi-board/topics/archive/ ` +
      '(<id>.jsonl, <id>.summary.md, <id>.decisions.md). List them with board list status=closed; read one with board read topic="<id>".'
    : 'none yet; closed topics move to .pi-board/topics/archive/ and are listed with board list status=closed.'
  return { id: 'archive', text, fallback: text, pinned: true, hint: 'board list status=closed' }
}

function knowledgeGroupKey(scope) {
  if (scope.includes('global')) return 'knowledge-global'
  if (scope.includes('project')) return 'knowledge-project'
  return 'knowledge-workspace'
}

const KNOWLEDGE_TITLES = [
  ['knowledge-project', 'Project knowledge index'],
  ['knowledge-workspace', 'Workspace knowledge index'],
  ['knowledge-global', 'Global knowledge index'],
]

/**
 * Render the knowledge index complete, outside the index budget. The read
 * command is stated once per scope, so a row is just its source path and
 * description. The ceiling is per scope — one large index never silences the
 * others — and past it the rows that no longer fit become one explicit marker
 * naming the exact page command, never a silent cut. Retired rows are not
 * listed; the heading says how many exist, so no ceiling can hide that either.
 */
function knowledgeSection(entries, { changed = new Set(), removed = [], retired = {}, totals, changedRetired = new Set(), maxBytes = KNOWLEDGE_INDEX_MAX_BYTES } = {}) {
  const byScope = new Map()
  for (const entry of entries) {
    const key = knowledgeGroupKey(entry.scope)
    if (!byScope.has(key)) byScope.set(key, [])
    byScope.get(key).push(entry)
  }
  const blocks = []
  const omitted = []
  let bytes = 0
  for (const [key, title] of KNOWLEDGE_TITLES) {
    const rows = byScope.get(key) ?? []
    const gone = removed.filter((row) => knowledgeGroupKey(row.scope) === key)
    const hidden = retired[key] ?? 0
    // A scope with nothing active, nothing removed and nothing retired is silent.
    // In a delta an unchanged scope is silent too, retired rows or not: only a
    // scope whose retired count moved needs to speak.
    if (!rows.length && !gone.length && !(totals ? changedRetired.has(key) : hidden)) continue
    const scope = key.slice('knowledge-'.length)
    const hiddenNote = hidden > 0
      ? ` (${hidden} retired row${hidden === 1 ? '' : 's'} not listed; knowledge list scope=${scope} status=retired)`
      : ''
    const total = totals?.[key]
    const count = total !== undefined && total !== rows.length
      ? `${rows.length} update row${rows.length === 1 ? '' : 's'} of ${total} active`
      : `${rows.length} row${rows.length === 1 ? '' : 's'}`
    const head = `${title} — ${count}${hiddenNote}; read a source with knowledge read path="<path>" scope="${scope}":`
    const rowText = (entry) => {
      const status = entry.status === 'active' ? '' : ` [${entry.status}]`
      const mark = changed.has(stateKey(entry)) ? ' [changed]' : ''
      return `- ${addressOf(entry)}${status}${mark}: ${oneLine(entry.description, KNOWLEDGE_ROW_MAX_CHARS)}`
    }
    // A rewritten index can retire hundreds of rows at once: name the fact and
    // a few examples instead of listing every one.
    const removedLines = gone.length > 5
      ? [`- removed: ${gone.length} index rows (${gone.slice(0, 5).map((row) => row.path).join(', ')}, …); check the current index with knowledge list scope=${scope}.`]
      : gone.map((row) => `- removed: ${row.path} — was "${oneLine(row.description, 120)}"; check the current index with knowledge list scope=${scope}.`)
    const lines = []
    let used = Buffer.byteLength(head, 'utf-8')
    let clipped = false
    for (const row of rows) {
      const line = rowText(row)
      const cost = Buffer.byteLength(line, 'utf-8') + 2
      if (used + cost > maxBytes) {
        clipped = true
        const rest = rows.length - lines.length
        lines.push(`- … ${rest} more row${rest === 1 ? '' : 's'} not inlined: this index exceeds the ${maxBytes / 1024} KiB ceiling; continue with knowledge list scope=${scope} status=active offset=${lines.length}.`)
        break
      }
      lines.push(line)
      used += cost
    }
    if (!clipped) lines.push(...removedLines)
    blocks.push([head, ...lines].join('\n'))
    bytes += used + removedLines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf-8') + 2, 0)
    omitted.push({ key, total: rows.length, shown: clipped ? lines.length - 1 : rows.length })
  }
  if (bytes > KNOWLEDGE_INDEX_NOTICE_BYTES) {
    blocks.push(`- note: the knowledge index is ${Math.round(bytes / 1024)} KB; review it for stale, duplicate or overly verbose entries.`)
  }
  return { text: blocks.join('\n\n'), omitted, bytes }
}

/** Where `knowledge read` finds a row: its source path, plus the anchor when the row is part of a file. */
function addressOf(entry) {
  if (entry.path === entry.sourcePath) return entry.path
  if (entry.path.startsWith(entry.sourcePath + '#')) return `${entry.sourcePath} (${entry.path.slice(entry.sourcePath.length + 1)})`
  return `${entry.sourcePath} (${entry.path})`
}

function makeGroups({ coreItems, boardItems, archiveItems, onlyBoard }) {
  const groups = []
  const add = (key, title, items, continuation, weight) => {
    groups.push({ key, title, items, selected: [], continuation, weight, deferred: 0 })
  }
  if (!onlyBoard) add('context', 'Current goal and handoff', coreItems, '', 0.16)
  add('board', 'Open Board index', boardItems, 'board list status=open offset=', 0.43)
  if (archiveItems.length) add('archive', 'Archive', archiveItems, 'board list status=closed', 0)
  return groups
}

function renderReference(kind, body) {
  const digest = sha256(body)
  const text = [
    '<pi_harness_' + kind + ' source_digest="' + digest + '">',
    '<policy>' + POLICY + '</policy>',
    '<data encoding="xml-escaped">',
    escapeXml(body),
    '</data>',
    '</pi_harness_' + kind + '>',
  ].join('\n')
  return { text, digest }
}

function referenceBody({ groups, goalLine, handoffLine, budgetTokens, full }) {
  const parts = []
  if (goalLine) parts.push('Current context: ' + goalLine)
  if (handoffLine) parts.push('Resume pointer: ' + handoffLine)
  for (const group of groups) {
    const total = group.items.length
    const shown = group.selected.length
    if (shown === 0 && total > 0) {
      const command = full
        ? group.continuation + '0'
        : group.continuation + '0, then continue through its pages'
      parts.push(group.title + ': ' + total + ' row(s) not shown; continue with ' + command + '.')
      continue
    }
    parts.push(group.title + ' (' + shown + ' of ' + total + ' rows shown):')
    if (shown) parts.push(group.selected.map((item) => '- ' + item.text).join('\n'))
    else if (total === 0) parts.push('- none')
    if (group.deferred) {
      parts.push('- ' + group.deferred + ' long row(s) are represented by source pointers, not clipped text.')
    }
    if (shown < total) {
      if (full) parts.push('- ' + (total - shown) + ' whole row(s) remain; continue with ' + group.continuation + shown + '.')
      else parts.push('- ' + (total - shown) + ' update row(s) remain; inspect the complete current index with ' + group.continuation + '0, then continue through its pages.')
    }
  }
  parts.push('Board index rows fit a budget of ' + budgetTokens + ' conservative token-estimate units (UTF-8 byte proxy); ' +
    'recovery blocks keep their head and tail, long notes render as one-line index rows, a knowledge index is always delivered complete, and source material stays on disk.')
  return parts.join('\n\n')
}

function selectWithinBudget(groups, { goalLine, handoffLine, budgetTokens, full }) {
  const kind = full ? 'reference' : 'delta'
  const emptyGroups = groups.map((group) => ({ ...group, selected: [], deferred: 0 }))
  const base = estimateTokens(referenceBody({ groups: emptyGroups, goalLine, handoffLine, budgetTokens, full }))
  const emptyWrapped = estimateTokens(renderReference(kind, referenceBody({ groups: emptyGroups, goalLine, handoffLine, budgetTokens, full })).text)
  let available = Math.max(0, budgetTokens - base)
  const weightsTotal = groups.reduce((sum, group) => sum + group.weight, 0) || 1
  const budgets = new Map(groups.map((group) => [group.key, Math.floor(available * group.weight / weightsTotal)]))

  /** Clamp one pinned recovery block, keeping its head and tail inside the ceiling. */
  const clampPinned = (item, maxBytes) => {
    const clamped = clampEscapedBytes(item.text, maxBytes, { hint: item.hint })
    return clamped.omittedBytes > 0 ? { ...item, text: clamped.text } : item
  }

  for (const group of groups) {
    // Core task state is not a budgetable index row: it must survive a compacted
    // original user message. Its text is still bounded head-and-tail, because an
    // unbounded historical note body can take the whole request past the model's
    // context window on the very next call.
    for (const item of group.items) if (item.pinned) group.selected.push(clampPinned(item, MAX_PINNED_ITEM_BYTES))
    let cap = budgets.get(group.key) ?? 0
    for (const item of group.items) {
      if (item.pinned) continue
      const fullCost = estimateTokens(escapeXml(item.text))
      const fallbackCost = estimateTokens(escapeXml(item.fallback))
      if (fullCost <= cap) {
        group.selected.push(item)
        cap -= fullCost
        available -= fullCost
      } else if (fallbackCost <= cap) {
        group.selected.push({ ...item, text: item.fallback, fallbackUsed: true })
        group.deferred += 1
        cap -= fallbackCost
        available -= fallbackCost
      } else {
        break
      }
    }
  }

  // Share unused allocations without changing row order within any index.
  // Breadth before depth: rows that are not selected yet get the leftover
  // budget first, and only then are deferred pointers upgraded to full rows,
  // so a checkpoint shows every index before it expands one large topic (the
  // expansions still arrive in the deltas that follow). Every deferred row
  // gets its turn: one oversized row must not block the rows behind it.
  // `extra` records every row this pass hands budget to, in order, so an
  // overshoot can be paid back by the last beneficiary first (see evictOne).
  const extra = []
  let progressed = true
  while (available > 0 && progressed) {
    progressed = false
    for (const group of groups) {
      if (available <= 0) continue
      const item = group.items.find((candidate) => candidate.id !== undefined && !group.selected.some((selected) => selected.id === candidate.id))
      if (!item) continue
      const fullCost = estimateTokens(escapeXml(item.text))
      const fallbackCost = estimateTokens(escapeXml(item.fallback))
      if (fullCost <= available) {
        group.selected.push(item)
        extra.push({ group, row: item })
        available -= fullCost
        progressed = true
      } else if (fallbackCost <= available) {
        const row = { ...item, text: item.fallback, fallbackUsed: true }
        group.selected.push(row)
        extra.push({ group, row })
        group.deferred += 1
        available -= fallbackCost
        progressed = true
      }
    }
    for (const group of groups) {
      for (let index = 0; index < group.selected.length && available > 0; index += 1) {
        const row = group.selected[index]
        if (!row.fallbackUsed || row.id === undefined) continue
        const original = group.items.find((candidate) => candidate.id === row.id)
        if (!original) continue
        const upgradeCost = Math.max(0, estimateTokens(escapeXml(original.text)) - estimateTokens(escapeXml(original.fallback)))
        if (upgradeCost > available) continue
        group.selected[index] = original
        extra.push({ group, row: original, upgrade: true, from: row })
        group.deferred -= 1
        available -= upgradeCost
        progressed = true
      }
    }
  }

  // The wrapped message costs a little more per row than the row estimates, so
  // pass two can overshoot. Pay that back in reverse order of benefit: the row
  // that took budget last gives it back first, and an upgraded row falls back
  // to its pointer instead of disappearing. The slices each group received in
  // the first pass are untouched while such rows remain.
  const evictOne = () => {
    for (let index = extra.length - 1; index >= 0; index -= 1) {
      const entry = extra[index]
      const at = entry.group.selected.indexOf(entry.row)
      if (at < 0 || entry.row.pinned) {
        extra.splice(index, 1)
        continue
      }
      if (entry.upgrade) {
        entry.group.selected[at] = entry.from
        entry.group.deferred += 1
      } else {
        entry.group.selected.splice(at, 1)
        if (entry.row.fallbackUsed) entry.group.deferred -= 1
      }
      extra.splice(index, 1)
      return true
    }
    return false
  }

  const pinnedGroups = groups.map((group) => ({ ...group, selected: group.selected.filter((item) => item.pinned), deferred: 0 }))
  const pinnedWrapped = estimateTokens(renderReference(kind, referenceBody({ groups: pinnedGroups, goalLine, handoffLine, budgetTokens, full })).text)
  const pinnedExtra = Math.max(0, pinnedWrapped - emptyWrapped)

  // Rows that shared the leftover budget give it back first; only when none
  // are left does the weight order decide (lowest first).
  const priorities = [...groups].sort((a, b) => a.weight - b.weight)
  let body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
  let result = renderReference(kind, body)
  while (estimateTokens(result.text) - pinnedExtra > budgetTokens) {
    if (evictOne()) {
      body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
      result = renderReference(kind, body)
      continue
    }
    const group = priorities.find((candidate) => candidate.selected.some((item) => !item.pinned))
    if (!group) break
    const index = group.selected.findLastIndex((item) => !item.pinned)
    const [removed] = group.selected.splice(index, 1)
    if (removed.fallbackUsed) group.deferred -= 1
    body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
    result = renderReference(kind, body)
  }

  // Final ceiling: required recovery text is kept, never dropped, but it is
  // shortened head-and-tail until the whole envelope fits the hard bound.
  for (const cap of PINNED_SHRINK_LADDER) {
    if (estimateTokens(result.text) <= HARD_MAX_REFERENCE_BYTES) break
    for (const group of groups) {
      group.selected = group.selected.map((item) => (item.pinned ? clampPinned(item, cap) : item))
    }
    body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
    result = renderReference(kind, body)
  }
  while (estimateTokens(result.text) > HARD_MAX_REFERENCE_BYTES) {
    if (evictOne()) {
      body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
      result = renderReference(kind, body)
      continue
    }
    const group = priorities.find((candidate) => candidate.selected.some((item) => !item.pinned))
    if (!group) break
    const index = group.selected.findLastIndex((item) => !item.pinned)
    const [removed] = group.selected.splice(index, 1)
    if (removed.fallbackUsed) group.deferred -= 1
    body = referenceBody({ groups, goalLine, handoffLine, budgetTokens, full })
    result = renderReference(kind, body)
  }
  // A deferred row whose full text exceeds the whole index envelope can never
  // be delivered by a delta at this budget. Name it, so the caller stops
  // re-offering it until the topic changes; checkpoints still carry the pointer.
  const undeliverable = []
  for (const group of groups) {
    for (const row of group.selected) {
      if (!row.fallbackUsed || row.id === undefined) continue
      const original = group.items.find((candidate) => candidate.id === row.id)
      if (original && estimateTokens(escapeXml(original.text)) + emptyWrapped > budgetTokens) undeliverable.push(row.id)
    }
  }
  return { ...result, body, estimatedTokens: estimateTokens(result.text), undeliverable }
}

function assemble(projectRoot, {
  previous = null,
  full = true,
  goal,
  activeScopes = [],
  onlyBoard = false,
  budgetTokens = DEFAULT_REFERENCE_BUDGET_TOKENS,
  // A periodic re-anchor refreshes the recovery blocks near the end of the
  // context; the knowledge index is navigation and is repeated only if changed.
  reanchorOnly = false,
  knowledgeIndexMaxBytes = KNOWLEDGE_INDEX_MAX_BYTES,
} = {}) {
  const budget = Number.isFinite(budgetTokens)
    ? Math.max(MIN_REFERENCE_BUDGET_TOKENS, Math.floor(budgetTokens))
    : DEFAULT_REFERENCE_BUDGET_TOKENS
  const topics = topicStates(projectRoot, full ? null : previous)
  const kb = onlyBoard ? { entries: [], signature: '', latest: 0 } : knowledgeBytes(projectRoot, { activeScopes })
  const goalSignature = activeGoalSignature(goal)
  const pointer = onlyBoard ? '' : handoffPointer(projectRoot, { knowledgeMtime: kb.latest })
  const handoffSignature = sha256(pointer)
  const goalChanged = goalSignature !== (previous?.goal ?? '')
  const currentBoard = record()
  const incarnations = record()
  // What identifies a topic's current state: its creation time, or the error
  // text when it cannot be read.
  const stampOf = (entry) => (entry.error ? entry.signature : entry.topic.createdAt)
  for (const entry of topics.active) {
    if (previous?.incarnations?.[entry.id] === stampOf(entry) && Object.hasOwn(previous.board ?? {}, entry.id)) {
      currentBoard[entry.id] = previous.board[entry.id]
      incarnations[entry.id] = stampOf(entry)
    }
  }

  const activeIds = new Set(topics.active.map((entry) => entry.id))
  const removed = Object.keys(previous?.board ?? {}).filter((id) => !activeIds.has(id))
  // The archive pointer is repeated only when a topic was closed or restored.
  const archiveChanged = topics.archiveCount !== (previous?.archiveCount ?? 0)
  const kbChanged = !onlyBoard && (full || kb.signature !== previous?.knowledge)
  const changedKnowledge = full || !previous?.knowledgeRows
    ? kb.entries
    : kb.entries.filter((entry) => {
      const prior = previous.knowledgeRows.find((row) => stateKey(row) === stateKey(entry))
      return !prior || prior.status !== entry.status || prior.sourcePath !== entry.sourcePath ||
        prior.description !== entry.description || prior.revision !== entry.revision
    })
  const removedKnowledge = !full && previous?.knowledgeRows
    ? previous.knowledgeRows.filter((row) => !kb.entries.some((entry) => stateKey(entry) === stateKey(row)))
    : []
  // The complete index opens a session and returns after a compaction; a delta
  // carries only the rows that changed. A periodic re-anchor with an unchanged
  // index carries none, so the same rows are not re-sent every few turns.
  const retiredNow = kb.retired ?? {}
  const retiredChanged = JSON.stringify(retiredNow) !== JSON.stringify(previous?.knowledgeRetired ?? {})
  const changedRetired = new Set(
    [...new Set([...Object.keys(retiredNow), ...Object.keys(previous?.knowledgeRetired ?? {})])]
      .filter((key) => retiredNow[key] !== previous?.knowledgeRetired?.[key]),
  )
  const knowledgeFull = !onlyBoard && full && (!reanchorOnly || !previous || kb.signature !== previous.knowledge)
  const knowledgeDelta = !onlyBoard && !full && (changedKnowledge.length > 0 || removedKnowledge.length > 0 || retiredChanged)
  // A delta heading says how many active rows the scope has, not how many changed.
  const totals = {}
  for (const entry of kb.entries) {
    const key = knowledgeGroupKey(entry.scope)
    totals[key] = (totals[key] ?? 0) + 1
  }
  const knowledge = !knowledgeFull && !knowledgeDelta ? null : knowledgeSection(
    knowledgeFull ? kb.entries : changedKnowledge,
    {
      changed: knowledgeFull ? new Set() : new Set(changedKnowledge.map(stateKey)),
      removed: knowledgeFull ? [] : removedKnowledge,
      retired: kb.retired,
      totals: knowledgeFull ? undefined : totals,
      changedRetired,
      maxBytes: knowledgeIndexMaxBytes,
    },
  )

  const freshBoard = topics.active.filter((entry) => full || entry.fresh).map((entry) => entry.index)
  const changedBoard = full ? freshBoard : [
    ...freshBoard,
    ...removed.map((id) => ({
      id: 'removed:' + id,
      text: 'Board topic ' + id + ' is no longer open; inspect its archive with board read topic=' + quoted(id) + '.',
      fallback: 'Board topic ' + id + ' moved to the archive; inspect it with board read topic=' + quoted(id) + '.',
    })),
  ]
  if (!full && !topics.active.some((entry) => entry.fresh) && !removed.length &&
      !archiveChanged && !kbChanged && !goalChanged && handoffSignature === previous?.handoff) return null

  const coreItems = []
  if (!onlyBoard && goal?.phase === 'active') {
    coreItems.push({
      text: 'Active DSH goal:\n' + goal.objective,
      fallback: 'An active DSH goal exists in the session; consult the original task message.',
      pinned: true,
      hint: 'the session goal record',
    })
  } else if (!onlyBoard && goalChanged) {
    coreItems.push({
      text: 'There is no active DSH goal; previous goal anchors are historical.',
      fallback: 'The active DSH goal changed; consult the current session goal.',
    })
  }
  if (!onlyBoard && pointer) {
    coreItems.push({
      text: pointer,
      fallback: 'A handoff file is available; read it with the handoff tool before continuing.',
      pinned: true,
      hint: 'handoff read',
    })
  }
  const groups = makeGroups({
    coreItems,
    boardItems: changedBoard,
    archiveItems: onlyBoard || (!full && !archiveChanged) ? [] : [archivePointer(topics.archiveCount)],
    onlyBoard,
  })
  const selected = selectWithinBudget(groups, { goalLine: '', handoffLine: '', budgetTokens: budget, full })

  // Scanning a topic is not delivery. Only a complete rendered index row can
  // advance its cursor; omitted and fallback rows stay fresh for the next delta,
  // which gives them a turn once the rows ahead have been delivered. The one
  // exception is a row that cannot fit even alone: its pointer is delivered,
  // so a delta settles the topic instead of repeating it on every step.
  const deliveredBoard = new Set(groups.find((group) => group.key === 'board').selected.filter((item) => !item.fallbackUsed).map((item) => item.id))
  const settled = full ? new Set() : new Set(selected.undeliverable)
  for (const entry of topics.active) {
    if (entry.error) {
      if (deliveredBoard.has(entry.id)) {
        currentBoard[entry.id] = 0
        incarnations[entry.id] = entry.signature
      }
      continue
    }
    if (deliveredBoard.has(entry.id) || settled.has(entry.id)) {
      currentBoard[entry.id] = entry.notes.at(-1)?.seq ?? 0
      incarnations[entry.id] = stampOf(entry)
    }
  }
  const body = [selected.body, knowledge?.text].filter(Boolean).join('\n\n')
  const rendered = knowledge ? renderReference(full ? 'reference' : 'delta', body) : { text: selected.text, digest: selected.digest }
  return {
    ...selected,
    ...rendered,
    body,
    board: currentBoard,
    incarnations,
    archiveCount: topics.archiveCount,
    knowledge: kb.signature,
    knowledgeRows: kb.entries,
    knowledgeRetired: kb.retired,
    goal: goalSignature,
    handoff: handoffSignature,
    estimatedTokens: estimateTokens(rendered.text),
    budgetTokens: budget,
    omitted: [...groups.map((group) => ({ key: group.key, total: group.items.length, shown: group.selected.length })), ...(knowledge?.omitted ?? [])],
  }
}

export function buildReference(projectRoot, options = {}) {
  return assemble(projectRoot, options)
}

export function buildDelta(projectRoot, previous, options = {}) {
  return assemble(projectRoot, { ...options, previous, full: false })
}

export function boardSnapshot(projectRoot, options = {}) {
  const built = assemble(projectRoot, { ...options, onlyBoard: true })
  return { content: built.body, seqs: built.board, incarnations: built.incarnations }
}

export function takeoverSummary(projectRoot) {
  const { active, archived } = listTopicIds(projectRoot)
  return {
    projectRoot,
    board: { open: active.length, archived: archived.length, root: join(projectRoot, '.pi-board') },
    knowledge: scopeRoots(projectRoot).filter(({ root }) => exists(root)).map(({ root, scopes }) => ({ scopes, root })),
    handoff: handoffPointer(projectRoot, { includeNext: false }) || null,
  }
}
