import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CORE_TOOLS,
  DEFAULT_THRESHOLDS,
  GROUP_ORDER,
  OWN_TOOLS,
  buildDirectory,
  canonicalSchema,
  chooseCatalogMode,
  estimateTokens,
  evaluateThreshold,
  extendedTools,
  selectVisible,
} from '../lib/threshold.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, 'fixtures/runtime-tools-listTools.json')
const tools = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).data.tools
const hiddenNames = tools.map(tool => tool.name).filter(name => !CORE_TOOLS.includes(name) && !OWN_TOOLS.includes(name))

const tiny = name => ({ name, description: 'x', parameters: { type: 'object', properties: {} } })
const huge = { maxTools: 100000, maxTokens: 1e9, windowFraction: 1, fallbackWindowTokens: 1e9 }

test('core whitelist is the final 9 names; own tools are tool_search/invoke', () => {
  assert.deepEqual([...CORE_TOOLS], ['bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ask_user_question', 'skill'])
  assert.deepEqual([...OWN_TOOLS], ['tool_search', 'invoke'])
  assert.deepEqual({ ...DEFAULT_THRESHOLDS }, { maxTools: 64, maxTokens: 27500, windowFraction: 0.15, fallbackWindowTokens: 128000, charsPerToken: 3 })
})

test('152-tool live snapshot triggers all thresholds with fallback 128k window; count+tokens dominate at 1M window', () => {
  const snap = evaluateThreshold(tools, { windowTokens: 1048576 })
  assert.equal(snap.trigger, true)
  assert.equal(snap.extendedCount, 143)
  assert.equal(snap.windowTokens, 1048576)
  assert.equal(snap.reasons.tools, true)
  assert.equal(snap.reasons.tokens, true)
  assert.equal(snap.reasons.window, false, 'estimator 41k < 15% of 1,048,576 = 157,286')
  assert.equal(snap.corePresent.length, 9)
  assert.ok(snap.extendedTokens > 27500)
  assert.equal(snap.extendedTokens, Math.ceil(snap.extendedChars / 3))

  const fallback = evaluateThreshold(tools)
  assert.equal(fallback.trigger, true)
  assert.equal(fallback.windowTokens, 128000)
  assert.equal(fallback.windowTokenLimit, Math.floor(0.15 * 128000))
  assert.equal(fallback.reasons.window, true, 'estimator > 19,200 at fallback window')
  assert.equal(fallback.reasons.tools && fallback.reasons.tokens && fallback.reasons.window, true)
})

test('small profile (10 tools) does not trigger; threshold is OR and strict >', () => {
  const small = tools.slice(0, 10)
  const decision = evaluateThreshold(small)
  assert.equal(decision.trigger, false)
  assert.deepEqual(decision.reasons, { tools: false, tokens: false, window: false })
  assert.ok(decision.extendedCount <= 10)
})

test('count boundary: exactly 64 extended tools does not trigger, 65 does (maxTools=64)', () => {
  const thresholds = { maxTools: 64, maxTokens: 1e9, windowFraction: 0.15, fallbackWindowTokens: 1e9 }
  const at64 = Array.from({ length: 64 }, (_, i) => tiny(`hidden_${String(i).padStart(2, '0')}`))
  const d64 = evaluateThreshold(at64, { thresholds })
  assert.equal(d64.extendedCount, 64)
  assert.equal(d64.trigger, false)
  assert.equal(d64.reasons.tools, false)
  const at65 = [...at64, tiny('hidden_65')]
  const d65 = evaluateThreshold(at65, { thresholds })
  assert.equal(d65.extendedCount, 65)
  assert.equal(d65.trigger, true)
  assert.equal(d65.reasons.tools, true)
  assert.equal(d65.reasons.tokens, false)
  assert.equal(d65.reasons.window, false)
})

test('token boundary: extendedTokens > maxTokens (equal does not trigger)', () => {
  const sample = [tiny('hidden_a'), tiny('hidden_b'), tiny('hidden_c')]
  const base = evaluateThreshold(sample, { thresholds: { ...huge, maxTokens: 1e9 } }).extendedTokens
  const equal = evaluateThreshold(sample, { thresholds: { ...huge, maxTokens: base } })
  assert.equal(equal.trigger, false)
  assert.equal(equal.reasons.tokens, false)
  const below = evaluateThreshold(sample, { thresholds: { ...huge, maxTokens: base - 1 } })
  assert.equal(below.trigger, true)
  assert.equal(below.reasons.tokens, true)
})

