import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  GLOBAL_DENY_PREFIXES,
  admissionIssue,
  addEntry,
  auditIndex,
  knowledgeRoot,
  retireEntry,
  search,
  sequenceStem,
  unindexedFiles,
} from '../lib/knowledge.js'
import { buildDelta, buildReference } from '../lib/reference.js'
import { knowledgeTool } from '../lib/tools.js'
import { apply } from '../index.js'
import { fixture, host } from './fixtures.js'

// The knowledge layer owns its writes: admission, add, supersede, retire.

const toolFor = (root, extra = {}) => knowledgeTool({ getProjectRoot: () => root, ...extra })
const add = (tool, args, content = 'BODY') =>
  tool.execute({ action: 'add', content, source: 'board:t#1', description: 'one line', ...args }, { agent: { id: 'audit', session: {} } })
const indexPath = (f) => join(f.root, 'knowledge', 'index.md')
const entryPath = (f, path) => join(f.root, 'knowledge', ...path.split('/'))

test('sequenceStem strips checkpoint suffixes but keeps topic words and identifiers', () => {
  assert.equal(sequenceStem('engagements/gambling-sites-2026q4-cycle3-deep12.md'), 'engagements/gambling-sites-2026q4')
  assert.equal(sequenceStem('cluster-v4.md'), 'cluster')
  assert.equal(sequenceStem('scl168-recheck-20261204.md'), 'scl168-recheck')
  assert.equal(sequenceStem('dsh/installed-desktop-2026-12-14.md'), 'dsh/installed-desktop')
  // Checkpoint states without digits and long numeric ids are sequences too.
  assert.equal(sequenceStem('t-cycle3-deep.md'), 't')
  assert.equal(sequenceStem('t-cycle4-verified.md'), 't')
  assert.equal(sequenceStem('t-cycle3-converged.md'), 't')
  // A long bare numeric id is left alone: stripping it gained nothing on real
  // data and would collide distinct ids.
  assert.equal(sequenceStem('t-cluster-1281450273.md'), 't-cluster-1281450273')
  assert.equal(sequenceStem('t-round-1.md'), 't')
  // Topic words, semantic names and CVE numbers are not sequences.
  assert.equal(sequenceStem('gambling-sites-2026q4.md'), 'gambling-sites-2026q4')
  assert.equal(sequenceStem('t-deepdive.md'), 't-deepdive')
  assert.equal(sequenceStem('t-usdt-final-conclusion.md'), 't-usdt-final-conclusion')
  assert.equal(sequenceStem('php2shell-cve-2026-109618-109619.md'), 'php2shell-cve-2026-109618-109619')
})

test('add refuses a checkpoint-style name once the topic has an active row, and names both exits', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 't-2026q4.md' })
  await assert.rejects(
    add(tool, { path: 't-2026q4-cycle3-deep12.md' }),
    (error) => {
      assert.match(error.message, /Knowledge add refused \(sequential-revision\)/)
      assert.ok(error.message.includes('supersedes="t-2026q4.md"'), 'the refusal names the sibling to supersede')
      return true
    },
  )
  assert.ok(!readFileSync(indexPath(f), 'utf-8').includes('deep12'), 'a refused add writes no index row')
  assert.ok(!existsSync(entryPath(f, 't-2026q4-cycle3-deep12.md')), 'and no file')
  // A name that states its subject passes, and so does the first sequenced name of a new topic.
  await add(tool, { path: 't-2026q4-deepdive.md' })
  await add(tool, { path: 'other-2026q4-round-1.md' })
  assert.deepEqual(
    (await tool.execute({ action: 'list' })).text.split('\n').filter((line) => line.startsWith('- ')).length,
    3,
  )
})

