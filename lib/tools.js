// The model-facing surface: three tools, all writing pi-harness formats.

import { closeNotes, listTopics, readTopic, NOTE_KINDS, RELATIONS } from './board.js'
import {
  assessCloseReadiness,
  closeTopic,
  openTopic,
  postNote,
} from './engine.js'
import {
  GLOBAL_DENY_PREFIXES,
  addEntry,
  admissionIssue,
  auditIndex,
  knowledgeRoot,
  knowledgeIndexEntries,
  markConflict,
  readKnowledgeSource,
  retireEntry,
  search,
  SCOPES,
  unindexedFiles,
} from './knowledge.js'
import { listHandoffs, readHandoff, writeHandoff } from './handoff.js'
import { MIN_REFERENCE_BUDGET_TOKENS, takeoverSummary } from './reference.js'
import { listTopicIds } from './board.js'
import { estimateTokens, oneLine } from './util.js'

const text = (value) => ({ text: String(value) })

function renderText() {
  return [{ type: 'text', text: '' }]
}

function outputSchema(properties) {
  return {
    type: 'object',
    properties: { text: { type: 'string' }, ...properties },
    required: ['text'],
    additionalProperties: true,
  }
}

function renderer(value) {
  const body = typeof value === 'string' ? value : value?.text ?? JSON.stringify(value, null, 2)
  return [{ type: 'text', text: String(body) }]
}

function actorOf(exec) {
  const id = exec?.agent?.id
  if (!id) throw new Error('The board needs a live session actor; call it from an agent turn')
  return { id: String(id), label: 'dsh' }
}

function requireString(args, field) {
  const value = args?.[field]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${field}" is required`)
  return value
}

function formatNote(note) {
  const flags = [
    note.priority === 'critical' ? 'CRITICAL' : '',
    note.tags?.includes('plan') ? 'PLAN' : '',
    note.kind ?? '',
  ].filter(Boolean)
  const prefix = flags.length ? `[${flags.join('][')}] ` : ''
  const targets = note.targets?.length ? ` -> ${note.targets.map((ref) => `${ref.topic}#${ref.seq}`).join(', ')}` : ''
  return `${prefix}#${note.seq} ${note.author}: ${note.content}${targets}`
}

function scopeOf(value) {
  if (value === undefined || value === null || value === '') return 'project'
  if (!SCOPES.includes(value)) throw new Error(`"scope" must be one of ${SCOPES.join(', ')}`)
  return value
}

const refKey = (ref) => `${ref.topic}#${ref.seq}`

/**
 * Display-only reading of what a close-ready topic's convergence rests on.
 * The gate itself stays in core; this only decides how the receipt words the
 * next step, so an unverified verdict is not pushed into the knowledge base as
 * if it had been verified.
 */
function convergenceBasis(notes, topicId, readiness) {
  const convergence = readiness.convergence
  if (!convergence) return { basis: 'legacy', verified: 0, accepted: 0 }
  const live = closeNotes(notes, topicId)
  const claims = live.filter((note) => note.kind === 'claim' && note.material)
  if (claims.length === 0) return { basis: 'evidence-only', verified: 0, accepted: 0 }
  const acceptedKeys = new Set((convergence.unresolved ?? []).map(refKey))
  const verifiedKeys = new Set()
  // Mirrors the gate: a verification settles a claim only when it predates the verdict.
  for (const note of live) {
    if (note.kind !== 'verification' || note.seq > convergence.seq) continue
    for (const ref of note.targets ?? []) if (!acceptedKeys.has(refKey(ref))) verifiedKeys.add(refKey(ref))
  }
  const count = (keys) => claims.filter((note) => keys.has(refKey({ topic: topicId, seq: note.seq }))).length
  const verified = count(verifiedKeys)
  return verified > 0
    ? { basis: 'verified-claims', verified, accepted: count(acceptedKeys) }
    : { basis: 'accepted-unresolved-only', verified: 0, accepted: count(acceptedKeys) }
}

