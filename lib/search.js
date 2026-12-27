// Pure BM25 search layer for tool_search.
// Contract: docs/p2-tool-search-deferred-disclosure-design.md §6.1 (v1.1 revisions).
// Ported from probes/reference-search.mjs; no DSH/Cordis dependency so it can be
// exercised by plain `node --test` as well as imported by the Host plugin.
//
// Deliberate details from the v1.1 revision:
//   - groupOf() merges browser_* and dsh_browser_* into `browser`;
//   - query is NFKC-normalized, lower-cased and trimmed;
//   - DEFAULT_SYNONYMS has unique keys; analyzeQuery replaces the longest Chinese
//     phrase first and mapped phrases contribute no raw CJK bigrams;
//   - scoring: field weights name 6 / description 2 / params 1 / group 1,
//     BM25 k1=1.2 b=0.75; name-token hit bonus 8.0 × query term weight;
//     exact full name +12; prefix match (raw.length >= 3) +2;
//     ties sorted by name ascending;
//   - `availableNames` restricts the candidate set to the calling Agent's
//     inheritable tools (never return a hit the Agent cannot call);
//   - formatHits enforces summary length in code points, at most 24 args, and
//     the 8000-character response hard cap (drops hits from the tail and
//     adjusts remaining).

export const DEFAULT_SYNONYMS = Object.freeze({
  '看板': ['board', 'task'],
  '更新': ['update'],
  '状态': ['status'],
  '创建': ['create'],
  '新增': ['create', 'add'],
  '验收': ['acceptance', 'accept'],
  '签字': ['signoff', 'sign', 'off'],
  '提交': ['submit'],
  '卡片': ['task'],
  '任务': ['task'],
  '评论': ['comment'],
  '需求': ['requirement'],
  '交付物': ['artifact', 'deliverable'],
  '技能': ['skill'],
  '记忆': ['memory'],
  '定时': ['schedule'],
  '计划任务': ['schedule'],
  '浏览器': ['browser'],
  '点击': ['click'],
  '截图': ['screenshot'],
  '页面': ['page'],
  '快照': ['snapshot'],
  '网页': ['web', 'fetch'],
  '搜索': ['search'],
  '子代理': ['subagent'],
  '工作流': ['workflow'],
  '代理': ['agent'],
  '项目': ['project'],
  '版本': ['release'],
  '测试': ['test'],
  '缺陷': ['bug'],
  '删除': ['delete'],
  '列表': ['list'],
  '读取': ['read', 'get'],
  '写入': ['write'],
  '文件': ['file'],
  '终端': ['bash', 'shell'],
  '命令': ['command'],
  '插件': ['plugin'],
  '配置': ['config'],
  '工具': ['tool'],
})

export const DEFAULT_FIELD_WEIGHTS = Object.freeze({ name: 6, description: 2, params: 1, group: 1 })
export const DEFAULT_NAME_MATCH_BONUS = 8.0
export const DEFAULT_EXACT_NAME_BONUS = 12.0
export const DEFAULT_PREFIX_BONUS = 2.0
export const DEFAULT_MAX_ARGS = 24
export const DEFAULT_MAX_RESPONSE_CHARS = 8000

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u
const ID = /^[a-z0-9_-]+$/

export function normalizeText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
}

function pushCjk(run, out) {
  const chars = [...run]
  if (chars.length === 1) {
    out.push(chars[0])
    return
  }
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1])
}

/** Tokens for free text (descriptions / queries): ASCII words + CJK bigrams (unigram if length 1). */
export function tokenizeText(text) {
  const s = normalizeText(text)
  const out = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (CJK.test(ch)) {
      let j = i
      while (j < s.length && CJK.test(s[j])) j++
      pushCjk(s.slice(i, j), out)
      i = j
    } else if (/[a-z0-9]/.test(ch)) {
      let j = i
      while (j < s.length && /[a-z0-9]/.test(s[j])) j++
      out.push(s.slice(i, j))
      i = j
    } else {
      i++
    }
  }
  return out
}