test('supersedes writes the new row, retires the old one in the same index write and leaves a trail', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'cve/x.md', description: 'OLD DESCRIPTION' })
  const before = buildReference(f.root)
  assert.match(before.text, /cve\/x\.md: OLD DESCRIPTION/)

  const receipt = await add(tool, { path: 'cve/x-v2.md', supersedes: 'cve/x.md' })
  assert.match(receipt.text, /Retired "cve\/x\.md" as \[SUPERSEDED\]/)
  const index = readFileSync(indexPath(f), 'utf-8')
  assert.match(index, /\[SUPERSEDED\] cve\/x\.md \| OLD DESCRIPTION/)
  assert.match(index, /cve\/x-v2\.md \| one line/)
  assert.match(readFileSync(entryPath(f, 'cve/x.md'), 'utf-8'), /Superseded by: cve\/x-v2\.md \(\d{4}-\d{2}-\d{2}T/)

  const after = buildReference(f.root)
  assert.ok(!after.text.includes('cve/x.md:'), 'the retired row leaves the automatic index')
  assert.match(after.text, /cve\/x-v2\.md: one line/)
  assert.match(after.text, /Project knowledge index — 1 row \(1 retired row not listed; knowledge list scope=project status=retired\)/, 'but stays disclosed')
  assert.match(buildDelta(f.root, before).text, /removed: cve\/x\.md — was "OLD DESCRIPTION"/)

  const events = readFileSync(join(f.root, '.pi-board', 'events.jsonl'), 'utf-8')
  assert.match(events, /"action":"add_entry"[^}]*"supersedes":"cve\/x\.md"/)
  assert.match((await tool.execute({ action: 'read', path: 'cve/x.md' })).text, /BODY/, 'the old file stays readable')
  assert.match((await tool.execute({ action: 'catalog' })).text, /\[superseded\] project\+workspace\/cve\/x\.md — OLD DESCRIPTION/)
})

test('supersedes must name an active row of the same scope, and a failed add writes nothing', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'a.md' })
  await assert.rejects(add(tool, { path: 'b.md', supersedes: 'missing.md' }), /supersedes="missing\.md" must name an active row in scope project/)
  await tool.execute({ action: 'retire', path: 'a.md' })
  await assert.rejects(add(tool, { path: 'b.md', supersedes: 'a.md' }), /must name an active row/)
  await add(tool, { path: 'g.md', scope: 'global' })
  await assert.rejects(add(tool, { path: 'b.md', supersedes: 'g.md' }), /must name an active row/, 'a global row is not a project row')
  assert.ok(!existsSync(entryPath(f, 'b.md')))
  assert.ok(!readFileSync(indexPath(f), 'utf-8').includes('b.md'))
})

test('retire tags the row, footnotes the file, drops it from the reference and is idempotent', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'notes/a.md', description: 'STALE FACT' })
  const before = buildReference(f.root)
  const receipt = await tool.execute({ action: 'retire', path: 'notes/a.md', reason: 'archived', note: 'later audit replaced it' })
  assert.match(receipt.text, /Retired "notes\/a\.md" as \[ARCHIVED\]/)
  assert.match(readFileSync(indexPath(f), 'utf-8'), /\[ARCHIVED\] notes\/a\.md \| STALE FACT/)
  assert.match(readFileSync(entryPath(f, 'notes/a.md'), 'utf-8'), /\[ARCHIVED \d{4}-\d{2}-\d{2}T[^\]]+\] later audit replaced it/)
  assert.ok(!buildReference(f.root).text.includes('notes/a.md:'))
  assert.match(buildDelta(f.root, before).text, /removed: notes\/a\.md/)
  assert.match((await tool.execute({ action: 'retire', path: 'notes/a.md' })).text, /already retired as \[ARCHIVED\]/)
  await assert.rejects(tool.execute({ action: 'retire', path: 'notes/a.md', reason: 'deprecated' }), /already retired as archived/)
  await assert.rejects(tool.execute({ action: 'retire', path: 'nope.md' }), /not in the project index/)
  assert.match((await tool.execute({ action: 'catalog' })).text, /\[archived\] project\+workspace\/notes\/a\.md — STALE FACT/)
  assert.match((await tool.execute({ action: 'list', scope: 'project' })).text, /\[archived\] notes\/a\.md — STALE FACT/, 'list still shows the retired row')
  // A retired path can be superseded by a new entry again: the row keeps its tag.
  await add(tool, { path: 'notes/a-v2.md' })
  assert.match(readFileSync(indexPath(f), 'utf-8'), /\[ARCHIVED\] notes\/a\.md \| STALE FACT/)
})

test('global adds refuse engagement namespaces; machine-level paths pass; the list is configurable', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await assert.rejects(
    add(tool, { path: 'engagements/x.md', scope: 'global' }),
    (error) => /Knowledge add refused \(global-denied-prefix\)/.test(error.message) && error.message.includes('scope=project'),
  )
  await add(tool, { path: 'dsh/provider.md', scope: 'global' })
  await add(tool, { path: 'engagements/x.md' }, 'project is where an engagement belongs')
  assert.deepEqual(GLOBAL_DENY_PREFIXES.includes('dsh'), false)
  const custom = toolFor(f.root, { globalDenyPrefixes: ['dsh'] })
  await assert.rejects(add(custom, { path: 'dsh/other.md', scope: 'global' }), /global-denied-prefix/)
})

