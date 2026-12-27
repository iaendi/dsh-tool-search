# dsh-tool-search

Deferred tool disclosure for DeepSeek Harness. The plugin registers one
`tool_search` tool and hides extended tools above a threshold until they are
discovered.

## Behavior

- The per-Agent threshold triggers when more than 64 extended tools, more than
  27,500 estimated tokens, or more than 15% of the model context window would
  be exposed. Activation is sticky once triggered.
- `tool_search` searches tool names, descriptions, and parameter names with
  BM25-style ranking. It supports an optional `group` filter and returns tool
  names, short summaries, and argument names.
- Hits are revealed monotonically and become callable on the next model step.
  Removing the plugin restores the full tool set.
- Core tools, configured exclusions, `tool_search` itself, and tool definitions
  scoped directly to the Agent remain visible. Set `includeAgentScoped: true`
  to include the Agent's own scoped definitions in the catalog, search index,
  and deny-mask universe.
- Catalog generation waits for DSH's `appReady` signal (or first Agent
  activation in minimal hosts) and then freezes the directory. Tools registered
  later remain searchable and can still be revealed.
- `enableInvoke` is reserved and must remain `false`.
- State is in memory only; disabling or unloading the plugin leaves no
  persisted mask or catalog.

## Install

```bash
dsh plugin add github:iaendi/dsh-tool-search
```

## Configuration

The main tunables are:

- `thresholds.maxTools` (default `64`), `thresholds.maxTokens` (default
  `27500`), and `thresholds.windowFraction` (default `0.15`).
- `coreTools` and `excludeTools`, which are always visible and never enter the
  hidden universe.
- `includeAgentScoped` (default `false`) to include Agent-scoped definitions.
- `maxResults` (default `8`, capped at `20`), `summaryChars` (default `80`), and
  `maxResponseChars` (default `8000`).
- `bm25`, `fieldWeights`, `nameMatchBonus`, `exactNameBonus`, `prefixBonus`, and
  `synonyms` for ranking.

See `index.js` for the complete schema and validation.

## Development

```bash
npm test
```

The tests use Node's built-in test runner and bundled fixtures.