function closeReceipt(id, basis) {
  const wrote = `Wrote .pi-board/topics/archive/${id}.{jsonl,summary.md,decisions.md}.`
  const head = (detail) => `Closed "${id}" [basis=${basis.basis}: ${detail}]. ${wrote}`
  if (basis.basis === 'evidence-only') {
    return (
      head('0 material claims registered, so nothing here was independently verified') +
      '\nNext: distill only facts backed by tool or artifact evidence (knowledge action=add with a source naming the note); do not enter the verdict itself as a verified conclusion.'
    )
  }
  if (basis.basis === 'accepted-unresolved-only') {
    return (
      head(`0 verified material claims, ${basis.accepted} accepted as unresolved`) +
      '\nNext: distill only facts backed by tool or artifact evidence and carry the accepted unknowns into the entry; do not present the verdict as verified.'
    )
  }
  if (basis.basis === 'verified-claims') {
    if (basis.accepted) {
      return head(`${basis.verified} verified material claim(s), ${basis.accepted} accepted as unresolved`) +
        '\nNext: distill only verified facts; keep accepted unknowns explicitly unresolved.'
    }
    return (
      head(`${basis.verified} verified material claim(s)`) +
      '\nNext: distill the durable conclusions into knowledge (knowledge action=add with a source).'
    )
  }
  return `Closed "${id}". ${wrote}\nNext: distill the durable conclusions into knowledge (knowledge action=add with a source).`
}

const quoted = (value) => JSON.stringify(String(value))

function pageOf(rows, args, { render, fallback, budgetTokens = 4096, defaultLimit = 40 } = {}) {
  const requestedLimit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : defaultLimit
  const limit = Math.min(100, requestedLimit)
  const requestedOffset = Number.isInteger(args?.offset) && args.offset > 0 ? args.offset : 0
  const offset = Math.min(requestedOffset, rows.length)
  const selected = []
  const lines = []
  const budget = Number.isFinite(budgetTokens)
    ? Math.max(MIN_REFERENCE_BUDGET_TOKENS, Math.floor(budgetTokens))
    : 4096
  let available = Math.max(64, budget - 128)
  for (const row of rows.slice(offset, offset + limit)) {
    let line = render(row)
    let cost = estimateTokens(line)
    if (cost > available) {
      line = fallback(row)
      cost = estimateTokens(line)
    }
    if (cost > available) break
    selected.push(row)
    lines.push(line)
    available -= cost
  }
  return { rows: selected, lines, offset, limit, total: rows.length }
}

function pageLabel({ rows, offset, limit, total }) {
  const end = offset + rows.length
  const range = rows.length ? `${offset + 1}-${end}` : 'no rows'
  return `showing ${range} of ${total}; page size ${limit}`
}

/** A short list of paths, or a per-folder summary when it is long. */
function summarizePaths(paths) {
  if (paths.length <= 12) return paths.map((path) => `- ${path}`).join('\n')
  const byFolder = new Map()
  for (const path of paths) {
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (!byFolder.has(folder)) byFolder.set(folder, [])
    byFolder.get(folder).push(path.slice(path.lastIndexOf('/') + 1))
  }
  return [...byFolder.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([folder, names]) => `- ${folder ? `${folder}/` : '(root)'}: ${names.length} file(s), e.g. ${names.slice(0, 2).join(', ')}`)
    .join('\n')
}

function knowledgeIndexLine(entry, { includeScope = false, deferred = false } = {}) {
  const scope = entry.scope.split('+')[0]
  const label = includeScope ? `${entry.scope}/` : ''
  if (entry.kind === 'status') return `- [${entry.status}] ${label}${entry.path} — ${entry.description}`
  if (deferred) return `- [${entry.status}] ${label}${entry.path}: description deferred; read path=${quoted(entry.sourcePath)} scope=${quoted(scope)}.`
  return `- [${entry.status}] ${label}${entry.path} — ${entry.description} Read with knowledge read path=${quoted(entry.sourcePath)} scope=${quoted(scope)}.`
}

