// Pure threshold, visibility, and static-directory logic for the Tool Search
// prototype. Contract: docs/p2-tool-search-deferred-disclosure-design.md
// §3 (thresholds), §4/§5 (core whitelist, catalog), §6.5 (config), §8 (freeze).
// No DSH/Cordis dependency.

import { groupOf } from './search.js'

export const CORE_TOOLS = Object.freeze([
  'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ask_user_question', 'skill',
])

// Plugin-owned tools are never part of the extended universe. `invoke` is
// reserved (enableInvoke:false); it is listed so a future spike cannot be
// counted as a hidden third-party tool.
export const OWN_TOOLS = Object.freeze(['tool_search', 'invoke'])

export const GROUP_ORDER = Object.freeze(['studio', 'browser', 'memory', 'timeline', 'schedule', 'other'])

export const DEFAULT_THRESHOLDS = Object.freeze({
  maxTools: 64,
  maxTokens: 27500,
  windowFraction: 0.15,
  fallbackWindowTokens: 128000,
  charsPerToken: 3,
})

export const DEFAULT_CATALOG_CHAR_CAP = 5000

/** Project a ToolDefinition (or a fixture/live Tool-ListTools entry) to the canonical wire schema. */
export function canonicalSchema(tool) {
  const schema = {
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }
  if (tool.deferLoading === true) schema.deferLoading = true
  return schema
}

/** Names that are hidden candidates: universe \ (core ∪ exclude ∪ own tools). */
export function extendedTools(tools, {
  coreTools = CORE_TOOLS,
  excludeTools = [],
} = {}) {
  const core = new Set(coreTools)
  const exclude = new Set(excludeTools)
  const own = new Set(OWN_TOOLS)
  return tools.filter(tool => !core.has(tool.name) && !exclude.has(tool.name) && !own.has(tool.name))
}

/** Conservative runtime token estimate: ceil(codePoints(compact JSON) / charsPerToken). */
export function estimateTokens(schemas, charsPerToken = 3) {
  if (!(Number.isFinite(charsPerToken) && charsPerToken > 0)) {
    throw new Error(`charsPerToken must be > 0 (got ${charsPerToken})`)
  }
  const chars = [...JSON.stringify(schemas)].length
  return Math.ceil(chars / charsPerToken)
}

/**
 * Evaluate the OR threshold for one Agent's universe.
 * Returns the decision plus the present core/exclude names used by selectVisible.
 * A missing core name is ignored; a non-positive/missing window falls back to
 * thresholds.fallbackWindowTokens.
 */
export function evaluateThreshold(tools, {
  coreTools = CORE_TOOLS,
  excludeTools = [],
  windowTokens,
  thresholds = {},
} = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds }
  const core = new Set(coreTools)
  const exclude = new Set(excludeTools)
  const own = new Set(OWN_TOOLS)
  const universeNames = tools.map(tool => tool.name)
  const corePresent = universeNames.filter(name => core.has(name))
  const excludePresent = universeNames.filter(name => exclude.has(name) && !core.has(name))
  const extended = extendedTools(tools, { coreTools, excludeTools })
  const schemas = extended.map(canonicalSchema)
  const extendedChars = [...JSON.stringify(schemas)].length
  const extendedTokens = estimateTokens(schemas, t.charsPerToken)
  const effectiveWindowTokens = Number.isFinite(windowTokens) && windowTokens > 0
    ? windowTokens
    : t.fallbackWindowTokens
  const windowTokenLimit = Math.floor(t.windowFraction * effectiveWindowTokens)
  const reasons = {
    tools: extended.length > t.maxTools,
    tokens: extendedTokens > t.maxTokens,
    window: extendedTokens > windowTokenLimit,
  }
  return {
    trigger: reasons.tools || reasons.tokens || reasons.window,
    reasons,
    extendedCount: extended.length,
    extendedNames: extended.map(tool => tool.name),
    extendedChars,
    extendedTokens,
    windowTokens: effectiveWindowTokens,
    windowTokenLimit,
    maxTools: t.maxTools,
    maxTokens: t.maxTokens,
    windowFraction: t.windowFraction,
    charsPerToken: t.charsPerToken,
    corePresent,
    excludePresent,
    ownPresent: universeNames.filter(name => own.has(name)),
  }
}

/**
 * Deterministic sorted allow-list for the scoped restriction:
 * (corePresent ∪ excludePresent ∪ ownTools ∪ (revealed ∩ universe)).
 * Missing names and revealed names outside the current universe are dropped.
 */
export function selectVisible({
  universeNames,
  coreTools = CORE_TOOLS,
  excludeTools = [],
  revealed = [],
  ownTools = ['tool_search'],
}) {
  const universe = new Set(universeNames)
  const keep = new Set()
  for (const name of coreTools) if (universe.has(name)) keep.add(name)
  for (const name of excludeTools) if (universe.has(name)) keep.add(name)
  for (const name of ownTools) if (universe.has(name)) keep.add(name)
  for (const name of revealed) if (universe.has(name)) keep.add(name)
  return [...keep].sort()
}

function uniqueSorted(names) {
  return [...new Set(names)].sort()
}

function bucketNames(names) {
  const list = uniqueSorted(names)
  const buckets = Object.fromEntries(GROUP_ORDER.map(g => [g, []]))
  for (const name of list) {
    const g = groupOf(name)
    ;(buckets[g] ??= []).push(name)
  }
  return { list, buckets }
}

/**
 * Static directory text.
 *   full:   `group: name name ...` one line per non-empty group, fixed group order, names sorted;
 *   groups: `group(count)` space-separated, fixed group order (fallback when full exceeds the char cap).
 * Pure: the same names always produce the same bytes.
 */
export function buildDirectory(names, { mode = 'full' } = {}) {
  const { list, buckets } = bucketNames(names)
  if (mode === 'full') {
    return GROUP_ORDER
      .filter(g => buckets[g].length > 0)
      .map(g => `${g}: ${buckets[g].join(' ')}`)
      .join('\n')
  }
  if (mode === 'groups') {
    return GROUP_ORDER
      .filter(g => buckets[g].length > 0)
      .map(g => `${g}(${buckets[g].length})`)
      .join(' ')
  }
  throw new Error(`buildDirectory: unsupported mode "${mode}" (expected full|groups)`)
}

/**
 * Pick the frozen catalog mode at apply time.
 * - no hidden names -> groups (empty text);
 * - full text within catalogCharCap -> full;
 * - otherwise -> groups (never a names-only line: it measured larger than full).
 * Returns hiddenNames (all hidden names) and listedNames (names present in the text).
 */
export function chooseCatalogMode(names, { catalogCharCap = DEFAULT_CATALOG_CHAR_CAP } = {}) {
  const { list } = bucketNames(names)
  if (list.length === 0) {
    return { mode: 'groups', text: '', hiddenNames: [], listedNames: [], charCount: 0 }
  }
  const full = buildDirectory(list, { mode: 'full' })
  const fullChars = [...full].length
  if (fullChars <= catalogCharCap) {
    return { mode: 'full', text: full, hiddenNames: list, listedNames: list, charCount: fullChars }
  }
  const groups = buildDirectory(list, { mode: 'groups' })
  return {
    mode: 'groups',
    text: groups,
    hiddenNames: list,
    listedNames: [],
    charCount: [...groups].length,
  }
}
