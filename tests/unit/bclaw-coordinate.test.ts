import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoordinateRequestSchema } from '../../src/core/facade-schema.js';
import { loadConfig as loadProjectConfig, saveConfig as saveProjectConfig } from '../../src/core/config.js';
import { getSpawnableAgents } from '../../src/core/agent-capability.js';
import { ALL_TOOLS, executeMcpToolCall } from '../../src/commands/mcp.js';
import { findLatestAgentRunForAssignment, transitionAgentRun } from '../../src/core/agentruns.js';
import { listAssignments, loadAssignment } from '../../src/core/assignments.js';
import { listClaims, saveClaim } from '../../src/core/claims.js';
import { readInbox } from '../../src/core/messaging.js';
import { getReservation, listReservations, deriveTurnId } from '../../src/core/loops/attempt-reservation.js';
import { listLoops } from '../../src/core/loops/store.js';
import type { FacadeResponse } from '../../src/core/facade-schema.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

describe('model selection — CLI/MCP parity (pln#520/#606)', () => {
  interface ToolDescriptor { name: string; inputSchema: { properties?: Record<string, { type?: string }> } }
  const findTool = (name: string) =>
    (ALL_TOOLS as readonly ToolDescriptor[]).find((t) => t.name === name);

  it('bclaw_dispatch inputSchema exposes a string `model` (mirrors CLI `dispatch run --model`)', () => {
    const tool = findTool('bclaw_dispatch');
    assert.ok(tool, 'bclaw_dispatch must be registered');
    assert.equal(tool.inputSchema.properties?.model?.type, 'string');
  });

  it('bclaw_coordinate inputSchema exposes a string `model` (agent-facing spawn facade)', () => {
    const tool = findTool('bclaw_coordinate');
    assert.ok(tool, 'bclaw_coordinate must be registered');
    assert.equal(tool.inputSchema.properties?.model?.type, 'string');
  });
});

describe('bclaw_coordinate — schema', () => {
  it('parses valid assign params', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
      task: 'Implement feature X',
      scope: 'src/feature-x',
      targetAgents: ['claude-code', 'codex'],
    });
    assert.ok(result.success);
    assert.equal(result.data.intent, 'assign');
    assert.deepEqual(result.data.targetAgents, ['claude-code', 'codex']);
  });

  it('parses valid consult params without targetAgents', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'consult',
      task: 'What is the best approach for auth?',
    });
    assert.ok(result.success);
    assert.equal(result.data.intent, 'consult');
    assert.equal(result.data.targetAgents, undefined);
  });

  it('parses valid review params with scope', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'review',
      task: 'Review PR #42',
      scope: 'src/auth',
    });
    assert.ok(result.success);
    assert.equal(result.data.intent, 'review');
    assert.equal(result.data.scope, 'src/auth');
  });

  it('parses valid reroute params', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'reroute',
      task: 'Reassign auth work',
      scope: 'src/auth',
      targetAgents: ['opencode'],
    });
    assert.ok(result.success);
    assert.equal(result.data.intent, 'reroute');
  });

  it('parses valid summarize params with threadId', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'summarize',
      task: 'Summarize review discussion',
      threadId: 'thread-abc-123',
    });
    assert.ok(result.success);
    assert.equal(result.data.threadId, 'thread-abc-123');
  });

  it('rejects unknown intent', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'unknown_intent',
      task: 'do something',
    });
    assert.ok(!result.success);
    assert.ok(result.error.message.includes('invalid_enum_value') || result.error.issues.length > 0);
  });

  it('rejects missing task field', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
    });
    assert.ok(!result.success);
  });

  it('rejects missing intent field', () => {
    const result = CoordinateRequestSchema.safeParse({
      task: 'do something',
    });
    assert.ok(!result.success);
  });

  it('accepts constraints as arbitrary record', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
      task: 'Deploy backend',
      constraints: { deadline: '2026-04-10', reviewRequired: true },
    });
    assert.ok(result.success);
    assert.deepEqual(result.data.constraints, { deadline: '2026-04-10', reviewRequired: true });
  });

  it('parses a model override for CLI/MCP parity (pln#520/#606)', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
      task: 'Implement feature X',
      targetAgents: ['codex'],
      model: 'gpt-5-codex',
    });
    assert.ok(result.success);
    assert.equal(result.data.model, 'gpt-5-codex');
  });

  it('rejects an empty model string', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
      task: 'do something',
      model: '',
    });
    assert.ok(!result.success);
  });

  it('leaves model undefined when omitted (falls back to the agent profile default)', () => {
    const result = CoordinateRequestSchema.safeParse({ intent: 'assign', task: 'no model' });
    assert.ok(result.success);
    assert.equal(result.data.model, undefined);
  });

  it('coerces allow_dirty string "true"/"false" to boolean and preserves real booleans (trp#371)', () => {
    const asStringTrue = CoordinateRequestSchema.safeParse({ intent: 'review', task: 'r', allow_dirty: 'true' });
    assert.ok(asStringTrue.success);
    assert.equal(asStringTrue.data.allow_dirty, true);

    const asStringFalse = CoordinateRequestSchema.safeParse({ intent: 'review', task: 'r', allow_dirty: 'false' });
    assert.ok(asStringFalse.success);
    assert.equal(asStringFalse.data.allow_dirty, false);

    const asBool = CoordinateRequestSchema.safeParse({ intent: 'review', task: 'r', allow_dirty: true });
    assert.ok(asBool.success);
    assert.equal(asBool.data.allow_dirty, true);

    const absent = CoordinateRequestSchema.safeParse({ intent: 'review', task: 'r' });
    assert.ok(absent.success);
    assert.equal(absent.data.allow_dirty, undefined);
  });
});

describe('bclaw_coordinate — scope-aware dirty-tree guard (trp#371 Tier 2)', () => {
  // End-to-end wiring of the guard through executeMcpToolCall. The full
  // allow/warn/block decision matrix is unit-tested with a mocked git runner
  // in dirty-scope.test.ts; here we only exercise the safe paths that don't
  // spawn a worktree (consult is exempt; block returns before claim/worktree
  // creation) so the test never leaves worktree debris on disk.
  let workspace: TestWorkspace;
  let restoreCwd: (() => void) | undefined;
  let prevTestMode: string | undefined;
  let prevNoSpawn: string | undefined;

  function git(...args: string[]) {
    return spawnSync('git', ['-C', workspace.dir, ...args], { encoding: 'utf8' });
  }

  beforeEach(() => {
    prevTestMode = process.env.BRAINCLAW_TEST_MODE;
    prevNoSpawn = process.env.BRAINCLAW_NO_SPAWN;
    process.env.BRAINCLAW_TEST_MODE = '1';
    process.env.BRAINCLAW_NO_SPAWN = '1';
    workspace = createTestWorkspace({ prefix: 'bclaw-coordinate-dirty-', currentAgent: 'claude-code' });
    workspace.registerAgent('codex');
    restoreCwd = workspace.useCwd();
    // Commit a clean baseline so later edits surface as specific TRACKED paths
    // (untracked dirs collapse in porcelain output, which would make the
    // scoped intersection non-deterministic). .brainclaw/ is gitignored so the
    // coordination store never pollutes the probe — mirroring real projects.
    fs.writeFileSync(path.join(workspace.dir, '.gitignore'), '.brainclaw/\nnode_modules/\n');
    fs.mkdirSync(path.join(workspace.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace.dir, 'src', 'feature.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(workspace.dir, 'README.md'), '# baseline\n');
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'baseline');
  });

  afterEach(() => {
    restoreCwd?.();
    workspace.cleanup();
    if (prevTestMode === undefined) delete process.env.BRAINCLAW_TEST_MODE;
    else process.env.BRAINCLAW_TEST_MODE = prevTestMode;
    if (prevNoSpawn === undefined) delete process.env.BRAINCLAW_NO_SPAWN;
    else process.env.BRAINCLAW_NO_SPAWN = prevNoSpawn;
  });

  function dispatch(extra: Record<string, unknown>) {
    return executeMcpToolCall({
      name: 'bclaw_coordinate',
      args: { task: 'do the work', targetAgents: ['codex'], autoExecute: false, ...extra },
      cwd: workspace.dir,
    });
  }

  it('does NOT guard consult — no worktree is spawned, so dirt is irrelevant', async () => {
    fs.writeFileSync(path.join(workspace.dir, 'README.md'), '# dirty out-of-scope edit\n');
    const res = await dispatch({ intent: 'consult', task: 'advise on X' });
    assert.notEqual(res.response.isError, true);
    assert.doesNotMatch(JSON.stringify(res.response), /dirty_working_tree/);
  });

  it('blocks assign when an uncommitted file OVERLAPS the resolved scope', async () => {
    fs.writeFileSync(path.join(workspace.dir, 'src', 'feature.ts'), 'export const x = 2; // edited\n');
    const res = await dispatch({ intent: 'assign', scope: 'src/feature.ts' });
    assert.equal(res.response.isError, true);
    assert.match(JSON.stringify(res.response), /dirty_working_tree/);
    // No worktree was created because the guard returned first.
    assert.equal(listClaims(workspace.dir).filter((c) => c.status === 'active').length, 0);
  });

  it('blocks assign when the scope is not resolvable to paths and the tree is dirty', async () => {
    fs.writeFileSync(path.join(workspace.dir, 'README.md'), '# dirty\n');
    const res = await dispatch({ intent: 'assign', scope: 'pln#520' });
    assert.equal(res.response.isError, true);
    assert.match(JSON.stringify(res.response), /dirty_working_tree/);
  });

  // NOTE: the scope-aware ALLOW path (dirty file OUT of scope → proceed) and the
  // allow_dirty → warn downgrade are intentionally NOT exercised end-to-end here:
  // a proceeding assign calls createCoordinatorClaim → createWorktree, which would
  // leave a real worktree under ~/.brainclaw/worktrees on disk. Those paths are
  // covered in dirty-scope.test.ts with a mocked git runner (no real worktree).
});

describe('bclaw_coordinate — assign without targetAgents uses getSpawnableAgents', () => {
  it('getSpawnableAgents returns CLI-spawnable agents', () => {
    const spawnable = getSpawnableAgents();
    assert.ok(Array.isArray(spawnable));
    assert.ok(spawnable.length > 0, 'at least one spawnable agent must exist');
    for (const entry of spawnable) {
      assert.ok(typeof entry.name === 'string', 'each entry has a name');
      assert.ok(typeof entry.template.command === 'string', 'each entry has a command template');
      assert.ok(typeof entry.template.binary === 'string', 'each entry has a binary');
    }
  });

  it('getSpawnableAgents includes known CLI agents', () => {
    const spawnable = getSpawnableAgents();
    const names = spawnable.map((a) => a.name);
    // claude-code, codex, opencode are CLI-spawnable in profiles
    assert.ok(names.includes('claude-code'), 'claude-code should be spawnable');
    assert.ok(names.includes('codex'), 'codex should be spawnable');
  });

  it('CoordinateRequestSchema without targetAgents signals fallback to getSpawnableAgents', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'assign',
      task: 'Build the widget',
    });
    assert.ok(result.success);
    // targetAgents undefined → handler falls back to getSpawnableAgents()
    assert.equal(result.data.targetAgents, undefined);
    const spawnable = getSpawnableAgents();
    assert.ok(spawnable.length > 0, 'fallback list is non-empty');
  });
});

