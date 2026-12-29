import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { executeMcpToolCall } from '../../src/commands/mcp.js';
import type { ContextResult } from '../../src/core/context.js';
import type { FacadeResponse } from '../../src/core/facade-schema.js';
import { loadConfig, saveConfig } from '../../src/core/config.js';
import { listClaims } from '../../src/core/claims.js';
import { loadAllSessions } from '../../src/core/identity.js';
import { openLoop } from '../../src/core/loops/index.js';
import type { PlanItem } from '../../src/core/schema.js';
import { mutateState } from '../../src/core/state.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

async function callTool(
  name: 'bclaw_loop' | 'bclaw_work',
  args: Record<string, unknown>,
  cwd: string,
): Promise<FacadeResponse> {
  const outcome = await executeMcpToolCall({ name, args, cwd });
  assert.equal(outcome.response.isError, false);
  return outcome.response.structuredContent as FacadeResponse;
}

describe('cross-project routing for facade tools', () => {
  let workspaceA: TestWorkspace;
  let workspaceB: TestWorkspace;
  let previousTestMode: string | undefined;
  let restoreCwd: (() => void) | undefined;

  beforeEach(() => {
    previousTestMode = process.env.BRAINCLAW_TEST_MODE;
    process.env.BRAINCLAW_TEST_MODE = '1';

    workspaceA = createTestWorkspace({
      prefix: 'bclaw-xroute-a-',
      projectName: 'project-a',
      projectId: 'prj_xroute_a',
      currentAgent: 'codex',
    });
    workspaceB = createTestWorkspace({
      prefix: 'bclaw-xroute-b-',
      projectName: 'project-b',
      projectId: 'prj_xroute_b',
      currentAgent: 'codex',
    });

    const configA = loadConfig(workspaceA.dir);
    configA.cross_project_links = [{ path: workspaceB.dir, name: 'project-b', role: 'publisher' }];
    saveConfig(configA, workspaceA.dir);
    restoreCwd = workspaceA.useCwd();
  });

  afterEach(() => {
    restoreCwd?.();
    workspaceB.cleanup();
    workspaceA.cleanup();
    if (previousTestMode === undefined) {
      delete process.env.BRAINCLAW_TEST_MODE;
      return;
    }
    process.env.BRAINCLAW_TEST_MODE = previousTestMode;
  });

  it('routes bclaw_loop and bclaw_work to project= target, while omitted project stays on caller cwd', async () => {
    const loopB = openLoop({ kind: 'research', title: 'target project loop', created_by: 'agt_b' }, workspaceB.dir);
    const routedLoopResponse = await callTool(
      'bclaw_loop',
      { intent: 'get', loop_id: loopB.id, project: 'project-b' },
      workspaceA.dir,
    );
    assert.equal(routedLoopResponse.status, 'ok');
    assert.equal((routedLoopResponse.result as { loop: { id: string } }).loop.id, loopB.id);

    const missingWithoutProject = await callTool(
      'bclaw_loop',
      { intent: 'get', loop_id: loopB.id },
      workspaceA.dir,
    );
    assert.equal(missingWithoutProject.status, 'error');
    assert.match(missingWithoutProject.error ?? '', /not_found/);

    const loopA = openLoop({ kind: 'research', title: 'source project loop', created_by: 'agt_a' }, workspaceA.dir);
    const localLoopResponse = await callTool(
      'bclaw_loop',
      { intent: 'get', loop_id: loopA.id },
      workspaceA.dir,
    );
    assert.equal(localLoopResponse.status, 'ok');
    assert.equal((localLoopResponse.result as { loop: { id: string } }).loop.id, loopA.id);

    const consultResponse = await callTool(
      'bclaw_work',
      { intent: 'consult', project: 'project-b', agent: 'codex' },
      workspaceA.dir,
    );
    assert.equal(consultResponse.status, 'ok');
    assert.ok(
      loadAllSessions(workspaceB.dir).some((session) => session.session_id === consultResponse.session_id),
      'project-routed consult session should be stored in B',
    );
    assert.equal(
      loadAllSessions(workspaceA.dir).some((session) => session.session_id === consultResponse.session_id),
      false,
      'project-routed consult session should not be stored in A',
    );

    const executeResponse = await callTool(
      'bclaw_work',
      { intent: 'execute', scope: 'src/target.ts', task: 'target claim', project: 'project-b', agent: 'codex' },
      workspaceA.dir,
    );
    assert.equal(executeResponse.status, 'ok');
    assert.equal(executeResponse.claim_status, 'created');
    const targetClaimId = executeResponse.side_effects[0]?.id;
    assert.ok(targetClaimId);
    assert.ok(
      listClaims(workspaceB.dir).some((claim) => claim.id === targetClaimId && claim.scope === 'src/target.ts'),
      'project-routed execute claim should be stored in B',
    );
    assert.equal(
      listClaims(workspaceA.dir).some((claim) => claim.id === targetClaimId),
      false,
      'project-routed execute claim should not be stored in A',
    );

    const localWorkResponse = await callTool(
      'bclaw_work',
      { intent: 'consult', agent: 'codex' },
      workspaceA.dir,
    );
    assert.equal(localWorkResponse.status, 'ok');
    assert.ok(
      loadAllSessions(workspaceA.dir).some((session) => session.session_id === localWorkResponse.session_id),
      'work without project should store its session in A',
    );
  });

  it('counts the items of a linked project and serves them on demand', async () => {
    const base = { author: 'codex', created_at: new Date().toISOString(), tags: [] };
    const intoA = path.relative(workspaceB.dir, path.join(workspaceA.dir, 'src', 'api.ts'));
    mutateState((state) => {
      state.recent_decisions.push(
        { ...base, id: 'dec_own_file', text: 'Same file name, other project', related_paths: ['src/api.ts'] },
        { ...base, id: 'dec_contract', text: 'We call api.ts with version 2', related_paths: [intoA] },
      );
      state.active_constraints.push({ ...base, id: 'cst_other', text: 'Ship on Monday', status: 'active' });
      state.plan_items.push(...Array.from({ length: 6 }, (_, i): PlanItem => ({
        ...base, id: `pln_${i}`, text: `Plan ${i}`, status: 'todo', priority: 'medium', depends_on: [], updated_at: base.created_at,
      } as PlanItem)));
    }, workspaceB.dir);
    const read = async (args: Record<string, unknown>) => {
      const outcome = await executeMcpToolCall({ name: 'bclaw_context', args, cwd: workspaceA.dir });
      assert.equal(outcome.response.isError, false);
      return outcome.response.structuredContent as unknown as ContextResult;
    };

    const local = await read({ kind: 'memory', path: 'src/api.ts' });
    assert.deepEqual(local.cross_project_items?.map((item) => item.id), ['dec_contract']);
    assert.deepEqual(local.omitted, [{
      what: 'items of the linked project project-b',
      count: 8,
      via: { tool: 'bclaw_context', args: { kind: 'memory', project: 'project-b' } },
    }]);

    // The call given returns them, and what it leaves out is read in that project too.
    const linked = await read(local.omitted![0].via.args);
    assert.deepEqual(linked.selected.map((item) => item.id).sort(), ['cst_other', 'dec_contract', 'dec_own_file']);
    assert.equal(linked.plan_summary?.length, 5);
    assert.deepEqual(linked.omitted, [{
      what: 'open plans', count: 1, via: { tool: 'bclaw_context', args: { kind: 'board', project: 'project-b' } },
    }]);
  });
});