test('an existing file is never overwritten and an invalid path is refused before anything is written', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge', 'cve'), { recursive: true })
  writeFileSync(join(f.root, 'knowledge', 'cve', 'x.md'), 'PRECIOUS')
  const tool = toolFor(f.root)
  await assert.rejects(add(tool, { path: 'cve/x.md' }), /already exists/)
  assert.equal(readFileSync(join(f.root, 'knowledge', 'cve', 'x.md'), 'utf-8'), 'PRECIOUS')
  await assert.rejects(add(tool, { path: '../escape.md' }), /Invalid knowledge path|escapes the selected root/)
  assert.equal(admissionIssue(f.root, '../escape.md', 'project'), null, 'admission only judges names; path safety is the writer\'s job')
})

test('a table-format index is rewritten in place, not mixed with pipe-less rows', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), '# Index\n\n| Path | Description |\n|---|---|\n| cve/x.md | OLD |\n| cve/y.md | KEEP |\n')
  const tool = toolFor(f.root)
  await add(tool, { path: 'cve/x-v2.md', supersedes: 'cve/x.md' })
  const index = readFileSync(indexPath(f), 'utf-8')
  assert.match(index, /\| \[SUPERSEDED\] cve\/x\.md \| OLD \|/)
  assert.match(index, /\| cve\/y\.md \| KEEP \|/)
  assert.match(index, /\| cve\/x-v2\.md \| one line \|/)
  assert.ok(!/^cve\/x-v2\.md \| one line$/m.test(index), 'the new row keeps the table shape')
  await tool.execute({ action: 'retire', path: 'cve/y.md' })
  assert.match(readFileSync(indexPath(f), 'utf-8'), /\| \[ARCHIVED\] cve\/y\.md \| KEEP \|/)
})

test('search labels retired and unindexed rows; audit reports unindexed files', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'a.md', content: 'NEEDLE active' })
  await add(tool, { path: 'b.md', content: 'NEEDLE old' })
  await tool.execute({ action: 'retire', path: 'b.md' })
  writeFileSync(join(f.root, 'knowledge', 'orphan.md'), 'NEEDLE orphan\n')
  const found = (await tool.execute({ action: 'search', query: 'NEEDLE' })).text
  assert.match(found, /^a\.md:\d+: NEEDLE active$/m, 'an active row carries no label')
  assert.match(found, /\[ARCHIVED\] b\.md:\d+: NEEDLE old/)
  assert.match(found, /\[UNINDEXED\] orphan\.md:\d+: NEEDLE orphan/)
  const audit = (await tool.execute({ action: 'audit' })).text
  assert.match(audit, /Unindexed files \(on disk, no index row\):\n- orphan\.md/)
  assert.deepEqual(unindexedFiles(join(f.root, 'knowledge')), ['orphan.md'])
  // A clean scope says so in both sections.
  mkdirSync(join(f.root, 'fresh', 'knowledge'), { recursive: true })
  writeFileSync(join(f.root, 'fresh', 'knowledge', 'index.md'), 'a.md | one\n')
  writeFileSync(join(f.root, 'fresh', 'knowledge', 'a.md'), 'x\n')
  const fresh = (await toolFor(join(f.root, 'fresh')).execute({ action: 'audit' })).text
  assert.match(fresh, /no dead rows/)
  assert.match(fresh, /no unindexed files/)
})

test('a failed index update leaves no new file behind', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  // index.md as a directory makes the index rewrite fail after the entry file was written.
  mkdirSync(indexPath(f))
  assert.throws(() => addEntry(f.root, 'cve/x.md', 'BODY', 'board:t#1', 'one line'), /index|EEXIST|ENOTDIR|EISDIR/)
  assert.ok(!existsSync(entryPath(f, 'cve/x.md')), 'the entry file is rolled back')
  assert.deepEqual(auditIndex(join(f.root, 'knowledge')), [])
})

// --- the gate review's red tests: table columns, line endings, paths, footnotes, injection --

test('a table whose path is not the first column and that carries a status column is rewritten cell by cell', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), '| Status | Description | Path |\n|---|---|---|---|\n| active | OLD | cve/x.md |\n| active | KEEP | cve/y.md |\n')
  const tool = toolFor(f.root)
  await add(tool, { path: 'cve/x-v2.md', supersedes: 'cve/x.md' })
  await tool.execute({ action: 'retire', path: 'cve/y.md', reason: 'deprecated' })
  const index = readFileSync(indexPath(f), 'utf-8')
  assert.match(index, /\| superseded \| OLD \| \[SUPERSEDED\] cve\/x\.md \|/)
  assert.match(index, /\| deprecated \| KEEP \| \[DEPRECATED\] cve\/y\.md \|/)
  assert.match(index, /\| active \| one line \| cve\/x-v2\.md \|/, 'a new row takes the header order')
  assert.equal((await tool.execute({ action: 'list', status: 'retired' })).text.split('\n').filter((line) => line.startsWith('- ')).length, 2)
})

