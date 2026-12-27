// Host plugin entry for the Tool Search deferred-disclosure prototype (稿 A).
// Contract: docs/p2-tool-search-deferred-disclosure-design.md §3–§8, §12.
//
// MVP scope:
//   - registers one tool: tool_search (static names-only catalog in its description);
//   - per-Agent threshold gate (>64 extended tools OR >27,500 est. tokens OR
//     >15% × model context window), sticky once triggered;
//   - scoped agent.ctx.tools.restrict deny-mask: hide only the known extended
//     tools not yet revealed; core 9 + excludeTools + tool_search + revealed
//     tools (next step effect) stay visible. Tools outside this plugin's visible
//     registry universe (e.g. DSH control-plane tools such as goal/plugin
//     manager/schedule/subagent) are never named in the deny list and stay
//     visible — an allow-mask would silently hide them;
//   - optional includeAgentScoped: when true, the agent's own scoped tool
//     definitions (standard-preset workflow/schedule/subagent/... included)
//     join the catalog/search index and deny-mask universe. Without this the
//     plugin can only defer tools that appear in the unscoped registry.
//   - enabled:false / plugin unload restores full visibility (no persisted state);
//   - invoke is reserved and NOT registered (enableInvoke:true is rejected);
//   - no repair.js dead code, no session events, no files/profile writes.

import { defineTool } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import {
  CORE_TOOLS,
  OWN_TOOLS,
  DEFAULT_THRESHOLDS,
  DEFAULT_CATALOG_CHAR_CAP,
  chooseCatalogMode,
  evaluateThreshold,
  extendedTools,
  selectVisible,
} from './lib/threshold.js'
import {
  DEFAULT_SYNONYMS,
  DEFAULT_FIELD_WEIGHTS,
  DEFAULT_NAME_MATCH_BONUS,
  DEFAULT_EXACT_NAME_BONUS,
  DEFAULT_PREFIX_BONUS,
  buildIndex,
  formatHits,
  search,
} from './lib/search.js'

export const name = 'dsh-tool-search'
export const inject = ['tools']

// Read-only diagnostics for in-process tests/measurement scripts; not model-facing.
const debugByCtx = new WeakMap()
export function debugOf(ctxLike) {
  return ctxLike ? debugByCtx.get(ctxLike) : undefined
}

export const TOOL_SEARCH_DESCRIPTION_HEADER =
  'Discover and enable hidden tools. Search by tool name, description, or parameter keyword '
  + '(English or Chinese). Returns up to `limit` matching tools; every returned tool becomes '
  + 'callable from the next turn. Use `group` to restrict to one group.'

export const Config = z.object({
  enabled: z.boolean().default(true),
  includeAgentScoped: z.boolean().default(false),
  coreTools: z.any(),
  excludeTools: z.any(),
  maxResults: z.number().default(8),
  maxResultsLimit: z.number().default(20),
  summaryChars: z.number().default(80),
  maxResponseChars: z.number().default(8000),
  bm25: z.any(),
  fieldWeights: z.any(),
  nameMatchBonus: z.number().default(DEFAULT_NAME_MATCH_BONUS),
  exactNameBonus: z.number().default(DEFAULT_EXACT_NAME_BONUS),
  prefixBonus: z.number().default(DEFAULT_PREFIX_BONUS),
  synonyms: z.any(),
  thresholds: z.any(),
  catalogCharCap: z.number().default(DEFAULT_CATALOG_CHAR_CAP),
  enableInvoke: z.boolean().default(false),
})

/** Structured model-facing error for an unavailable search index (info.code preserved by the pipeline). */
export class SearchIndexUnavailableError extends HarnessError {
  constructor(detail = 'tool search index is unavailable') {
    super(detail, 'SEARCH_INDEX_UNAVAILABLE')
    this.name = 'SearchIndexUnavailableError'
  }
}

