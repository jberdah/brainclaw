import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runContext } from '../../src/commands/context.js';
import { executeMcpToolCall } from '../../src/commands/mcp.js';
import { defaultConfig, saveConfig } from '../../src/core/config.js';
import { cutText, type ContextOmission, type ContextResult } from '../../src/core/context.js';
import type { FacadeResponse } from '../../src/core/facade-schema.js';
import { createInstruction } from '../../src/core/instructions.js';
import { ensureMemoryDir } from '../../src/core/io.js';
import { saveRuntimeNote } from '../../src/core/runtime.js';
import type { PlanItem } from '../../src/core/schema.js';
import { mutateState } from '../../src/core/state.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

const TARGET = 'src/billing/invoice.ts';
const LINKED = ['cst_linked', 'trp_linked'];

describe('context budget', () => {
  let workspace: TestWorkspace;
  let restoreCwd: (() => void) | undefined;

  beforeEach(() => {
    workspace = createTestWorkspace({ prefix: 'bclaw-budget-', projectId: 'prj_budget' });
    restoreCwd = workspace.useCwd();
    createInstruction('Read the memory first', { layer: 'global', author: 'seed' }, workspace.dir);
    fs.writeFileSync(path.join(workspace.dir, 'AGENTS.md'), '# Agent Rules\n\n- Prefer focused diffs\n', 'utf-8');
    const base = { author: 'seed', created_at: new Date().toISOString(), tags: [] };
    const long = 'What happened, at length. '.repeat(60);
    mutateState((state) => {
      state.active_constraints.push({ ...base, id: 'cst_linked', text: `Totals are integers. ${long}`, status: 'active', related_paths: [TARGET] });
      state.known_traps.push({ ...base, id: 'trp_linked', text: `Rounding twice. ${long}`, status: 'active', severity: 'high', visibility: 'shared', related_paths: ['src/billing/'] });
      state.recent_decisions.push(...Array.from({ length: 6 }, (_, i) => ({ ...base, id: `dec_${i}`, text: `invoice.ts and src/billing/invoice, case ${i}. ${long}` })));
      state.plan_items.push(...Array.from({ length: 3 }, (_, i) => ({
        ...base, id: `pln_${i}`, text: `Rewrite invoice.ts, part ${i}`, status: 'todo', priority: 'medium', depends_on: [], updated_at: base.created_at,
      } as PlanItem)));
    }, workspace.dir);
  });

  afterEach(() => {
    restoreCwd?.();
    workspace.cleanup();
  });

  async function call(name: string, args: Record<string, unknown>) {
    const { response } = await executeMcpToolCall({ name, args, cwd: workspace.dir });
    assert.equal(response.isError, false);
    return { size: JSON.stringify(response).length, body: response.structuredContent as Record<string, unknown> };
  }
  const readContext = async (args: Record<string, unknown> = {}) => {
    const { size, body } = await call('bclaw_context', { kind: 'memory', path: TARGET, ...args });
    return { size, body: body as unknown as ContextResult };
  };
  const left = (omitted: ContextOmission[] | undefined, what: string) => omitted?.find((entry) => entry.what.startsWith(what));

  it('leaves an answer that fits as it is', async () => {
    const free = await readContext();
    const roomy = await readContext({ maxChars: free.size + 1000 });
    assert.deepEqual(roomy.body.selected, free.body.selected);
    assert.equal(roomy.body.omitted, undefined);
  });

  for (const format of ['markdown', 'template', 'json']) {
    it(`fits the whole bclaw_context answer (${format}) and says what left`, async () => {
      const free = await readContext({ format });
      const tokens = 2500;
      assert.ok(free.size > 2 * tokens * 4, `the free answer must be far over the budget, got ${free.size}`);

      const { size, body } = await readContext({ format, budget_tokens: tokens });
      assert.ok(size <= tokens * 4, `${size} characters for a budget of ${tokens * 4}`);

      const ids = body.selected.map((item) => item.id);
      assert.deepEqual(ids.filter((id) => LINKED.includes(id)).sort(), LINKED, 'linked items stay longer than the others');
      assert.equal(body.resolved_instructions.length, 1);
      assert.equal(body.selected.length + (left(body.omitted, 'items over budget')?.count ?? 0), free.body.selected.length);
      assert.deepEqual(left(body.omitted, 'sections over budget')?.via, {
        tool: 'bclaw_context', args: { kind: 'memory', path: TARGET },
      });
      assert.ok(body.selected.every((item) => item.text.length <= 301 || !item.text_truncated));
    });
  }

  it('drops the linked items last, and never the best one', async () => {
    const kept = await Promise.all([20_000, 9_000, 6_000, 10].map(async (maxChars) =>
      (await readContext({ maxChars })).body.selected.map((item) => item.id)));
    for (const [index, ids] of kept.entries()) {
      if (ids.some((id) => id.startsWith('dec_'))) assert.ok(LINKED.every((id) => ids.includes(id)), `step ${index}: ${ids}`);
      if (ids.includes('trp_linked')) assert.ok(ids.includes('cst_linked'));
    }
    assert.deepEqual(kept.at(-1), ['cst_linked']);
  });

  it('gives a call that returns the items it dropped, whatever their number', async () => {
    const base = { author: 'seed', created_at: new Date().toISOString(), tags: [] };
    mutateState((state) => {
      state.recent_decisions.push(...Array.from({ length: 6 }, (_, i) => ({ ...base, id: `dec_more_${i}`, text: `invoice.ts, other case ${i}` })));
    }, workspace.dir);
    const free = await readContext({ maxItems: 20 });
    assert.ok(free.body.selected.length > 8, 'more than the default number of items');

    const { body } = await readContext({ maxItems: 20, maxChars: 10 });
    const { size, body: again } = await call('bclaw_context', left(body.omitted, 'items over budget')!.via.args);
    assert.ok(size > 10);
    assert.deepEqual((again as unknown as ContextResult).selected.map((item) => item.id), free.body.selected.map((item) => item.id));
  });

  it('never cuts a text in the middle of an emoji', () => {
    assert.equal(cutText('ab\u{1F534}cd', 3), 'ab…');
    assert.equal(cutText('ab\u{1F534}cd', 4), 'ab\u{1F534}…');
    assert.equal(cutText('ab\u{1F534}', 4), 'ab\u{1F534}');
  });

  it('says how to read a runtime note that was cut short', async () => {
    const text = `invoice.ts fails on night runs. ${'What happened, at length. '.repeat(60)}`;
    saveRuntimeNote({ id: 'rtn_long', agent: 'seed', project_id: 'prj_budget', text, created_at: new Date().toISOString(), tags: [], visibility: 'shared', note_type: 'observation' }, workspace.dir);
    const { body } = await readContext({ maxItems: 20, budget_tokens: 3000 });
    assert.ok(body.selected.find((item) => item.id === 'rtn_long')?.text_truncated);

    const args = left(body.omitted, 'texts cut short')!.via.args;
    assert.match(args.entity as string, /runtime_note for runtime/);
    const { body: note } = await call('bclaw_get', { entity: 'runtime_note', id: 'rtn_long' });
    assert.ok(JSON.stringify(note).includes(text.trim()));
  });

  it('never cuts the text of an item of a parent store, which bclaw_get does not read', async () => {
    const previousBoundary = process.env.BRAINCLAW_STORE_BOUNDARY;
    process.env.BRAINCLAW_STORE_BOUNDARY = workspace.dir;
    try {
      const app = path.join(workspace.dir, 'packages', 'app');
      fs.mkdirSync(app, { recursive: true });
      ensureMemoryDir(app);
      saveConfig(defaultConfig('app', { projectId: 'prj_app' }), app);
      for (const budget_tokens of [4000, 2500, 1000]) {
        const { response } = await executeMcpToolCall({ name: 'bclaw_context', args: { kind: 'memory', path: TARGET, budget_tokens }, cwd: app });
        const { selected } = response.structuredContent as unknown as ContextResult;
        assert.ok(selected.length > 0);
        assert.ok(selected.every((item) => item.inherited && !item.text_truncated && item.text.length > 1000), `budget ${budget_tokens}`);
      }
    } finally {
      if (previousBoundary === undefined) delete process.env.BRAINCLAW_STORE_BOUNDARY;
      else process.env.BRAINCLAW_STORE_BOUNDARY = previousBoundary;
    }
  });

  it('fits the whole bclaw_work answer, compact or full', async () => {
    const args = { intent: 'consult', scope: TARGET };
    await call('bclaw_work', args); // the first call of an agent carries its arrival digest
    for (const compact of [true, false]) {
      const free = await call('bclaw_work', { ...args, compact });
      const budget = Math.round(free.size * 0.8 / 4);
      const { size, body } = await call('bclaw_work', { ...args, compact, budget_tokens: budget });
      assert.ok(size <= budget * 4, `compact=${compact}: ${size} characters for a budget of ${budget * 4}`);
      const { result, next_actions, status } = body as unknown as FacadeResponse;
      const served = result as { scope_memory?: Array<{ id: string }>; selected?: Array<{ id: string }>; omitted?: ContextOmission[] };
      const ids = (served.scope_memory ?? served.selected ?? []).map((item) => item.id);
      assert.ok(LINKED.every((id) => ids.includes(id)), `compact=${compact}: ${ids}`);
      assert.ok(served.omitted?.length);
      assert.equal(status, 'ok');
      assert.ok(next_actions?.length);
    }
  });

  it('fits what the CLI prints', (t) => {
    const printed: string[] = [];
    t.mock.method(console, 'log', (line: string) => { printed.push(line); });
    runContext({ for: TARGET, cwd: workspace.dir, maxChars: 5000 });
    assert.ok(printed.join('\n').length <= 5000, `${printed.join('\n').length} characters`);
    assert.match(printed.join('\n'), /texts cut short/);
    assert.match(printed.join('\n'), /Rounding twice/);
  });
});