test('a CRLF index keeps its line endings through add and retire', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), 'a.md | one\r\nb.md | two\r\n')
  const tool = toolFor(f.root)
  await add(tool, { path: 'c.md' })
  await tool.execute({ action: 'retire', path: 'a.md' })
  const index = readFileSync(indexPath(f), 'utf-8')
  assert.ok(!/[^\r]\n/.test(index), 'every line ends CRLF')
  assert.equal(index, '[ARCHIVED] a.md | one\r\nb.md | two\r\nc.md | one line\r\n')
})

test('path spellings cannot bypass the index, a rule or the walker', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), 'a.md | one\n')
  // The index itself, in any casing and at any depth, is never an entry.
  for (const path of ['INDEX.MD', 'index.md', 'sub/index.md', '.', './']) {
    await assert.rejects(add(tool, { path }), /Invalid knowledge path/, `add ${path}`)
    await assert.rejects(tool.execute({ action: 'conflict', path, source: 's#1', content: 'c' }), /Invalid knowledge path/, `conflict ${path}`)
    await assert.rejects(tool.execute({ action: 'retire', path }), /Invalid knowledge path|not in the project index/, `retire ${path}`)
  }
  assert.equal(readFileSync(indexPath(f), 'utf-8'), 'a.md | one\n', 'the index is untouched')
  // The admission gate judges the canonical path.
  await assert.rejects(add(tool, { path: './engagements/x.md', scope: 'global' }), /global-denied-prefix/)
  await assert.rejects(add(tool, { path: 'dsh/../engagements/x.md', scope: 'global' }), /global-denied-prefix/)
  // A backslash becomes the separator the index and pi-harness expect.
  await add(tool, { path: 'engagements\\x.md' })
  assert.match(readFileSync(indexPath(f), 'utf-8'), /^engagements\/x\.md \| one line$/m)
  assert.ok(existsSync(entryPath(f, 'engagements/x.md')))
  // Lock and temp files are not entries and never count as unindexed.
  writeFileSync(join(f.root, 'knowledge', 'index.md.lock'), '{}')
  writeFileSync(join(f.root, 'knowledge', 'index.md.1234.abcd.tmp'), 'x')
  assert.deepEqual(unindexedFiles(join(f.root, 'knowledge')), [])
})

test('a symlinked entry or folder is never written through', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  mkdirSync(join(f.root, 'knowledge', 'realdir'))
  writeFileSync(join(f.root, 'knowledge', 'realdir', 'real.md'), 'REAL\n')
  // A directory link needs no privilege on Windows (junction); elsewhere a symlink does.
  try {
    symlinkSync(join(f.root, 'knowledge', 'realdir'), join(f.root, 'knowledge', 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return t.skip(`symlinks need privilege here: ${error.code}`)
    throw error
  }
  writeFileSync(indexPath(f), 'linkdir/real.md | via link\n')
  const tool = toolFor(f.root)
  await assert.rejects(tool.execute({ action: 'conflict', path: 'linkdir/real.md', source: 's#1', content: 'c' }), /symbolic link|escapes/)
  await assert.rejects(add(tool, { path: 'linkdir/new.md' }), /symbolic link|escapes/)
  const retired = await tool.execute({ action: 'retire', path: 'linkdir/real.md' })
  assert.match(retired.text, /Retired "linkdir\/real\.md".*not footnoted/)
  assert.equal(readFileSync(join(f.root, 'knowledge', 'realdir', 'real.md'), 'utf-8'), 'REAL\n', 'the target is untouched')
  assert.deepEqual(unindexedFiles(join(f.root, 'knowledge')), ['realdir/real.md'], 'the link is not walked; the target file is an orphan')
})

test('supersedes cannot name the entry itself, and an old file without a final newline keeps its 来源 line', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await assert.rejects(add(tool, { path: 'a.md', supersedes: './a.md' }), /names the entry itself/)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(join(f.root, 'knowledge', 'old.md'), 'BODY\n\n---\n\n来源: board:old#1')
  writeFileSync(indexPath(f), 'old.md | OLD\n')
  const receipt = await add(tool, { path: 'new.md', supersedes: 'old.md' })
  assert.doesNotMatch(receipt.text, /not footnoted/)
  assert.match(readFileSync(join(f.root, 'knowledge', 'old.md'), 'utf-8'), /来源: board:old#1\n\nSuperseded by: new\.md \(\d{4}-\d{2}-\d{2}T/, 'the footnote starts on its own line')
})

test('a retirement footnote carries its own tag and is written once', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'a.md' })
  await tool.execute({ action: 'retire', path: 'a.md', reason: 'deprecated', note: 'wrong after v2' })
  await tool.execute({ action: 'retire', path: 'a.md', reason: 'deprecated', note: 'wrong after v2' })
  const file = readFileSync(entryPath(f, 'a.md'), 'utf-8')
  assert.match(file, /\[DEPRECATED \d{4}-[^\]]+\] wrong after v2/)
  assert.equal(file.split('[DEPRECATED').length - 1, 1)
  assert.match(readFileSync(indexPath(f), 'utf-8'), /\[DEPRECATED\] a\.md \| one line/)
})

