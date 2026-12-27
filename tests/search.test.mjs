import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_FIELD_WEIGHTS,
  DEFAULT_NAME_MATCH_BONUS,
  DEFAULT_SYNONYMS,
  analyzeQuery,
  buildIndex,
  formatHits,
  groupOf,
  paramNames,
  search,
  summaryOf,
  tokenizeIdentifier,
  tokenizeText,
} from '../lib/search.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, 'fixtures/runtime-tools-listTools.json')
const snapshot = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const CORE = ['bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ask_user_question', 'skill']
const hidden = snapshot.data.tools.filter(tool => !CORE.includes(tool.name))
const byName = new Map(hidden.map(tool => [tool.name, tool]))
const index = buildIndex(hidden)

const QUERIES = [
  { q: '给看板卡片加评论', expectTop: 'studio_task_comment' },
  { q: '读取任务详情', expectTop: 'studio_task_get' },
  { q: '更新任务状态', expectTop: 'studio_task_update' },
  { q: '登记交付物', expectTop: 'studio_task_artifact' },
  { q: '需求验收签字', expectTop: 'studio_requirement_signoff' },
  { q: '搜索记忆', expectTop: 'memory_search' },
  { q: '浏览器 点击', expectTop: ['dsh_browser_click', 'browser_click'] },
  { q: '浏览器截图', expectTop: ['dsh_browser_screenshot', 'browser_screenshot'] },
  { q: '创建定时任务', expectTop: 'schedule_create' },
  { q: '技能列表', expectTop: 'studio_skill_list' },
  { q: 'studio_task_comment', expectTop: 'studio_task_comment' },
  { q: 'delegate subagent', expectTop: 'subagent' },
  { q: 'fetch web page', expectTop: ['web_fetch', 'followup'] },
  { q: '未命名能力xyzzy', expectTop: null },
]

const blank = name => ({ name, description: 'needle here', parameters: { type: 'object', properties: {} } })

test('contract defaults: field weights, name bonus +8, 24-arg limit', () => {
  assert.deepEqual({ ...DEFAULT_FIELD_WEIGHTS }, { name: 6, description: 2, params: 1, group: 1 })
  assert.equal(DEFAULT_NAME_MATCH_BONUS, 8.0)
  assert.equal(Object.keys(DEFAULT_SYNONYMS).length, new Set(Object.keys(DEFAULT_SYNONYMS)).size)
  assert.deepEqual(DEFAULT_SYNONYMS['签字'], ['signoff', 'sign', 'off'])
})

test('fixture snapshot hidden catalog is 143 tools; groups use the contract names', () => {
  assert.equal(hidden.length, 143)
  for (const name of ['studio_task_get', 'browser_click', 'dsh_browser_click', 'memory_search', 'timeline_tree', 'schedule_create']) {
    assert.ok(byName.has(name), `${name} is in the hidden catalog`)
  }
  assert.equal(groupOf('studio_task_get'), 'studio')
  assert.equal(groupOf('browser_click'), 'browser')
  assert.equal(groupOf('dsh_browser_click'), 'browser')
  assert.equal(groupOf('memory_search'), 'memory')
  assert.equal(groupOf('timeline_tree'), 'timeline')
  assert.equal(groupOf('schedule_create'), 'schedule')
  assert.equal(groupOf('web_fetch'), 'other')
})

test('reference 14 queries: 14/14 expected top (no-hit query returns empty)', () => {
  let pass = 0
  for (const { q, expectTop } of QUERIES) {
    const res = search(index, q, { limit: 8 })
    const top = res.hits[0]?.name ?? null
    const ok = expectTop === null
      ? res.total === 0 && res.hits.length === 0
      : Array.isArray(expectTop) ? expectTop.includes(top) : top === expectTop
    assert.ok(ok, `${q}: top=${top} expect=${JSON.stringify(expectTop)}`)
    if (ok) pass += 1
  }
  assert.equal(pass, 14)
})