/** INVALID_ARGS error raised by our own range/unknown-field checks (defineTool raises ToolArgsError for types). */
export class SearchArgsError extends HarnessError {
  constructor(detail) {
    super(`invalid arguments: ${detail}`, 'INVALID_ARGS')
    this.name = 'SearchArgsError'
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function configError(message) {
  return new Error(`dsh-tool-search config: ${message}`)
}

function numberOption(value, key, { fallback, min = -Infinity, max = Infinity, integer = false }) {
  const v = value === undefined ? fallback : value
  if (typeof v !== 'number' || !Number.isFinite(v)) throw configError(`${key} must be a finite number`)
  if (integer && !Number.isInteger(v)) throw configError(`${key} must be an integer`)
  if (v < min) throw configError(`${key} must be >= ${min}`)
  if (v > max) throw configError(`${key} must be <= ${max}`)
  return v
}

function stringList(value, key, fallback) {
  const v = value === undefined ? fallback : value
  if (!Array.isArray(v) || v.some(item => typeof item !== 'string' || item.length === 0)) {
    throw configError(`${key} must be an array of non-empty strings`)
  }
  const own = new Set(OWN_TOOLS)
  if (v.some(item => own.has(item))) {
    throw configError(`${key} must not list plugin-owned tools (${OWN_TOOLS.join(', ')})`)
  }
  return [...new Set(v)]
}

/** Validate and fill defaults for the bundle config. Invalid config throws (plugin load fails). */
export function normalizeConfig(raw = {}) {
  if (!isPlainObject(raw)) throw configError('config must be an object')
  const enabled = raw.enabled === undefined ? true : raw.enabled
  if (typeof enabled !== 'boolean') throw configError('enabled must be a boolean')
  const includeAgentScoped = raw.includeAgentScoped === undefined ? false : raw.includeAgentScoped
  if (typeof includeAgentScoped !== 'boolean') throw configError('includeAgentScoped must be a boolean')

  const coreTools = stringList(raw.coreTools, 'coreTools', [...CORE_TOOLS])
  const excludeTools = stringList(raw.excludeTools, 'excludeTools', [])

  const maxResultsLimitRaw = numberOption(raw.maxResultsLimit, 'maxResultsLimit', { fallback: 20, min: 1, integer: true })
  const maxResultsLimit = Math.min(20, maxResultsLimitRaw)
  const maxResults = numberOption(raw.maxResults, 'maxResults', { fallback: 8, min: 1, max: 20, integer: true })
  const summaryChars = numberOption(raw.summaryChars, 'summaryChars', { fallback: 80, min: 1, max: 200, integer: true })
  const maxResponseChars = numberOption(raw.maxResponseChars, 'maxResponseChars', { fallback: 8000, min: 2000, max: 20000, integer: true })
  const catalogCharCap = numberOption(raw.catalogCharCap, 'catalogCharCap', { fallback: DEFAULT_CATALOG_CHAR_CAP, min: 1, integer: true })

  const bm25Raw = raw.bm25 === undefined ? {} : raw.bm25
  if (!isPlainObject(bm25Raw)) throw configError('bm25 must be an object')
  const bm25 = {
    k1: numberOption(bm25Raw.k1, 'bm25.k1', { fallback: 1.2, min: 0, max: 3 }),
    b: numberOption(bm25Raw.b, 'bm25.b', { fallback: 0.75, min: 0, max: 1 }),
  }

  const fwRaw = raw.fieldWeights === undefined ? {} : raw.fieldWeights
  if (!isPlainObject(fwRaw)) throw configError('fieldWeights must be an object')
  const fieldWeights = {}
  for (const key of ['name', 'description', 'params', 'group']) {
    fieldWeights[key] = numberOption(fwRaw[key], `fieldWeights.${key}`, { fallback: DEFAULT_FIELD_WEIGHTS[key], min: 0 })
  }

  const nameMatchBonus = numberOption(raw.nameMatchBonus, 'nameMatchBonus', { fallback: DEFAULT_NAME_MATCH_BONUS, min: 0 })
  const exactNameBonus = numberOption(raw.exactNameBonus, 'exactNameBonus', { fallback: DEFAULT_EXACT_NAME_BONUS, min: 0 })
  const prefixBonus = numberOption(raw.prefixBonus, 'prefixBonus', { fallback: DEFAULT_PREFIX_BONUS, min: 0 })

  let synonyms = DEFAULT_SYNONYMS
  if (raw.synonyms !== undefined) {
    if (!isPlainObject(raw.synonyms)) throw configError('synonyms must be an object mapping phrase -> string[]')
    const copy = {}
    for (const [phrase, expansions] of Object.entries(raw.synonyms)) {
      if (phrase.length === 0 || !Array.isArray(expansions) || expansions.some(item => typeof item !== 'string' || item.length === 0)) {
        throw configError('synonyms must be an object mapping phrase -> string[]')
      }
      copy[phrase] = [...expansions]
    }
    synonyms = copy
  }

  const thRaw = raw.thresholds === undefined ? {} : raw.thresholds
  if (!isPlainObject(thRaw)) throw configError('thresholds must be an object')
  const thresholds = {
    maxTools: numberOption(thRaw.maxTools, 'thresholds.maxTools', { fallback: DEFAULT_THRESHOLDS.maxTools, min: 0 }),
    maxTokens: numberOption(thRaw.maxTokens, 'thresholds.maxTokens', { fallback: DEFAULT_THRESHOLDS.maxTokens, min: 0 }),
    windowFraction: numberOption(thRaw.windowFraction, 'thresholds.windowFraction', { fallback: DEFAULT_THRESHOLDS.windowFraction, min: 0, max: 1 }),
    fallbackWindowTokens: numberOption(thRaw.fallbackWindowTokens, 'thresholds.fallbackWindowTokens', { fallback: DEFAULT_THRESHOLDS.fallbackWindowTokens, min: 1 }),
    charsPerToken: numberOption(thRaw.charsPerToken, 'thresholds.charsPerToken', { fallback: DEFAULT_THRESHOLDS.charsPerToken, min: Number.MIN_VALUE }),
  }
  if (!(thresholds.charsPerToken > 0)) throw configError('thresholds.charsPerToken must be > 0')

  const enableInvoke = raw.enableInvoke === undefined ? false : raw.enableInvoke
  if (typeof enableInvoke !== 'boolean') throw configError('enableInvoke must be a boolean')
  if (enableInvoke) {
    throw configError('enableInvoke is reserved and frozen for the MVP (default false); enabling it requires the §6.2 security gates and a new review')
  }

  return {
    enabled,
    includeAgentScoped,
    coreTools,
    excludeTools,
    maxResults: Math.min(maxResults, maxResultsLimit),
    maxResultsLimit,
    summaryChars,
    maxResponseChars,
    bm25,
    fieldWeights,
    nameMatchBonus,
    exactNameBonus,
    prefixBonus,
    synonyms,
    thresholds,
    catalogCharCap,
    enableInvoke: false,
  }
}

export function toolSearchDescription(catalogText) {
  return catalogText ? `${TOOL_SEARCH_DESCRIPTION_HEADER}\n${catalogText}` : TOOL_SEARCH_DESCRIPTION_HEADER
}

function validateSearchArgs(args, config) {
  if (!isPlainObject(args)) throw new SearchArgsError('arguments must be an object')
  for (const key of Object.keys(args)) {
    if (key !== 'query' && key !== 'limit' && key !== 'group') throw new SearchArgsError(`unknown argument "${key}"`)
  }
  if (typeof args.query !== 'string') throw new SearchArgsError('query is required and must be a string')
  const query = args.query.trim()
  const queryLength = [...query].length
  if (queryLength < 1 || queryLength > 256) throw new SearchArgsError('query must be 1–256 characters after trimming')
  let limit = config.maxResults
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > config.maxResultsLimit) {
      throw new SearchArgsError(`limit must be an integer between 1 and ${config.maxResultsLimit}`)
    }
    limit = args.limit
  }
  if (args.group !== undefined && typeof args.group !== 'string') throw new SearchArgsError('group must be a string')
  return { query, limit, group: args.group }
}