test('a scope with only retired rows still discloses them, and a retired-only change makes one delta', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'only.md' })
  const before = buildReference(f.root)
  await tool.execute({ action: 'retire', path: 'only.md' })
  assert.match(buildReference(f.root).text, /Project knowledge index — 0 rows \(1 retired row not listed; knowledge list scope=project status=retired\)/)
  const delta = buildDelta(f.root, before)
  assert.match(delta.text, /removed: only\.md/)
  assert.equal(buildDelta(f.root, delta), null)
  // Tagging a row by hand, with no active row involved, is still a change.
  const second = buildReference(f.root)
  await add(tool, { path: 'later.md' })
  const withLater = buildReference(f.root)
  writeFileSync(indexPath(f), readFileSync(indexPath(f), 'utf-8').replace('later.md | one line', '[ARCHIVED] later.md | one line'))
  const handMade = buildDelta(f.root, withLater)
  assert.match(handMade.text, /removed: later\.md/)
  assert.match(handMade.text, /2 retired rows not listed/)
  assert.equal(buildDelta(f.root, handMade), null)
  assert.equal(buildReference(f.root).text.includes('later.md:'), false)
  // A periodic re-anchor whose index changed delivers the complete index again with the new count.
  assert.match(buildReference(f.root, { previous: second, reanchorOnly: true }).text, /Project knowledge index — 0 rows \(2 retired rows not listed/)
})

test('knowledge list pages active and retired rows apart, matching the reference marker', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  for (const path of ['a.md', 'b.md', 'c.md']) await add(tool, { path })
  await tool.execute({ action: 'retire', path: 'b.md' })
  const active = (await tool.execute({ action: 'list', scope: 'project', status: 'active' })).text
  assert.match(active, /showing 1-2 of 2/)
  assert.ok(!active.includes('b.md'))
  const retired = (await tool.execute({ action: 'list', scope: 'project', status: 'retired' })).text
  assert.match(retired, /showing 1-1 of 1/)
  assert.match(retired, /\[archived\] b\.md/)
  assert.match((await tool.execute({ action: 'list', scope: 'project' })).text, /showing 1-3 of 3/)
})

test('audit in the global scope sees its own dead rows and orphans; a free-form index makes nothing unindexed', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  const global = knowledgeRoot(f.root, 'global')
  mkdirSync(global, { recursive: true })
  writeFileSync(join(global, 'index.md'), 'dsh/gone.md | dead row\n')
  writeFileSync(join(global, 'loose.md'), 'x\n')
  const audit = (await tool.execute({ action: 'audit', scope: 'global' })).text
  assert.match(audit, /Dead index rows:\ndsh\/gone\.md: missing/)
  assert.match(audit, /Unindexed files \(on disk, no index row\):\n(?:- .*\n)*- loose\.md/, 'the orphan is reported (other tests share this global home)')
  assert.match((await tool.execute({ action: 'audit' })).text, /no dead rows and no unindexed files/, 'the project scope is clean')
  // A free-form index names no path: nothing is unindexed and search adds no label.
  mkdirSync(join(f.root, 'free', 'knowledge'), { recursive: true })
  writeFileSync(join(f.root, 'free', 'knowledge', 'index.md'), '# notes\nfree-form line\n')
  writeFileSync(join(f.root, 'free', 'knowledge', 'entry.md'), 'NEEDLE here\n')
  assert.deepEqual(unindexedFiles(join(f.root, 'free', 'knowledge')), [])
  assert.match((await toolFor(join(f.root, 'free')).execute({ action: 'search', query: 'NEEDLE' })).text, /^entry\.md:1: NEEDLE here$/m)
})

// --- the second gate review: wide tables, junction escapes, failed writes, wiring --