/** Tokens for a tool / parameter identifier: full token + underscore/hyphen segments. */
export function tokenizeIdentifier(identifier) {
  const s = normalizeText(identifier)
  const out = []
  if (ID.test(s) && s.length > 0) out.push(s)
  for (const part of s.split(/[^a-z0-9]+/)) {
    if (part.length > 0) out.push(part)
  }
  return out
}

/**
 * Analyze a query into weighted terms. Longest-phrase-first synonym
 * replacement: a mapped Chinese phrase contributes its English expansion
 * (weight 1) and no raw CJK bigrams; unmatched text contributes ASCII words
 * and CJK bigrams (weight 1). `raw` is normalized and trimmed.
 */
export function analyzeQuery(query, synonyms = DEFAULT_SYNONYMS) {
  const raw = normalizeText(query).trim()
  const weights = new Map()
  const add = (term, w) => weights.set(term, (weights.get(term) ?? 0) + w)
  const synonymsRecord = synonyms && typeof synonyms === 'object' ? synonyms : {}
  const phrases = Object.keys(synonymsRecord)
    .map(k => [normalizeText(k), Array.isArray(synonymsRecord[k]) ? synonymsRecord[k] : []])
    .filter(([phrase, en]) => phrase.length > 0 && en.length > 0)
    .sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  let rest = ''
  let i = 0
  while (i < raw.length) {
    let matched = null
    if (CJK.test(raw[i])) {
      for (const [phrase, en] of phrases) {
        if (raw.startsWith(phrase, i)) {
          matched = [phrase, en]
          break
        }
      }
    }
    if (matched) {
      for (const enWord of matched[1]) for (const t of tokenizeText(enWord)) add(t, 1)
      rest += ' '
      i += matched[0].length
    } else {
      rest += raw[i]
      i += 1
    }
  }
  for (const t of tokenizeText(rest)) add(t, 1)
  return { raw, terms: [...weights.entries()].map(([term, weight]) => ({ term, weight })) }
}

export function paramNames(parameters) {
  const props = parameters && typeof parameters === 'object' ? parameters.properties : undefined
  return props && typeof props === 'object' ? Object.keys(props) : []
}

export function groupOf(name) {
  if (name.startsWith('studio_')) return 'studio'
  if (name.startsWith('dsh_browser_') || name.startsWith('browser_')) return 'browser'
  if (name.startsWith('memory_')) return 'memory'
  if (name.startsWith('timeline_')) return 'timeline'
  if (name.startsWith('schedule_')) return 'schedule'
  return 'other'
}

/**
 * Build an immutable-in-practice BM25 index over the hidden tools.
 * `tf` stores weighted term frequencies; `dl` is the weighted document length.
 * Zero-weight fields are omitted from the index entirely (useful for the N6
 * negative control and for callers that only want a subset of fields).
 */
export function buildIndex(tools, {
  k1 = 1.2,
  b = 0.75,
  fieldWeights = DEFAULT_FIELD_WEIGHTS,
} = {}) {
  const docs = []
  const df = new Map()
  for (const tool of tools) {
    const fields = {
      name: tokenizeIdentifier(tool.name),
      description: tokenizeText(tool.description ?? ''),
      params: paramNames(tool.parameters).flatMap(tokenizeIdentifier),
      group: tokenizeIdentifier(groupOf(tool.name)),
    }
    const tf = new Map()
    let dl = 0
    for (const [field, tokens] of Object.entries(fields)) {
      const w = Number(fieldWeights[field] ?? 0)
      if (!(w > 0)) continue
      dl += w * tokens.length
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + w)
    }
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
    docs.push({ name: tool.name, group: groupOf(tool.name), tf, dl, nameTokens: new Set(fields.name) })
  }
  const avgdl = docs.reduce((s, d) => s + d.dl, 0) / Math.max(1, docs.length)
  return { docs, df, N: docs.length, avgdl, k1, b }
}

