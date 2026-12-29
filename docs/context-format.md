# Context Format

`brainclaw context` (CLI) and `bclaw_context` (MCP) expose a versioned public contract for agent consumers.

Current version: `1.3`

## Stable top-level fields

- `context_schema`
- `digest`
- `memory_density`
- `bootstrap_available`
- `derived_signals`
- `execution_context`
- `agent_tooling`
- `scoped_activity`
- `context_diff`
- `selected`
- `plan_summary`
- `omitted`

## Compatibility policy

- Additive changes bump the minor version.
- Breaking changes bump the major version.
- Fields listed above are treated as public and stable for agent consumers.
- Future enrichments should prefer optional fields over reshaping existing ones.

## `1.3` changes over `1.2`

- Open plans are listed in `plan_summary`, no longer in `selected`.
- With a target, `selected` holds only what concerns it, so it can be short or empty. `cross_project_items` follows the same rule.
- New optional fields: `omitted`, `text_truncated` and `inherited` (see Semantics).
- A budget covers the whole response, not only the items.

## `1.2` additions over `1.1`

- `context_diff` is available for session-aware deltas through `brainclaw context --since-session` (CLI) and `bclaw_context(kind="delta", since=<session_id>)` (MCP).
- `context_schema: 1.2` is emitted across JSON, markdown, template, and MCP structured content.

## `1.1` additions over `1.0`

- `context_schema` is now explicitly surfaced in markdown and template renders.
- `agent_tooling` includes `agents_rules`.
- `agent_tooling.skills[]` includes bounded capability markers:
  - `scripts_present`
  - `references_present`
  - `assets_present`
- `agent_tooling.mcp_servers[]` includes:
  - `availability`
  - `source`

## Semantics

- `execution_context` and `agent_tooling` are opportunistic and may be omitted when not useful.
- `derived_signals` are non-canonical bootstrap hints, not accepted project memory.
- `agent_tooling` inventories local capabilities and constraints; it does not imply project decisions.
- `selected` ranks knowledge and signals. With a target, it holds only the items linked to it by path, which come first, those naming it in their text or tags, and the constraints without related paths. Open plans are listed apart in `plan_summary` (at most 5: the plans you work on first, then those naming the target).
- `omitted` says what was left out: `{ what, count, via }`, where `via` is the call that reads it. For a linked project, that call returns the best items first: add `maxItems` for more.
- A budget (`budget_tokens`, `maxChars`, `--max-chars`) covers the whole response. The end of long texts leaves first (`text_truncated`), then the optional sections, the plans and open work, and last the items, from the last one up. Instructions, warnings and the best item always stay, so a very small budget can be exceeded.
- `inherited` marks an item of a store above this one. `bclaw_get` does not read it, so its text is never cut.