export function boardTool({ getProjectRoot, pageBudgetTokens = 4096 }) {
  return {
    name: 'board',
    description:
      'Append-only shared Board for work that spans a session or several agents. Actions: open (create a topic with a goal), ' +
      'post (typed note: plan/declare/claim/evidence/challenge/verification/decision/retraction/convergence), read (paged notes), ' +
      'list (paged topic index, incl. archive), close (archive with summary; requires a convergence verdict). ' +
      'Use proactively for substantive multi-step work: read/reuse or open a topic, post a plan, record evidence, then converge and close. ' +
      'A session todo does not replace this durable Board. Distill reusable verified conclusions with the knowledge tool after closing.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'post', 'read', 'list', 'close'] },
        topic: { type: 'string', description: 'Topic id (kebab-case, one path segment).' },
        goal: { type: 'string', description: 'open: what this topic is trying to settle.' },
        content: { type: 'string', description: 'post: the note body.' },
        kind: {
          type: 'string',
          enum: NOTE_KINDS,
          description: 'post: evidence records observations/test results; claim states a proposition; declare records a scope or framing decision (what this topic covers) and asserts nothing to verify. verification verifies an EXISTING claim and requires targets pointing only to claim notes; it is not a generic test-result label. retraction withdraws targeted notes.',
        },
        targets: {
          type: 'array',
          description: 'Optional for any kind, required for verification/challenge/retraction. Read the topic first to get actual seq and kind; a target must already exist when you post. A claim may point at the evidence it derives from (claim.targets → evidence or an earlier claim), never the reverse. verification targets must be existing claim notes; challenge targets must be claim/evidence/decision. Example: [{topic:"actual-topic",seq:<existing-seq>}]. Cross-topic targets require a declared relation.',
          items: {
            type: 'object',
            properties: { topic: { type: 'string' }, seq: { type: 'integer', minimum: 1 } },
            required: ['topic', 'seq'],
          },
        },
        unresolved: {
          type: 'array',
          description: 'post (convergence): bounded unknowns you explicitly accept.',
          items: {
            type: 'object',
            properties: { topic: { type: 'string' }, seq: { type: 'integer', minimum: 1 } },
            required: ['topic', 'seq'],
          },
        },
        relations: {
          type: 'array',
          description: 'post: declared relation to another topic.',
          items: {
            type: 'object',
            properties: { type: { type: 'string', enum: RELATIONS }, topic: { type: 'string' } },
            required: ['type', 'topic'],
          },
        },
        material: { type: 'boolean', description: 'post: mark a claim as material — it must then be verified or explicitly accepted.' },
        verdict: { type: 'string', description: 'post (convergence): the one-sentence judgement.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'post: free tags; "plan" pins the note.' },
        priority: { type: 'string', enum: ['normal', 'critical'], description: 'post: critical notes are always visible.' },
        since: { type: 'integer', description: 'read: only notes with a higher seq.' },
        limit: { type: 'integer', minimum: 0, description: 'read: page size (default 40, maximum 100); 0 explicitly requests all matching notes.' },
        status: { type: 'string', enum: ['open', 'closed', 'all'], description: 'list: filter topics; defaults to all.' },
        offset: { type: 'integer', minimum: 0, description: 'list: 0-based row offset for the next page.' },
        author: { type: 'string', description: 'post: author label (default "agent").' },
      },
      required: ['action'],
    },
    output: { schema: outputSchema({}), render: (_args, value) => renderer(value) },
    async execute(args, exec) {
      const root = getProjectRoot(exec)
      switch (args.action) {
        case 'open': {
          const topic = openTopic(root, requireString(args, 'topic'), requireString(args, 'goal'), {
            actor: actorOf(exec),
            relations: args.relations,
          })
          return text(`Opened "${topic.id}" — ${oneLine(topic.goal, 240)}`)
        }
        case 'post': {
          const note = postNote(root, requireString(args, 'topic'), {
            author: args.author || 'agent',
            content: requireString(args, 'content'),
            kind: args.kind,
            targets: args.targets,
            unresolved: args.unresolved,
            relations: args.relations,
            material: args.material,
            verdict: args.verdict,
            tags: args.tags,
            priority: args.priority === 'critical' ? 'critical' : undefined,
            actor: actorOf(exec),
          })
          return text(`Posted #${note.seq} to "${args.topic}".`)
        }
        case 'read': {
          const { topic, notes, archived } = readTopic(root, requireString(args, 'topic'))
          const selected = args.since ? notes.filter((note) => note.seq > args.since) : notes
          const head = `${topic.id} (${topic.status}${archived ? ', archived' : ''}) — ${topic.goal}\n`
          if (!selected.length) return text(`${head}\nNo notes${args.since ? ` after #${args.since}` : ''}.`)
          // Read in sequence-sized pages so long topics do not flood the prompt.
          const requestedLimit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 40
          const limit = requestedLimit === 0 ? 0 : Math.min(100, requestedLimit)
          const shown = limit > 0 ? selected.slice(0, limit) : selected
          const omitted = selected.length - shown.length
          const notice = omitted
            ? `[Showing ${shown.length} of ${selected.length} matching notes; continue with board read topic=${quoted(topic.id)} since=${shown.at(-1).seq} limit=${limit}.]\n`
            : ''
          return text(`${head}\n${notice}${shown.map(formatNote).join('\n')}`)
        }
        case 'list': {
          const status = ['open', 'closed', 'all'].includes(args.status) ? args.status : 'all'
          // An unreadable topic keeps its place in the listing of its own side,
          // so a corrupted archive entry is never silently missing.
          const all = listTopics(root).filter(
            (row) => status === 'all' || row.status === status || (row.status === 'error' && (status === 'open') === !row.archived),
          )
          const page = pageOf(all, args, {
            budgetTokens: pageBudgetTokens,
            render: (row) => `- ${row.id} [${row.status}${row.archived ? ', archived' : ''}] (${row.noteCount} notes; through #${row.lastSeq}) — ${row.goal}`,
            fallback: (row) => `- ${row.id} [${row.status}${row.archived ? ', archived' : ''}] Goal deferred; read with board read topic=${quoted(row.id)}.`,
          })
          const next = page.offset + page.rows.length
          if (!page.total) return text('No Board topics yet. Open one with action=open.')
          return text(`Board topics (${status}; ${pageLabel(page)}):\n${page.lines.join('\n')}${next < page.total ? `\nNext page: board list status=${status} offset=${next} limit=${page.limit}.` : ''}`)
        }
        case 'close': {
          const id = requireString(args, 'topic')
          const readiness = assessCloseReadiness(root, id)
          if (!readiness.ready) {
            return text(
              `Close blocked: ${readiness.reason}. Post a convergence note with a verdict (and verify or explicitly accept material claims) first.`,
            )
          }
          const { notes } = readTopic(root, id)
          const receipt = closeReceipt(id, convergenceBasis(notes, id, readiness))
          const result = closeTopic(root, id, { actor: actorOf(exec) })
          return text(receipt)
        }
        default:
          throw new Error(`Unknown board action "${args.action}"`)
      }
    },
  }
}

