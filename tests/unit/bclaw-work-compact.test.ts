import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { executeMcpToolCall } from '../../src/commands/mcp.js';
import { registerAgentIdentity } from '../../src/core/agent-registry.js';
import { defaultConfig, saveConfig } from '../../src/core/config.js';
import type { FacadeResponse } from '../../src/core/facade-schema.js';
import { ensureMemoryDir } from '../../src/core/io.js';
import type { PlanItem } from '../../src/core/schema.js';
import { mutateState } from '../../src/core/state.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

interface CompactResult {
  context_schema: string;
  profile: string;
  memory_version: string;
  memory_density: string;
  context_diff: {
    summary: string;
    counts: Record<string, number>;
    changed_items?: Array<{ section: string; id: string; text: string }>;
  } | null;
  scope_memory: Array<{ id: string; label?: string; kind: string; text: string; inherited?: boolean }>;
  plan_summary: Array<{ id: string; short_label: string; status: string; plan_id?: string }>;
  omitted?: Array<{ what: string; count: number; via: { tool: string; args: Record<string, unknown> } }>;
  stale_warnings: Array<{ id: string; entity: string; text: string; age_days: number }>;
  workflow_hints: string[];
  claim_conflicts: unknown[];
  open_work: unknown;
  _compact: true;
  _full_context_hint: string;
}

async function callWork(
  workspace: TestWorkspace,
  args: Record<string, unknown>,
): Promise<FacadeResponse> {
  const outcome = await executeMcpToolCall({
    name: 'bclaw_work',
    args,
    cwd: workspace.dir,
  });

  assert.equal(outcome.response.isError, false);
  return outcome.response.structuredContent as FacadeResponse;
}

