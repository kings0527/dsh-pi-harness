// Tiered long-term knowledge, byte-compatible with pi-harness.
//
//   <project>/knowledge/          scope=project   (default)
//   <git-root>/knowledge/         scope=workspace
//   ~/.pi-harness/knowledge/      scope=global
//
// Canonical entry format:
//   <content>
//
//   ---
//
//   来源: <source>
//
// index.md holds `path | description` rows (or the same as a markdown table);
// `[SUPERSEDED] path | ...` marks a retired row. Real projects also use
// free-form indexes, so the catalog falls back to a bounded read of index.md
// instead of pretending it is empty.
//
// This module owns the knowledge layer end to end: reads, writes, retirement
// and admission. Board, Field and Flux writes go through dist/core.js; the
// knowledge layer shares only the file format with pi-harness.

import { lstatSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  appendLine,
  ensureDir,
  exists,
  homeFor,
  isInside,
  listFiles,
  mtimeOf,
  nearestGitRoot,
  readText,
  atomicWrite,
  sha256,
  withTopicLock,
} from './util.js'

export const SCOPES = ['project', 'workspace', 'global']
const RETIRED = /^\[(SUPERSEDED|ARCHIVED|DEPRECATED)\]\s*/i
const STATUS_BY_TAG = { SUPERSEDED: 'superseded', ARCHIVED: 'archived', DEPRECATED: 'deprecated' }
const TAG_BY_STATUS = { superseded: 'SUPERSEDED', archived: 'ARCHIVED', deprecated: 'DEPRECATED' }
const RETIRED_STATUSES = Object.keys(TAG_BY_STATUS)

/** Top-level folders that hold engagement material and never belong in the global layer. */
export const GLOBAL_DENY_PREFIXES = ['engagements', 'targets', 'ctf', 'examples', 'cases', 'upstream-study']

/**
 * A trailing token that marks a path as one more round of a topic: a numbered
 * checkpoint word, a version, a compact date or an ISO date. It is a heuristic
 * and only ever blocks a name that carries such a token; `-2026q4`, `deepdive`
 * and CVE numbers are topic words and stay. Bare numbers of other lengths stay
 * too, because ids come in every length.
 */
const SEQUENCE_SUFFIX = /-(?:(?:(?:deep|round|cycle|r|day|part|step|phase|checkpoint|ckpt|iter|iteration|pass|run)-?\d+)|(?:deep|converged|verified)|v\d+|(?:19|20)\d{6}|\d{4}-\d{2}-\d{2})$/i

/** The topic a path names once every checkpoint suffix is stripped. */
export function sequenceStem(entryPath) {
  let stem = String(entryPath ?? '').replace(/\.(?:md|markdown)$/i, '')
  let previous
  do {
    previous = stem
    stem = stem.replace(SEQUENCE_SUFFIX, '')
  } while (stem !== previous)
  return stem
}

export function workspaceRoot(projectRoot) {
  return nearestGitRoot(projectRoot)
}

export function knowledgeRoot(projectRoot, scope = 'project') {
  if (scope === 'global') return join(homeFor(projectRoot), '.pi-harness', 'knowledge')
  if (scope === 'workspace') return join(workspaceRoot(projectRoot), 'knowledge')
  return join(projectRoot, 'knowledge')
}

export function indexPath(projectRoot, scope = 'project') {
  return join(knowledgeRoot(projectRoot, scope), 'index.md')
}

/** Distinct storage roots for the three scopes, deduplicated and scope-labelled. */
export function scopeRoots(projectRoot) {
  const roots = []
  for (const scope of SCOPES) {
    const root = knowledgeRoot(projectRoot, scope)
    const existing = roots.find((entry) => entry.root === resolve(root))
    if (existing) existing.scopes.push(scope)
    else roots.push({ root: resolve(root), scopes: [scope] })
  }
  return roots
}

const PATH_HEADERS = ['path', 'file', 'entry', 'topic', 'name', 'item', 'kb item', 'knowledge item', '路径', '文件', '条目', '主题', '索引项', '知识项']
const DESCRIPTION_HEADERS = ['description', 'summary', 'details', 'purpose', 'one sentence', 'one-line summary', '描述', '摘要', '说明', '用途', '一句话', '一句话说明']
const DEFAULT_COLUMNS = { path: 0, description: 1, status: -1 }

const splitCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
const isDivider = (cells) => !cells.length || cells.every((cell) => /^:?-{3,}:?$/.test(cell))

/** Column positions of a markdown-table header row, or null when the row is not one. */
function headerColumns(cells) {
  const headers = cells.map((cell) => cell.toLowerCase())
  const path = headers.findIndex((cell) => PATH_HEADERS.includes(cell))
  const description = headers.findIndex((cell) => DESCRIPTION_HEADERS.includes(cell))
  if (path < 0 || description < 0) return null
  return { path, description, status: headers.findIndex((cell) => ['status', '状态'].includes(cell)) }
}

/**
 * Parse one index row in either shape (`path | description` or a table row).
 * Blank lines, headings, comments, table headers and dividers return null.
 */