// ── Side-effect regression tests ─────────────────────────────

interface CoordinateResult extends FacadeResponse {
  result: Record<string, unknown>;
}

async function coordinate(
  workspace: TestWorkspace,
  args: Record<string, unknown>,
): Promise<CoordinateResult> {
  const outcome = await executeMcpToolCall({
    name: 'bclaw_coordinate',
    args,
    cwd: workspace.dir,
  });
  assert.equal(outcome.response.isError, false, `Tool error: ${JSON.stringify(outcome.response)}`);
  return outcome.response.structuredContent as unknown as CoordinateResult;
}

async function loopTool(
  workspace: TestWorkspace,
  args: Record<string, unknown>,
): Promise<CoordinateResult> {
  const outcome = await executeMcpToolCall({
    name: 'bclaw_loop',
    args,
    cwd: workspace.dir,
  });
  assert.equal(outcome.response.isError, false, `Tool error: ${JSON.stringify(outcome.response)}`);
  return outcome.response.structuredContent as unknown as CoordinateResult;
}

describe('bclaw_coordinate — side effects', () => {
  let workspace: TestWorkspace;
  let previousTestMode: string | undefined;
  let restoreCwd: (() => void) | undefined;

  let previousNoSpawn: string | undefined;
  let codexAgentId: string;

  beforeEach(() => {
    previousTestMode = process.env.BRAINCLAW_TEST_MODE;
    previousNoSpawn = process.env.BRAINCLAW_NO_SPAWN;
    process.env.BRAINCLAW_TEST_MODE = '1';
    process.env.BRAINCLAW_NO_SPAWN = '1';
    workspace = createTestWorkspace({
      prefix: 'bclaw-coordinate-fx-',
      currentAgent: 'claude-code',
    });
    codexAgentId = workspace.registerAgent('codex').agent_id;
    workspace.registerAgent('github-copilot');
    restoreCwd = workspace.useCwd();
  });

  afterEach(() => {
    restoreCwd?.();
    workspace.cleanup();
    if (previousTestMode === undefined) delete process.env.BRAINCLAW_TEST_MODE;
    else process.env.BRAINCLAW_TEST_MODE = previousTestMode;
    if (previousNoSpawn === undefined) delete process.env.BRAINCLAW_NO_SPAWN;
    else process.env.BRAINCLAW_NO_SPAWN = previousNoSpawn;
  });

  // ── assign ──────────────────────────────────────────────

  describe('intent=assign', () => {
    it('creates a claim and writes an inbox message for the target agent', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Refactor delivery module',
        scope: 'src/core/delivery.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      assert.equal(response.status, 'ok');
      assert.equal(response.intent, 'assign');

      // Claim created
      const claims = listClaims(workspace.dir).filter(c => c.status === 'active');
      assert.equal(claims.length, 1);
      assert.equal(claims[0].agent, 'codex');
      assert.equal(claims[0].scope, 'src/core/delivery.ts');

      // Inbox message written
      const inbox = readInbox({ agent: 'codex' }, workspace.dir);
      assert.ok(inbox.messages.length >= 1, 'Expected at least 1 inbox message');
      const assignMsg = inbox.messages.find(m => m.type === 'assign');
      assert.ok(assignMsg, 'Expected an assign message');
      assert.equal(assignMsg.from, 'claude-code');
      assert.equal(assignMsg.to, 'codex');
      assert.ok(assignMsg.text.includes('Refactor delivery module'));
      // Brief should contain claim reference and assignment header
      assert.ok(assignMsg.text.includes('pre-claimed by coordinator'), 'Brief should mention pre-claimed scope');
      assert.ok(assignMsg.text.includes('# Assignment:'), 'Brief should have assignment header');
      assert.ok(assignMsg.assignment_id, 'assign message should carry assignment_id');
      assert.equal(assignMsg.payload?.assignment_id, assignMsg.assignment_id, 'payload should carry matching assignment_id');
      assert.equal(claims[0].assignment_id, assignMsg.assignment_id, 'claim should link to assignment');
      const assignment = loadAssignment(assignMsg.assignment_id!, workspace.dir);
      assert.equal(assignment?.status, 'offered');
      assert.equal(assignment?.message_id, assignMsg.id);
      const run = findLatestAgentRunForAssignment(assignMsg.assignment_id!, workspace.dir);
      assert.equal(run?.transport, 'manual_command');
      assert.equal(run?.status, 'waiting_input');
      assert.equal(run?.message_id, assignMsg.id);
    });

    it('returns delivery_plan with channel=inbox and command hints', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Fix the bug',
        scope: 'src/core/bug.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      const result = response.result;
      assert.ok(Array.isArray(result.delivery_plan), 'Expected delivery_plan array');
      const plan = (result.delivery_plan as Array<Record<string, unknown>>)[0];
      assert.equal(plan.channel, 'inbox');
      assert.equal(plan.agent, 'codex');
      assert.ok(typeof plan.message_id === 'string', 'Expected message_id');

      assert.ok(Array.isArray(result.commands), 'Expected commands array');
    });

    it('injects the requested model into the spawn command (CLI/MCP parity, pln#520/#606)', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Refactor with an explicit model',
        scope: 'src/core/model-target.ts',
        targetAgents: ['codex'],
        model: 'gpt-5-codex',
        agent: 'claude-code',
        autoExecute: false,
      });

      assert.equal(response.status, 'ok');
      const commands = response.result.commands as Array<{ agent: string; command: string }>;
      const codexCmd = commands.find((c) => c.agent === 'codex');
      assert.ok(codexCmd, 'expected a command hint for codex');
      // codex declares model_flag → `codex exec --model gpt-5-codex …`
      assert.match(codexCmd.command, /--model/);
      assert.match(codexCmd.command, /gpt-5-codex/);
    });

    it('omits --model from the spawn command when no model is requested (no profile default)', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Refactor with the template default model',
        scope: 'src/core/model-default.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        autoExecute: false,
      });

      const commands = response.result.commands as Array<{ agent: string; command: string }>;
      const codexCmd = commands.find((c) => c.agent === 'codex');
      assert.ok(codexCmd, 'expected a command hint for codex');
      assert.doesNotMatch(codexCmd.command, /--model/);
    });

    it('warns on duplicate assignment for same scope', async () => {
      await coordinate(workspace, {
        intent: 'assign',
        task: 'First assignment',
        scope: 'src/core/dup.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });
      const firstClaim = listClaims(workspace.dir).filter(c => c.status === 'active')[0];

      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Second assignment',
        scope: 'src/core/dup.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      assert.ok(response.warnings.length > 0, 'Expected duplicate-assignment warning');
      const warningText = response.warnings.join(' ');
      assert.ok(
        warningText.includes('already_assigned') || warningText.includes('already_claimed'),
        `Expected warning about duplicate, got: ${warningText}`,
      );

      const activeClaims = listClaims(workspace.dir).filter(c => c.status === 'active');
      assert.equal(activeClaims.length, 1, 'Should reuse the existing claim instead of creating a second one');
      assert.equal(activeClaims[0].id, firstClaim.id, 'Should keep the original claim id');

      const deliveryPlan = response.result.delivery_plan as Array<Record<string, unknown>>;
      assert.equal(deliveryPlan[0]?.claim_id, firstClaim.id, 'delivery_plan should point at the reused claim');

      const claimEffects = response.side_effects.filter(e => e.entity === 'claim');
      assert.equal(claimEffects.length, 1, 'Expected one claim side effect entry');
      assert.equal(claimEffects[0]?.action, 'reuse', 'Duplicate assign should report claim reuse');
    });

    /** Calls assign, expects a refusal, and proves that the store did not change. */
    async function refusedAssign(targetAgents: string[] | undefined, scope: string) {
      const snapshot = () => ({
        claims: listClaims(workspace.dir),
        assignments: listAssignments(workspace.dir),
        inboxes: ['codex', 'github-copilot', 'claude-code']
          .map((agent) => readInbox({ agent }, workspace.dir).messages.map((m) => m.id)),
      });
      const before = snapshot();
      const outcome = await executeMcpToolCall({
        name: 'bclaw_coordinate',
        args: { intent: 'assign', task: 'Take over the module', scope, targetAgents, agent: 'claude-code' },
        cwd: workspace.dir,
      });
      assert.equal(outcome.response.isError, true, JSON.stringify(outcome.response));
      assert.deepEqual(snapshot(), before, 'a refused assign must leave no claim, assignment or message');
      return (outcome.response.structuredContent as {
        error: {
          kind: string; message: string;
          details: { existing_claim_id?: string; next_actions: Array<{ tool: string; args: Record<string, unknown> }> };
        };
      }).error;
    }

    /** Assigns `scope` to codex and makes its run look like a worker that lives as long as this test. */
    async function assignToLiveCodex(scope: string) {
      await coordinate(workspace, { intent: 'assign', task: 'Job one', scope, targetAgents: ['codex'], agent: 'claude-code' });
      const claim = listClaims(workspace.dir).find((c) => c.status === 'active')!;
      const run = findLatestAgentRunForAssignment(claim.assignment_id!, workspace.dir)!;
      transitionAgentRun(run.id, 'running', { pid: process.pid }, workspace.dir);
      return { claim, run };
    }

    it('refuses a scope that another agent holds, and the proposed reroute works', async () => {
      const scope = 'src/core/held.ts';
      await coordinate(workspace, { intent: 'assign', task: 'First', scope, targetAgents: ['codex'], agent: 'claude-code' });
      const held = listClaims(workspace.dir).find((c) => c.status === 'active')!;

      const error = await refusedAssign(['github-copilot'], scope);
      assert.equal(error.kind, 'scope_already_claimed');
      assert.ok(error.message.includes('codex') && error.message.includes(held.id), error.message);
      assert.equal(error.details.existing_claim_id, held.id);

      const [inspect, reroute] = error.details.next_actions;
      assert.deepEqual([inspect.tool, inspect.args], ['bclaw_dispatch_status', { target_id: held.assignment_id }]);
      assert.equal(reroute.args.intent, 'reroute');
      await coordinate(workspace, { ...reroute.args, agent: 'claude-code' });
      const active = listClaims(workspace.dir).filter((c) => c.status === 'active');
      assert.deepEqual(active.map((c) => [c.agent, c.scope]), [['github-copilot', scope]]);
      const brief = readInbox({ agent: 'github-copilot' }, workspace.dir).messages.find((m) => m.type === 'assign');
      assert.ok(brief?.text.includes('# Assignment: Take over the module'), 'the new worker gets the work that was asked for');
    });

    it('does not propose a reroute while the holder may be at work', async () => {
      const { claim } = await assignToLiveCodex('src/live.ts');
      const error = await refusedAssign(['github-copilot'], 'src/live.ts');
      assert.equal(error.kind, 'scope_already_claimed');
      assert.deepEqual(
        error.details.next_actions.map((a) => [a.tool, a.args]),
        [['bclaw_dispatch_status', { target_id: claim.assignment_id }]],
      );

      // A claim that an agent took by itself has no run: its age and its session speak for it.
      saveClaim({
        id: 'clm_direct', agent: 'codex', scope: 'src/direct.ts', description: 'taken by the agent itself',
        created_at: new Date().toISOString(), status: 'active',
      }, workspace.dir);
      const direct = await refusedAssign(['github-copilot'], 'src/direct.ts');
      assert.deepEqual(
        direct.details.next_actions.map((a) => [a.tool, a.args]),
        [['bclaw_get', { entity: 'claim', id: 'clm_direct' }]],
      );
    });

    it('refuses a second job for the holder itself while its worker runs, and reuses the claim afterwards', async () => {
      const scope = 'src/other.ts';
      const { claim, run } = await assignToLiveCodex(scope);
      for (const targets of [['codex'], ['codex', 'github-copilot']]) {
        const error = await refusedAssign(targets, scope);
        assert.equal(error.kind, 'scope_already_claimed');
        assert.ok(error.message.includes(claim.assignment_id!), error.message);
      }

      transitionAgentRun(run.id, 'failed', { status_reason: 'exit code 1' }, workspace.dir);
      const response = await coordinate(workspace, { intent: 'assign', task: 'Try again', scope, targetAgents: ['codex'], agent: 'claude-code' });
      assert.equal((response.result.delivery_plan as Array<{ claim_id: string }>)[0].claim_id, claim.id);
    });

    it('recognises a held scope whatever the spelling of its path', async () => {
      await coordinate(workspace, { intent: 'assign', task: 'First', scope: 'src/core', targetAgents: ['codex'], agent: 'claude-code' });
      const held = listClaims(workspace.dir).find((c) => c.status === 'active')!;
      const windowsOnly = process.platform === 'win32' ? ['SRC/Core'] : [];
      for (const spelling of ['src/core/', './src/core', 'src\\core', 'src\\core\\', ...windowsOnly]) {
        const error = await refusedAssign(['github-copilot'], spelling);
        assert.equal(error.details.existing_claim_id, held.id, spelling);
        assert.ok(error.message.includes("'src/core'"), error.message);
        assert.equal(error.details.next_actions[1].args.scope, 'src/core', 'the reroute names the scope as the claim does');
      }
      await coordinate(workspace, { intent: 'assign', task: 'Again', scope: 'src/core/', targetAgents: ['codex'], agent: 'claude-code' });
      assert.deepEqual(listClaims(workspace.dir).map((c) => c.id), [held.id], 'the same agent reuses its claim');

      // The branch of a long scope carries a digest: a trailing slash must not hide the holder.
      const long = `src/${'deep/'.repeat(12)}module`;
      await coordinate(workspace, { intent: 'assign', task: 'First', scope: long, targetAgents: ['codex'], agent: 'claude-code' });
      assert.equal((await refusedAssign(['github-copilot'], `${long}/`)).kind, 'scope_already_claimed');
    });

    it('refuses several targets for one scope before the first of them gets it', async () => {
      const scope = 'src/core/shared.ts';
      const free = await refusedAssign(['codex', 'github-copilot'], scope);
      assert.equal(free.kind, 'assign_requires_single_target');
      // The same agent twice would be two workers in one worktree.
      assert.equal((await refusedAssign(['codex', 'codex'], scope)).kind, 'assign_requires_single_target');
      // No target means every spawnable agent.
      assert.equal((await refusedAssign(undefined, scope)).kind, 'assign_requires_single_target');

      await coordinate(workspace, { ...free.details.next_actions[0].args, agent: 'claude-code' });
      const held = listClaims(workspace.dir).filter((c) => c.status === 'active');
      assert.deepEqual(held.map((c) => c.agent), ['codex'], 'the proposed retry assigns the scope to one agent');

      const byOther = await refusedAssign(['github-copilot', 'claude-code'], scope);
      assert.equal(byOther.kind, 'scope_already_claimed');
      const byTarget = await refusedAssign(['github-copilot', 'codex'], scope);
      assert.equal(byTarget.kind, 'assign_requires_single_target');
      for (const error of [byOther, byTarget]) {
        assert.ok(error.message.includes(held[0].id), error.message);
        assert.equal(error.details.existing_claim_id, held[0].id);
      }
      assert.deepEqual(byTarget.details.next_actions[0].args.targetAgents, ['codex'], 'proposes the agent that holds the scope');
    });

    it('still skips an invalid target and assigns the scope to the valid one', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign', task: 'One valid target', scope: 'src/core/one-valid.ts',
        targetAgents: ['definitely-missing-agent', 'codex'], agent: 'claude-code',
      });
      assert.equal((response.result.delivery_plan as unknown[]).length, 1);
      assert.ok(response.warnings.some((w) => w.includes('agent_validation_failed')));
    });

    // pln#626 Phase 1 (rework) — the primary spawn path must be as honest as
    // consult/ideate: an autoExecute:false assign is a manual handoff, and the
    // reason must reach BOTH the delivery entry AND the top-level FacadeResponse
    // (not die inside runCoordinateExecution as it did before the rework).
    it('autoExecute:false surfaces execution_reason=auto_execute_disabled on the entry AND top-level (R3)', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Manual handoff, no spawn',
        scope: 'src/core/manual-handoff.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        autoExecute: false,
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.execution_status, 'command_ready_manual');
      const plan = result.delivery_plan as Array<Record<string, unknown>>;
      assert.equal(plan[0]?.execution_status, 'command_ready_manual');
      assert.equal(plan[0]?.execution_reason, 'auto_execute_disabled', 'delivery entry must carry the reason');
      assert.equal(plan[0]?.failure_kind, undefined, 'a manual handoff is not a failure');
      // Top-level aggregate must expose it — the crux of the review rework.
      assert.equal(response.execution_reason, 'auto_execute_disabled');
    });
  });

  // ── consult ─────────────────────────────────────────────

  describe('intent=consult', () => {
    it('writes inbox messages without creating claims', async () => {
      const response = await coordinate(workspace, {
        intent: 'consult',
        task: 'What do you think about this architecture?',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      assert.equal(response.status, 'ok');
      assert.equal(response.intent, 'consult');

      const claims = listClaims(workspace.dir).filter(c => c.status === 'active');
      assert.equal(claims.length, 0, 'Consult should not create claims');

      const inbox = readInbox({ agent: 'codex' }, workspace.dir);
      assert.ok(inbox.messages.length >= 1, 'Expected inbox message for consult');
      const rfcMsg = inbox.messages.find(m => m.type === 'rfc');
      assert.ok(rfcMsg, 'Expected an rfc message type');
      assert.equal(rfcMsg.from, 'claude-code');
    });

    it('returns a thread_id for the consultation', async () => {
      const response = await coordinate(workspace, {
        intent: 'consult',
        task: 'Review this design',
        targetAgents: ['codex', 'github-copilot'],
        agent: 'claude-code',
      });

      const result = response.result;
      assert.ok(typeof result.thread_id === 'string', 'Expected thread_id');
      assert.ok(Array.isArray(result.contacted), 'Expected contacted array');
      assert.deepEqual(result.contacted, ['codex', 'github-copilot']);
    });

    // pln#626 Phase 1 — contract honesty. consult is inbox-only; it must SAY so
    // (never omit execution_status) and must not silently swallow autoExecute.
    it('carries execution_status=inbox_only + execution_reason and warns when autoExecute=true is passed (pln#626 Phase 1)', async () => {
      const response = await coordinate(workspace, {
        intent: 'consult',
        task: 'Is inbox-only honest now?',
        targetAgents: ['codex'],
        agent: 'claude-code',
        autoExecute: true,
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.execution_status, 'inbox_only', 'consult must report inbox_only, never omit the status');
      assert.equal(result.execution_reason, 'intent_inbox_only');
      assert.ok(
        response.warnings.some((w) => w.includes("autoExecute has no effect on intent='consult'")),
        `expected an autoExecute no-op warning, got: ${response.warnings.join(' | ')}`,
      );
    });

    it('does NOT emit the autoExecute warning on a plain consult (no noise when the flag is absent)', async () => {
      const response = await coordinate(workspace, {
        intent: 'consult',
        task: 'Plain consult, no autoExecute',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });
      assert.equal((response.result as Record<string, unknown>).execution_status, 'inbox_only');
      assert.ok(
        !response.warnings.some((w) => w.includes('autoExecute has no effect')),
        'a plain consult (no autoExecute) must not emit the no-op warning',
      );
    });
  });

  // ── reroute ─────────────────────────────────────────────

  describe('intent=reroute', () => {
    it('refuses to move a scope that a third agent holds under another spelling, before releasing anything', async () => {
      for (const [id, agent, scope] of [['clm_a', 'codex', 'src/core'], ['clm_b', 'claude-code', 'src/core/']]) {
        saveClaim({
          id, agent, scope, description: 'taken by the agent itself', created_at: new Date().toISOString(), status: 'active',
        }, workspace.dir);
      }
      const outcome = await executeMcpToolCall({
        name: 'bclaw_coordinate',
        args: { intent: 'reroute', task: 'Move it', scope: 'src/core', targetAgents: ['github-copilot'], agent: 'claude-code' },
        cwd: workspace.dir,
      });
      assert.equal(outcome.response.isError, true, JSON.stringify(outcome.response));
      assert.match(outcome.response.content?.[0]?.text ?? '', /clm_b/);
      assert.deepEqual(listClaims(workspace.dir).map((c) => c.status), ['active', 'active']);
      assert.equal(listAssignments(workspace.dir).length, 0);
    });

    it('releases old claim, creates new one, and writes inbox message', async () => {
      await coordinate(workspace, {
        intent: 'assign',
        task: 'Original task',
        scope: 'src/core/reroute-target.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      const claimsBefore = listClaims(workspace.dir).filter(c => c.status === 'active');
      assert.equal(claimsBefore.length, 1);
      assert.equal(claimsBefore[0].agent, 'codex');

      // Use opencode as the reroute target: it keeps this test deterministic
      // across environments without requiring the copilot CLI on the runner.
      // (github-copilot is now spawnable — pln#440 — but testing the reroute
      // contract only needs any canBeSpawnedCli=true agent; the contract is
      // release old claim, create new one, open inbox message.)
      workspace.registerAgent('opencode');
      const response = await coordinate(workspace, {
        intent: 'reroute',
        task: 'Rerouted task',
        scope: 'src/core/reroute-target.ts',
        targetAgents: ['opencode'],
        agent: 'claude-code',
      });

      assert.equal(response.status, 'ok');
      assert.equal(response.intent, 'reroute');

      const result = response.result;
      assert.equal(result.old_agent, 'codex');
      assert.equal(result.new_agent, 'opencode');
      assert.ok(typeof result.released_claim === 'string');
      assert.ok(typeof result.new_claim_id === 'string');

      const allClaims = listClaims(workspace.dir);
      const activeClaims = allClaims.filter(c => c.status === 'active');
      assert.equal(activeClaims.length, 1);
      assert.equal(activeClaims[0].agent, 'opencode');

      const releasedClaims = allClaims.filter(c => c.status === 'released');
      assert.ok(releasedClaims.length >= 1);

      const inbox = readInbox({ agent: 'opencode' }, workspace.dir);
      assert.ok(inbox.messages.length >= 1, 'Expected inbox message for rerouted agent');
      const rerouteMsg = inbox.messages.find(m => m.type === 'assign');
      assert.ok(rerouteMsg?.assignment_id, 'Reroute assign message should carry assignment_id');
      const rerouteAssignment = loadAssignment(rerouteMsg.assignment_id!, workspace.dir);
      assert.equal(rerouteAssignment?.status, 'offered');
      const rerouteRun = findLatestAgentRunForAssignment(rerouteMsg.assignment_id!, workspace.dir);
      assert.equal(rerouteRun?.status, 'waiting_input');
    });
  });

  // ── response metadata ───────────────────────────────────

  describe('response metadata', () => {
    it('messages_sent has correct structure', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Check metadata',
        scope: 'src/meta.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      const result = response.result;
      assert.ok(Array.isArray(result.messages_sent), 'Expected messages_sent array');
      const sent = (result.messages_sent as Array<Record<string, unknown>>)[0];
      assert.ok(typeof sent.message_id === 'string');
      assert.equal(sent.channel, 'inbox');
      assert.equal(sent.agent, 'codex');
    });

    it('side_effects track all created entities', async () => {
      const response = await coordinate(workspace, {
        intent: 'assign',
        task: 'Track side effects',
        scope: 'src/effects.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      const claimEffects = response.side_effects.filter(e => e.entity === 'claim');
      const messageEffects = response.side_effects.filter(e => e.entity === 'message');
      assert.ok(claimEffects.length >= 1, 'Expected claim side effect');
      assert.ok(messageEffects.length >= 1, 'Expected message side effect');
    });
  });

  // ── intent=review with open_loop (pln#395 step 4) ────────────

  describe('intent=review + open_loop', () => {
    it('defaults to open_loop=false → no loop is opened (backward-compat)', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Please review the delivery refactor',
        scope: 'src/core/delivery.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
      });

      assert.equal(response.status, 'ok');
      const candidateEffects = response.side_effects.filter((e) => e.entity === 'candidate');
      const loopEffects = response.side_effects.filter((e) => e.entity === 'loop');
      assert.ok(candidateEffects.length >= 1, 'candidate must still be created');
      assert.equal(loopEffects.length, 0, 'no loop when open_loop omitted');
      assert.equal((response.result as Record<string, unknown>).loop_id, undefined);
    });

    it('open_loop=true opens a review loop with author + reviewer slots and dispatches a turn', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Review the new MCP facade',
        scope: 'src/commands/loops-handlers.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
      });

      assert.equal(response.status, 'ok');
      const loopEffects = response.side_effects.filter((e) => e.entity === 'loop');
      assert.equal(loopEffects.length, 1, 'exactly one loop must be created');
      const loopId = loopEffects[0].id;
      assert.match(loopId, /^lop_[0-9a-z]+$/);
      assert.equal((response.result as Record<string, unknown>).loop_id, loopId);

      const loopArtifacts = response.artifacts.filter((a) => a.type === 'loop');
      assert.equal(loopArtifacts.length, 1);

      // Verify the loop actually exists on disk with the right shape.
      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      assert.ok(loop, 'review loop must be persisted');
      assert.equal(loop.kind, 'review');
      assert.equal(loop.status, 'open');
      // After advance() + turn() the current phase is `findings`.
      assert.equal(loop.current_phase, 'findings');
      const authorSlot = loop.slots.find((s) => s.role === 'author');
      const reviewerSlot = loop.slots.find((s) => s.role === 'reviewer');
      assert.ok(authorSlot, 'author slot present');
      assert.ok(reviewerSlot, 'reviewer slot present');
      assert.equal(authorSlot.agent_id, workspace.currentAgent.agent_id);
      assert.equal(reviewerSlot.agent_id, codexAgentId);
      assert.equal(reviewerSlot.status, 'assigned', 'reviewer must be flipped to assigned by turn()');

      // Candidate is linked as a change_summary artifact.
      const changeSummary = loop.artifacts.find((a) => a.phase === 'change_summary');
      assert.ok(changeSummary, 'change_summary artifact present');
      assert.equal(changeSummary.type, 'change_summary');
      assert.equal(changeSummary.ref?.kind, 'candidate');

      // Event journal covers open → artifact_added → phase_advanced → turn_assigned.
      const events = loopsModule.listLoopEvents(loopId, workspace.dir);
      const kinds = events.map((e) => e.kind);
      assert.ok(kinds.includes('opened'));
      assert.ok(kinds.includes('artifact_added'));
      assert.ok(kinds.includes('phase_advanced'));
      assert.ok(kinds.includes('turn_assigned'));
    });

    it('pln#458 stp_daffa477: open_loop=true also creates a claim + assignment per reviewer so downstream spawn can actually run', async () => {
      // Previously, intent=review + open_loop=true only created the candidate
      // and loop and called turn() in the loop's own bookkeeping — no
      // assignment was ever created, so runCoordinateExecution had nothing to
      // spawn and the loop stayed "assigned" forever. The fix builds the
      // same claim + assignment + queued message chain that intent=assign
      // uses, so the spawn path is actually wired.
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Review the dispatch linkage',
        scope: 'src/commands/mcp.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
      });

      assert.equal(response.status, 'ok');

      const claimEffects = response.side_effects.filter((e) => e.entity === 'claim');
      assert.ok(claimEffects.length >= 1, 'at least one claim must be created for the reviewer');

      const assignmentArtifacts = response.artifacts.filter((a) => a.type === 'assignment');
      assert.ok(assignmentArtifacts.length >= 1, 'at least one assignment must be created for the reviewer');

      // execution_status must surface on the result so callers know whether
      // the spawn was attempted.
      const result = response.result as Record<string, unknown>;
      assert.ok(
        result.execution_status !== undefined,
        'execution_status must be reported on result when reviewers are dispatched',
      );
      assert.ok(
        ['delivered_and_started', 'command_ready_manual', 'inbox_only'].includes(result.execution_status as string),
        `execution_status must be a known dispatch outcome; got ${result.execution_status}`,
      );
    });

    // pln#626 Phase 1 (review rework, R3) — review was the last silent path: its
    // result exposed neither delivery_plan nor execution_reason, so a manual
    // open_loop review said command_ready_manual with no WHY. It must now be as
    // honest as assign/reroute — reason on the entries AND top-level.
    it('open_loop review with autoExecute:false surfaces execution_reason on entries AND top-level (R3)', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Manual open_loop review, no spawn',
        scope: 'src/core/review-manual.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
        autoExecute: false,
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.execution_status, 'command_ready_manual');
      const plan = result.delivery_plan as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(plan) && plan.length >= 1, 'review must expose a delivery_plan');
      assert.equal(plan[0]?.execution_reason, 'auto_execute_disabled', 'reviewer entry must carry the reason');
      // The crux of the rework: the reason reaches the top-level response for review too.
      assert.equal(response.execution_reason, 'auto_execute_disabled');
    });

    it('open_loop with review_mode=symmetric persists protocol.review_mode on the loop', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Symmetric review of the spec draft',
        scope: 'docs/concepts/loop-engine.md',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
        review_mode: 'symmetric',
      });
      assert.equal(response.status, 'ok');
      const loopId = (response.result as Record<string, unknown>).loop_id as string;
      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      assert.ok(loop);
      assert.equal(loop.protocol?.review_mode, 'symmetric');
    });

    it('reviewer can complete the dispatched turn through bclaw_loop using slot-bound agent_id auth', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Review the slot auth wiring',
        scope: 'src/core/loops/verbs.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
      });

      const loopId = (response.result as Record<string, unknown>).loop_id as string;
      const loopsModule = await import('../../src/core/loops/index.js');
      const loopBefore = loopsModule.getLoop(loopId, workspace.dir);
      assert.ok(loopBefore);
      const reviewerSlot = loopBefore.slots.find((s) => s.role === 'reviewer');
      assert.ok(reviewerSlot);
      assert.equal(reviewerSlot.agent_id, codexAgentId);

      const completion = await loopTool(workspace, {
        intent: 'complete_turn',
        loop_id: loopId,
        slot_id: reviewerSlot.slot_id,
        agent: 'codex',
        agentId: codexAgentId,
        artifact: {
          phase: 'findings',
          type: 'review_findings',
          body: 'No blocking issues found.',
        },
      });

      assert.equal(completion.status, 'ok');
      const loopAfter = loopsModule.getLoop(loopId, workspace.dir);
      const completedReviewer = loopAfter?.slots.find((s) => s.slot_id === reviewerSlot.slot_id);
      assert.equal(completedReviewer?.status, 'done');
      assert.ok(loopAfter?.artifacts.some((a) => a.type === 'review_findings'));
    });

    it('review_mode is silently ignored when open_loop is false', async () => {
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Mode without open_loop',
        scope: 'src/core/facade-schema.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        review_mode: 'symmetric',
      });
      assert.equal(response.status, 'ok');
      assert.equal(response.side_effects.filter((e) => e.entity === 'loop').length, 0);
      assert.equal((response.result as Record<string, unknown>).loop_id, undefined);
    });

    it('client_request_id idempotent retry returns the same candidate + loop ids (residual #2)', async () => {
      const request = {
        intent: 'review' as const,
        task: 'Idempotent review of the refactor',
        scope: 'src/core/x.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        agentId: 'agt_687aa80bad484485b92cb6935d1cdac3',
        open_loop: true,
        client_request_id: 'req_coord_idem_1',
      };
      const first = await coordinate(workspace, request);
      const second = await coordinate(workspace, request);
      assert.equal(first.status, 'ok');
      assert.equal(second.status, 'ok');
      assert.equal(
        (first.result as Record<string, unknown>).candidate_id,
        (second.result as Record<string, unknown>).candidate_id,
        'idempotent retry must return the SAME candidate_id',
      );
      assert.equal(
        (first.result as Record<string, unknown>).loop_id,
        (second.result as Record<string, unknown>).loop_id,
        'idempotent retry must return the SAME loop_id',
      );
    });

    it('client_request_id retry with different payload returns idempotency_key_reused_with_different_body (residual #2)', async () => {
      await coordinate(workspace, {
        intent: 'review',
        task: 'First payload',
        scope: 'src/core/x.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        agentId: 'agt_687aa80bad484485b92cb6935d1cdac3',
        open_loop: true,
        client_request_id: 'req_coord_idem_mismatch',
      });
      const outcome = await executeMcpToolCall({
        name: 'bclaw_coordinate',
        args: {
          intent: 'review',
          task: 'Different payload',
          scope: 'src/core/x.ts',
          targetAgents: ['codex'],
          agent: 'claude-code',
          agentId: 'agt_687aa80bad484485b92cb6935d1cdac3',
          open_loop: true,
          client_request_id: 'req_coord_idem_mismatch',
        },
        cwd: workspace.dir,
      });
      assert.equal(outcome.response.isError, true);
      const text = (outcome.response.content?.[0]?.text ?? JSON.stringify(outcome.response)) as string;
      assert.match(text, /idempotency_key_reused_with_different_body/);
    });

    it('fan-out cap warns when open_loop is used without targetAgents (residual #4)', async () => {
      // Register extra spawnable agents so the implicit fan-out exceeds cap=3.
      workspace.registerAgent('opencode');
      workspace.registerAgent('cline');
      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Cap me please',
        scope: 'src/core/fanout.ts',
        agent: 'claude-code',
        open_loop: true,
      });
      assert.equal(response.status, 'ok');
      const loopId = (response.result as Record<string, unknown>).loop_id as string | undefined;
      if (!loopId) {
        // Environment may have <=3 spawnable agents — skip the cap assertion
        // but still confirm the code path didn't crash.
        return;
      }
      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      const reviewerSlots = loop!.slots.filter((s) => s.role === 'reviewer');
      assert.ok(
        reviewerSlots.length <= 3,
        `expected ≤3 reviewer slots after fan-out cap, got ${reviewerSlots.length}`,
      );
    });

    it('returns partial and keeps the candidate when open_loop creation fails', async () => {
      const loopsDir = path.join(workspace.dir, '.brainclaw', 'loops');
      fs.mkdirSync(loopsDir, { recursive: true });
      fs.writeFileSync(path.join(loopsDir, 'threads'), 'block loop thread dir creation');

      const response = await coordinate(workspace, {
        intent: 'review',
        task: 'Review with a broken loops store',
        scope: 'src/core/facade-schema.ts',
        targetAgents: ['codex'],
        agent: 'claude-code',
        open_loop: true,
      });

      assert.equal(response.status, 'partial');
      const candidateEffects = response.side_effects.filter((e) => e.entity === 'candidate');
      const loopEffects = response.side_effects.filter((e) => e.entity === 'loop');
      assert.ok(candidateEffects.length >= 1, 'candidate must still be created');
      assert.equal(loopEffects.length, 0, 'loop creation should fail cleanly');
      assert.equal((response.result as Record<string, unknown>).loop_id, undefined);
      assert.ok(
        response.warnings.some((warning) => warning.includes('open_loop: failed to open review loop')),
        `Expected open_loop warning, got: ${response.warnings.join(' | ')}`,
      );
    });
  });

  describe('intent=ideate (pln#492 phase 2.c + 2.d.2)', () => {
    it('single-agent mode (no targetAgents): opens loop with proposal seed and stops at proposal phase', async () => {
      const response = await coordinate(workspace, {
        intent: 'ideate',
        task: 'Should we extract the dispatcher into a separate package?',
        agent: 'claude-code',
        linked: { plan_ids: ['pln_chain'], sequence_ids: ['seq_chain'], source_loop_id: 'lop_upstream1' },
      });

      assert.equal(response.status, 'ok');

      const loopEffects = response.side_effects.filter((e) => e.entity === 'loop');
      assert.equal(loopEffects.length, 1, 'exactly one loop must be created');
      const loopId = loopEffects[0].id;
      assert.match(loopId, /^lop_[0-9a-z]+$/);
      const result = response.result as Record<string, unknown>;
      assert.equal(result.loop_id, loopId);
      assert.equal(result.mode, 'single_agent');
      assert.equal(result.dispatched_critics, 0);
      assert.equal(result.current_phase, 'proposal');
      assert.deepEqual(result.selected_targets, []);

      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      assert.ok(loop, 'ideation loop must be persisted');
      assert.equal(loop.kind, 'ideation');
      assert.equal(loop.status, 'open');
      assert.equal(loop.current_phase, 'proposal');
      assert.equal(loop.slots.length, 1, 'single-agent mode → only the champion slot');
      assert.equal(loop.slots[0].role, 'champion');
      assert.deepEqual(loop.linked, {
        plan_ids: ['pln_chain'], sequence_ids: ['seq_chain'], source_loop_id: 'lop_upstream1',
      });

      // Iteration block carried from DEFAULT_PROTOCOLS (pln#492 phase 2.b)
      assert.ok(loop.protocol?.iteration);
      assert.equal(loop.protocol?.iteration?.max_iterations, 3);

      const proposal = loop.artifacts.find((a) => a.type === 'proposal');
      assert.ok(proposal);
      assert.match(proposal.body ?? '', /extract the dispatcher/);
      assert.equal(proposal.iteration, 0);

      assert.ok(
        response.warnings.some((w) => w.includes('single-agent mode')),
        `expected single-agent warning, got: ${response.warnings.join(' | ')}`,
      );

      // No dispatch in single-agent mode.
      const events = loopsModule.listLoopEvents(loopId, workspace.dir);
      assert.equal(
        events.filter((e) => e.kind === 'turn_assigned').length,
        0,
        'single-agent mode must not dispatch turns automatically',
      );
      assert.equal(
        events.filter((e) => e.kind === 'phase_advanced').length,
        0,
        'single-agent mode must not advance the phase automatically',
      );
    });

    it('multi-agent ideation schedules critics sequentially by default', async () => {
      const response = await coordinate(workspace, {
        intent: 'ideate',
        task: 'Should we adopt approach A or approach B?',
        targetAgents: ['codex', 'opencode', 'github-copilot'],
        agent: 'claude-code',
      });

      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.mode, 'multi_agent');
      assert.deepEqual(result.selected_targets, ['codex', 'opencode', 'github-copilot']);
      assert.equal(result.ideation_schedule, 'sequential');
      assert.equal(result.dispatched_critics, 1);
      assert.equal(result.pending_critics, 2);
      assert.equal(result.current_phase, 'critique');

      const loopId = result.loop_id as string;
      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      assert.ok(loop);
      assert.equal(loop.slots.length, 4, 'champion + 3 critics required by the gate');
      assert.equal(loop.protocol?.ideation_schedule, 'sequential');
      const champion = loop.slots.find((s) => s.role === 'champion');
      const critic = loop.slots.find((s) => s.role === 'critic');
      assert.ok(champion);
      assert.ok(critic);
      assert.equal(critic.agent, 'codex');
      const perspectives = loop.slots.filter((slot) => slot.role === 'critic').map((slot) => slot.perspective);
      assert.equal(new Set(perspectives).size, 3, 'each critic slot receives a distinct default lens');

      // pln#492 phase 2.d.2 — the loop has advanced and the critic slot has been assigned.
      assert.equal(loop.current_phase, 'critique', 'multi-agent mode advances proposal → critique');
      assert.equal(critic.status, 'assigned', 'critic slot flipped to assigned by turn()');

      const events = loopsModule.listLoopEvents(loopId, workspace.dir);
      const phaseAdvances = events.filter((e) => e.kind === 'phase_advanced');
      const turnAssigns = events.filter((e) => e.kind === 'turn_assigned');
      assert.equal(phaseAdvances.length, 1, 'one phase_advanced event for proposal → critique');
      assert.equal(turnAssigns.length, 1, 'default scheduling starts one critic turn');
      assert.equal(loop.slots.filter((slot) => slot.role === 'critic' && slot.status === 'open').length, 2);

      // Brief content is delivered as a coordinate message — proves
      // buildIdeationBrief was wired.
      const messageArtifacts = response.artifacts.filter((a) => a.type === 'message');
      assert.ok(messageArtifacts.length >= 1, 'at least one coordinate message queued');
    });

    it('rejects mismatched critic perspectives before creating loop state', async () => {
      const loopsModule = await import('../../src/core/loops/index.js');
      const before = loopsModule.listLoops({}, workspace.dir).length;
      const outcome = await executeMcpToolCall({
        name: 'bclaw_coordinate',
        args: {
          intent: 'ideate', task: 'perspective count validation',
          targetAgents: ['codex', 'codex', 'codex'],
          criticPerspectives: ['only one'], agent: 'claude-code',
        },
        cwd: workspace.dir,
      });
      assert.equal(outcome.response.isError, true);
      assert.equal(
        (outcome.response.structuredContent as { error: { kind: string } }).error.kind,
        'ideate_perspective_count_mismatch',
      );
      assert.equal(loopsModule.listLoops({}, workspace.dir).length, before);
    });

    it('preserves an ideation task beyond 4 KiB without substituting memory for its tail', async () => {
      const oversizedTask = `${'é'.repeat(3000)}\nCE QUE JE VOUS DEMANDE\nLE DÉBIT HUMAIN\nNE COMMITE RIEN\nOUTPUT: REVIEW-REQUESTED.md`;
      const response = await coordinate(workspace, {
        intent: 'ideate',
        task: oversizedTask,
        targetAgents: ['codex', 'opencode', 'github-copilot'],
        ideation_schedule: 'parallel',
        agent: 'claude-code',
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.task_truncated, false);
      assert.equal(result.task_bytes, Buffer.byteLength(oversizedTask, 'utf8'));
      const loopId = result.loop_id as string;
      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      const proposal = loop?.artifacts.find((a) => a.type === 'proposal');
      assert.ok(proposal);
      assert.equal(proposal.body, oversizedTask);
      const deliveredBriefs = ['codex', 'opencode', 'github-copilot']
        .flatMap((agent) => readInbox({ agent }, workspace.dir).messages.map((message) => message.text))
        .join('\n');
      assert.match(deliveredBriefs, /CE QUE JE VOUS DEMANDE/);
      assert.match(deliveredBriefs, /LE DÉBIT HUMAIN/);
      assert.match(deliveredBriefs, /NE COMMITE RIEN/);
      assert.match(deliveredBriefs, /REVIEW-REQUESTED\.md/);
    });

    it('rejects a task above the lossless proposal limit before creating a loop', async () => {
      const before = (await import('../../src/core/loops/index.js')).listLoops({}, workspace.dir).length;
      const outcome = await executeMcpToolCall({
        name: 'bclaw_coordinate',
        args: { intent: 'ideate', task: 'x'.repeat(32 * 1024 + 1), agent: 'claude-code' },
        cwd: workspace.dir,
      });
      assert.equal(outcome.response.isError, true);
      assert.equal((outcome.response.structuredContent as { error: { kind: string } }).error.kind, 'ideate_task_too_large');
      assert.equal((await import('../../src/core/loops/index.js')).listLoops({}, workspace.dir).length, before);
    });

    // pln#626 Phase 2 (Option B) — multi-agent ideate now SPAWNS one worktree-
    // isolated critic worker per target. Under BRAINCLAW_NO_SPAWN (test env) the
    // spawn is refused with not_spawnable, but the whole chain (claim + assignment
    // + delivery entry + honest execution_status/reason) must be wired — proving
    // ideate no longer silently drops the dispatch to inbox-only.
    it('multi-agent ideate spawns a worktree critic per target: claim + assignment + honest execution_status (pln#626 Phase 2)', async () => {
      const response = await coordinate(workspace, {
        intent: 'ideate',
        task: 'Approach A or B — spawn wiring check?',
        targetAgents: ['codex', 'opencode', 'github-copilot'],
        ideation_schedule: 'parallel',
        agent: 'claude-code',
        autoExecute: true,
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      assert.equal(result.mode, 'multi_agent');
      assert.equal(result.dispatched_critics, 3);
      // Spawn chain wired: a claim + an assignment for the critic.
      assert.ok(response.side_effects.some((e) => e.entity === 'claim'), 'a claim must be created for the critic');
      assert.ok(response.artifacts.some((a) => a.type === 'assignment'), 'an assignment must be created for the critic');
      // Honest status: under NO_SPAWN the spawn is refused as not_spawnable,
      // NOT silently dropped to inbox_only.
      assert.equal(result.execution_status, 'command_ready_manual');
      const plan = result.delivery_plan as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(plan) && plan.length >= 1, 'ideate must expose the critic delivery_plan');
      assert.equal(plan[0]?.execution_reason, 'not_spawnable');
      assert.equal(response.execution_reason, 'not_spawnable', 'top-level reason must surface why it did not spawn');
      // The Phase-1 interim warnings are gone — ideate no longer claims inbox-only.
      assert.ok(!response.warnings.some((w) => w.includes('NOT spawned as processes')));
      assert.ok(!response.warnings.some((w) => w.includes("autoExecute has no effect on intent='ideate'")));
    });

    // pln#629 — regression: the critic SLOT must carry assignment_id + claim_id.
    // Before the fix, turn() fired BEFORE the assignment existed, so the slot's
    // assignment_id stayed undefined; bclaw_loop get's reconcile skipped the slot
    // (`if (!assignmentId) continue`) and dispatch_status(lop_) resolved nothing,
    // leaving ideate loops permanently un-reconciled (trp_dfe0b941 / trp_2187b340).
    it('binds the critic slot to its assignment + claim so the loop can be reconciled (pln#629)', async () => {
      const response = await coordinate(workspace, {
        intent: 'ideate',
        task: 'Bind check — does the critic slot carry its assignment?',
        targetAgents: ['codex', 'opencode', 'github-copilot'],
        agent: 'claude-code',
        autoExecute: true,
      });
      assert.equal(response.status, 'ok');
      const result = response.result as Record<string, unknown>;
      const loopId = result.loop_id as string;
      const asgnId = response.artifacts.find((a) => a.type === 'assignment')?.id;
      const claimId = response.artifacts.find((a) => a.type === 'claim')?.id;
      assert.ok(asgnId, 'an assignment was created for the critic');
      assert.ok(claimId, 'a claim was created for the critic');

      const loopsModule = await import('../../src/core/loops/index.js');
      const loop = loopsModule.getLoop(loopId, workspace.dir);
      const critic = loop?.slots.find((s) => s.role === 'critic');
      assert.ok(critic, 'critic slot exists');
      assert.equal(critic.status, 'assigned', 'critic slot flipped to assigned');
      assert.equal(critic.assignment_id, asgnId, 'critic slot bound to its assignment (pln#629)');
      assert.equal(critic.claim_id, claimId, 'critic slot bound to its claim (pln#629)');

      // The turn_assigned event also carries the assignment id (audit trail).
      const events = loopsModule.listLoopEvents(loopId, workspace.dir);
      const turnAssign = events.find((e) => e.kind === 'turn_assigned');
      assert.ok(turnAssign, 'a turn_assigned event exists');
      assert.equal(
        (turnAssign as { assignment_id?: string }).assignment_id,
        asgnId,
        'turn_assigned event records the assignment id',
      );
    });
  });
});