test('a wide table keeps every column, a header-less table gets table rows, and a deleted file un-retires its row', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), '| Path | Description | Status | Source |\n|---|---|---|---|\n| a.md | desc a | active | board:t#1 |\n| old.md | OLD | active | board:t#2 |\n')
  const tool = toolFor(f.root)
  await tool.execute({ action: 'retire', path: 'a.md' })
  await add(tool, { path: 'b.md' })
  await add(tool, { path: 'new.md', supersedes: 'old.md' })
  for (const name of ['a.md', 'old.md']) writeFileSync(join(f.root, 'knowledge', name), 'BODY\n')
  let index = readFileSync(indexPath(f), 'utf-8')
  assert.match(index, /\| \[ARCHIVED\] a\.md \| desc a \| archived \| board:t#1 \|/, 'the extra column survives')
  assert.match(index, /\| b\.md \| one line \| active \|  \|/, 'a new row takes the table width')
  assert.match(index, /\| \[SUPERSEDED\] old\.md \| OLD \| superseded \| board:t#2 \|/)
  // Delete the file and add the path again: the row loses its tag and its status cell.
  rmSync(entryPath(f, 'a.md'))
  await add(tool, { path: 'a.md', description: 'BACK' })
  index = readFileSync(indexPath(f), 'utf-8')
  assert.match(index, /\| a\.md \| BACK \| active \| board:t#1 \|/)
  assert.ok(!index.includes('[ARCHIVED]'))
  // A pipe table without a header row is still a table.
  mkdirSync(join(f.root, 'bare', 'knowledge'), { recursive: true })
  writeFileSync(join(f.root, 'bare', 'knowledge', 'index.md'), '| c.md | desc c |\n| d.md | desc d |\n')
  await toolFor(join(f.root, 'bare')).execute({ action: 'retire', path: 'd.md' })
  await add(toolFor(join(f.root, 'bare')), { path: 'e.md' })
  assert.equal(readFileSync(join(f.root, 'bare', 'knowledge', 'index.md'), 'utf-8'), '| c.md | desc c |\n| [ARCHIVED] d.md | desc d |\n| e.md | one line |\n')
})

test('a nested path through a junction is refused before any directory is created', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  mkdirSync(join(f.root, 'outside'))
  symlinkSync(join(f.root, 'outside'), join(f.root, 'knowledge', 'junc'), process.platform === 'win32' ? 'junction' : 'dir')
  const tool = toolFor(f.root)
  await assert.rejects(add(tool, { path: 'junc/newsub/evil.md' }), /escapes the selected root/)
  assert.ok(!existsSync(join(f.root, 'outside', 'newsub')), 'nothing was created outside the root')
  // A bad supersedes target leaves no empty directory behind either.
  await assert.rejects(add(tool, { path: 'ghostdir/sub/new.md', supersedes: 'missing.md' }), /must name an active row/)
  assert.ok(!existsSync(join(f.root, 'knowledge', 'ghostdir')), 'no directory is created before every check passes')
  // A name with a colon is refused: on Windows it would write an alternate data stream.
  await assert.rejects(add(tool, { path: 'index.md:ads' }), /Invalid knowledge path/)
  // search does not walk into the junction.
  writeFileSync(join(f.root, 'outside', 'hidden.md'), 'NEEDLE outside\n')
  writeFileSync(indexPath(f), 'a.md | one\n')
  writeFileSync(entryPath(f, 'a.md'), 'NEEDLE inside\n')
  assert.deepEqual(search(join(f.root, 'knowledge'), 'NEEDLE').map((line) => line.replace(/:\d+: .*$/, '')), ['a.md'])
})

test('a failed index write under supersedes leaves the old row active, and a read-only old file only loses its footnote', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'old.md', description: 'OLD' })
  const index = indexPath(f)
  chmodSync(index, 0o444)
  t.after(() => { try { chmodSync(index, 0o644) } catch { /* already gone */ } })
  await assert.rejects(add(tool, { path: 'new.md', supersedes: 'old.md' }))
  assert.ok(!existsSync(entryPath(f, 'new.md')), 'the new file is rolled back')
  assert.match(readFileSync(index, 'utf-8'), /^old\.md \| OLD$/m, 'the old row is untouched')
  assert.ok(!readFileSync(entryPath(f, 'old.md'), 'utf-8').includes('Superseded by'))
  chmodSync(index, 0o644)
  // Now the index commits but the old file cannot be written: no throw, the receipt says so, the event is recorded.
  chmodSync(entryPath(f, 'old.md'), 0o444)
  t.after(() => { try { chmodSync(entryPath(f, 'old.md'), 0o644) } catch { /* already gone */ } })
  const receipt = await add(tool, { path: 'new.md', supersedes: 'old.md' })
  assert.match(receipt.text, /Retired "old\.md" as \[SUPERSEDED\]\. The old file was not footnoted/)
  assert.match(readFileSync(index, 'utf-8'), /\[SUPERSEDED\] old\.md \| OLD/)
  assert.match(readFileSync(join(f.root, '.pi-board', 'events.jsonl'), 'utf-8'), /"action":"add_entry"[^}]*"supersedes":"old\.md"/)
})