function parseRow(line, columns) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--')) return null
  if (trimmed.startsWith('|')) {
    const cells = splitCells(trimmed)
    if (isDivider(cells) || headerColumns(cells)) return null
    const tagged = RETIRED.exec(cells[columns.path] ?? '')
    const path = (tagged ? cells[columns.path].slice(tagged[0].length) : cells[columns.path] ?? '')
      .trim().replace(/^`|`$/g, '')
    const description = cells[columns.description] ?? ''
    const rowStatus = columns.status >= 0 ? (cells[columns.status] ?? '').toLowerCase() : ''
    const status = tagged
      ? STATUS_BY_TAG[tagged[1].toUpperCase()]
      : STATUS_BY_TAG[rowStatus.toUpperCase()] ?? (RETIRED_STATUSES.includes(rowStatus) ? rowStatus : 'active')
    return path && description ? { path, description, status } : null
  }
  const tag = RETIRED.exec(trimmed)
  const row = tag ? trimmed.slice(tag[0].length) : trimmed
  const pipe = row.indexOf('|')
  if (pipe === -1) return null
  const path = row.slice(0, pipe).trim().replace(/^`|`$/g, '')
  const description = row.slice(pipe + 1).trim()
  if (!path || !description) return null
  return { path, description, status: tag ? STATUS_BY_TAG[tag[1].toUpperCase()] : 'active' }
}

export function parseIndex(root) {
  const raw = readText(join(root, 'index.md'))
  if (raw === null) return []
  const entries = []
  let columns = DEFAULT_COLUMNS
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().startsWith('|')) {
      const header = headerColumns(splitCells(line))
      if (header) {
        columns = header
        continue
      }
    }
    const row = parseRow(line, columns)
    if (row) entries.push(row)
  }
  return entries
}

export function auditIndex(root) {
  const issues = []
  for (const entry of parseIndex(root)) {
    const full = safeJoin(root, entry.path)
    if (full === null) issues.push({ path: entry.path, reason: 'invalid' })
    else if (!exists(full)) issues.push({ path: entry.path, reason: 'missing' })
  }
  return issues
}

function safeJoin(root, entryPath, { allowIndex = false } = {}) {
  if (!entryPath || entryPath.includes('\0') || /[\r\n|]/.test(entryPath)) return null
  if (/^[A-Za-z]:|^\//.test(entryPath)) return null
  const full = resolve(root, entryPath)
  if (!isInside(root, full)) return null
  // index.md is writable only through updateIndex; reading it is legitimate and
  // is how a caller inspects a hand-written catalog. Compared without case:
  // on Windows `INDEX.MD` is the same file.
  if (!allowIndex && resolve(full).toLowerCase() === resolve(root, 'index.md').toLowerCase()) return null
  return full
}

/**
 * Canonical relative entry path for every writer and for admission: POSIX
 * separators, no `.`/`..` left, never the index itself. `./a/b.md`, `a\b.md`
 * and `a/../a/b.md` all become `a/b.md`, so none of them can slip past a rule
 * or write a foreign separator into index.md.
 */
function normalizeEntryPath(root, entryPath) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) throw new Error('A knowledge entry needs a path')
  // Separators are normalised first, so the same rules hold on every platform.
  const raw = entryPath.trim().replace(/\\/g, '/')
  if (/[\u0000-\u001f\u007f|:]/.test(raw)) {
    throw new Error(`Invalid knowledge path: "${entryPath}" (control characters, "|" and ":" are not allowed)`)
  }
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error(`Invalid knowledge path: "${entryPath}" (must be a relative path inside the root)`)
  }
  const full = resolve(root, raw)
  if (!isInside(root, full)) throw new Error(`Knowledge path escapes the selected root: "${entryPath}"`)
  const rel = relative(root, full).split(sep).join('/')
  if (!rel || rel === '.' || rel.startsWith('../')) throw new Error(`Invalid knowledge path: "${entryPath}"`)
  if (rel.slice(rel.lastIndexOf('/') + 1).toLowerCase() === 'index.md') {
    throw new Error(`Invalid knowledge path: "${entryPath}" (index.md is written only through its rows)`)
  }
  return rel
}

export function readEntry(root, entryPath) {
  const full = safeJoin(root, entryPath, { allowIndex: true })
  if (full === null) throw new Error(`Knowledge path escapes the selected root: "${entryPath}"`)
  const text = readText(full)
  if (text === null) throw new Error(`Knowledge entry not found: ${entryPath}`)
  return text
}