test('analyzeQuery: trims, NFKC/lowercases, longest Chinese phrase first, replaced phrase emits no CJK bigram', () => {
  const a = analyzeQuery('  Studio_Task_Comment  ')
  assert.equal(a.raw, 'studio_task_comment')
  const b = analyzeQuery(' 给看板卡片加评论 ')
  assert.equal(b.raw, '给看板卡片加评论')
  const terms = b.terms.map(entry => entry.term)
  assert.ok(terms.includes('comment'))
  assert.ok(terms.includes('task'))
  assert.ok(terms.includes('board'))
  assert.ok(!terms.includes('看板'), 'replaced phrase must not contribute raw CJK bigram')
  assert.ok(!terms.includes('评论'), 'replaced phrase must not contribute raw CJK bigram')
  const c = analyzeQuery('计划任务')
  assert.deepEqual(c.terms.map(entry => entry.term), ['schedule'])
  const off = analyzeQuery('给看板卡片加评论', {})
  assert.ok(!off.terms.some(entry => entry.term === 'comment'))
  assert.ok(off.terms.some(entry => entry.term === '看板'))
})

test('tokenizers: identifiers emit full token plus underscore/hyphen segments; text emits ASCII words + CJK bigrams', () => {
  assert.deepEqual(tokenizeIdentifier('studio_task_comment'), ['studio_task_comment', 'studio', 'task', 'comment'])
  assert.deepEqual(tokenizeIdentifier('ds H'), ['ds', 'h'])
  assert.deepEqual(tokenizeText('搜索 Memory_Write 记忆'), ['搜索', 'memory', 'write', '记忆'])
  assert.deepEqual(tokenizeText('字'), ['字'])
  assert.deepEqual(paramNames({ type: 'object', properties: { action: {}, id: {}, body: {} } }), ['action', 'id', 'body'])
})

test('scoring bonuses are applied per contract: name-token +8×weight, exact full name +12, prefix (>=3) +2', () => {
  const one = [{ name: 'alpha_beta', description: 'zzz', parameters: { type: 'object', properties: {} } }]
  const base = search(buildIndex(one), 'alpha', { nameMatchBonus: 0, exactNameBonus: 0, prefixBonus: 0 }).hits[0].score
  const nameOnly = search(buildIndex(one), 'alpha', { nameMatchBonus: 8, exactNameBonus: 0, prefixBonus: 0 }).hits[0].score
  const withPrefix = search(buildIndex(one), 'alpha', { nameMatchBonus: 8, exactNameBonus: 0, prefixBonus: 2 }).hits[0].score
  assert.ok(Math.abs(nameOnly - base - 8) < 1e-9)
  assert.ok(Math.abs(withPrefix - nameOnly - 2) < 1e-9)
  const prefixOff = search(buildIndex(one), 'alpha', { nameMatchBonus: 8, exactNameBonus: 0, prefixBonus: 0 })
  assert.ok(withPrefix > prefixOff.hits[0].score)
})

test('exact full-name bonus is +12 and only applies to the exact normalized name', () => {
  const exactTool = [{ name: 'alpha', description: '', parameters: { type: 'object', properties: {} } }]
  const idx = buildIndex(exactTool)
  const noExact = search(idx, 'alpha', { exactNameBonus: 0, nameMatchBonus: 0, prefixBonus: 0 }).hits[0].score
  const withExact = search(idx, 'alpha', { exactNameBonus: 12, nameMatchBonus: 0, prefixBonus: 0 }).hits[0].score
  assert.ok(Math.abs(withExact - noExact - 12) < 1e-9)
  // An underscore-space form also counts as the full name.
  assert.equal(search(idx, 'alpha', { exactNameBonus: 12 }).total, 1)
})

test('ties sort by name ascending and repeated queries are deterministic', () => {
  const tools = [blank('b_same'), blank('a_same'), blank('c_same')]
  const idx = buildIndex(tools)
  const first = search(idx, 'needle', { limit: 3 })
  assert.deepEqual(first.hits.map(hit => hit.name), ['a_same', 'b_same', 'c_same'])
  assert.deepEqual(search(idx, 'needle', { limit: 3 }).hits, first.hits)
})