test('window boundary: extendedTokens > floor(windowFraction × windowTokens); invalid window falls back', () => {
  const sample = [tiny('hidden_a'), tiny('hidden_b')]
  const base = evaluateThreshold(sample, { thresholds: huge }).extendedTokens
  // floor(0.15 * w) == base -> no trigger; shrinking w by one changes floor to < base.
  const wEqual = Math.ceil(base / 0.15)
  while (Math.floor(0.15 * wEqual) > base) break
  const noTrigger = evaluateThreshold(sample, {
    windowTokens: wEqual,
    thresholds: { maxTools: 100000, maxTokens: 1e9, windowFraction: 0.15, fallbackWindowTokens: 1e9 },
  })
  assert.ok(noTrigger.windowTokenLimit >= base, `floor(0.15*${wEqual})=${noTrigger.windowTokenLimit} base=${base}`)
  assert.equal(noTrigger.reasons.window, false)
  const trigger = evaluateThreshold(sample, {
    windowTokens: Math.max(1, Math.floor(base / 0.15) - 2),
    thresholds: { maxTools: 100000, maxTokens: 1e9, windowFraction: 0.15, fallbackWindowTokens: 1e9 },
  })
  assert.equal(trigger.reasons.window, true)
  assert.equal(trigger.trigger, true)

  for (const bad of [undefined, null, 0, -5, NaN]) {
    const d = evaluateThreshold(sample, { windowTokens: bad, thresholds: { ...huge, fallbackWindowTokens: 128000, windowFraction: 0.15 } })
    assert.equal(d.windowTokens, 128000)
  }
})

test('extendedTools excludes core, excludeTools, and own tools; missing core names are ignored', () => {
  const sample = [
    tiny('bash'), tiny('read'), tiny('memory_search'), tiny('studio_task_get'),
    { name: 'tool_search', description: 'own', parameters: { type: 'object', properties: {} } },
    { name: 'invoke', description: 'reserved own', parameters: { type: 'object', properties: {} } },
  ]
  const ext = extendedTools(sample, { excludeTools: ['memory_search'] })
  assert.deepEqual(ext.map(tool => tool.name), ['studio_task_get'])
  const d = evaluateThreshold(sample, { excludeTools: ['memory_search'], thresholds: huge })
  assert.deepEqual(d.corePresent, ['bash', 'read'])
  assert.deepEqual(d.excludePresent, ['memory_search'])
  assert.deepEqual(d.extendedNames, ['studio_task_get'])
  assert.deepEqual(d.ownPresent, ['tool_search', 'invoke'])
})

test('selectVisible: sorted corePresent ∪ excludePresent ∪ ownPresent ∪ (revealed ∩ universe)', () => {
  const universeNames = ['skill', 'bash', 'read', 'memory_search', 'studio_task_get', 'studio_task_comment', 'tool_search', 'web_fetch']
  const allow = selectVisible({
    universeNames,
    coreTools: CORE_TOOLS,
    excludeTools: ['memory_search', 'not_present'],
    revealed: ['studio_task_comment', 'studio_task_get', 'not_in_universe'],
  })
  assert.deepEqual(allow, ['bash', 'memory_search', 'read', 'skill', 'studio_task_comment', 'studio_task_get', 'tool_search'])
  assert.deepEqual(allow, [...allow].sort())
  // Same set in a different insertion order yields the same allow list.
  const again = selectVisible({
    universeNames: [...universeNames].reverse(),
    coreTools: CORE_TOOLS,
    excludeTools: ['not_present', 'memory_search'],
    revealed: ['not_in_universe', 'studio_task_get', 'studio_task_comment'],
  })
  assert.deepEqual(again, allow)
  // Unknown revealed names never enter allow.
  assert.ok(!allow.includes('not_in_universe'))
  assert.ok(!allow.includes('invoke'))
})