export function knowledgeTool({ getProjectRoot, getActiveScopes = () => [], pageBudgetTokens = 4096, globalDenyPrefixes = GLOBAL_DENY_PREFIXES }) {
  return {
    name: 'knowledge',
    description:
      'Tiered long-term knowledge that outlives the session: project (<cwd>/knowledge), workspace (git root), global (~/.pi-harness). ' +
      'The automatic reference carries the complete active index each session; read fetches source details. ' +
      'A read path retyped from the index (a guessed ".md", a "knowledge/" prefix, a dropped folder) resolves to the one row it means and the result names that row; cite it next time. ' +
      'Actions: catalog (all index rows, retired ones folded), search (labels retired and unindexed hits), read, list (rows for one scope), ' +
      'add (new sourced entry; supersedes names the active row it replaces), retire (mark a row archived/superseded/deprecated so it leaves the automatic index), ' +
      'conflict (append contradicting evidence without overwriting), audit (dead index rows and unindexed files). ' +
      'Admission: add refuses a checkpoint-style name (round/cycle/deep/version/date suffix) once the scope already has an active row for that topic — use supersedes or a name that states the conclusion — and refuses engagement folders in the global layer. ' +
      'Use proactively: read relevant catalog entries before re-deriving them; after a Board topic closes, search for duplicates and add reusable verified conclusions with topic#seq sources. ' +
      'Revise with supersedes and retire with retire instead of adding another round of the same topic. ' +
      'Do not wait for the user to ask for a knowledge update; skip trivial or unverified material.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['catalog', 'search', 'read', 'list', 'add', 'retire', 'conflict', 'audit'] },
        scope: { type: 'string', enum: SCOPES, description: 'project (default), workspace, or global.' },
        path: { type: 'string', description: 'read/add/retire/conflict: entry path; read root rules with @scope/KNOWLEDGE.md or @scope/<dir>/KNOWLEDGE.md.' },
        content: { type: 'string', description: 'add/conflict: the entry body, or the contradicting evidence.' },
        source: { type: 'string', description: 'add/conflict: provenance (topic-id#seq, URL, command, artifact path). Required.' },
        description: { type: 'string', description: 'add: one-sentence index row description.' },
        supersedes: { type: 'string', description: 'add: path of the active row in the same scope that this entry replaces; that row is retired as [SUPERSEDED] in the same write.' },
        reason: { type: 'string', enum: ['superseded', 'archived', 'deprecated'], description: 'retire: why the row leaves the active index.' },
        note: { type: 'string', description: 'retire: one line saying why; appended to the entry file.' },
        query: { type: 'string', description: 'search: substring to look for.' },
        status: { type: 'string', enum: ['all', 'active', 'retired'], description: 'catalog/list: all rows (default), active rows only, or retired rows only. The reference pages active rows with status=active.' },
        offset: { type: 'integer', minimum: 0, description: 'catalog/list: 0-based row offset; read: 0-based line offset.' },
        limit: { type: 'integer', minimum: 0, description: 'catalog/list: page size (default 40, maximum 100); search: max matches (default 40); read: max lines (default 200, maximum 1000; 0 = all).' },
      },
      required: ['action'],
    },
    output: { schema: outputSchema({}), render: (_args, value) => renderer(value) },
    async execute(args, exec) {
      const projectRoot = getProjectRoot(exec)
      const scope = scopeOf(args.scope)
      const status = ['all', 'active', 'retired'].includes(args.status) ? args.status : 'all'
      // Rule rows are always live; only index entries can be retired.
      const indexRows = () => knowledgeIndexEntries(projectRoot, { activeScopes: getActiveScopes(exec) })
        .filter((entry) => status === 'all' || (status === 'active') === (entry.kind !== 'entry' || entry.status === 'active'))
      switch (args.action) {
        case 'catalog': {
          const entries = indexRows()
          const page = pageOf(entries, args, {
            budgetTokens: pageBudgetTokens,
            render: (entry) => knowledgeIndexLine(entry, { includeScope: true }),
            fallback: (entry) => knowledgeIndexLine(entry, { includeScope: true, deferred: true }),
          })
          const next = page.offset + page.rows.length
          return text(`Knowledge index (${pageLabel(page)}):\n${page.lines.length ? page.lines.join('\n') : '- No knowledge index entries.'}${next < page.total ? `\nNext page: knowledge catalog offset=${next} limit=${page.limit}${status === 'all' ? '' : ` status=${status}`}.` : ''}`)
        }
        case 'list': {
          const entries = indexRows()
            .filter((entry) => entry.scope.split('+').includes(scope))
          const page = pageOf(entries, args, {
            budgetTokens: pageBudgetTokens,
            render: (entry) => knowledgeIndexLine(entry),
            fallback: (entry) => knowledgeIndexLine(entry, { deferred: true }),
          })
          const next = page.offset + page.rows.length
          return text(`Knowledge index scope=${scope}${status === 'all' ? '' : ` status=${status}`} (${pageLabel(page)}):\n${page.lines.length ? page.lines.join('\n') : '- No knowledge index entries.'}${next < page.total ? `\nNext page: knowledge list scope=${scope} offset=${next} limit=${page.limit}${status === 'all' ? '' : ` status=${status}`}.` : ''}`)
        }
        case 'read': {
          const entry = readKnowledgeSource(projectRoot, scope, requireString(args, 'path'))
          const lines = entry.split('\n')
          const offset = Number.isInteger(args.offset) && args.offset > 0 ? Math.min(args.offset, lines.length) : 0
          const requestedLimit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 200
          const limit = requestedLimit === 0 ? lines.length : Math.min(1000, requestedLimit)
          if (offset >= lines.length) return text(`[${lines.length} lines; no lines remain after offset=${offset}.]`)
          if (offset === 0 && lines.length <= limit) return text(entry)
          const slice = lines.slice(offset, offset + limit)
          const nextOffset = offset + slice.length
          return text(
            `[${Buffer.byteLength(entry, 'utf-8')} bytes, ${lines.length} lines; showing lines ${offset + 1}-${nextOffset}.${
              nextOffset < lines.length ? ` Continue with offset=${nextOffset}, or use limit=0 for the whole file.` : ''
            }]\n${slice.join('\n')}`,
          )
        }
        case 'search': {
          const hits = search(knowledgeRoot(projectRoot, scope), requireString(args, 'query'), { limit: args.limit ?? 40 })
          return text(hits.length ? hits.join('\n') : `No match for "${args.query}" in ${scope} knowledge.`)
        }
        case 'add': {
          // Admission runs first and refuses before anything is written.
          const path = requireString(args, 'path')
          const supersedes = typeof args.supersedes === 'string' && args.supersedes.trim() ? args.supersedes.trim() : ''
          const issue = admissionIssue(projectRoot, path, scope, { supersedes, globalDenyPrefixes })
          if (issue) throw new Error(`Knowledge add refused (${issue.code}): ${issue.message}`)
          const result = addEntry(
            projectRoot,
            path,
            requireString(args, 'content'),
            requireString(args, 'source'),
            requireString(args, 'description'),
            scope,
            { supersedes },
          )
          return text(
            `Distilled into ${result.path} (scope=${scope}). Index row updated.` +
              (result.superseded ? ` Retired "${result.superseded}" as [SUPERSEDED].` : '') +
              (result.superseded && !result.footnoted ? ' The old file was not footnoted (missing, or not a regular file).' : ''),
          )
        }
        case 'retire': {
          const path = requireString(args, 'path')
          const reason = ['superseded', 'archived', 'deprecated'].includes(args.reason) ? args.reason : 'archived'
          const result = retireEntry(projectRoot, path, reason, typeof args.note === 'string' ? args.note : '', scope)
          return text(
            result.already
              ? `"${result.path}" is already retired as [${result.status.toUpperCase()}] (scope=${scope}).`
              : `Retired "${result.path}" as [${result.status.toUpperCase()}] (scope=${scope}). It leaves the automatic index; knowledge list and catalog still show it, and knowledge read still works.` +
                  (result.footnoted ? '' : ' The entry file was not footnoted (missing, or not a regular file).'),
          )
        }
        case 'conflict': {
          const written = markConflict(
            projectRoot,
            requireString(args, 'path'),
            requireString(args, 'source'),
            requireString(args, 'content'),
            scope,
          )
          return text(`Appended a CONFLICT block to ${written}; the original entry is preserved.`)
        }
        case 'audit': {
          const root = knowledgeRoot(projectRoot, scope)
          const issues = auditIndex(root)
          const orphans = unindexedFiles(root)
          if (!issues.length && !orphans.length) {
            return text(`Index at ${root}/index.md has no dead rows and no unindexed files.`)
          }
          return text(
            [
              issues.length
                ? `Dead index rows:\n${issues.map((issue) => `${issue.path}: ${issue.reason}`).join('\n')}`
                : `Index at ${root}/index.md has no dead rows.`,
              orphans.length
                ? `Unindexed files (on disk, no index row):\n${summarizePaths(orphans)}`
                : 'No unindexed files.',
            ].join('\n\n'),
          )
        }
        default:
          throw new Error(`Unknown knowledge action "${args.action}"`)
      }
    },
  }
}