// ── pln#359 phase 1b — cross-project coordinate routing ────────────────
describe('bclaw_coordinate — cross-project routing (pln#359 phase 1b)', () => {
  let sourceWorkspace: TestWorkspace;
  let targetWorkspace: TestWorkspace;
  let previousTestMode: string | undefined;
  let previousNoSpawn: string | undefined;
  let restoreCwd: (() => void) | undefined;

  beforeEach(() => {
    previousTestMode = process.env.BRAINCLAW_TEST_MODE;
    previousNoSpawn = process.env.BRAINCLAW_NO_SPAWN;
    process.env.BRAINCLAW_TEST_MODE = '1';
    process.env.BRAINCLAW_NO_SPAWN = '1';

    sourceWorkspace = createTestWorkspace({
      prefix: 'bclaw-coord-xp-source-',
      currentAgent: 'claude-code',
    });
    targetWorkspace = createTestWorkspace({
      prefix: 'bclaw-coord-xp-target-',
      currentAgent: 'claude-code',
    });
    // Register codex in BOTH workspaces — the cross-project link discovery
    // walks targets, but the dispatch flow itself ensures the agent is
    // registered in the target on demand. Pre-registering avoids first-run
    // noise.
    sourceWorkspace.registerAgent('codex');
    targetWorkspace.registerAgent('codex');

    // Wire a publisher cross_project_link from source -> target (named).
    const config = loadProjectConfig(sourceWorkspace.dir);
    config.cross_project_links = [
      { path: targetWorkspace.dir, name: 'target-project', role: 'publisher' },
    ];
    saveProjectConfig(config, sourceWorkspace.dir);

    // Stay in the source workspace for the call site (mimics MCP server cwd).
    restoreCwd = sourceWorkspace.useCwd();
  });

  afterEach(() => {
    restoreCwd?.();
    sourceWorkspace.cleanup();
    targetWorkspace.cleanup();
    if (previousTestMode === undefined) delete process.env.BRAINCLAW_TEST_MODE;
    else process.env.BRAINCLAW_TEST_MODE = previousTestMode;
    if (previousNoSpawn === undefined) delete process.env.BRAINCLAW_NO_SPAWN;
    else process.env.BRAINCLAW_NO_SPAWN = previousNoSpawn;
  });

  it('routes assign brief into the target project inbox (not source)', async () => {
    const response = await coordinate(sourceWorkspace, {
      intent: 'assign',
      task: 'Cross-project fix: rename helper',
      scope: 'src/helper.ts',
      targetAgents: ['codex'],
      project: 'target-project',
      autoExecute: false,
      agent: 'claude-code',
    });

    assert.equal(response.status, 'ok');

    // Inbox message lands in TARGET, not source
    const targetInbox = readInbox({ agent: 'codex' }, targetWorkspace.dir);
    const sourceInbox = readInbox({ agent: 'codex' }, sourceWorkspace.dir);
    const targetAssign = targetInbox.messages.find((m) => m.type === 'assign');
    const sourceAssign = sourceInbox.messages.find((m) => m.type === 'assign');
    assert.ok(targetAssign, 'assign message should land in TARGET inbox');
    assert.ok(targetAssign.text.includes('rename helper'));
    assert.equal(sourceAssign, undefined, 'assign message should NOT land in SOURCE inbox');

    // Claim + assignment land in target
    const targetClaims = listClaims(targetWorkspace.dir).filter((c) => c.status === 'active');
    const sourceClaims = listClaims(sourceWorkspace.dir).filter((c) => c.status === 'active');
    assert.equal(targetClaims.length, 1, 'claim should be created in TARGET');
    assert.equal(targetClaims[0].agent, 'codex');
    assert.equal(sourceClaims.length, 0, 'no claim in SOURCE');
  });

  it('refuses default cross-project autoExecute before creating durable state', async () => {
    const outcome = await executeMcpToolCall({
      name: 'bclaw_coordinate',
      args: {
        intent: 'assign',
        task: 'XP dispatch admission case',
        targetAgents: ['codex'],
        project: 'target-project',
        agent: 'claude-code',
      },
      cwd: sourceWorkspace.dir,
    });

    assert.equal(outcome.response.isError, true);
    assert.match(outcome.response.content?.[0]?.text ?? '', /admission refused before creating/);
    assert.equal(listClaims(targetWorkspace.dir).filter((c) => c.status === 'active').length, 0);
    assert.equal(readInbox({ agent: 'codex' }, targetWorkspace.dir).messages.length, 0);
  });

  it('treats an explicit project resolving to the active cwd as same-project', async () => {
    const localName = loadProjectConfig(sourceWorkspace.dir).project_name;
    const response = await coordinate(sourceWorkspace, {
      intent: 'assign',
      task: 'Explicit local routing stays executable',
      targetAgents: ['codex'],
      project: localName,
      agent: 'claude-code',
    });
    assert.equal(response.status, 'ok');
    assert.equal(listClaims(sourceWorkspace.dir).filter((c) => c.status === 'active').length, 1);
    assert.ok(!(response.warnings ?? []).some((warning) => warning.includes('cross-project')));
  });

  it('a refused assign proposes follow-up calls that stay in the target project', async () => {
    const scope = 'src/index.ts';
    const assign = (extra: Record<string, unknown>) => executeMcpToolCall({
      name: 'bclaw_coordinate',
      args: { intent: 'assign', scope, autoExecute: false, agent: 'claude-code', ...extra },
      cwd: sourceWorkspace.dir,
    });
    type NextActions = Array<{ tool: string; args: Record<string, unknown> }>;
    const nextActions = (outcome: Awaited<ReturnType<typeof assign>>) =>
      (outcome.response.structuredContent as { error: { details: { next_actions: NextActions } } }).error.details.next_actions;
    const holders = (workspace: TestWorkspace) =>
      listClaims(workspace.dir).filter((c) => c.status === 'active').map((c) => c.agent);

    // The same scope is held in both projects.
    await assign({ task: 'source work', targetAgents: ['codex'] });
    await assign({ task: 'target work', targetAgents: ['codex'], project: 'target-project' });

    const several = nextActions(await assign({
      task: 'target work 2', targetAgents: ['codex', 'github-copilot'], project: 'target-project',
    }));
    const refused = nextActions(await assign({ task: 'target work 2', targetAgents: ['github-copilot'], project: 'target-project' }));
    for (const action of [...several, ...refused]) {
      assert.equal(action.args.project, 'target-project', JSON.stringify(action));
    }
    const consult = several.find((a) => a.args.intent === 'consult')!;
    await coordinate(sourceWorkspace, { ...consult.args, agent: 'claude-code' });
    assert.ok(readInbox({ agent: 'github-copilot' }, targetWorkspace.dir).messages.some((m) => m.type === 'rfc'));

    const reroute = refused.find((a) => a.args.intent === 'reroute')!;
    assert.equal(reroute.args.task, 'target work 2');
    await coordinate(sourceWorkspace, { ...reroute.args, agent: 'claude-code' });
    assert.deepEqual([holders(sourceWorkspace), holders(targetWorkspace)], [['codex'], ['github-copilot']]);
  });

  it('rejects an unknown project name with validation_error from resolveProjectCwd', async () => {
    const outcome = await executeMcpToolCall({
      name: 'bclaw_coordinate',
      args: {
        intent: 'assign',
        task: 'should fail at resolveProjectCwd',
        targetAgents: ['codex'],
        project: 'nope-not-linked',
        agent: 'claude-code',
      },
      cwd: sourceWorkspace.dir,
    });
    assert.equal(outcome.response.isError, true, 'unknown project should error');
    const text = outcome.response.content?.[0]?.text ?? '';
    assert.match(text, /Unknown project: 'nope-not-linked'/);
  });

  it('without project= behaves exactly like single-project mode (no warnings, source inbox)', async () => {
    const response = await coordinate(sourceWorkspace, {
      intent: 'assign',
      task: 'Same-project regression check',
      scope: 'src/foo.ts',
      targetAgents: ['codex'],
      agent: 'claude-code',
    });

    assert.equal(response.status, 'ok');
    const warns = (response.warnings ?? []).filter((w) => w.includes('cross-project'));
    assert.equal(warns.length, 0, 'no cross-project warning expected when project is omitted');

    const sourceInbox = readInbox({ agent: 'codex' }, sourceWorkspace.dir);
    const sourceAssign = sourceInbox.messages.find((m) => m.type === 'assign');
    assert.ok(sourceAssign, 'single-project mode still writes into source inbox');
  });
});