test('canonicalSchema keeps the original schema shape and deferLoading only when true', () => {
  const tool = { name: 'x', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } }
  assert.deepEqual(canonicalSchema(tool), { name: 'x', description: 'd', parameters: tool.parameters })
  assert.equal('deferLoading' in canonicalSchema(tool), false)
  assert.equal(canonicalSchema({ ...tool, deferLoading: true }).deferLoading, true)
  assert.equal(canonicalSchema({ ...tool, deferLoading: false }).deferLoading, undefined)
})

test('estimateTokens: conservative ceil(chars/charsPerToken), rejects non-positive charsPerToken', () => {
  const schemas = [tiny('a')]
  const chars = [...JSON.stringify(schemas)].length
  assert.equal(estimateTokens(schemas, 3), Math.ceil(chars / 3))
  assert.equal(estimateTokens(schemas, 4), Math.ceil(chars / 4))
  assert.throws(() => estimateTokens(schemas, 0))
  assert.throws(() => evaluateThreshold([tiny('a')], { thresholds: { charsPerToken: 0 } }))
})

test('full directory matches the p2 frozen snapshot: 143 names, 2,621 chars, fixed group order, set-equal', () => {
  const dir = buildDirectory(hiddenNames)
  assert.equal([...dir].length, 2621)
  const lines = dir.split('\n')
  assert.equal(lines.length, 6)
  assert.deepEqual(lines.map(line => line.split(':')[0]), [...GROUP_ORDER])
  const listed = lines.flatMap(line => line.slice(line.indexOf(':') + 2).split(' '))
  assert.equal(listed.length, 143)
  assert.equal(new Set(listed).size, 143)
  assert.deepEqual([...listed].sort(), [...hiddenNames].sort(), 'G2 completeness: listed set == hidden catalog set')
  assert.ok(lines[0].startsWith('studio: '))
  assert.ok(!lines.some(line => line.startsWith('core') || line.includes('bash ')))
  const browser = lines.find(line => line.startsWith('browser: '))
  assert.ok(browser.includes('browser_click') && browser.includes('dsh_browser_click'))
  // Deterministic bytes regardless of input order/duplicates.
  assert.equal(buildDirectory([...hiddenNames].reverse()), dir)
  assert.equal(buildDirectory([...hiddenNames, ...hiddenNames]), dir)
})

test('groups fallback shows counts only (143 total) and is small; N3a mutated directory fails completeness', () => {
  const dir = buildDirectory(hiddenNames, { mode: 'groups' })
  assert.ok([...dir].length <= 300)
  assert.equal(dir, 'studio(55) browser(48) memory(7) timeline(5) schedule(4) other(24)')
  assert.ok(!dir.includes('studio_task_get'))
  // N3a: dropping one tool name from the static catalog breaks the G2 set-equality assertion.
  const mutated = buildDirectory(hiddenNames.slice(1))
  const listed = mutated.split('\n').flatMap(line => line.slice(line.indexOf(':') + 2).split(' '))
  assert.notDeepEqual([...listed].sort(), [...hiddenNames].sort())
  assert.throws(() => buildDirectory(hiddenNames, { mode: 'names' }))
})

test('chooseCatalogMode: full under cap, groups over cap or empty, frozen bytes across repeated calls', () => {
  const full = chooseCatalogMode(hiddenNames, { catalogCharCap: 5000 })
  assert.equal(full.mode, 'full')
  assert.equal(full.charCount, 2621)
  assert.deepEqual(full.listedNames, [...hiddenNames].sort())
  assert.deepEqual(full.hiddenNames, [...hiddenNames].sort())
  const again = chooseCatalogMode([...hiddenNames].reverse(), { catalogCharCap: 5000 })
  assert.equal(again.text, full.text)
  assert.deepEqual(again, full)

  const groups = chooseCatalogMode(hiddenNames, { catalogCharCap: 100 })
  assert.equal(groups.mode, 'groups')
  assert.equal(groups.text, dirGroups())
  assert.deepEqual(groups.listedNames, [])
  assert.equal(groups.hiddenNames.length, 143)

  const empty = chooseCatalogMode([], { catalogCharCap: 5000 })
  assert.equal(empty.mode, 'groups')
  assert.equal(empty.text, '')
  assert.equal(empty.charCount, 0)
  assert.equal(chooseCatalogMode([], { catalogCharCap: 0 }).mode, 'groups')
})

function dirGroups() {
  return 'studio(55) browser(48) memory(7) timeline(5) schedule(4) other(24)'
}