describe('bclaw_work compact mode', () => {
  let workspace: TestWorkspace;
  let previousTestMode: string | undefined;
  let restoreCwd: (() => void) | undefined;

  beforeEach(() => {
    previousTestMode = process.env.BRAINCLAW_TEST_MODE;
    process.env.BRAINCLAW_TEST_MODE = '1';
    workspace = createTestWorkspace({
      prefix: 'bclaw-work-compact-',
      currentAgent: 'codex',
    });
    restoreCwd = workspace.useCwd();
  });

  afterEach(() => {
    restoreCwd?.();
    workspace.cleanup();
    if (previousTestMode === undefined) {
      delete process.env.BRAINCLAW_TEST_MODE;
      return;
    }
    process.env.BRAINCLAW_TEST_MODE = previousTestMode;
  });

  it('defaults to compact mode (compact not specified)', async () => {
    const response = await callWork(workspace, {
      intent: 'consult',
    });

    assert.equal(response.status, 'ok');
    const result = response.result as CompactResult | null;
    if (result !== null) {
      assert.equal(result._compact, true, 'result should be in compact mode');
      assert.ok(result._full_context_hint, 'should include hint for full payload');
      // Compact result should NOT have `selected` (the full context items array)
      assert.equal('selected' in result, false, 'compact result must not contain selected[]');
    }
  });

  it('compact mode payload is small', async () => {
    const response = await callWork(workspace, {
      intent: 'consult',
      compact: true,
    });

    assert.equal(response.status, 'ok');
    const serialized = JSON.stringify(response);
    // Compact payload should be well under 5000 chars even with metadata
    assert.ok(
      serialized.length < 5000,
      `Compact payload should be < 5000 chars, got ${serialized.length}`,
    );
  });

  it('compact:false returns full context result', async () => {
    const response = await callWork(workspace, {
      intent: 'consult',
      compact: false,
    });

    assert.equal(response.status, 'ok');
    const result = response.result as Record<string, unknown> | null;
    if (result !== null) {
      // Full result should have `selected` array (from ContextResult)
      assert.ok('selected' in result, 'full result should contain selected[]');
      // Should NOT have compact marker
      assert.equal('_compact' in result, false, 'full result should not be marked compact');
    }
  });

  it('side effects are identical in compact and non-compact execute', async () => {
    const compactResponse = await callWork(workspace, {
      intent: 'execute',
      scope: 'src/test-compact.ts',
      compact: true,
    });

    // Register a second agent to avoid claim reuse
    workspace.registerAgent('claude-code');

    const fullResponse = await callWork(workspace, {
      intent: 'execute',
      scope: 'src/test-full.ts',
      compact: false,
      agent: 'claude-code',
    });

    // Both should produce claims
    assert.equal(compactResponse.status, 'ok');
    assert.equal(fullResponse.status, 'ok');
    assert.ok(
      compactResponse.claim_status === 'created' || compactResponse.claim_status === 'existing',
      'compact execute should create/reuse claim',
    );
    assert.ok(
      fullResponse.claim_status === 'created' || fullResponse.claim_status === 'existing',
      'full execute should create/reuse claim',
    );
    // Both should have session_id
    assert.ok(typeof compactResponse.session_id === 'string' && compactResponse.session_id.length > 0);
    assert.ok(typeof fullResponse.session_id === 'string' && fullResponse.session_id.length > 0);
    // Side effects structure should match (both have claim side effect)
    assert.equal(compactResponse.side_effects.length, 1);
    assert.equal(fullResponse.side_effects.length, 1);
    assert.equal(compactResponse.side_effects[0].entity, 'claim');
    assert.equal(fullResponse.side_effects[0].entity, 'claim');
  });

  it('compact result caps plan_summary to 5 items', async () => {
    const response = await callWork(workspace, {
      intent: 'consult',
      compact: true,
    });

    assert.equal(response.status, 'ok');
    const result = response.result as CompactResult | null;
    if (result !== null) {
      assert.ok(Array.isArray(result.plan_summary), 'plan_summary should be an array');
      assert.ok(result.plan_summary.length <= 5, 'plan_summary should be capped at 5');
    }
  });

  it('compact projection no longer drops context_diff (pln#390 regression)', async () => {
    for (const intent of ['consult', 'resume', 'review'] as const) {
      const response = await callWork(workspace, { intent, compact: true });
      assert.equal(response.status, 'ok');
      const result = response.result as CompactResult | null;
      if (result !== null) {
        assert.ok(
          'context_diff' in result,
          `compact result for intent=${intent} must carry the context_diff key`,
        );
        if (result.context_diff) {
          assert.ok(typeof result.context_diff.summary === 'string');
          assert.ok((result.context_diff.changed_items ?? []).length <= 5, 'changed_items trimmed to top 5');
        }
      }
    }
  });

  it('serves in one line each what memory says about the scope, and nothing else', async () => {
    const base = { created_at: new Date().toISOString(), author: 'seed', tags: [] };
    const scope = 'src/billing/invoice.ts';
    const longText = `Rounding happens once, in the total.\n${'Detail of the incident. '.repeat(30)}`;
    mutateState((state) => {
      state.known_traps.push(
        { ...base, id: 'trp_linked', short_label: 'trp#7', text: longText, status: 'active', severity: 'high', visibility: 'shared', related_paths: [scope] },
        { ...base, id: 'trp_resolved', text: 'Old invoice.ts bug', status: 'resolved', severity: 'high', visibility: 'shared' },
        { ...base, id: 'trp_other', text: 'The mail queue drops messages', status: 'active', severity: 'high', visibility: 'shared' },
      );
      state.active_constraints.push(
        { ...base, id: 'cst_named', short_label: 'cst#2', text: 'invoice.ts never talks to the network', status: 'active', created_at: '2020-01-01T00:00:00.000Z' },
        { ...base, id: 'cst_other', text: 'Reply in English', status: 'active' },
      );
      state.recent_decisions.push(
        ...Array.from({ length: 3 }, (_, i) => ({ ...base, id: `dec_${i}`, text: `Decision ${i}`, related_paths: ['src/billing/'] })),
      );
    }, workspace.dir);

    const response = await callWork(workspace, { intent: 'consult', scope });
    const result = response.result as CompactResult;

    assert.deepEqual(result.scope_memory.map((item) => item.id), ['trp_linked', 'dec_0', 'dec_1', 'dec_2', 'cst_named']);
    assert.deepEqual(result.scope_memory.find((item) => item.id === 'cst_named'), {
      id: 'cst_named', label: 'cst#2', kind: 'constraint', text: 'invoice.ts never talks to the network',
    });
    assert.match(result.scope_memory[0].text, /^Rounding happens once, in the total\. Detail/);
    assert.ok(result.scope_memory[0].text.length <= 161 && result.scope_memory[0].text.endsWith('…'));

    assert.equal(result.omitted, undefined);
    const read = response.next_actions?.find((action) => action.tool === 'bclaw_get');
    const full = await executeMcpToolCall({ name: 'bclaw_get', args: read!.args as Record<string, unknown>, cwd: workspace.dir });
    assert.ok(JSON.stringify(full.response).includes(JSON.stringify(longText.slice(0, 400)).slice(1, -1)));
  });

  it('gives the places to the linked items, and a call that reads all of them', async () => {
    const base = { created_at: new Date().toISOString(), author: 'seed', tags: [] };
    const scope = 'src/billing/invoice.ts';
    const linked = Array.from({ length: 12 }, (_, i) => `trp_${i}`);
    mutateState((state) => {
      state.known_traps.push(...linked.map((id) => ({
        ...base, id, text: `Trap ${id}`, status: 'active' as const, severity: 'high' as const, visibility: 'shared' as const, related_paths: [scope],
      })));
      state.active_constraints.push({ ...base, id: 'cst_named', text: 'invoice.ts never talks to the network', status: 'active' });
      state.recent_decisions.push({ ...base, id: 'dec_named', text: 'invoice.ts and src/billing/invoice stay small' });
    }, workspace.dir);

    const result = (await callWork(workspace, { intent: 'consult', scope })).result as CompactResult;
    assert.equal(result.scope_memory.length, 6);
    assert.ok(result.scope_memory.every((item) => item.kind === 'trap'));

    const [more] = result.omitted!;
    assert.equal(more.what, 'other items linked to this scope');
    assert.equal(more.count, 6);
    const rest = await executeMcpToolCall({ name: more.via.tool, args: more.via.args, cwd: workspace.dir });
    const read = (rest.response.structuredContent as { selected: Array<{ id: string }> }).selected.map((item) => item.id);
    assert.deepEqual(read.sort(), linked.sort());
  });

  it('shows the plan being claimed from the first call, and counts the others', async () => {
    const plan = (id: string) => ({
      id, text: `Plan ${id}`, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      author: 'seed', status: 'todo', priority: 'medium', tags: [], depends_on: [],
    } as PlanItem);
    mutateState((state) => { state.plan_items.push(plan('pln_target'), plan('pln_other')); }, workspace.dir);

    const response = await callWork(workspace, { intent: 'execute', scope: 'src/billing/invoice.ts', planId: 'pln_target' });
    const result = response.result as CompactResult;
    assert.deepEqual(result.plan_summary.map((item) => item.id), ['pln_target']);
    assert.deepEqual(result.omitted, [{ what: 'open plans', count: 1, via: { tool: 'bclaw_context', args: { kind: 'board' } } }]);
  });

  it('shows the plan being claimed even to a profile without plans', async () => {
    registerAgentIdentity({ agentName: 'codex', contextProfile: 'copilot', cwd: workspace.dir });
    mutateState((state) => {
      state.plan_items.push({
        id: 'pln_target', text: 'Plan', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        author: 'seed', status: 'todo', priority: 'medium', tags: [], depends_on: [],
      } as PlanItem);
    }, workspace.dir);
    const response = await callWork(workspace, { intent: 'execute', scope: 'src/billing/invoice.ts', planId: 'pln_target' });
    assert.deepEqual((response.result as CompactResult).plan_summary.map((item) => item.id), ['pln_target']);
  });

  it('gives the whole text of an item of a parent store, which bclaw_get does not read', async () => {
    const previousBoundary = process.env.BRAINCLAW_STORE_BOUNDARY;
    process.env.BRAINCLAW_STORE_BOUNDARY = workspace.dir;
    try {
      const app = path.join(workspace.dir, 'packages', 'app');
      fs.mkdirSync(app, { recursive: true });
      ensureMemoryDir(app);
      saveConfig(defaultConfig('app', { projectId: 'prj_app' }), app);
      const base = { created_at: new Date().toISOString(), author: 'seed', tags: [] };
      const text = `invoice.ts and src/billing/invoice round once. ${'Detail of the incident. '.repeat(30)}`.trim();
      mutateState((state) => { state.active_constraints.push({ ...base, id: 'cst_parent', text, status: 'active' }); }, workspace.dir);
      const work = async () => {
        const { response } = await executeMcpToolCall({ name: 'bclaw_work', args: { intent: 'consult', scope: 'src/billing/invoice.ts' }, cwd: app });
        const { result, next_actions } = response.structuredContent as FacadeResponse;
        return { lines: (result as CompactResult).scope_memory, read: next_actions?.find((action) => action.tool === 'bclaw_get')?.args };
      };

      assert.deepEqual(await work(), {
        lines: [{ id: 'cst_parent', label: undefined, kind: 'constraint', text, inherited: true }],
        read: undefined,
      });

      mutateState((state) => { state.active_constraints.push({ ...base, id: 'cst_own', text: 'invoice.ts is generated', status: 'active' }); }, app);
      const { lines, read } = await work();
      assert.deepEqual(lines.map((item) => item.id), ['cst_parent', 'cst_own']);
      assert.deepEqual(read, { entity: 'constraint', id: 'cst_own' });
    } finally {
      if (previousBoundary === undefined) delete process.env.BRAINCLAW_STORE_BOUNDARY;
      else process.env.BRAINCLAW_STORE_BOUNDARY = previousBoundary;
    }
  });

  it('serves no filler when nothing in memory names the scope', async () => {
    mutateState((state) => {
      state.known_traps.push({
        id: 'trp_other', text: 'The mail queue drops messages', status: 'active', severity: 'high', visibility: 'shared',
        created_at: new Date().toISOString(), author: 'seed', tags: [],
      });
    }, workspace.dir);

    const response = await callWork(workspace, { intent: 'consult', scope: 'src/billing/invoice.ts' });
    assert.deepEqual((response.result as CompactResult).scope_memory, []);
    assert.ok(!response.next_actions?.some((action) => action.tool === 'bclaw_get'));
  });

  it('compact result caps stale_warnings to 3 items', async () => {
    const response = await callWork(workspace, {
      intent: 'consult',
      compact: true,
    });

    assert.equal(response.status, 'ok');
    const result = response.result as CompactResult | null;
    if (result !== null) {
      assert.ok(Array.isArray(result.stale_warnings), 'stale_warnings should be an array');
      assert.ok(result.stale_warnings.length <= 3, 'stale_warnings should be capped at 3');
    }
  });

  it('proposes bclaw_create(entity=plan) in next_actions when memory is empty', async () => {
    // pln#556 step 5 / 2026-06-10 front-door audit: the bootstrap hint
    // covers vision; an empty store also needs a *work* affordance so the
    // agent does not consult, see nothing, and stop.
    const response = await callWork(workspace, { intent: 'consult' });
    assert.equal(response.status, 'ok');
    const createPlanHint = (response.next_actions ?? []).find(
      (entry) => entry.tool === 'bclaw_create' && (entry.args as { entity?: string })?.entity === 'plan',
    );
    assert.ok(createPlanHint, `expected a bclaw_create(entity='plan') hint, got ${JSON.stringify(response.next_actions)}`);

    // Contract: the hint must use the canonical bclaw_create shape (data:{text}),
    // NOT the rejected input:{title,steps} — and the EXACT args it returns must be
    // executable (trp_dfb58908: a fresh agent following next_actions failed on its
    // first write). Executing a hand-built copy would pass even if the hint were
    // wrong, so we run createPlanHint.args verbatim (Codex review of #85).
    const hintArgs = createPlanHint!.args as { entity?: string; data?: { text?: unknown }; input?: unknown };
    assert.ok(hintArgs.data && typeof hintArgs.data === 'object', 'create hint must carry a `data` object');
    assert.equal(hintArgs.input, undefined, 'create hint must NOT use the rejected `input` shape');
    assert.ok(
      typeof hintArgs.data.text === 'string' && (hintArgs.data.text as string).length > 0,
      'create hint data.text must be a non-empty string',
    );

    const created = await executeMcpToolCall({
      name: createPlanHint!.tool,
      args: createPlanHint!.args as Record<string, unknown>,
      cwd: workspace.dir,
    });
    assert.equal(created.response.isError, false, `executing the onboarding create hint AS-IS must succeed, got ${JSON.stringify(created.response)}`);
  });
});