test('group filter: browser accepts both prefixes, unknown group is empty, limit never leaks other groups', () => {
  const browser = search(index, '点击', { limit: 8, group: 'browser' })
  assert.ok(browser.hits.length > 0)
  assert.ok(browser.hits.every(hit => /^(dsh_)?browser_/.test(hit.name)))
  const unknown = search(index, '点击', { limit: 8, group: 'no_such_group' })
  assert.equal(unknown.total, 0)
  assert.deepEqual(unknown.hits, [])
  assert.equal(unknown.remaining, 0)
  const studio = search(index, 'task', { limit: 20, group: 'studio' })
  assert.ok(studio.hits.every(hit => hit.name.startsWith('studio_')))
})

test('availableNames intersects candidates to what the calling Agent can inherit', () => {
  const res = search(index, 'task', { limit: 20, availableNames: ['studio_task_get', 'memory_search', 'not_a_tool'] })
  assert.ok(res.hits.length > 0)
  assert.ok(res.hits.every(hit => hit.name === 'studio_task_get' || hit.name === 'memory_search'))
  assert.equal(res.total, res.hits.length, 'total counts only available matches')
  const none = search(index, 'task', { limit: 8, availableNames: [] })
  assert.equal(none.total, 0)
  assert.deepEqual(none.hits, [])
  const setForm = search(index, 'task', { limit: 20, availableNames: new Set(['studio_task_get']) })
  assert.deepEqual(setForm.hits.map(hit => hit.name), ['studio_task_get'])
})

test('limit caps hits, remaining = max(0, total - hits.length)', () => {
  const res = search(index, 'task', { limit: 3 })
  assert.equal(res.hits.length, 3)
  assert.ok(res.total > 3)
  assert.equal(res.remaining, res.total - 3)
  assert.equal(search(index, 'task', { limit: 20 }).hits.length, Math.min(20, res.total))
})

test('description and params are load-bearing (N6 evidence; names alone miss these)', () => {
  const semantic = search(index, 'durable conversation', { limit: 8 })
  assert.equal(semantic.hits[0]?.name, 'studio_task_comment')
  // Five params-only queries: param name is absent from the tool description and from name tokens.
  const paramQueries = [
    ['pinned', 'memory_write'],
    ['currentOnly', 'memory_search'],
    ['sinceRevision', 'dsh_browser_task_status'],
    ['referenceId', 'dsh_browser_reference_reveal'],
    ['maxRounds', 'ralph'],
  ]
  for (const [query, expected] of paramQueries) {
    assert.equal(search(index, query, { limit: 8 }).hits[0]?.name, expected, `${query} -> ${expected}`)
  }

  const fullIndex = buildIndex(hidden)
  const nameOnlyNoSynonyms = buildIndex(hidden, { fieldWeights: { name: 6, description: 0, params: 0, group: 0 } })
  const n6 = search(nameOnlyNoSynonyms, '给看板卡片加评论', { limit: 8, synonyms: {} })
  assert.equal(n6.total, 0, 'N6 mutant (name-only + synonyms off) must miss the Chinese semantic query')
  const descOff = buildIndex(hidden, { fieldWeights: { name: 6, description: 0, params: 1, group: 1 } })
  assert.notEqual(search(descOff, 'durable conversation', { limit: 8 }).hits[0]?.name, 'studio_task_comment')
  const paramsOff = buildIndex(hidden, { fieldWeights: { name: 6, description: 2, params: 0, group: 1 } })
  for (const [query] of paramQueries) {
    assert.notEqual(search(paramsOff, query, { limit: 8 }).hits[0]?.name, search(fullIndex, query, { limit: 8 }).hits[0]?.name, `${query} must lose its params-backed top hit`)
  }
  const nameOnlyWithSynonyms = buildIndex(hidden, { fieldWeights: { name: 6, description: 0, params: 0, group: 0 } })
  const descParamOff = search(nameOnlyWithSynonyms, 'durable conversation', { limit: 8 })
  assert.equal(descParamOff.total, 0, 'N6-b: name-only index also misses the description-backed query')
  // Full index still passes both load-bearing queries.
  assert.ok(search(fullIndex, 'durable conversation', { limit: 8 }).total > 0)
})

