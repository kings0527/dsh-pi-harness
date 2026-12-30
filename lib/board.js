// Shared Board storage, byte-compatible with pi-harness `.pi-board/`.
//
// Read side only. Every write and every validation decision (including the
// close gate) lives in dist/core.js and is reached through lib/engine.js;
// nothing here appends to a topic or archives one. An earlier local copy of
// the write path and the close gate had silently diverged from core and was
// removed.
//
// Layout (identical to pi-harness):
//   .pi-board/topics/<id>.jsonl          first line `#META#<json>`, then one note per line
//   .pi-board/topics/<id>.board.md       rendered, derived view
//   .pi-board/topics/archive/<id>.jsonl  closed topic
//   .pi-board/topics/archive/<id>.summary.md / .decisions.md / .board.md
//   .pi-board/events.jsonl               append-only audit log
//
// Invariants preserved from pi-harness: append-only notes, strictly
// contiguous seq 1..N, fail-loud on corruption, close writes a v1 witness.

import { join } from 'node:path'
import {
  BOARD_DIRNAME,
  bytePrefix,
  clampEscapedBytes,
  exists,
  listFiles,
  oneLine,
  readText,
} from './util.js'

export const NOTE_KINDS = [
  'declare',
  'plan',
  'claim',
  'evidence',
  'challenge',
  'verification',
  'decision',
  'retraction',
  'convergence',
]

export const RELATIONS = ['supports', 'depends-on', 'conflicts-with', 'duplicate-of', 'child-of']

export function boardRoot(root) {
  return join(root, BOARD_DIRNAME)
}

function topicsDir(root) {
  return join(boardRoot(root), 'topics')
}

function archiveDir(root) {
  return join(topicsDir(root), 'archive')
}

function topicPath(root, id) {
  assertTopicId(id)
  return join(topicsDir(root), `${id}.jsonl`)
}

function archivedPath(root, id) {
  assertTopicId(id)
  return join(archiveDir(root), `${id}.jsonl`)
}

export function assertTopicId(id) {
  if (typeof id !== 'string' || id.length === 0 || /[\\/\0]/.test(id)) {
    throw new Error('Topic ID must be one non-empty path segment (no slashes)')
  }
  if (id === 'archive' || id.startsWith('.')) {
    throw new Error(`Topic ID "${id}" is reserved`)
  }
}

function validTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(new Date(value).getTime())
}

export function validateTopic(topic) {
  if (!topic || typeof topic !== 'object') return 'META is not an object'
  if (typeof topic.id !== 'string' || !topic.id) return 'META id is not a non-empty string'
  if (typeof topic.goal !== 'string') return 'META goal is not a string'
  if (topic.status !== 'open' && topic.status !== 'closed') return 'META status is not open/closed'
  if (!validTimestamp(topic.createdAt)) return 'META createdAt is not a valid date'
  if (topic.closedAt !== undefined && !validTimestamp(topic.closedAt)) return 'META closedAt is not a valid date'
  if (topic.integrityVersion !== undefined && topic.integrityVersion !== 1) return 'META integrityVersion is not 1'
  if (topic.finalSeq !== undefined && !Number.isInteger(topic.finalSeq)) return 'META finalSeq is not an integer'
  return null
}

export function validateNote(note) {
  if (!note || typeof note !== 'object') return 'not an object'
  if (!Number.isInteger(note.seq)) return 'seq is not an integer'
  if (typeof note.author !== 'string' || !note.author) return 'author is not a non-empty string'
  if (!validTimestamp(note.timestamp)) return 'timestamp is not a valid date'
  if (typeof note.content !== 'string') return 'content is not a string'
  if (note.tags !== undefined && (!Array.isArray(note.tags) || note.tags.some((t) => typeof t !== 'string'))) {
    return 'tags is not a string array'
  }
  if (note.priority !== undefined && note.priority !== 'critical') return 'priority is not "critical"'
  return null
}

function parseJsonl(path, { expectStatus } = {}) {
  const raw = readText(path)
  if (raw === null) throw new Error(`Topic file not found: ${path}`)
  const lines = raw.split('\n').filter((line) => line.trim() !== '')
  if (!lines[0]?.startsWith('#META#')) throw new Error(`Corrupted topic file (missing META line): ${path}`)
  let topic
  try {
    topic = JSON.parse(lines[0].slice(6))
  } catch {
    throw new Error(`Corrupted topic file (META is not JSON): ${path}`)
  }
  const topicIssue = validateTopic(topic)
  if (topicIssue) throw new Error(`Corrupted topic file (${topicIssue}): ${path}`)
  if (expectStatus && topic.status !== expectStatus) {
    throw new Error(`Topic file status is ${topic.status}, expected ${expectStatus}: ${path}`)
  }
  const notes = []
  for (let index = 1; index < lines.length; index += 1) {
    let note
    try {
      note = JSON.parse(lines[index])
    } catch {
      throw new Error(`Corrupted topic file (line ${index + 1} is not JSON): ${path}`)
    }
    const issue = validateNote(note)
    if (issue) throw new Error(`Corrupted topic file (line ${index + 1}: ${issue}): ${path}`)
    if (note.seq !== index) {
      throw new Error(
        `Corrupted topic file (seq discontinuity: expected #${index}, got ${note.seq} — external rewrite or Git conflict?): ${path}`,
      )
    }
    notes.push(note)
  }
  return { topic, notes }
}