test('the plugin forwards knowledgeGlobalDenyPrefixes and knowledgeIndexMaxBytes from its config', async (t) => {
  const f = fixture(t)
  const h = host(f.root)
  const registered = new Map()
  h.ctx.tools = { register: (definition) => { registered.set(definition.name, definition); return () => registered.delete(definition.name) } }
  apply(h.ctx, { doctrine: false, injectReference: false, liveField: false, knowledgeGlobalDenyPrefixes: [] })
  const open = registered.get('knowledge')
  await add(open, { path: 'engagements/free.md', scope: 'global' }, 'default [] turns the gate off')
  apply(h.ctx, { doctrine: false, injectReference: false, liveField: false, knowledgeGlobalDenyPrefixes: ['custom'] })
  const custom = registered.get('knowledge')
  await assert.rejects(add(custom, { path: 'custom/x.md', scope: 'global' }), /global-denied-prefix/)
  await add(custom, { path: 'engagements/allowed.md', scope: 'global' }, 'engagements is no longer denied')
  // The index ceiling reaches the reference: one row past a 2 KiB ceiling is marked, not silently cut.
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), Array.from({ length: 40 }, (_, i) => `wide-${i}.md | ${'d'.repeat(120)}`).join('\n') + '\n')
  const h2 = host(f.root)
  apply(h2.ctx, { doctrine: false, knowledgeIndexMaxBytes: 2048 })
  await h2.step()
  const injected = h2.session.messages.filter((entry) => entry.source?.kind === 'pi-harness').map((entry) => entry.content[0].text).join('\n')
  assert.match(injected, /more rows not inlined: this index exceeds the 2 KiB ceiling/, 'the configured ceiling reaches the injected reference')
})

test('a paged status listing keeps status in its next-page command', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), Array.from({ length: 45 }, (_, i) => `[ARCHIVED] r-${i}.md | row ${i}`).join('\n') + '\n')
  const page = (await tool.execute({ action: 'list', scope: 'project', status: 'retired' })).text
  assert.match(page, /showing 1-40 of 45/)
  assert.match(page, /Next page: knowledge list scope=project offset=40 limit=40 status=retired\./)
  const next = (await tool.execute({ action: 'list', scope: 'project', status: 'retired', offset: 40 })).text
  assert.match(next, /showing 41-45 of 45/)
  const catalog = (await tool.execute({ action: 'catalog', status: 'retired' })).text
  assert.match(catalog, /Next page: knowledge catalog offset=\d+ limit=\d+ status=retired\./)
})

// --- the third review's leftovers ---

test('a description with a pipe is refused, the orphan anchor holds, and an unchanged scope stays out of a delta', async (t) => {
  const f = fixture(t)
  const tool = toolFor(f.root)
  await add(tool, { path: 'a.md', description: 'left | right' }, 'a pipe is fine in a plain list')
  assert.match(readFileSync(indexPath(f), 'utf-8'), /^a\.md \| left \| right$/m)
  await tool.execute({ action: 'retire', path: 'a.md' })
  await add(tool, { path: 'a2.md', description: 'newer answer' })
  await tool.execute({ action: 'retire', path: 'a.md' })
  // Only the knowledge layer of another scope changes: the project scope, retired row and all, stays silent.
  const before = buildReference(f.root)
  await add(tool, { path: 'dsh/other.md', scope: 'global' })
  const delta = buildDelta(f.root, before)
  assert.match(delta.text, /Global knowledge index — 1 update row of \d+ active/)
  assert.ok(!delta.text.includes('Project knowledge index'), 'an unchanged scope is not repeated, retired rows or not')
  // The orphan anchor: a file merely named like a rules file is still an orphan.
  mkdirSync(join(f.root, 'knowledge', 'dsh'), { recursive: true })
  writeFileSync(join(f.root, 'knowledge', 'dsh', 'my-knowledge.md'), 'x\n')
  writeFileSync(join(f.root, 'knowledge', 'dsh', 'KNOWLEDGE.md'), 'rules\n')
  writeFileSync(join(f.root, 'knowledge', 'KNOWLEDGE.md'), 'rules\n')
  assert.deepEqual(unindexedFiles(join(f.root, 'knowledge')), ['dsh/my-knowledge.md'])
})