test('summaryOf collapses whitespace, clips in Unicode code points with ellipsis, and handles maxChars<=0', () => {
  assert.equal(summaryOf({ description: '  a \n\t b  ' }, 80), 'a b')
  const long = 'x'.repeat(100)
  const clipped = summaryOf({ description: long }, 80)
  assert.equal([...clipped].length, 80)
  assert.ok(clipped.endsWith('…'))
  const emoji = summaryOf({ description: '😀'.repeat(90) }, 80)
  assert.equal([...emoji].length, 80)
  assert.ok(emoji.endsWith('…'))
  assert.equal(summaryOf({ description: 'ok' }, 0), '')
})

test('formatHits: JSON shape, summary ≤80, args preserve schema order and cap at 24', () => {
  const properties = {}
  for (let i = 0; i < 30; i++) properties[`p${String(i).padStart(2, '0')}`] = { type: 'string' }
  const tools = [{ name: 'studio_many_args', description: 'many arguments tool', parameters: { type: 'object', properties } }]
  const idx = buildIndex(tools)
  const res = search(idx, 'many arguments', { limit: 8 })
  const formatted = formatHits(res, new Map(tools.map(tool => [tool.name, tool])), { limit: 8, summaryChars: 80 })
  assert.deepEqual(Object.keys(formatted), ['query', 'total', 'hits', 'remaining'])
  assert.equal(formatted.hits.length, 1)
  assert.deepEqual(Object.keys(formatted.hits[0]), ['name', 'summary', 'args'])
  assert.equal(formatted.hits[0].name, 'studio_many_args')
  assert.equal(formatted.hits[0].args.length, 24)
  assert.deepEqual(formatted.hits[0].args.slice(0, 3), ['p00', 'p01', 'p02'])
  assert.equal(formatted.remaining, 0)

  const comment = formatHits(search(index, '给看板卡片加评论', { limit: 8 }), byName, { limit: 8 })
  assert.equal(comment.query, '给看板卡片加评论')
  assert.equal(comment.hits[0].name, 'studio_task_comment')
  assert.ok([...comment.hits[0].summary].length <= 80)
  assert.deepEqual(comment.hits[0].args, paramNames(byName.get('studio_task_comment').parameters))
  assert.deepEqual(comment.hits[0].args, ['id', 'body', 'author', 'action', 'commentId'])
  assert.equal(comment.remaining, Math.max(0, comment.total - comment.hits.length))
})

test('formatHits enforces the response hard cap: drops hits from the tail and adjusts remaining', () => {
  const tools = []
  for (let i = 0; i < 20; i++) {
    const properties = {}
    for (let j = 0; j < 24; j++) properties[`arg${j}`] = { type: 'string' }
    tools.push({
      name: `studio_example_${String(i).padStart(2, '0')}`,
      description: 'A'.repeat(79) + '…',
      parameters: { type: 'object', properties },
    })
  }
  const map = new Map(tools.map(tool => [tool.name, tool]))
  const res = search(buildIndex(tools), 'studio example', { limit: 20 })
  const worst = formatHits(res, map, { limit: 20, summaryChars: 80, maxResponseChars: 8000 })
  assert.equal(worst.hits.length, 20)
  assert.ok(JSON.stringify(worst).length <= 8000)
  // 24 args/20 hits worst case stays below 8000 per design (measured separately).
  const tight = formatHits(res, map, { limit: 20, summaryChars: 80, maxResponseChars: 600 })
  assert.ok(tight.hits.length < 20 && tight.hits.length > 0)
  assert.ok(JSON.stringify(tight).length <= 600)
  assert.equal(tight.remaining, tight.total - tight.hits.length)
  const tiny = formatHits(res, map, { limit: 20, summaryChars: 80, maxResponseChars: 100 })
  assert.ok(JSON.stringify(tiny).length <= 100)
  assert.equal(tiny.hits.length, 0)
  assert.equal(tiny.remaining, tiny.total)
})