export function topicExists(root, id) {
  return exists(topicPath(root, id))
}

export function readTopic(root, id) {
  if (topicExists(root, id)) return { ...parseJsonl(topicPath(root, id)), archived: false }
  if (exists(archivedPath(root, id))) {
    const parsed = parseJsonl(archivedPath(root, id), { expectStatus: 'closed' })
    return { ...parsed, archived: true }
  }
  throw new Error(`Board topic "${id}" not found in ${boardRoot(root)}`)
}

export function listTopicIds(root) {
  const active = listFiles(topicsDir(root), '.jsonl').map((path) => path.slice(0, -6).split(/[\\/]/).pop())
  const archived = listFiles(archiveDir(root), '.jsonl').map((path) => path.slice(0, -6).split(/[\\/]/).pop())
  return { active: active.filter(Boolean).sort(), archived: archived.filter(Boolean).sort() }
}

export function listTopics(root) {
  const { active, archived } = listTopicIds(root)
  const rows = []
  for (const id of active) {
    try {
      const { topic, notes } = readTopic(root, id)
      rows.push({ ...topic, noteCount: notes.length, lastSeq: notes.at(-1)?.seq ?? 0 })
    } catch (error) {
      rows.push({ id, goal: `[unreadable: ${error.message}]`, status: 'error', noteCount: 0, lastSeq: 0 })
    }
  }
  for (const id of archived) {
    try {
      const { topic, notes } = readTopic(root, id)
      rows.push({ ...topic, archived: true, noteCount: notes.length, lastSeq: notes.at(-1)?.seq ?? 0 })
    } catch {
      // A broken archive keeps its row: the listing must never hide the fact
      // that the topic exists.
      rows.push({ id, goal: '[unreadable: archived topic is corrupted]', status: 'error', archived: true, noteCount: 0, lastSeq: 0 })
    }
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

/** Notes that remain after append-only retractions are applied (newest first walk). */
export function activeNotes(notes, topicId) {
  const retracted = new Set()
  const kept = []
  for (const note of [...notes].reverse()) {
    if (retracted.has(note.seq)) continue
    kept.push(note)
    if (note.kind === 'retraction') for (const ref of note.targets ?? []) {
      if (topicId === undefined || ref.topic === topicId) retracted.add(ref.seq)
    }
  }
  return kept.reverse()
}

/** Close-only projection shared by the locked gate and its receipt; never rewrite history. */
export function closeNotes(notes, topicId, live = activeNotes(notes, topicId)) {
  if (live.length === notes.length) return live
  // Targets predate their claim. One forward pass propagates loss of the last
  // local support, without treating an unrelated topic's seq as a local one.
  const sources = new Set(notes.filter(n => n.kind === 'evidence' || n.kind === 'claim').map(n => n.seq))
  const supported = new Set()
  for (const note of live) {
    if (!sources.has(note.seq)) continue
    const refs = note.targets?.filter(ref => ref.topic === topicId && sources.has(ref.seq))
    if (!refs?.length || refs.some(ref => supported.has(ref.seq))) supported.add(note.seq)
  }
  return live.map(note => {
    if (note.kind !== 'verification' || !note.targets) return note
    const targets = note.targets.filter(ref => ref.topic !== topicId || supported.has(ref.seq))
    return { ...note, targets }
  })
}

/** Byte ceiling for the latest active plan's body inside one digest. */
export const DIGEST_PLAN_MAX_BYTES = 48 * 1024
/** Byte ceiling for the index lines of every other selected note in one digest. */
export const DIGEST_REST_MAX_BYTES = 12 * 1024
/** Visible head of one note in an index line; the complete body stays on disk. */
const DIGEST_NOTE_HEAD_CHARS = 240
/** Visible metadata of one note in an index line. */
const DIGEST_METADATA_MAX_BYTES = 320
/** Byte ceiling for one whole digest. */
export const DIGEST_MAX_BYTES = DIGEST_PLAN_MAX_BYTES + DIGEST_REST_MAX_BYTES + 2048

/** Render one topic's notes as the reference digest text (newest plan and criticals pinned). */
export function formatReferenceNote(note, { retracted = false } = {}) {
  const markers = []
  if (retracted) markers.push('RETRACTED')
  if (note.kind === 'plan' || note.tags?.includes('plan')) markers.push('PLAN')
  if (note.priority === 'critical') markers.push('CRITICAL')
  const prefix = markers.length ? `[${markers.join('][')}] ` : ''
  const kind = note.kind ? `{${note.kind}${note.material ? ',material' : ''}} ` : ''
  const { seq, author, content, ...metadata } = note
  return `${prefix}#${seq} ${author}: ${kind}${content}\nmetadata: ${JSON.stringify(metadata)}`
}

/**
 * Render one note as a single index line: markers, identity, a bounded head of
 * the body, and the structured metadata a later reader needs (actor, material,
 * targets, verdict, unresolved). Full bodies are read on demand, so a topic
 * with hundreds of large notes cannot inflate the injected reference.
 */
export function formatReferenceIndexLine(note, { retracted = false } = {}) {
  const markers = []
  if (retracted) markers.push('RETRACTED')
  if (note.kind === 'plan' || note.tags?.includes('plan')) markers.push('PLAN')
  if (note.priority === 'critical') markers.push('CRITICAL')
  const prefix = markers.length ? `[${markers.join('][')}] ` : ''
  const kind = note.kind ? `{${note.kind}${note.material ? ',material' : ''}} ` : ''
  const { seq, author, content, ...metadata } = note
  const facts = Object.keys(metadata).length ? JSON.stringify(metadata) : ''
  const bounded = facts.length > DIGEST_METADATA_MAX_BYTES
    ? `${bytePrefix(facts, DIGEST_METADATA_MAX_BYTES)}…`
    : facts
  return `${prefix}#${seq} ${author}: ${kind}${oneLine(content, DIGEST_NOTE_HEAD_CHARS)}` +
    (bounded ? ` | ${bounded}` : '')
}

export function latestPlan(notes, topicId) {
  return [...activeNotes(notes, topicId)].reverse().find((note) => note.kind === 'plan' || note.tags?.includes('plan'))
}

/**
 * Digest the notes a session needs to recover: the latest effective plan in
 * full (head and tail, bounded), then one index line per remaining note.
 *
 * The index lines are newest-first within {@link DIGEST_REST_MAX_BYTES}; notes
 * that do not fit are named in one pointer with the exact paging command, so a
 * fresh incarnation of a board with thousands of large notes still produces a
 * small message instead of re-injecting the whole topic history.
 * @param {{id: string}} topic - topic header.
 * @param {Array} notes - all notes of the topic.
 * @param {{sinceSeq?: number, planMaxBytes?: number, restMaxBytes?: number}} [options] - budget knobs.
 * @returns {{text: string, lastSeq: number}} digest text and last selected sequence.
 */
export function digest(topic, notes, {
  sinceSeq,
  planMaxBytes = DIGEST_PLAN_MAX_BYTES,
  restMaxBytes = DIGEST_REST_MAX_BYTES,
} = {}) {
  const selected = sinceSeq === undefined ? notes : notes.filter((note) => note.seq > (sinceSeq ?? 0))
  if (selected.length === 0) return { text: '', lastSeq: notes.at(-1)?.seq ?? 0 }
  const plan = latestPlan(notes, topic.id)
  const live = new Set(activeNotes(notes, topic.id).map((note) => note.seq))
  const read = 'board read topic=' + JSON.stringify(topic.id) + ' limit=0'
  const sections = []
  if (plan) {
    sections.push(clampEscapedBytes(
      formatReferenceNote(plan, { retracted: !live.has(plan.seq) }),
      planMaxBytes,
      { hint: read },
    ).text)
  }
  const rest = selected.filter((note) => note.seq !== plan?.seq)
  if (rest.length) {
    const lines = rest.map((note) => formatReferenceIndexLine(note, { retracted: !live.has(note.seq) }))
    const kept = []
    let used = 0
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const cost = Buffer.byteLength(lines[index], 'utf-8') + 1
      if (used + cost > restMaxBytes) break
      kept.unshift(lines[index])
      used += cost
    }
    const omitted = lines.length - kept.length
    if (omitted > 0) {
      const through = rest[omitted - 1].seq
      kept.unshift(
        `[… ${omitted} earlier note(s) through #${through} are indexed but not expanded here; ` +
        `read them with board read topic=${JSON.stringify(topic.id)} limit=100, or ${read} for the whole topic.]`,
      )
    }
    sections.push(kept.join('\n'))
  }
  return { text: sections.join('\n---\n').trim(), lastSeq: selected.at(-1).seq }
}

export function readNotes(root, id, since) {
  const { notes } = readTopic(root, id)
  return since === undefined ? notes : notes.filter((note) => note.seq > since)
}