function errorText(error) {
  return String(error && error.message ? error.message : error)
}

/**
 * Apply the Host plugin.
 * Returns nothing; all resources are owned by ctx / ctx.effect and released on plugin unload.
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const logger = ctx.logger
  const log = (level, message) => {
    try {
      const fn = logger && typeof logger[level] === 'function' ? logger[level] : undefined
      if (fn) fn.call(logger, `[dsh-tool-search] ${message}`)
    } catch { /* logging must never break tools */ }
  }

  if (!config.enabled) {
    log('info', 'disabled by config (enabled:false): no tool registered, no mask installed')
    return
  }

  // ── frozen static catalog (deferred until startup ready or the first Agent; never redrawn on tools/change) ──
  // Plugin `apply` runs before some other providers register their tools, so reading
  // the registry here would freeze an incomplete catalog (real profile: 5/21).
  // Generate once when the profile is ready (appReady) or, in a minimal host
  // without appReady, when the first Agent is created; then freeze the bytes.
  let catalog = null
  let catalogEligible = false
  let catalogTrigger = ''
  let offAppReady = null
  let appReadyPresent = false
  let appReadyCommitted = false

  // ── plugin-local mutable state (all memory; released on unload) ──
  const states = new Map() // Agent -> state (agent/created..agent/disposed)
  let disposed = false
  let index = null
  let indexError = null
  let indexVersion = 0
  let catalogByName = new Map()
  // Agent-scoped definitions seen via ctx.tools.getAll(agent). The unscoped
  // registry misses standard-preset tools such as workflow/schedule/subagent.
  const agentDefsByName = new Map()
  let masksApplied = 0
  let handlingChange = false
  let pendingChange = false
  let suppressDepth = 0

  const readUnscopedNames = () => {
    try { return ctx.tools.getAll().map(tool => tool.name) } catch { return [] }
  }
  const readAgentDefs = (agent) => {
    try { return ctx.tools.getAll(agent) } catch (error) { log('warn', `tools.getAll(agent) failed: ${errorText(error)}`); return null }
  }
  const readKnownNames = (agent) => {
    try {
      const info = typeof ctx.tools.names === 'function' ? ctx.tools.names(agent) : undefined
      const known = info?.known
      if (known && typeof known[Symbol.iterator] === 'function') return new Set(known)
    } catch (error) {
      log('warn', `tools.names(agent) failed: ${errorText(error)}`)
    }
    return null
  }
  const sameNameSet = (a, b) => {
    if (a.length !== b.length) return false
    const set = new Set(a)
    for (const n of b) if (!set.has(n)) return false
    return true
  }

  function ensureCatalog(trigger) {
    if (catalog || disposed) return catalog
    try {
      const all = ctx.tools.getAll()
      const next = chooseCatalogMode(
        extendedTools(all, { coreTools: config.coreTools, excludeTools: config.excludeTools }).map(tool => tool.name),
        { catalogCharCap: config.catalogCharCap },
      )
      Object.freeze(next.hiddenNames)
      Object.freeze(next.listedNames)
      Object.freeze(next)
      catalog = next
      catalogTrigger = trigger
      toolSearch.description = toolSearchDescription(next.text)
      log('info', `catalog.frozen trigger=${trigger} catalogMode=${next.mode} hidden=${next.hiddenNames.length} listed=${next.listedNames.length} catalogChars=${next.charCount} listedEqualsHidden=${sameNameSet(next.listedNames, next.hiddenNames)}`)
      return next
    } catch (error) {
      log('warn', `catalog generation at ${trigger} failed (${errorText(error)}); will retry on next tools/change or agent activation`)
      return null
    }
  }

  // A host that provides a usable appReady service owns startup generation:
  // nothing else may freeze a partial catalog before onReady commits (B1).
  // Hosts without appReady fall back to first-Agent / existing-Agent timing.
  const canGenerateCatalog = () => !appReadyPresent || appReadyCommitted

  // includeAgentScoped: absorb the agent's own tool definitions into the
  // frozen catalog and search index. The appReady catalog only sees the
  // unscoped registry, so without this the deny-mask could never name the
  // standard preset's agent-scoped tools (and tool_search could not find them).
  function absorbAgentDefs(defs, trigger = 'agent-scope') {
    if (!config.includeAgentScoped) return
    let changed = false
    for (const tool of defs) {
      if (!agentDefsByName.has(tool.name)) {
        agentDefsByName.set(tool.name, tool)
        changed = true
      }
    }
    if (!changed) return
    if (catalog === null) ensureCatalog('before-agent-scope')
    const current = catalog ? catalog.hiddenNames : []
    const have = new Set(current)
    const missing = extendedTools(defs, {
      coreTools: config.coreTools,
      excludeTools: config.excludeTools,
    }).map(tool => tool.name).filter(name => !have.has(name))
    if (missing.length > 0) {
      const next = chooseCatalogMode([...current, ...missing], { catalogCharCap: config.catalogCharCap })
      Object.freeze(next.hiddenNames)
      Object.freeze(next.listedNames)
      Object.freeze(next)
      catalog = next
      catalogTrigger = trigger
      toolSearch.description = toolSearchDescription(next.text)
      log('info', `catalog.extended trigger=${trigger} catalogMode=${next.mode} hidden=${next.hiddenNames.length} listed=${next.listedNames.length} catalogChars=${next.charCount}`)
    }
    rebuildIndex()
  }

  function rebuildIndex() {
    try {
      const allByName = new Map()
      for (const tool of ctx.tools.getAll()) allByName.set(tool.name, tool)
      if (config.includeAgentScoped) {
        for (const [name, tool] of agentDefsByName) allByName.set(name, tool)
      }
      const hidden = extendedTools([...allByName.values()], { coreTools: config.coreTools, excludeTools: config.excludeTools })
        .map(tool => ({
          name: tool.name,
          description: tool.description ?? '',
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        }))
      const next = buildIndex(hidden, { k1: config.bm25.k1, b: config.bm25.b, fieldWeights: config.fieldWeights })
      index = next
      indexError = null
      catalogByName = new Map(hidden.map(tool => [tool.name, tool]))
      indexVersion += 1
    } catch (error) {
      index = null
      catalogByName = new Map()
      indexError = error
      log('warn', `index rebuild failed: ${errorText(error)}`)
    }
  }

  const makeState = () => ({
    activated: false,
    revealed: new Set(),
    availableCatalog: [],
    maskDispose: null,
    lastDenyKey: '',
    sharedUniverse: true,
    windowTokens: null,
    initialized: false,
    ptc: false,
    decision: null,
    reveals: 0,
  })

  function desiredDeny(state) {
    const visible = new Set(selectVisible({
      universeNames: state.availableCatalog,
      coreTools: config.coreTools,
      excludeTools: config.excludeTools,
      revealed: state.revealed,
      ownTools: OWN_TOOLS,
    }))
    if (config.includeAgentScoped) {
      // Agent-scoped universe: this is the same extended set that the
      // threshold gate priced (ctx.tools.getAll(agent)). Never deny run_code.
      return state.availableCatalog
        .filter(name => !visible.has(name) && name !== 'run_code')
        .sort()
    }
    // Deny only tools in the current unscoped hidden/extended universe that
    // should be hidden. Tools added after the frozen catalog (tools/change,
    // late appReady registrations) are included here even though they never
    // enter `catalog.hiddenNames`. Agent-local/control-plane tools that the
    // unscoped registry never lists (goal, plugin_manager, schedule, subagent,
    // ...) are absent from this set and therefore stay visible. An allow-list
    // would drop them silently.
    let unscopedHidden = new Set(catalog?.hiddenNames ?? [])
    try {
      for (const tool of extendedTools(ctx.tools.getAll(), {
        coreTools: config.coreTools,
        excludeTools: config.excludeTools,
      })) unscopedHidden.add(tool.name)
    } catch {
      // keep the catalog snapshot plus whatever the live unscoped registry did provide
    }
    return state.availableCatalog
      .filter(name => unscopedHidden.has(name) && !visible.has(name) && name !== 'run_code')
      .sort()
  }

  function applyMask(agent, state) {
    if (!state.activated || state.ptc || disposed) return { ok: true, changed: false }
    const deny = desiredDeny(state)
    const key = deny.join('\u0000')
    if (state.maskDispose && key === state.lastDenyKey) return { ok: true, changed: false }
    let dispose
    suppressDepth += 1
    try {
      dispose = agent.ctx.tools.restrict({ deny })
    } catch (error) {
      log('warn', `agent-scoped restrict failed (keeping previous mask): ${errorText(error)}`)
      return { ok: false, changed: false, error }
    } finally {
      suppressDepth -= 1
    }
    const old = state.maskDispose
    state.maskDispose = dispose
    state.lastDenyKey = key
    masksApplied += 1
    suppressDepth += 1
    try {
      if (old) old()
    } catch (error) {
      log('warn', `disposing previous mask failed: ${errorText(error)}`)
    } finally {
      suppressDepth -= 1
    }
    return { ok: true, changed: true }
  }

  function lookupWindowTokens(agent) {
    const fallback = config.thresholds.fallbackWindowTokens
    try {
      const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
      const provider = selection?.provider ?? agent?.options?.provider
      const model = selection?.model ?? selection?.id ?? selection?.modelId ?? agent?.options?.model
      const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
      if (provider && model && llm && typeof llm.resolveModelInfo === 'function') {
        return Promise.resolve(llm.resolveModelInfo(provider, model))
          .then(info => {
            const window = info?.context?.contextWindow
            return Number.isFinite(window) && window > 0 ? window : fallback
          })
          .catch(error => {
            log('warn', `resolveModelInfo failed, using fallback window ${fallback}: ${errorText(error)}`)
            return fallback
          })
      }
    } catch (error) {
      log('warn', `model window lookup failed, using fallback: ${errorText(error)}`)
    }
    return fallback
  }

  function evaluateForAgent(agent, state, windowTokens) {
    if (disposed || state.activated || state.ptc) return
    if (typeof windowTokens === 'number' && windowTokens > 0) state.windowTokens = windowTokens
    const defs = readAgentDefs(agent)
    if (defs === null) return
    const names = defs.map(tool => tool.name)
    state.availableCatalog = names
    state.sharedUniverse = sameNameSet(names, readUnscopedNames())
    // PTC root exposes only its program entry; restrict/SDK binding is not verified, so leave it untouched.
    if (names.length === 1 && names[0] === 'run_code') {
      state.ptc = true
      log('warn', 'PTC root detected; skipping threshold mask (native root only)')
      return
    }
    const windowTokensEffective = state.windowTokens ?? config.thresholds.fallbackWindowTokens
    const decision = evaluateThreshold(defs, {
      coreTools: config.coreTools,
      excludeTools: config.excludeTools,
      windowTokens: windowTokensEffective,
      thresholds: config.thresholds,
    })
    state.decision = decision
    state.initialized = true
    const agentId = agent?.session?.id ?? agent?.id ?? 'agent'
    log('info', `threshold.decision agent=${agentId} trigger=${decision.trigger} reasons=${JSON.stringify(decision.reasons)} extended=${decision.extendedCount} extendedTokens(est)=${decision.extendedTokens} windowTokens=${decision.windowTokens}`)
    if (!decision.trigger) return
    state.activated = true
    absorbAgentDefs(defs, 'agent-scope')
    applyMask(agent, state)
  }

  function initializeAgent(agent, state) {
    const maybeWindow = lookupWindowTokens(agent)
    if (typeof maybeWindow === 'number') {
      evaluateForAgent(agent, state, maybeWindow)
      return undefined
    }
    return maybeWindow.then(windowTokens => {
      if (states.get(agent) !== state) return
      evaluateForAgent(agent, state, windowTokens)
    })
  }

  function onAgentCreated(payload) {
    if (disposed) return undefined
    const agent = payload && payload.agent
    if (!agent || typeof agent !== 'object' || states.has(agent)) return undefined
    // Only minimal hosts without a usable appReady service generate here, before
    // the first Agent can assemble tools. With appReady present, an early
    // agent/created must wait for appReady commit (retried afterwards if the
    // first appReady generation failed).
    if (canGenerateCatalog()) {
      catalogEligible = true
      ensureCatalog('agent-created')
    }
    const state = makeState()
    states.set(agent, state)
    return initializeAgent(agent, state)
  }

  function onAgentDisposed(payload) {
    const agent = payload && payload.agent
    const state = agent ? states.get(agent) : undefined
    if (!state) return
    states.delete(agent)
    state.lastDenyKey = ''
    try { state.maskDispose?.() } catch (error) { log('warn', `disposing mask on agent/disposed failed: ${errorText(error)}`) }
    state.maskDispose = null
  }

  function refreshAll() {
    if (catalogEligible && !catalog && canGenerateCatalog()) ensureCatalog('tools-change-retry')
    rebuildIndex()
    const unscopedNames = readUnscopedNames()
    const unscopedSet = new Set(unscopedNames)
    for (const [agent, state] of [...states.entries()]) {
      if (states.get(agent) !== state) continue
      if (state.ptc) continue
      if (!state.activated) {
        evaluateForAgent(agent, state)
        continue
      }
      let next
      const knownNow = readKnownNames(agent)
      if (config.includeAgentScoped) {
        // The agent-scoped universe is the defs seen at activation plus any
        // names the registry still knows about. Do not drop masked names:
        // readAgentDefs(agent) only returns the currently visible subset.
        const visibleDefs = readAgentDefs(agent)
        const visibleNow = new Set(visibleDefs ? visibleDefs.map(tool => tool.name) : [])
        next = [...new Set([...state.availableCatalog, ...visibleNow, ...(knownNow ?? [])])]
      } else if (state.sharedUniverse) {
        const union = new Set([...state.availableCatalog, ...unscopedNames])
        next = [...union].filter(name => unscopedSet.has(name) || (knownNow !== null && knownNow.has(name)))
      } else {
        // Scoped Agent whose pre-mask view differed from the unscoped view: keep
        // names that still exist globally, are still registered for this Agent,
        // or are currently visible. Union the currently visible tools so a tool
        // registered after the initial evaluation (e.g. a late plugin row) can
        // enter the universe and be masked/revealed like a startup tool.
        const visibleDefs = readAgentDefs(agent)
        const visibleNow = new Set(visibleDefs ? visibleDefs.map(tool => tool.name) : [])
        next = [...new Set([
          ...state.availableCatalog.filter(name => unscopedSet.has(name) || visibleNow.has(name) || (knownNow !== null && knownNow.has(name))),
          ...visibleNow,
        ])]
      }
      state.availableCatalog = next
      const nextSet = new Set(next)
      for (const name of [...state.revealed]) if (!nextSet.has(name)) state.revealed.delete(name)
      applyMask(agent, state)
    }
  }

  function onToolsChange() {
    if (disposed) return
    if (suppressDepth > 0 || handlingChange) {
      pendingChange = true
      return
    }
    handlingChange = true
    try {
      let guard = 0
      do {
        pendingChange = false
        refreshAll()
        guard += 1
      } while (pendingChange && guard < 16)
    } catch (error) {
      log('warn', `tools/change refresh failed: ${errorText(error)}`)
    } finally {
      handlingChange = false
    }
  }

  // ── one tool: tool_search (static catalog embedded in description) ──
  const toolSearch = defineTool({
    name: 'tool_search',
    description: toolSearchDescription(catalog ? catalog.text : ''),
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Keywords: tool name, capability, or parameter.',
      },
      limit: {
        type: 'integer',
        description: 'Max matches to return (1-20, default 8).',
      },
      group: {
        type: 'string',
        description: 'Optional group filter from the directory.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          total: { type: 'integer', required: true },
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                summary: { type: 'string', required: true },
                args: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
          remaining: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const validated = validateSearchArgs(args, config)
      if (index === null) {
        throw new SearchIndexUnavailableError(
          indexError ? `tool search index is unavailable: ${errorText(indexError)}` : 'tool search index is unavailable',
        )
      }
      const agent = exec && exec.agent
      let state = agent ? states.get(agent) : undefined
      if (agent && !state) {
        state = makeState()
        states.set(agent, state)
        evaluateForAgent(agent, state, lookupWindowTokens(agent))
      }
      let result
      let formatted
      try {
        result = search(index, validated.query, {
          limit: validated.limit,
          group: validated.group,
          synonyms: config.synonyms,
          availableNames: state ? state.availableCatalog : undefined,
          nameMatchBonus: config.nameMatchBonus,
          exactNameBonus: config.exactNameBonus,
          prefixBonus: config.prefixBonus,
        })
        formatted = formatHits(result, catalogByName, {
          limit: validated.limit,
          summaryChars: config.summaryChars,
          maxResponseChars: config.maxResponseChars,
          maxArgs: 24,
        })
      } catch (error) {
        log('warn', `search failed: ${errorText(error)}`)
        throw new SearchIndexUnavailableError(`tool search failed: ${errorText(error)}`)
      }
      if (state && agent) {
        const available = new Set(state.availableCatalog)
        let changed = false
        for (const hit of formatted.hits) {
          if (available.has(hit.name) && !state.revealed.has(hit.name)) {
            state.revealed.add(hit.name)
            state.reveals += 1
            changed = true
          }
        }
        // Retry a previously failed mask even when no new name was revealed.
        if (state.activated && !state.ptc) applyMask(agent, state)
        if (changed) {
          log('info', `tool_search revealed=${formatted.hits.map(hit => hit.name).join(',')} totalRevealed=${state.revealed.size}`)
        }
      }
      return formatted
    },
  })

  function cleanup() {
    disposed = true
    for (const [agent, state] of [...states.entries()]) {
      states.delete(agent)
      state.lastDenyKey = ''
      try { state.maskDispose?.() } catch { /* best-effort restore on unload */ }
      state.maskDispose = null
    }
  }

  // Resolve appReady BEFORE registering agent handlers or enumerating existing
  // Agents (B1): a real profile provides appReady and must only generate the
  // catalog when onReady commits (the whole tree and every tool provider is
  // mounted). A host without a usable appReady service keeps the fallback path.
  try {
    const appReady = typeof ctx.get === 'function' ? ctx.get('appReady') : undefined
    if (appReady && typeof appReady.onReady === 'function') {
      appReadyPresent = true
      offAppReady = appReady.onReady(() => {
        appReadyCommitted = true
        if (disposed) return
        catalogEligible = true
        ensureCatalog('app-ready')
      })
    }
  } catch (error) {
    appReadyPresent = false
    appReadyCommitted = false
    offAppReady = null
    log('warn', `appReady subscription failed (${errorText(error)}); catalog will be generated on first agent activation`)
  }

  ctx.on('agent/created', onAgentCreated)
  ctx.on('agent/disposed', onAgentDisposed)
  ctx.on('tools/change', onToolsChange)
  ctx.tools.register(toolSearch)
  ctx.effect(function* () {
    yield () => {
      cleanup()
      if (typeof offAppReady === 'function') {
        try { offAppReady() } catch { /* best-effort */ }
        offAppReady = null
      }
    }
  }, 'dsh-tool-search cleanup')

  // Registering tool_search already emitted tools/change; rebuild once defensively in case no event fired.
  rebuildIndex()

  // Cover Agents that existed before this plugin loaded (best effort; agent/created covers later ones).
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    const live = registry && typeof registry.list === 'function' ? registry.list() : []
    if (live.length > 0 && canGenerateCatalog()) {
      catalogEligible = true
      ensureCatalog('plugin-load-existing-agent')
    }
    for (const agent of live) {
      if (disposed || states.has(agent)) continue
      const state = makeState()
      states.set(agent, state)
      const pending = initializeAgent(agent, state)
      if (pending && typeof pending.catch === 'function') pending.catch(error => log('warn', `initializing existing agent failed: ${errorText(error)}`))
    }
  } catch (error) {
    log('warn', `enumerating existing agents failed: ${errorText(error)}`)
  }

  const catalogView = catalog ?? { mode: 'pending', text: '', hiddenNames: [], listedNames: [], charCount: 0 }
  log('info', `registered tool_search: catalogMode=${catalogView.mode} hidden=${catalogView.hiddenNames.length} listed=${catalogView.listedNames.length} catalogChars=${catalogView.charCount} indexDocs=${index ? index.N : 0} indexVersion=${indexVersion}`)

  debugByCtx.set(ctx, () => {
    const current = catalog ?? { mode: 'pending', text: '', hiddenNames: [], listedNames: [], charCount: 0 }
    return {
      catalogReady: catalog !== null,
      catalogTrigger,
      appReadyPresent,
      appReadyCommitted,
      catalogMode: current.mode,
      catalogChars: current.charCount,
      catalogText: current.text,
      hiddenNames: [...current.hiddenNames],
      listedNames: [...current.listedNames],
      indexDocs: index ? index.N : 0,
      indexVersion,
      masksApplied,
      states: new Map(states),
    }
  })
}