/**
 * Score and rank hidden tools for `query`.
 * Options: limit (≤ caller's hard cap), group filter, synonyms, availableNames,
 * nameMatchBonus/exactNameBonus/prefixBonus. Returns {query,total,hits,remaining,terms}.
 */
export function search(index, query, {
  limit = 8,
  group,
  synonyms = DEFAULT_SYNONYMS,
  availableNames,
  nameMatchBonus = DEFAULT_NAME_MATCH_BONUS,
  exactNameBonus = DEFAULT_EXACT_NAME_BONUS,
  prefixBonus = DEFAULT_PREFIX_BONUS,
} = {}) {
  const { raw, terms } = analyzeQuery(query, synonyms)
  const { docs, df, N, avgdl, k1, b } = index
  const available = availableNames === undefined || availableNames === null
    ? null
    : availableNames instanceof Set
      ? availableNames
      : new Set(availableNames)
  const scored = []
  for (const doc of docs) {
    if (available !== null && !available.has(doc.name)) continue
    if (group !== undefined && doc.group !== group) continue
    let score = 0
    for (const { term, weight } of terms) {
      const tf = doc.tf.get(term) ?? 0
      if (tf === 0) continue
      const dfi = df.get(term) ?? 0
      const idf = Math.log(1 + (N - dfi + 0.5) / (dfi + 0.5))
      const norm = tf * (k1 + 1) / (tf + k1 * (1 - b + b * doc.dl / avgdl))
      score += weight * idf * norm
      // Name-token coverage bonus: per matching query term, scaled by its query weight.
      if (doc.nameTokens.has(term)) score += nameMatchBonus * weight
    }
    if (score <= 0) continue
    const qAsName = raw.replace(/\s+/g, '_')
    if (qAsName === doc.name) score += exactNameBonus
    else if (raw.length >= 3 && doc.name.startsWith(raw)) score += prefixBonus
    scored.push({ name: doc.name, score })
  }
  scored.sort((a, b2) => b2.score - a.score || (a.name < b2.name ? -1 : a.name > b2.name ? 1 : 0))
  const total = scored.length
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
  const hits = scored.slice(0, max)
  return { query: raw, total, hits, remaining: Math.max(0, total - hits.length), terms }
}

/** Collapse whitespace and clip to `maxChars` Unicode code points (ellipsis counts as one). */
export function summaryOf(tool, maxChars = 80) {
  const cleaned = String(tool?.description ?? '').replace(/\s+/g, ' ').trim()
  const limit = Math.floor(Number(maxChars))
  if (!(limit > 0)) return ''
  const chars = [...cleaned]
  return chars.length <= limit ? cleaned : chars.slice(0, limit - 1).join('') + '…'
}

function codePointLength(text) {
  return [...text].length
}

/**
 * Shape hits for the model-facing JSON response and enforce the response
 * budget. Only the returned hits are revealed by the caller.
 * `options` may be a number (backwards-compatible limit) or an object:
 * { limit, summaryChars, maxArgs, maxResponseChars, catalogByName }.
 */
export function formatHits(searchResult, catalogByName, options = {}) {
  const opts = typeof options === 'number' ? { limit: options } : (options ?? {})
  const {
    limit = 8,
    summaryChars = 80,
    maxArgs = DEFAULT_MAX_ARGS,
    maxResponseChars = DEFAULT_MAX_RESPONSE_CHARS,
  } = opts
  const map = catalogByName instanceof Map ? catalogByName : new Map(Object.entries(catalogByName ?? {}))
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
  const hits = searchResult.hits.slice(0, max).map(({ name }) => {
    const tool = map.get(name)
    return {
      name,
      summary: summaryOf(tool, summaryChars),
      args: paramNames(tool?.parameters).slice(0, Math.max(0, Math.floor(maxArgs))),
    }
  })
  const total = searchResult.total
  const build = () => ({
    query: searchResult.query,
    total,
    hits,
    remaining: Math.max(0, total - hits.length),
  })
  while (hits.length > 0 && codePointLength(JSON.stringify(build())) > maxResponseChars) hits.pop()
  return build()
}