export function handoffTool({ getProjectRoot }) {
  return {
    name: 'handoff',
    description:
      'Session handoff for "open this directory and continue". Actions: status (what this directory already carries — board, knowledge, handoff), ' +
      'list, read (latest or named), write (create handoff/<date>-<slug>.md with goal/done/next/evidence). ' +
      'Write one before ending a session whose next step is not obvious from the code.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'list', 'read', 'write'] },
        name: { type: 'string', description: 'read: exact handoff file name.' },
        offset: { type: 'integer', minimum: 0, description: 'read: 0-based line offset for the next page.' },
        limit: { type: 'integer', minimum: 0, description: 'read: maximum lines (default 200, maximum 1000; 0 = all).' },
        title: { type: 'string', description: 'write: handoff title.' },
        slug: { type: 'string', description: 'write: file slug (defaults to the title).' },
        content: { type: 'string', description: 'write: full markdown body; omit for a structured template.' },
      },
      required: ['action'],
    },
    output: { schema: outputSchema({}), render: (_args, value) => renderer(value) },
    async execute(args, exec) {
      const root = getProjectRoot(exec)
      switch (args.action) {
        case 'status': {
          const summary = takeoverSummary(root)
          const { open = 0, archived = 0 } = summary.board
          const knowledge = summary.knowledge.length
            ? summary.knowledge.map((entry) => `  - ${entry.scopes.join('+')}: ${entry.root}`).join('\n')
            : '  - none yet'
          return text(
            [
              `project: ${summary.projectRoot}`,
              `board: ${open} open / ${archived} archived — ${summary.board.root}`,
              `knowledge:\n${knowledge}`,
              `handoff: ${summary.handoff ? summary.handoff.split('\n')[0] : 'none'}`,
            ].join('\n'),
          )
        }
        case 'list': {
          const rows = listHandoffs(root)
          if (!rows.length) return text('No handoffs in this directory yet.')
          return text(
            rows
              .map((row) => `- ${row.name} (${new Date(row.mtime).toISOString()})`)
              .join('\n'),
          )
        }
        case 'read': {
          const entry = readHandoff(root, args.name)
          const lines = entry.content.split('\n')
          const offset = Number.isInteger(args.offset) && args.offset > 0 ? Math.min(args.offset, lines.length) : 0
          const requestedLimit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 200
          const limit = requestedLimit === 0 ? lines.length : Math.min(1000, requestedLimit)
          if (offset >= lines.length) return text(`[${entry.name}; ${lines.length} lines; no lines remain after offset=${offset}.]`)
          if (offset === 0 && lines.length <= limit) return text(entry.content)
          const page = lines.slice(offset, offset + limit)
          const nextOffset = offset + page.length
          return text(
            `[${entry.name}; ${Buffer.byteLength(entry.content, 'utf-8')} bytes, ${lines.length} lines; showing ${offset + 1}-${nextOffset}.${
              nextOffset < lines.length ? ` Continue with handoff read name=${quoted(entry.name)} offset=${nextOffset} limit=${limit}.` : ''
            }]\n${page.join('\n')}`,
          )
        }
        case 'write': {
          const result = writeHandoff(root, {
            title: args.title,
            content: args.content,
            slug: args.slug,
            agent: 'deepseek-harness',
          })
          return text(`Wrote ${result.name} (${result.bytes} bytes) under handoff/.`)
        }
        default:
          throw new Error(`Unknown handoff action "${args.action}"`)
      }
    },
  }
}

export { listTopicIds }
