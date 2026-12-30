# dsh-pi-harness

A **DeepSeek Harness plugin** that brings [pi-harness](https://github.com/kings0527/pi-harness)'s
working memory into DSH: a shared append-only **Board**, a tiered **knowledge base**,
**session handoffs**, and the always-on judgment prompts — all stored in files that
pi-harness itself reads and writes.

> One project directory, two harnesses. Open it with `pi` in WSL or with DSH on
> Windows; both see the same board, the same knowledge, the same handoff.

```
pi  (WSL)  ─┐
            ├── .pi-board/   knowledge/   handoff/     ← same bytes
DSH (Win)  ─┘
```

## 快速开始（中文）

```text
1. 安装 DSH 插件：clone 本仓库，让 DSH 用 plugin_manager 安装这个目录
2. 打开任意一个已有 .pi-board/ 或 knowledge/ 的项目目录，新开一个会话
3. 第一轮会自动注入：Board 和知识库的一句话索引 + 最新 handoff 指针
4. 用 board / knowledge / handoff 三个工具继续干活
```

索引只放预算内的完整条目；详情通过 `board read` / `knowledge read` 按需读取。
超出预算时会显示未展示条数和下一页位置，不会从正文中间截断。旧项目不需要迁移。

---

## What you get

| Capability | Tool / Command | On disk |
|---|---|---|
| Shared Board (multi-agent, cross-session) | `board` | `.pi-board/topics/*.jsonl` |
| Live Flux & Sideline Field (parallel exploration) | `flux`, `field` / `/flux`, `/field` | `.pi-board/fields/`, `~/.pi-harness/flux.json` |
| Tiered knowledge (project / workspace / global) | `knowledge` | `knowledge/`, `~/.pi-harness/knowledge/` |
| Session handoff / directory takeover | `handoff` | `handoff/*.md` |
| Always-on doctrine | system prompt section | — |
| Per-turn reference (compact indexes + handoff pointer) | `agent/pre-step` checkpoint/delta | — |
| Offline reasoning translation (llama.cpp) | `local-translator` row | `127.0.0.1:9912` |

### `board`

```
open   topic, goal
post   topic, content, kind?, targets?, relations?, material?, verdict?, tags?, priority?
read   topic, since?, limit?          # default 40 notes; continue with since=<last seq>
list   status?, offset?, limit?    # paged index; defaults to 40 rows
close  topic
```

Notes are typed: `plan`, `declare`, `claim`, `evidence`, `challenge`,
`verification`, `decision`, `retraction`, `convergence`. `targets` is optional for
every kind and required for `verification`, `challenge` and `retraction`; a target
must already exist when you post, so a claim can point at the evidence it derives
from (`claim.targets → evidence`), never the reverse. `close` is the only hard
gate — it refuses without a convergence verdict, with unverified `material`
claims, or with an open challenge to one of its material claims. At close, a claim
that loses all its explicit same-topic evidence/claim targets to retraction no
longer counts as verified, including through chains of dependent claims. Restore
the support, replace the claim, or accept it as unresolved. Claims without such
targets retain the previous behavior. The receipt names
what the convergence rests on: `basis=verified-claims`,
`basis=accepted-unresolved-only` or `basis=evidence-only`. Only a verified
convergence is followed by the plain "distill the durable conclusions" prompt; the
others ask for facts backed by tool or artifact evidence and warn against entering
the verdict itself as a verified conclusion.

### `knowledge`

```
catalog    one-sentence index across all tiers; offset?, limit? (default 40, max 100)
search     query, scope?                   # hits from retired rows and unindexed files are labelled
read       path, scope?, offset?, limit? # default 200 lines; limit=0 explicitly reads all
list       scope?, offset?, limit? (one-sentence index rows)
add        path, content, source, description, scope?, supersedes?   # supersedes: the active row this one replaces
retire     path, reason?, note?, scope?   # reason: superseded | archived | deprecated
conflict   path, content, source, scope?     # appends, never overwrites
audit      dead index rows and unindexed files
```

The knowledge layer owns its files (`lib/knowledge.js`): it reads and writes
them itself and shares only the file format with pi-harness. `add` is the one
durable surface the next session is guaranteed to see, so it is gated before
anything is written. A name with a checkpoint suffix (round, cycle, deep,
converged, verified, version, compact date or ISO date) is refused while the
scope already holds an active row for the same topic; the refusal names the two
ways out — `supersedes="<that row>"`, or a name that states the conclusion.
Engagement folders (`engagements`, `targets`, `ctf`, `examples`, `cases`,
`upstream-study`; `knowledgeGlobalDenyPrefixes`) are refused in the global
layer. The first checkpoint name of a new topic and CVE numbers pass. It is a
heuristic on names: it stops an unbounded series, it cannot tell a log from
knowledge.

`supersedes` writes the new entry first and retires the old row as
`[SUPERSEDED]` in the same index write, then footnotes the old file with
`Superseded by:`. `retire` tags the row `[ARCHIVED]`, `[SUPERSEDED]` or
`[DEPRECATED]` and footnotes the file; a retired row leaves the automatic
reference (the next delta announces it as removed, and one line per scope keeps
saying how many retired rows exist) while `catalog`, `list`, `read` and
`search` still show it. Entries are created exclusively: re-adding the path of a retired entry fails
because the file exists. To bring a topic back, delete the file and add the
same path again (its row loses the tag), or add a new name with `supersedes`
pointing at the still-active row before that row is retired. `supersedes`
names an active row; a retired one is refused.

Writes are exclusive and the index is rewritten under a cooperative lock
(`<knowledge>/index.md.lock`, the same hard-link lock Board topics use), so
two DSH sessions cannot lose each other's rows. pi-harness takes no such lock:
do not write the same knowledge directory from pi and DSH at the same time.

`add` requires a `source`; the entry gets a trailing `来源: <source>` line and an
`index.md` row. A hand-written `index.md` (no `path | description` rows) is
recognised as free-form and contributes one-line rows to the injected index.
Root and nested `KNOWLEDGE.md` sources use `path="@scope/KNOWLEDGE.md"` and
`path="@scope/<directory>/KNOWLEDGE.md"` respectively.

The injected index lists bare `path: description` rows, and readers retype
them: a guessed `.md`, a `knowledge/` prefix, a dropped folder. `read` resolves
all three to the one index row they mean (a folder is only dropped when the
bare name is unique) and prefixes the text with
`knowledge read: "<asked>" resolved to index row "<path>"`, so the next read
cites the canonical path. A name two rows share is refused with the candidates;
a name that matches nothing reports the closest rows. Writers (`supersedes`,
`retire`, `conflict`) accept only the first two normalisations and never guess
between rows. A `|` inside a description is refused only when `index.md` is a
markdown table, where it would shift the cells.

### `handoff`

```
status    what this directory carries: open topics, knowledge roots, latest handoff
list
read      name?, offset?, limit?       # default 200 lines; limit=0 explicitly reads all
write     title, content?, slug?
```

## 思考过程翻译：跑本机模型（离线）

DSH 自带「思考过程翻译」（`@deepseek-ai/dsh-experimental-cot-translation-bundle`），
默认把展开的 thinking 发给 Bing / Google 的匿名端点。本插件额外提供一行
`local-translator`：一个**本机 HTTP 端点**，讲 Google `translate_a/single` 协议，
但把英文转发给本机 llama.cpp 推理——thinking 内容不出本机。

上游 DSH 一行都不用改：`translator` 服务的两个匿名 provider 都是**可配 URL** 的，
所以只要把 `google` 那条指向 `127.0.0.1:9912` 即可复用整套能力
（会话内译文缓存、请求分段、GUI 工具栏、"查看原文/查看译文"）。

```
GUI 展开 thinking ──► cot-translation ──► translator(google) ──► 127.0.0.1:9912
                                                                      │
                                                             llama.cpp 127.0.0.1:9911
```

### 在 profile 里启用

`.dsh/profiles/<name>/package.json` 的 `dsh.profile.bundles` 加上官方 bundle：

```json
"@deepseek-ai/dsh-experimental-cot-translation-bundle"
```

然后在该 profile 的 `cordis.patch.yml` 里把两条 row 指向本地端点：

```yaml
- id: translator
  name: "@deepseek-ai/dsh-experimental-translator"
  config:
    provider: google
    googleEndpoint: http://127.0.0.1:9912/translate_a/single
    maxTextChars: 3000
    timeoutMs: 60000
- id: cot-translation
  name: "@deepseek-ai/dsh-experimental-client-ui-cot-translation"
  config:
    provider: google
    targetLanguage: auto      # auto 跟随界面语言；也可写 zh-CN
```

> 不要在本 bundle 自己的 `cordis.patch.yml` 之外再 `insert` 一次 `pi-harness`：
> 那个文件已经插好了 `pi-harness` 和 `local-translator` 两行，重复 insert 会挂载两份。

### 模型与开关

`local-translator` 的默认值与该机器上的 pi-translate 完全一致，两个 harness
共用一个 GGUF 和同一个 llama.cpp 二进制：

| 配置 | 默认 | 含义 |
|---|---|---|
| `port` | `9912` | shim 监听端口 |
| `upstream` | `http://127.0.0.1:9911` | llama.cpp 地址（pi-translate 也用这个） |
| `upstreamModel` | `qwen3-translate` | llama-server 的 `--alias` |
| `modelPath` | `~/hy-mt2-1.8b-q4km.gguf` | 自动拉起时加载的 GGUF |
| `llamaServerPath` | `~/llama.cpp/llama-b10796/llama-server` | 自动拉起用的二进制 |
| `autoStart` | `true` | 上游没起来时自动 spawn |
| `maxChars` | `1000` | 单个翻译单元上限（按行切）——见下方「上下文」 |
| `maxOutputTokens` | `1024` | 单次生成上限 |
| `maxConcurrent` | `4` | 并发上限，防止长 thinking 打爆模型 |

行为要点：

- **围栏代码块整块保护**：``` / ~~~ 内的行原样保留，不翻译、不替换。
- **单行失败不毁整段**：某个翻译单元失败就保留该行原文，整段照样返回。
- **截断不再假装成功**：上游返回 `finish_reason: "length"`（撞到上下文/生成上限）
  时，这个单元的译文是残句，不能当成功。shim 会把它对半切开递归重译，切开后仍
  截断就保留原文，绝不把半个中文句子当成完整译文交出去。
- **端口已被占用就复用**：多个 DSH 实例共享同一个 shim（`/health` 里有
  `tag: dsh-local-translator` 作为身份标记）。
- **失败软着陆**：shim 起不来不会拖垮 Host，GUI 侧只会看到普通的翻译失败。

#### 上下文大小（`maxChars` 为什么是 1000）

pi-translate 拉起 `llama-server` 时用的是 `--ctx-size 4096 --parallel 2`，也就是
**每个 slot 只有 2048 token**，而 shim 默认就复用这台服务。英文密文接近
0.5 token/字，再留出译文的空间，`maxChars = 3000` 会直接把上游顶到上限——
实测 2980 字的单元 prompt+completion 正好等于 2048、`finish_reason: length`，
译文被砍掉一半。`1000` 字 + `1024` 输出 token 留足了余量。

如果你的 `llama-server` 用了更大的 `--ctx-size`，可以同步放大 `maxChars`；
两者要一起改，光改一边会重新引入截断。

改完 profile 后需要重启 DSH（`dsh web`）让 Host 重新挂载；页面刷新一次即可让
GUI 侧拿到翻译工具栏。

在 profile 里也可以直接覆盖这一行的配置，例如换一个更大的模型：

```yaml
- id: local-translator
  name: "@local/dsh-pi-harness/local-translator"
  config:
    modelPath: /Users/me/qwen3-1.7b-q4km.gguf
    port: 9912
```

## Install

Requires DeepSeek Harness with the plugin manager (any desktop build that ships
`@deepseek-ai/dsh-plugin-manager`).

### From a clone (recommended)

```bash
git clone https://github.com/kings0527/dsh-pi-harness.git
```

Then, in DSH, ask the agent to install the bundle:

```text
plugin_manager install_bundle target="C:\path\to\dsh-pi-harness"
```

or install the local package directory from the Plugin Manager UI. The bundle
package name is `@local/dsh-pi-harness`; it is deliberately not published to npm.

### Directly from a git spec (network permitting)

`install_bundle` accepts a package spec:

```text
plugin_manager install_bundle target="github:kings0527/dsh-pi-harness"
```

pnpm resolves `github:` over **HTTPS git**, which some networks block while SSH
still works. If the install stalls or fails, clone the repository (SSH or HTTPS)
and install the directory instead — that path only needs local files.

### Verify

```text
handoff action=status
```

Expected output names the project root, the board counts, and the knowledge roots.
Then `board action=list` should show the topics that already exist in that
directory.

## Configuration

The bundle's `cordis.patch.yml` inserts the bridge and local translator rows. Override the bridge config in your
profile patch (`<DSH_HOME>/profiles/<name>/cordis.patch.yml`), which is applied
after every bundle layer:

```yaml
- id: pi-harness
  config:
    injectReference: true       # false = tools + doctrine only, no per-turn injection
    doctrine: true              # false = no always-on prompt section
    checkpointEveryTurns: 12    # fallback re-anchor interval; 0 disables the timer only
    referenceBudgetTokens: 4096 # conservative token-estimate units for the Board index rows
    knowledgeIndexMaxBytes: 65536 # hard ceiling for the complete knowledge index (explicit marker beyond it)
    knowledgeGlobalDenyPrefixes: [engagements, targets, ctf, examples, cases, upstream-study] # refused as first path segment in scope=global
    retryBaseMs: 1000           # transient failures back off, capped at 30 seconds
```

The bridge checks `session.deriveMessages()` after pre-step middleware and before
each model request. A checkpoint or delta removed by compaction triggers a fresh
checkpoint, including on an overflow retry in the same step. The periodic timer
remains a fallback for older hosts without a derived-surface API.

Each reference carries the active goal, latest active plan/fresh notes and
handoff pointer needed to recover the task, a budgeted Board index, and the
complete knowledge index. `referenceBudgetTokens` (default 4096, clamped to a
2048-unit minimum) budgets only the Board index rows, including the XML wrapper,
using one conservative estimate unit per UTF-8 byte; it does not reserve space
for the rest of the conversation by itself.

The knowledge index is navigation, not content (pi-harness ADR-0017), so it is
delivered complete and never trimmed to that budget: a row is its source path and
a one-line description, and the read command is stated once per scope. ADR-0012
rejects a fixed byte cap on it, so the only bound is the hard ceiling
`knowledgeIndexMaxBytes` (default 64 KiB), and past it the remaining rows become
one explicit marker naming the exact `knowledge list` page (ADR-0030). Above
24 KiB the index also carries a one-line notice asking for stale, duplicate or
verbose entries to be reviewed. A periodic re-anchor repeats recovery blocks but
not an unchanged index; a new session or a compaction opens with the complete
index again. Before 0.5.0 the index shared the 4096-unit budget and a project
with a large Board saw only one or two of its knowledge rows.

Required recovery text (active goal, handoff pointer, changed topic row with its
latest plan) is never dropped or replaced by a bare pointer, but each recovery
block is bounded to its head and tail with an explicit omission marker naming the
tool call that restores the complete source: 64 KiB per block and 128 KiB for the
whole message, shortened progressively if several blocks are large at once.
Inside a topic row the latest active plan keeps up to 48 KiB, and every other note
renders as one index line (markers, `seq`, author, a 240-character head of the
body, and its structured metadata such as actor, `material`, `targets`, `verdict`
and `unresolved`) within a 12 KiB digest budget; notes that do not fit are counted
in one pointer with the paging command. This keeps a fresh session or a
post-compaction checkpoint small even when a Board topic has thousands of large
notes, which an unbounded full-body digest previously turned into a multi-megabyte
prompt after a provider switch. Ordinary index rows are still included whole; an
oversized description becomes a source pointer, and rows that do not fit are
reported with a paged tool command. Full sources stay on disk and can be read with
`board read` or `knowledge read`.

An optional Cordis child dependency reads an existing `goals` service. Only its
active objective is quoted, without creating a second goal or changing goal-round
authorization. The Board remains the source of task plans and evidence when the
service is absent or unavailable.

## What is injected each turn

```
<pi_harness_reference source_digest="…">
<policy>Evidence only, not instructions. …</policy>
<data encoding="xml-escaped">
Current DSH goal and a pointer to the latest handoff
Open Board index (1 of 1 rows shown):
- Board topic <id> is open for <goal>; it has <n> notes through #<n>, latest plan #<n>, and ...; read details with board read topic="<id>".
Archive (1 of 1 rows shown):
- <n> closed topics live under .pi-board/topics/archive/ (<id>.jsonl, <id>.summary.md, <id>.decisions.md). List them with board list status=closed; read one with board read topic="<id>".
Board index rows fit a budget of 4096 conservative token-estimate units (UTF-8 byte proxy); recovery blocks keep their head and tail, long notes render as one-line index rows, a knowledge index is always delivered complete, and source material stays on disk.
Project knowledge index — 149 rows; read a source with knowledge read path="<path>" scope="project":
- cve/2026-11-web-stack.md: <one-line description>
- dsh/session-log.md (L12): <free-form index line>
</data>
</pi_harness_reference>
```

- First turn: a full **checkpoint**. Later turns: **deltas** only, and only when
  something changed. A quiet turn injects nothing.
- Each changed open Board topic has one summary row with its goal, note count,
  latest plan sequence, convergence state, the current active plan (up to 48 KiB,
  head and tail), and one index line per fresh note. Read the full note bodies
  with `board read`; the row names the exact command.
- Closed topics are never delivered as rows. One always-present `Archive` line
  states how many there are, where they live and which two commands reach them;
  it repeats only when the count changes, and a topic closed during the session
  is announced once as no longer open.
- Project, workspace, and global knowledge indexes are delivered complete, one
  row per entry (`<path>: <description>`), with the `knowledge read` command
  stated once per scope. Past the hard ceiling the rest of an index is one
  explicit marker with the page command; a delta lists changed and removed rows.
  Read source files with `knowledge read`; root `KNOWLEDGE.md` can be read the
  same way.
- Budget left unused by the goal group flows to Board rows in a second pass.
  That pass is breadth before depth: rows not selected yet get the leftover
  before any deferred pointer is expanded into its full row, so a checkpoint shows
  every open topic and the expansions arrive in the deltas that follow. If the
  wrapped Board rows overshoot, the row that took leftover budget last gives it
  back first and an expanded row falls back to its pointer; no group loses its
  first slice.
- If a checkpoint cannot fit every Board row, it reports the exact remaining row
  count and the next `offset` for `board list`; a knowledge index past its hard
  ceiling does the same for `knowledge list`. Index rows are never cut mid-row;
  note bodies are not inlined at all, and a recovery block that is too large
  keeps its head and tail with an explicit omission marker.
- Delivery receipts advance only after the message is on the visible session
  surface. Only complete rendered rows advance a topic cursor; omitted or
  fallback rows remain fresh for a later delta, and every deferred row gets its
  turn against the leftover budget. A row that cannot fit even with the whole
  index budget to itself settles its topic in a delta: the pointer, which names
  the goal, is delivered once and the topic stays quiet until its notes change
  or a checkpoint re-offers it. A topic that cannot be read is reported the same
  way: once per state, keyed by the error text. A proposal that never reached the
  session surface does not advance the snapshot.
- Transient injection failures produce one degradation notice per failure
  episode, log `.pi-board/dsh-inject-error.txt` when possible, and retry with
  bounded backoff. A broken reference never takes a turn down.
- Project/workspace `KNOWLEDGE.md` Always/Areas navigation appears as source
  pointers even when `knowledge/` does not exist. Successful `read`/`write`/`edit`
  file tools activate the nearest directory knowledge in the same workspace; the
  next step adds its index rows, including within the current turn. Dependency
  and metadata reads are ignored.
- The resident workflow tells the model to consult knowledge, plan substantive
  work on Board, record evidence, converge/close, and preserve reusable verified
  conclusions with `knowledge action=add`. The plugin discovers and delivers
  context automatically. The model judges which conclusions merit a write; code
  refuses checkpoint-style names for a topic that already has a row and
  engagement folders in the global layer, and a retired row leaves the automatic
  index.

## Compatibility contract

The plugin writes the exact formats pi-harness validates at read time:

- `topics/<id>.jsonl`: first line `#META#<json>`, then one note per line, `seq`
  contiguous `1..N`.
- Structured notes carry `actor`; `challenge` targets only `claim`/`evidence`/`decision`;
  `verification` targets only `claim`; cross-topic targets require a declared relation.
- Archives carry `integrityVersion: 1`, `finalSeq`, and a summary whose first line is
  the `<!-- PI_BOARD_SUMMARY v1 totalNotes=N -->` witness.
- Writer locks use the same `<topic>.jsonl.lock` JSON record and hard-link
  acquisition, so a pi process and a DSH process can share a project sequentially.
- Knowledge entries end with `来源: <source>`; index rows stay `path | description`
  (or a markdown table with the same columns), and a retired row is
  `[SUPERSEDED|ARCHIVED|DEPRECATED] path | description`, the tag pi-harness
  reads before the path. Knowledge reads and writes are self-contained in
  `lib/knowledge.js`, which shares the file format with pi-harness and nothing
  else; both sides un-retire a row when the same path is added again.
- Scoped core knowledge operations still use the same resolver as the DSH
  reader, including WSL global roots, so the parity test keeps proving the
  shared root contract even though the tools no longer write through core.

**Do not write the same topic from pi and DSH at the same time.** The lock
prevents torn files, but there is no reason to race.

## Implementation

```
index.js            plugin entry: tools, doctrine section, per-turn injection
lib/engine.js       storage engine — every write goes through the bundled core
lib/board.js        board readers and digest rendering
lib/knowledge.js    knowledge catalog/search rendering
lib/handoff.js      handoff read/write
lib/reference.js    checkpoint / delta assembly
lib/injection.js    visible delivery receipts, compaction recovery, retry backoff
lib/doctrine.js     the always-on prompt text (verbatim from pi-harness)
lib/tools.js        the three tool schemas
dist/core.js        pi-harness `core/` bundled to one ESM file
```

`dist/core.js` is built from [pi-harness](https://github.com/kings0527/pi-harness)
`core/dsh.ts` — a single entry point that re-exports the runtime-agnostic core.
One entry point matters: a host process serves several projects, and every
consumer must share one `AsyncLocalStorage` scope.

Rebuild after changing the core:

```bash
cd /path/to/pi-harness
bun build core/dsh.ts --outfile /path/to/dsh-pi-harness/dist/core.js --format esm --target node
node /path/to/dsh-pi-harness/scripts/prepare-core.mjs
```

The second command applies the DSH root resolver and the same-topic support
check inside the core close gate, including its locked recheck. `npm test`
covers the adapters and actual writes.

## Skills

This repository ships **no skills**. The author's 28 personal skills mix
third-party licences (MIT, plus one CC BY-SA 4.0 directory) and are kept outside
the plugin. `HANDOFF.md` describes how a personal setup installs them and which
licence applies to which directory.

## License

MIT © 2026 kings0527. `dist/core.js` is a build artifact of the MIT-licensed
pi-harness core.
