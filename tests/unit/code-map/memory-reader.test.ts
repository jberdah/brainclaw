import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { defaultMemoryReader } from '../../../src/core/code-map/memory-reader.js';
import { saveState } from '../../../src/core/state.js';
import type { Constraint, Decision, PlanItem, State, Trap } from '../../../src/core/schema.js';
import { createTestWorkspace, type TestWorkspace } from '../../helpers/workspace.js';

const iso = (daysAgo: number): string => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const base = (id: string) => ({ id, text: `text of ${id}`, created_at: iso(2), author: 'agent', tags: [] });

const decision = (id: string, extra: Partial<Decision> = {}): Decision => ({ ...base(id), ...extra });
const constraint = (id: string, extra: Partial<Constraint> = {}): Constraint => ({ ...base(id), status: 'active', ...extra });
const trap = (id: string, extra: Partial<Trap> = {}): Trap => ({
  ...base(id), status: 'active', severity: 'high', visibility: 'shared', ...extra,
});
const plan = (id: string, status: PlanItem['status']): PlanItem => ({
  ...base(id), updated_at: iso(1), status, priority: 'medium', depends_on: [],
});

describe('code-map memory reader', () => {
  let workspace: TestWorkspace;

  beforeEach(() => { workspace = createTestWorkspace({ prefix: 'bclaw-memory-reader-' }); });
  afterEach(() => { workspace.cleanup(); });

  function read(state: Partial<State>): string[] {
    saveState({
      version: 1, write_version: 1, active_constraints: [], recent_decisions: [],
      known_traps: [], open_handoffs: [], plan_items: [], ...state,
    }, workspace.dir);
    return defaultMemoryReader({ cwd: workspace.dir }).map((item) => item.id).sort();
  }

  it('reads every record, not only the first page', () => {
    assert.equal(read({ known_traps: Array.from({ length: 60 }, (_, i) => trap(`trp_${i}`)) }).length, 60);
  });

  it('keeps only the records in force', () => {
    const ids = read({
      recent_decisions: [
        decision('dec_plain'), decision('dec_approved', { outcome: 'approved' }), decision('dec_rejected', { outcome: 'rejected' }),
      ],
      active_constraints: [
        constraint('cst_active'), constraint('cst_resolved', { status: 'resolved' }), constraint('cst_past', { expires_at: iso(1) }),
      ],
      known_traps: [
        trap('trp_active'), trap('trp_future', { expires_at: iso(-1) }), trap('trp_resolved', { status: 'resolved' }),
        trap('trp_expired', { status: 'expired' }), trap('trp_past', { expires_at: iso(1) }),
      ],
      plan_items: [
        plan('pln_todo', 'todo'), plan('pln_progress', 'in_progress'), plan('pln_blocked', 'blocked'),
        plan('pln_done', 'done'), plan('pln_dropped', 'dropped'),
      ],
    });
    assert.deepEqual(ids, [
      'cst_active', 'dec_approved', 'dec_plain', 'pln_blocked', 'pln_progress', 'pln_todo', 'trp_active', 'trp_future',
    ]);
  });

  it('keeps records written before provenance was tracked', () => {
    assert.deepEqual(read({ recent_decisions: [decision('dec_old', { provenance: { kind: 'legacy' } })] }), ['dec_old']);
  });
});