// --- the overnight regression: readers retype bare index paths with ".md", a "knowledge/" prefix or no folder ---

test('reads resolve the paths models retype from the compact index; writers accept only the safe normalisations', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge', 'recon'), { recursive: true })
  // LineageM-style index: bare paths without extension, one under a folder.
  writeFileSync(indexPath(f), 'host-inventory-126 | hosts\nrecon/registry-creds | creds\nloki-leaks | loki\n')
  writeFileSync(join(f.root, 'knowledge', 'host-inventory-126'), 'HOSTS\n')
  writeFileSync(join(f.root, 'knowledge', 'recon', 'registry-creds'), 'CREDS\n')
  writeFileSync(join(f.root, 'knowledge', 'loki-leaks'), 'LOKI\n')
  const tool = toolFor(f.root)
  const read = async (path, scope = 'project') => (await tool.execute({ action: 'read', path, scope })).text
  assert.equal(await read('host-inventory-126'), 'HOSTS\n', 'the exact row path reads as before')
  assert.match(await read('host-inventory-126.md'), /^knowledge read: "host-inventory-126\.md" resolved to index row "host-inventory-126"\.\n\nHOSTS\n$/, 'a guessed extension')
  assert.match(await read('knowledge/loki-leaks.md'), /resolved to index row "loki-leaks"\.\n\nLOKI\n$/, 'a guessed knowledge/ prefix')
  assert.match(await read('registry-creds'), /resolved to index row "recon\/registry-creds"\.\n\nCREDS\n$/, 'a dropped folder, when the bare name is unique')
  // Nothing matches: the error names the closest rows instead of a bare "not found".
  await assert.rejects(read('host-inventory-999'), /Knowledge entry not found: host-inventory-999 \(closest index rows: host-inventory-126\)/)
  // A folder-less name that two rows share is refused rather than guessed.
  writeFileSync(indexPath(f), readFileSync(indexPath(f), 'utf-8') + 'other/registry-creds | twin\n')
  mkdirSync(join(f.root, 'knowledge', 'other'))
  writeFileSync(join(f.root, 'knowledge', 'other', 'registry-creds'), 'TWIN\n')
  await assert.rejects(read('registry-creds.md'), /Knowledge entry not found: registry-creds\.md \(several index rows share that name: recon\/registry-creds, other\/registry-creds\)/)
  assert.equal(await read('other/registry-creds'), 'TWIN\n')
  // A twin in another folder does not block the row the full name means.
  assert.match(await read('knowledge/recon/registry-creds.md'), /resolved to index row "recon\/registry-creds"\.\n\nCREDS\n$/)
  // Writers take the same two safe normalisations, never a dropped folder.
  const conflict = await tool.execute({ action: 'conflict', path: 'knowledge/loki-leaks.md', source: 's#1', content: 'twin' })
  assert.match(conflict.text, /Appended a CONFLICT block to loki-leaks;/)
  assert.match(readFileSync(join(f.root, 'knowledge', 'loki-leaks'), 'utf-8'), /## ⚠️ CONFLICT/)
  const retired = await tool.execute({ action: 'retire', path: 'recon/registry-creds.md' })
  assert.match(retired.text, /Retired "recon\/registry-creds" as \[ARCHIVED\]/)
  await assert.rejects(tool.execute({ action: 'conflict', path: 'registry-creds', source: 's#1', content: 'x' }), /Knowledge entry not found: registry-creds/)
  // Two rows that differ only by their extension are named, not guessed; the
  // exact file still wins when it is on disk.
  writeFileSync(indexPath(f), readFileSync(indexPath(f), 'utf-8') + 'loki-leaks.md | twin\n')
  writeFileSync(join(f.root, 'knowledge', 'loki-leaks.md'), 'TWIN2\n')
  assert.equal(await read('loki-leaks.md'), 'TWIN2\n')
  await assert.rejects(read('loki-leaks.markdown'), /several index rows share that name: loki-leaks, loki-leaks\.md/)
})

test('a description with a pipe is refused only for a table-format index', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'knowledge'), { recursive: true })
  writeFileSync(indexPath(f), '| Path | Description |\n|---|---|\n| a.md | one |\n')
  writeFileSync(join(f.root, 'knowledge', 'a.md'), 'A\n')
  await assert.rejects(add(toolFor(f.root), { path: 'b.md', description: 'left | right' }), /without "\|" in a table-format index/)
})