const sameStem = (path) => String(path).replace(/\\/g, '/').replace(/^knowledge\//i, '').replace(/\.(md|markdown)$/i, '').toLowerCase()

/** The one index row a name means once a leading "knowledge/" and the extension are ignored, or undefined. */
function uniqueByStem(rows, requested) {
  const matches = rows.filter((row) => sameStem(row.path) === sameStem(requested))
  return matches.length === 1 ? matches[0] : undefined
}

/** True when index.md uses markdown-table rows. */
function isTableIndex(root) {
  return (readText(join(root, 'index.md')) ?? '').split(/\r?\n/).some((line) => line.trim().startsWith('|'))
}

/**
 * Resolve a requested path to a real entry. The compact index lists bare
 * paths, and readers retype them with a guessed ".md", a "knowledge/" prefix
 * or without their folder: reads tolerate all three (a folder is only dropped
 * when the bare name matches exactly one row), writers only the first two.
 * Returns `{ path, resolved }`; with no path, `closest` or `ambiguous` names
 * the rows for the caller to quote.
 */
function resolveEntry(root, requested, { tolerant = false } = {}) {
  const raw = String(requested ?? '').trim().replace(/\\/g, '/').replace(/^knowledge\//i, '')
  const rows = parseIndex(root)
  const exact = safeJoin(root, raw)
  const onDisk = (path) => safeJoin(root, path) !== null && readText(safeJoin(root, path)) !== null
  if (exact !== null && onDisk(raw)) return { path: raw, resolved: false }
  const byStem = rows.filter((row) => sameStem(row.path) === sameStem(raw))
  if (byStem.length > 1) {
    // Two rows share the stem (say "a" and "a.md"): one that is on disk is
    // the entry; otherwise the reader has to name one.
    const present = byStem.filter((row) => onDisk(row.path))
    if (present.length === 1) return { path: present[0].path, resolved: true }
    return { path: null, ambiguous: byStem.map((row) => row.path) }
  }
  if (byStem.length === 1 && onDisk(byStem[0].path)) return { path: byStem[0].path, resolved: true }
  if (tolerant) {
    const base = sameStem(raw).split('/').pop()
    const byName = rows.filter((row) => sameStem(row.path).split('/').pop() === base)
    if (byName.length === 1 && onDisk(byName[0].path)) return { path: byName[0].path, resolved: true }
    if (byName.length > 1) return { path: null, ambiguous: byName.map((row) => row.path) }
  }
  const closest = closestRows(rows, raw)
  return { path: null, closest }
}

/**
 * The rows a name that matched nothing most likely meant: ranked by the
 * common prefix of the bare name plus the path tokens it shares, so a wrong
 * number or a misspelt tail still points at the row. Rows with nothing in
 * common are not listed.
 */
function closestRows(rows, requested, limit = 3) {
  const stem = sameStem(requested)
  const base = stem.split('/').pop()
  const tokens = stem.split(/[-_./]+/).filter(Boolean)
  if (!base || !tokens.length) return []
  const scored = []
  for (const row of rows) {
    const rowStem = sameStem(row.path)
    const name = rowStem.split('/').pop()
    let prefix = 0
    while (prefix < base.length && prefix < name.length && base.charCodeAt(prefix) === name.charCodeAt(prefix)) prefix++
    const rowTokens = new Set(rowStem.split(/[-_./]+/).filter(Boolean))
    const shared = tokens.filter((token) => rowTokens.has(token)).length
    // A shared folder or a very short common prefix alone is not a resemblance.
    if (prefix < 6 && shared < 2 && shared < tokens.length) continue
    scored.push({ path: row.path, score: prefix + 2 * shared })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((row) => row.path)
}

const notFound = (requested, result, scope) => {
  const suggestions = result.ambiguous
    ? `several index rows share that name: ${result.ambiguous.join(', ')}`
    : result.closest?.length
      ? `closest index rows: ${result.closest.join(', ')}`
      : `no index row looks similar; knowledge list scope=${scope} pages the index`
  return new Error(`Knowledge entry not found: ${requested} (${suggestions})`)
}

/** Read a source named by the compact index, including root KNOWLEDGE.md files. */
export function readKnowledgeSource(projectRoot, scope, sourcePath) {
  if (sourcePath.startsWith('@scope/')) {
    if (scope === 'global') throw new Error('KNOWLEDGE.md is available only in project or workspace scope')
    const base = scope === 'workspace' ? workspaceRoot(projectRoot) : resolve(projectRoot)
    const relativePath = sourcePath.slice('@scope/'.length)
    if (!/^[^\0]+[\\/]KNOWLEDGE\.md$/i.test(relativePath) && !/^KNOWLEDGE\.md$/i.test(relativePath)) {
      throw new Error(`Invalid scoped knowledge source path: ${sourcePath}`)
    }
    const target = resolve(base, relativePath)
    const root = dirname(target)
    if (!isInside(base, target) || !safeScopePath(base, root) || !regularKnowledgeFile(root)) {
      throw new Error(`Knowledge source not found: ${target}`)
    }
    const text = readText(target)
    if (text === null) throw new Error(`Knowledge source not found: ${target}`)
    return text
  }
  const root = knowledgeRoot(projectRoot, scope)
  const resolved = resolveEntry(root, sourcePath, { tolerant: true })
  if (!resolved.path) throw notFound(sourcePath, resolved, scope)
  if (resolved.ambiguous) throw notFound(sourcePath, resolved, scope)
  const text = readEntry(root, resolved.path)
  // Say which row was read, so the next read cites the canonical path.
  return resolved.resolved ? `knowledge read: "${String(sourcePath).trim()}" resolved to index row "${resolved.path}".\n\n${text}` : text
}

/** `## Always` / `## Areas` in a root KNOWLEDGE.md, per pi-harness ADR-0017. */
function safeScopePath(root, target) {
  if (!isInside(root, target)) return false
  let current = root
  for (const component of ['', ...relative(root, target).split(sep).filter(Boolean)]) {
    if (component) current = join(current, component)
    try { if (lstatSync(current).isSymbolicLink()) return false }
    catch (error) { return error.code === 'ENOENT' }
  }
  return true
}

function regularKnowledgeFile(dir) {
  try {
    const info = lstatSync(join(dir, 'KNOWLEDGE.md'))
    return info.isFile() && !info.isSymbolicLink()
  } catch { return false }
}

export function rootSections(dir, { scopeRoot = dir } = {}) {
  if (!safeScopePath(scopeRoot, dir) || !regularKnowledgeFile(dir)) return { always: '', areas: '', rest: '' }
  const text = readText(join(dir, 'KNOWLEDGE.md'))
  if (!text) return { always: '', areas: '', rest: '' }
  let always = ''
  let areas = ''
  const rest = []
  let current = 'rest'
  for (const line of text.split('\n')) {
    const heading = /^##\s+(.+)$/.exec(line)
    if (heading) {
      const title = heading[1].trim().toLowerCase()
      current = title === 'always' ? 'always' : title === 'areas' ? 'areas' : 'rest'
      // Match pi's extractRootSections: only the extracted Always/Areas
      // headings disappear. Ordinary body headings carry their original meaning.
      if (current !== 'rest') continue
    }
    if (current === 'always') always += `${always ? '\n' : ''}${line}`
    else if (current === 'areas') areas += `${areas ? '\n' : ''}${line}`
    else rest.push(line)
  }
  return { always: always.trim(), areas: areas.trim(), rest: rest.join('\n').trim() }
}

export function fileTree(root, maxDepth = 2, limit = 80) {
  const rows = []
  const walk = (dir, depth, prefix) => {
    if (rows.length >= limit || depth > maxDepth) return
    for (const file of listFiles(dir).sort()) {
      if (rows.length >= limit) return
      const name = file.split(/[\\/]/).pop()
      if (name === 'index.md') continue
      try {
        const info = lstatSync(file)
        if (info.isSymbolicLink()) rows.push(`${prefix}${name} [link; read explicitly]`)
        else if (info.isDirectory()) {
          rows.push(`${prefix}${name}/`)
          walk(file, depth + 1, `  ${prefix}`)
        } else rows.push(`${prefix}${name} (${info.size} bytes)`)
      } catch (error) { rows.push(`${prefix}${name} [unreadable: ${error.code ?? error.message}]`) }
    }
  }
  walk(root, 0, '')
  return rows
}

const FREEFORM_HEADER =
  'free-form index (no `path | description` rows). Read the file itself before relying on any line above.'

/**
 * Complete catalog text for one root. Canonical pi indexes render as rows; a
 * free-form index renders in full plus an explicit note, so a
 * project whose KB was hand-written still hands over instead of going dark.
 */
export function catalog(root) {
  const index = join(root, 'index.md')
  if (!exists(index)) {
    const tree = fileTree(root, Infinity, Infinity)
    if (!tree.length) return ''
    return `files (no index.md):\n${tree.join('\n')}`
  }
  const rows = parseIndex(root)
  const raw = readText(index) ?? ''
  if (rows.length === 0) {
    return `${FREEFORM_HEADER}\n\n${raw}`
  }
  const live = rows.filter((row) => row.status === 'active').map((row) => `${row.path} | ${row.description}`)
  const retired = rows
    .filter((row) => row.status !== 'active')
    .map((row) => `[${row.status.toUpperCase()}] ${row.path} | ${row.description}`)
  const parts = [live.join('\n')]
  if (retired.length) {
    parts.push(
      `retired (folded — superseded/archived/deprecated; consult only when a task explicitly needs the history):\n${retired.join('\n')}`,
    )
  }
  return parts.filter(Boolean).join('\n\n')
}

/** Nearest KNOWLEDGE.md for a successfully accessed file in this workspace. */
export function findKnowledgeScope(projectRoot, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return null
  const boundary = workspaceRoot(projectRoot)
  const full = resolve(projectRoot, filePath)
  if (!isInside(boundary, full)) return null
  if (!safeScopePath(boundary, full)) return null
  const ignored = new Set(['package.json', 'package-lock.json', 'tsconfig.json', '.gitignore', 'readme.md', 'knowledge.md', 'license'])
  if (ignored.has(full.split(/[\\/]/).at(-1).toLowerCase())) return null
  const parts = full.slice(boundary.length).split(/[\\/]/)
  if (parts.some((part) => part === 'node_modules' || part === '.git')) return null
  let current = dirname(full)
  while (isInside(boundary, current)) {
    if (regularKnowledgeFile(current)) return current
    if (current === boundary) break
    current = dirname(current)
  }
  return null
}

export function knowledgeScopeRoots(projectRoot) {
  return [...new Set([resolve(projectRoot), resolve(workspaceRoot(projectRoot))])]
}

export function scopeCatalog(projectRoot, { activeScopes = [] } = {}) {
  const sections = []
  for (const { root, scopes } of scopeRoots(projectRoot)) {
    const label = scopes.join('+')
    if (!exists(root)) {
      sections.push(`knowledge(${label}:${root}): absent (created on first distill)`)
      continue
    }
    const body = catalog(root)
    const areas = rootSections(root)
    const parts = [`knowledge(${label}:${root}):`]
    if (areas.always) parts.push(`rules:\n${areas.always}`)
    if (areas.areas) parts.push(`areas:\n${areas.areas}`)
    if (body) parts.push(body)
    if (parts.length === 1) parts.push('empty')
    sections.push(parts.join('\n'))
  }
  // pi's navigation file is <project>/KNOWLEDGE.md, independent of whether
  // <project>/knowledge/ already exists. Keep legacy knowledge/ rules too.
  const roots = knowledgeScopeRoots(projectRoot)
  const active = new Set(activeScopes.map((root) => resolve(root)).filter((root) => isInside(workspaceRoot(projectRoot), root)))
  for (const root of new Set([...roots, ...active])) {
    const entry = rootSections(root, { scopeRoot: workspaceRoot(projectRoot) })
    const parts = [`knowledge-scope(${root}/KNOWLEDGE.md):`]
    if (entry.always) parts.push(`rules:\n${entry.always}`)
    if (entry.areas) parts.push(`areas:\n${entry.areas}`)
    if (active.has(root) && entry.rest) parts.push(`active knowledge:\n${entry.rest}`)
    if (parts.length > 1) sections.push(parts.join('\n'))
  }
  return sections.join('\n\n')
}

/**
 * One-line, source-addressable knowledge index for automatic prompt injection.
 * Full entry bodies remain available through `knowledge read`.
 */
export function knowledgeIndexEntries(projectRoot, { activeScopes = [] } = {}) {
  const entries = []
  const add = (scope, path, description, status = 'active', kind = 'entry', sourcePath = path, revision = '') => {
    entries.push({ scope, path, sourcePath, description: String(description ?? '').replace(/\s+/g, ' ').trim(), status, kind, revision })
  }
  const sourceFiles = (root) => {
    const result = []
    const walk = (dir) => {
      for (const file of listFiles(dir).sort()) {
        const name = file.split(/[\\/]/).pop()
        if (name === 'index.md') continue
        try {
          const info = lstatSync(file)
          if (info.isSymbolicLink()) continue
          if (info.isDirectory()) walk(file)
          else {
            const path = relative(root, file).split(sep).join('/')
            result.push({ path, description: `${path} (${info.size} bytes)` })
          }
        } catch {
          /* an unreadable path is not advertised as a readable source */
        }
      }
    }
    walk(root)
    return result
  }

  for (const { root, scopes } of scopeRoots(projectRoot)) {
    const scope = scopes.join('+')
    if (!exists(root)) {
      add(scope, 'index.md', 'No knowledge index exists yet; add a sourced entry with the knowledge tool.', 'empty', 'status')
      continue
    }
    const rows = parseIndex(root)
    if (rows.length) {
      for (const row of rows) add(scope, row.path, row.description, row.status)
      continue
    }

    const rawIndex = readText(join(root, 'index.md'))
    if (rawIndex !== null) {
      const lines = rawIndex.split('\n')
      let found = false
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim()
        if (!line || line.startsWith('#') || line.startsWith('<!--') || line.startsWith('|')) continue
        add(scope, `index.md#L${index + 1}`, line, 'active', 'freeform', 'index.md')
        found = true
      }
      if (!found) add(scope, 'index.md', 'The free-form index has no readable rows; inspect it with knowledge read.', 'active', 'status')
      continue
    }

    const files = sourceFiles(root)
    if (files.length) {
      for (const item of files) add(scope, item.path, item.description, 'active', 'file', item.path)
    } else {
      add(scope, 'index.md', 'No readable knowledge files are indexed in this scope; add a sourced entry with the knowledge tool.', 'empty', 'status')
    }
  }

  const project = resolve(projectRoot)
  const workspace = resolve(workspaceRoot(projectRoot))
  const active = new Set(activeScopes.map((root) => resolve(root)))
  for (const root of new Set([...knowledgeScopeRoots(projectRoot), ...activeScopes])) {
    const resolved = resolve(root)
    const labels = [
      ...(resolved === project ? ['project'] : []),
      ...(resolved === workspace ? ['workspace'] : []),
    ]
    const scope = labels.join('+') || 'workspace'
    const sections = rootSections(root, { scopeRoot: workspace })
    const readScope = labels.includes('project') ? 'project' : 'workspace'
    const relativeRoot = relative(readScope === 'project' ? project : workspace, resolved)
    const displayPath = relativeRoot ? join(relativeRoot, 'KNOWLEDGE.md').split(/[\\/]/).join('/') : 'KNOWLEDGE.md'
    const sourcePath = '@scope/' + displayPath
    if (sections.always) {
      const subject = labels.includes('project') ? 'Project-wide' : labels.includes('workspace') ? 'Workspace-wide' : 'Directory'
      add(scope, `${displayPath}#Always`, `${subject} Always rules apply to this work; read them before acting.`, 'active', 'rules', sourcePath, sha256(sections.always))
    }
    if (sections.areas) {
      const lines = sections.areas.split('\n').map((line) => line.trim()).filter(Boolean)
      lines.forEach((line, index) => add(
        scope,
        `${displayPath}#Areas-${index + 1}`,
        line,
        'active',
        'area',
        sourcePath,
        sha256(line),
      ))
    }
    if (active.has(resolved) && sections.rest) {
      add(scope, displayPath, 'This scope has additional guidance recorded in KNOWLEDGE.md.', 'active', 'active-scope', sourcePath, sha256(sections.rest))
    }
  }
  return entries
}

// --- admission -----------------------------------------------------------------

/**
 * Decide whether `knowledge add` may write `entryPath`. Returns null when it
 * may, else `{ code, message, sibling? }`. Read-only: the caller refuses
 * before anything is written.
 *
 * - `global-denied-prefix`: the global layer is for machine-level knowledge;
 *   engagement material belongs to the project that produced it.
 * - `sequential-revision`: the name carries a checkpoint suffix and the scope
 *   already has an active row for the same topic. The two ways out are to
 *   supersede that row or to give the entry a name that states its subject.
 */
export function admissionIssue(projectRoot, entryPath, scope = 'project', { supersedes = '', globalDenyPrefixes = GLOBAL_DENY_PREFIXES } = {}) {
  const root = knowledgeRoot(projectRoot, scope)
  // Judge the canonical path; an unusable one is left to the writer to refuse.
  let path
  let replaced = ''
  try {
    path = normalizeEntryPath(root, String(entryPath ?? ''))
    replaced = supersedes ? normalizeEntryPath(root, String(supersedes)) : ''
  } catch {
    return null
  }
  if (scope === 'global') {
    const prefix = path.split('/')[0].toLowerCase()
    if (prefix && globalDenyPrefixes.some((denied) => String(denied).toLowerCase() === prefix)) {
      return {
        code: 'global-denied-prefix',
        message: `"${prefix}/" is engagement material and does not belong in the global knowledge layer; add it with scope=project.`,
      }
    }
  }
  if (!SEQUENCE_SUFFIX.test(path.replace(/\.(?:md|markdown)$/i, ''))) return null
  const stem = sequenceStem(path)
  const siblings = parseIndex(root)
    .filter((row) => row.status === 'active' && row.path !== replaced && sequenceStem(row.path) === stem)
  if (!siblings.length) return null
  const sibling = siblings.at(-1).path
  return {
    code: 'sequential-revision',
    sibling,
    message: `"${path}" reads as another round of "${sibling}"; this scope already carries ${siblings.length} active row(s) for that topic. ` +
      `Add it with supersedes="${sibling}" when this entry replaces that row, or give the entry a name that states what it concludes.`,
  }
}

// --- writes ----------------------------------------------------------------------

/** Same audit event as the Board writer: `<project>/.pi-board/events.jsonl`, type "distill". */
function recordKnowledgeEvent(projectRoot, details) {
  try {
    const dir = join(projectRoot, '.pi-board')
    ensureDir(dir)
    appendLine(join(dir, 'events.jsonl'), JSON.stringify({ type: 'distill', timestamp: Date.now(), details }))
  } catch {
    /* the audit trail is secondary; the entry and its index row are authoritative */
  }
}

function assertScope(scope) {
  if (!SCOPES.includes(scope)) throw new Error(`Unknown knowledge scope "${scope}" (expected one of ${SCOPES.join(', ')})`)
}

/** One index row in the file's own shape: `path | description`, or table cells in the header's column order. */
function renderRow(row, { table = false, columns = DEFAULT_COLUMNS, width = 0, cells } = {}) {
  const tagged = row.status && row.status !== 'active' ? `[${TAG_BY_STATUS[row.status]}] ${row.path}` : row.path
  if (!table) return `${tagged} | ${row.description}`
  const needed = Math.max(width, columns.path + 1, columns.description + 1, columns.status + 1)
  // An existing row keeps every cell it had; only path, description and status are ours.
  const out = cells ? [...cells] : []
  while (out.length < needed) out.push('')
  out[columns.path] = tagged
  out[columns.description] = row.description
  if (columns.status >= 0) out[columns.status] = row.status ?? 'active'
  return `| ${out.join(' | ')} |`
}

function rewriteIndex(path, { append = [], retire = [] }) {
  const current = readText(path) ?? ''
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const endsWithNewline = current === '' || /\r?\n$/.test(current)
  let columns = DEFAULT_COLUMNS
  let table = false
  let tableWidth = 0
  let lastTableRow = -1
  const wanted = new Map([...append, ...retire].map((row) => [row.path, row]))
  const done = new Set()
  const out = []
  for (const line of current.split(/\r?\n/)) {
    const trimmed = line.trim()
    const inTable = trimmed.startsWith('|')
    const cells = inTable ? splitCells(trimmed) : null
    if (inTable) {
      // Any pipe row makes it a table, with or without a header row.
      table = true
      tableWidth = Math.max(tableWidth, cells.length)
      const header = headerColumns(cells)
      if (header) {
        columns = header
        table = true
        out.push(line)
        continue
      }
      if (isDivider(cells)) {
        out.push(line)
        continue
      }
    }
    const row = parseRow(line, columns)
    if (!row) {
      out.push(line)
      continue
    }
    if (inTable) lastTableRow = out.length
    const target = wanted.get(row.path)
    if (target && !done.has(row.path)) {
      // The pre-check ran outside the lock: a row that changed meanwhile is not overwritten.
      if (target.expect && row.status !== target.expect) {
        throw new Error(`Index row "${row.path}" is ${row.status}, not ${target.expect}; nothing was written`)
      }
      done.add(row.path)
      out.push(renderRow(
        { path: row.path, description: target.description ?? row.description, status: target.status },
        { table: inTable, columns, width: tableWidth, cells },
      ))
    } else {
      out.push(line)
    }
  }
  // A row that must be retired but was not found would otherwise be dropped
  // silently: refuse before anything is written.
  for (const row of retire) {
    if (!done.has(row.path)) throw new Error(`Index row "${row.path}" could not be located in ${path}; nothing was written`)
  }
  const fresh = [...wanted.keys()].filter((entryPath) => !done.has(entryPath)).map((entryPath) => renderRow(wanted.get(entryPath), { table, columns, width: tableWidth }))
  if (fresh.length) {
    if (table && lastTableRow >= 0) {
      out.splice(lastTableRow + 1, 0, ...fresh)
    } else {
      while (out.length && out.at(-1).trim() === '') out.pop()
      out.push(...fresh)
    }
  }
  const text = out.join(eol)
  atomicWrite(path, endsWithNewline && !text.endsWith(eol) ? text + eol : text)
}

/**
 * Rewrite index.md in one atomic write under a cooperative lock. Rows in
 * `append` are added, or take their place again when the path already has a
 * row (a retired row loses its tag, as pi-harness does); rows in `retire` get
 * their tag and keep their description. The file keeps its own shape and line
 * endings: a markdown table gets table rows in place (a rewritten row keeps
 * every other cell, a new row takes the table's width), a plain list gets
 * plain rows at the end. `expect` on an operation asserts the row's current
 * status under the lock.
 */
function writeIndex(root, operations) {
  ensureDir(root)
  const path = join(root, 'index.md')
  if (!safeScopePath(root, path)) throw new Error(`The index at ${path} is reachable only through a symbolic link; nothing was written`)
  return withTopicLock(path, () => rewriteIndex(path, operations))
}

/**
 * Append a footnote to an entry file: never through a symbolic link, always
 * on its own line after a final newline, written atomically. Returns whether
 * the file was touched; a missing file is not an error.
 */
function footnote(root, full, text) {
  if (full === null || !safeScopePath(root, full)) return false
  let info
  try {
    info = lstatSync(full)
  } catch {
    return false
  }
  if (!info.isFile() || info.isSymbolicLink()) return false
  const current = readText(full)
  if (current === null) return false
  try {
    atomicWrite(full, `${current.endsWith('\n') ? current : `${current}\n`}\n${text}\n`)
    return true
  } catch {
    // The index row already records the fact; the receipt reports the miss.
    return false
  }
}

/**
 * Add an entry: exclusive create, then one index write. When the index write
 * fails the new file is removed again, so a half-written entry never exists.
 * With `supersedes` the named active row is retired in the same index write and
 * its file gets a `Superseded by:` footnote. The new row is written before the
 * old one is retired: the other order could leave the topic with no live row.
 */
export function addEntry(projectRoot, entryPath, content, source, description, scope = 'project', { supersedes = '' } = {}) {
  assertScope(scope)
  if (!source || !String(source).trim() || /[\r\n]/.test(String(source))) {
    throw new Error('A knowledge entry needs a single-line source (provenance is enforced, not suggested)')
  }
  if (!description || !String(description).trim() || /[\r\n]/.test(String(description))) {
    throw new Error('A knowledge entry needs a single-line description for the index row')
  }
  const root = knowledgeRoot(projectRoot, scope)
  // Every check below works on the canonical path, so `./a.md`, `a\b.md` and
  // `a/../a.md` cannot bypass the index, a rule or a sibling check.
  const path = normalizeEntryPath(root, entryPath)
  const replaced = supersedes ? normalizeEntryPath(root, supersedes) : ''
  if (replaced && replaced === path) throw new Error(`supersedes="${supersedes}" names the entry itself`)
  const full = join(root, path)
  if (exists(full)) {
    throw new Error(`Entry "${path}" already exists — use action=conflict for contradicting evidence, or pick a new path`)
  }
  let superseded = null
  if (replaced) {
    const rows = parseIndex(root)
    // The index lists bare paths; accept the row the name clearly means.
    const row = rows.find((candidate) => candidate.path === replaced) ?? uniqueByStem(rows, replaced)
    if (!row || row.status !== 'active') {
      throw new Error(`supersedes="${replaced}" must name an active row in scope ${scope} (${row ? `it is ${row.status}` : 'it is not in the index'})`)
    }
    superseded = row
  }
  // A "|" inside a description would shift the cells of a table-format index.
  if (/\|/.test(String(description)) && isTableIndex(root)) {
    throw new Error('A knowledge entry needs a single-line description for the index row, without "|" in a table-format index')
  }
  // Nothing touches the disk before every check has passed, and a path that
  // runs through a symbolic link is refused before its directory is created:
  // creating it would write outside the root.
  if (!safeScopePath(root, full)) throw new Error(`Knowledge path escapes the selected root: "${path}"`)
  ensureDir(dirname(full))
  if (!safeScopePath(root, full)) throw new Error(`Knowledge path escapes the selected root: "${path}"`)
  const body = `${String(content).trim()}\n\n---\n\n来源: ${String(source).trim()}\n`
  try {
    writeFileSync(full, body, { encoding: 'utf-8', flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`Entry "${path}" already exists — use action=conflict for contradicting evidence, or pick a new path`)
    throw error
  }
  // The new row and the retired row land in one atomic index write. If it
  // fails, only the new file is removed: the old row was never touched and
  // stays active.
  try {
    writeIndex(root, {
      append: [{ path, description: String(description).trim(), status: 'active' }],
      retire: superseded ? [{ path: superseded.path, status: 'superseded', expect: 'active' }] : [],
    })
  } catch (error) {
    try {
      unlinkSync(full)
    } catch {
      /* the index write failed; report that failure */
    }
    throw error
  }
  // The footnote follows the committed index; failing to write it never
  // unwinds the succession, and the receipt says so.
  const footnoted = superseded ? footnote(root, join(root, superseded.path), `Superseded by: ${path} (${new Date().toISOString()})`) : false
  recordKnowledgeEvent(projectRoot, {
    action: 'add_entry',
    path,
    source: String(source).trim(),
    scope,
    ...(superseded ? { supersedes: superseded.path } : {}),
  })
  return { path, superseded: superseded?.path ?? '', footnoted }
}

/**
 * Retire an index row as superseded, archived or deprecated. The row keeps its
 * description under the tag and leaves the automatic reference; the tools still
 * list and read it. Retiring twice is a no-op; a different tag is refused.
 */
export function retireEntry(projectRoot, entryPath, reason = 'archived', note = '', scope = 'project') {
  assertScope(scope)
  if (!RETIRED_STATUSES.includes(reason)) {
    throw new Error(`Unknown retirement reason "${reason}" (expected one of ${RETIRED_STATUSES.join(', ')})`)
  }
  if (/[\r\n]/.test(String(note ?? ''))) throw new Error('A retirement note must fit on one line')
  const root = knowledgeRoot(projectRoot, scope)
  const requested = normalizeEntryPath(root, entryPath)
  const rows = parseIndex(root)
  // The index lists bare paths; retire the row the name clearly means, under its own path.
  const row = rows.find((candidate) => candidate.path === requested) ?? uniqueByStem(rows, requested)
  if (!row) throw new Error(`Entry "${requested}" is not in the ${scope} index`)
  const path = row.path
  // The same tag twice is a no-op: no second footnote, no second event.
  if (row.status === reason) return { path, status: reason, already: true, footnoted: false }
  if (row.status !== 'active') {
    throw new Error(`Entry "${path}" is already retired as ${row.status}; leave it, or add a new entry that supersedes it`)
  }
  writeIndex(root, { retire: [{ path, status: reason, expect: 'active' }] })
  const footnoted = footnote(
    root,
    join(root, path),
    `[${TAG_BY_STATUS[reason]} ${new Date().toISOString()}]${String(note).trim() ? ` ${String(note).trim()}` : ''}`,
  )
  recordKnowledgeEvent(projectRoot, { action: 'retire_entry', path, reason, scope })
  return { path, status: reason, already: false, footnoted }
}

/** Append a CONFLICT block to an entry, in the same shape the Board writer uses. */
export function markConflict(projectRoot, entryPath, newSource, conflictDescription, scope = 'project') {
  assertScope(scope)
  const root = knowledgeRoot(projectRoot, scope)
  const requested = normalizeEntryPath(root, entryPath)
  // The index lists bare paths; accept the row the name clearly means.
  const path = readText(join(root, requested)) !== null ? requested : (uniqueByStem(parseIndex(root), requested)?.path ?? requested)
  const full = join(root, path)
  if (!safeScopePath(root, full)) throw new Error(`Knowledge path escapes the selected root: "${path}"`)
  const current = readText(full)
  if (current === null) throw new Error(`Knowledge entry not found: ${requested}`)
  if (!newSource || /[\r\n]/.test(String(newSource))) throw new Error('A conflict needs a single-line source')
  if (!conflictDescription?.trim()) throw new Error('A conflict needs a description of the contradicting evidence')
  const block =
    `\n\n## ⚠️ CONFLICT (${new Date().toISOString()})\n\n` +
    `**New evidence contradicts this entry.**\n\n${conflictDescription.trim()}\n\n来源: ${String(newSource).trim()}\n`
  atomicWrite(full, current + block)
  recordKnowledgeEvent(projectRoot, { action: 'mark_conflict', path, newSource: String(newSource).trim(), scope })
  return path
}

/** Text files under a knowledge root that no index row names (rules files excluded). */
export function unindexedFiles(root) {
  if (!exists(root)) return []
  const rows = parseIndex(root)
  // Without any index row there is nothing to be outside of: a free-form
  // index, or the file listing that replaces a missing one, names everything.
  if (!rows.length) return []
  const indexed = new Set(rows.map((row) => row.path))
  return listFilesRecursive(root)
    .map((file) => relative(root, file).split(sep).join('/'))
    .filter((path) => !/(^|\/)KNOWLEDGE\.md$/i.test(path) && !indexed.has(path))
    .sort()
}

export function search(root, query, { limit = 40, maxFileBytes = 1024 * 1024 } = {}) {
  const needle = String(query ?? '')
  if (!needle.trim()) throw new Error('A search needs a non-empty query')
  const normalized = needle.toLowerCase()
  const results = []
  const files = listFilesRecursive(root)
  // A hit must say what it is: retired rows and files outside the index are
  // labelled, so a superseded conclusion is never mistaken for a live one.
  // A free-form index names no file, so there nothing counts as unindexed.
  const rows = parseIndex(root)
  const statusByPath = new Map(rows.map((row) => [row.path, row.status]))
  const labelFor = (path) => {
    if (!rows.length) return ''
    const status = statusByPath.get(path)
    return status === undefined ? '[UNINDEXED] ' : status === 'active' ? '' : `[${TAG_BY_STATUS[status]}] `
  }
  for (const file of files) {
    if (results.length >= limit) break
    // Data dumps are not knowledge entries: skip the oversized and the binary.
    let info
    try {
      info = lstatSync(file)
    } catch {
      continue
    }
    if (!info.isFile() || info.size > maxFileBytes) continue
    const text = readText(file)
    if (text === null || text.includes('\0')) continue
    const path = relative(root, file).split(sep).join('/')
    const label = labelFor(path)
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].toLowerCase().includes(normalized)) continue
      results.push(`${label}${path}:${index + 1}: ${lines[index].trim().slice(0, 240)}`)
      if (results.length >= limit) break
    }
  }
  return results
}

const NOT_AN_ENTRY = /(?:^index\.md$|\.lock$|\.lock\.candidate\.|\.tmp$)/i

/**
 * Regular files under a knowledge root, found with `lstat` and never read:
 * no symbolic links, no index.md, no lock or temp file, no directory.
 */
function listFilesRecursive(root, { maxDepth = 6, limit = 800 } = {}) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= limit) return
    for (const file of listFiles(dir).sort()) {
      if (out.length >= limit) return
      const name = file.split(/[\\/]/).pop()
      if (NOT_AN_ENTRY.test(name)) continue
      let info
      try {
        info = lstatSync(file)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) walk(file, depth + 1)
      else if (info.isFile()) out.push(file)
    }
  }
  walk(root, 0)
  return out
}

export function knowledgeSummary(projectRoot) {
  const rows = []
  for (const { root, scopes } of scopeRoots(projectRoot)) {
    if (!exists(root)) continue
    const entries = parseIndex(root).filter((entry) => entry.status === 'active').length
    rows.push({ scopes, root, entries, files: listFilesRecursive(root).length, mtime: mtimeOf(join(root, 'index.md')) })
  }
  return rows
}