describe('bclaw_coordinate — turn-owned INITIAL reviewer dispatch (pln#630)', () => {
  let workspace: TestWorkspace;
  let restoreCwd: (() => void) | undefined;
  let prevTestMode: string | undefined;
  let prevNoSpawn: string | undefined;
  let prevFlag: string | undefined;

  function git(...args: string[]) {
    return spawnSync('git', ['-C', workspace.dir, ...args], { encoding: 'utf8' });
  }

  beforeEach(() => {
    prevTestMode = process.env.BRAINCLAW_TEST_MODE;
    prevNoSpawn = process.env.BRAINCLAW_NO_SPAWN;
    prevFlag = process.env.BRAINCLAW_TURN_OWNED_REVIEW;
    process.env.BRAINCLAW_TEST_MODE = '1';
    process.env.BRAINCLAW_NO_SPAWN = '1'; // reservation is minted by prepare BEFORE the (skipped) spawn
    workspace = createTestWorkspace({ prefix: 'bclaw-coordinate-turnown-', currentAgent: 'claude-code' });
    workspace.registerAgent('codex');
    workspace.registerAgent('claude-code');
    restoreCwd = workspace.useCwd();
    fs.writeFileSync(path.join(workspace.dir, '.gitignore'), '.brainclaw/\nnode_modules/\n');
    fs.mkdirSync(path.join(workspace.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace.dir, 'src', 'feature.ts'), 'export const x = 1;\n');
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'baseline');
  });

  afterEach(() => {
    restoreCwd?.();
    workspace.cleanup();
    if (prevTestMode === undefined) delete process.env.BRAINCLAW_TEST_MODE; else process.env.BRAINCLAW_TEST_MODE = prevTestMode;
    if (prevNoSpawn === undefined) delete process.env.BRAINCLAW_NO_SPAWN; else process.env.BRAINCLAW_NO_SPAWN = prevNoSpawn;
    if (prevFlag === undefined) delete process.env.BRAINCLAW_TURN_OWNED_REVIEW; else process.env.BRAINCLAW_TURN_OWNED_REVIEW = prevFlag;
  });

  const coordinate = (extra: Record<string, unknown>) =>
    executeMcpToolCall({ name: 'bclaw_coordinate', args: { task: 'review the change', autoExecute: false, ...extra }, cwd: workspace.dir });

  const reviewLoop = () => listLoops({ kind: 'review' }, workspace.dir)[0];

  it('review + open_loop mints a turn-owned reservation per reviewer + binds the slot to the deterministic id (default ON)', async () => {
    delete process.env.BRAINCLAW_TURN_OWNED_REVIEW; // shipped default = ON
    const res = await coordinate({ intent: 'review', open_loop: true, targetAgents: ['codex'] });
    assert.notEqual(res.response.isError, true);
    const loop = reviewLoop();
    assert.ok(loop, 'a review loop was opened');
    const reviewerSlot = loop!.slots.find((s) => s.role === 'reviewer');
    assert.ok(reviewerSlot, 'reviewer slot exists');
    const turnId = deriveTurnId(loop!.id, reviewerSlot!.slot_id, 0);
    const resv = getReservation(turnId, workspace.dir);
    assert.ok(resv, 'a turn-owned reservation was minted for the initial reviewer turn');
    assert.equal(resv!.decision, 'committed');
    assert.equal(reviewerSlot!.assignment_id, resv!.child_ids.assignment_id, 'slot bound to the DETERMINISTIC assignment id (not a random one)');
  });

  it('kill-switch (BRAINCLAW_TURN_OWNED_REVIEW=0): review + open_loop mints NO reservation (legacy inline dispatch)', async () => {
    process.env.BRAINCLAW_TURN_OWNED_REVIEW = '0';
    const res = await coordinate({ intent: 'review', open_loop: true, targetAgents: ['codex'] });
    assert.notEqual(res.response.isError, true);
    assert.equal(listReservations({}, workspace.dir).length, 0, 'kill-switch → no turn-owned reservation (legacy path)');
    const reviewerSlot = reviewLoop()!.slots.find((s) => s.role === 'reviewer')!;
    assert.match(reviewerSlot.assignment_id ?? '', /^asgn_|^asg_/, 'legacy random assignment id still binds the slot');
  });

  it('symmetric fan-out: two reviewers → two DISTINCT turn-owned reservations', async () => {
    delete process.env.BRAINCLAW_TURN_OWNED_REVIEW;
    const res = await coordinate({ intent: 'review', open_loop: true, targetAgents: ['codex', 'claude-code'], review_mode: 'symmetric' });
    assert.notEqual(res.response.isError, true);
    const committed = listReservations({ decision: 'committed' }, workspace.dir);
    assert.equal(committed.length, 2, 'one reservation per reviewer slot');
    assert.notEqual(committed[0]!.turn_id, committed[1]!.turn_id, 'distinct turn_ids (distinct slot_ids)');
    assert.notEqual(committed[0]!.child_ids.assignment_id, committed[1]!.child_ids.assignment_id, 'distinct assignment ids');
    assert.notEqual(committed[0]!.claim_id, committed[1]!.claim_id, 'parallel slots own distinct claims');
  });

  it('parses pipeline provenance for a downstream review loop', () => {
    const result = CoordinateRequestSchema.safeParse({
      intent: 'review', task: 'Review implementation', open_loop: true,
      linked: { source_loop_id: 'lop_source123', plan_ids: ['pln_a'], sequence_ids: ['seq_a'] },
    });
    assert.ok(result.success);
    assert.equal(result.data.linked?.source_loop_id, 'lop_source123');
  });

  it('non-regression: assign mints NO reservation (turn-owned is review-open_loop only)', async () => {
    delete process.env.BRAINCLAW_TURN_OWNED_REVIEW;
    const res = await coordinate({ intent: 'assign', scope: 'src/feature.ts', targetAgents: ['codex'] });
    assert.notEqual(res.response.isError, true);
    assert.equal(listReservations({}, workspace.dir).length, 0, 'assign never routes through the turn-owned fence');
  });
});
