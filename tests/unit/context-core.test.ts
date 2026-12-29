import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createInstruction } from '../../src/core/instructions.js';
import { archiveCandidate, saveCandidate } from '../../src/core/candidates.js';
import { generateClaimId, saveClaim } from '../../src/core/claims.js';
import fs from 'node:fs';
import path from 'node:path';
import { defaultConfig, saveConfig } from '../../src/core/config.js';
import { ensureMemoryDir } from '../../src/core/io.js';
import { buildContext, buildContextDigest, renderContextMarkdown, renderContextPromptTemplate } from '../../src/core/context.js';
import { runSessionStart } from '../../src/commands/session-start.js';
import { saveRuntimeNote } from '../../src/core/runtime.js';
import { mutateState, saveState } from '../../src/core/state.js';
import { saveOperationalTrap } from '../../src/core/traps.js';
import { createAssignment, loadAssignment, transitionAssignment } from '../../src/core/assignments.js';
import { closeLoop, openLoop } from '../../src/core/loops/store.js';
import type { Candidate, PlanItem, RuntimeNote, State } from '../../src/core/schema.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

describe('core/context', () => {
  let workspace: TestWorkspace;
  let restoreCwd: (() => void) | undefined;
  let previousTestMode: string | undefined;

  beforeEach(() => {
    // pln#640 — buildContext short-circuits ALL bootstrap machinery when
    // BRAINCLAW_TEST_MODE=1 (context.ts). CI never sets it; agent shells set it
    // to protect the real store. Scrub it so this file behaves like CI
    // regardless of the runner's ambient environment.
    previousTestMode = process.env.BRAINCLAW_TEST_MODE;
    delete process.env.BRAINCLAW_TEST_MODE;
    workspace = createTestWorkspace({
      prefix: 'bclaw-context-',
      projectId: 'prj_ctx_test',
      knownProjects: ['auth'],
      reputationEnabled: true,
    });
    restoreCwd = workspace.useCwd();
  });

  afterEach(() => {
    if (previousTestMode === undefined) delete process.env.BRAINCLAW_TEST_MODE;
    else process.env.BRAINCLAW_TEST_MODE = previousTestMode;
    restoreCwd?.();
    workspace.cleanup();
  });

  it('builds context with layered instructions, pending candidates, and resume summary', () => {
    const currentAgent = workspace.currentAgent;
    const openclaw = workspace.registerAgent('openclaw');

    createInstruction('Always read project memory before edits', {
      layer: 'global',
      author: currentAgent.agent_name,
    }, workspace.dir);
    createInstruction('Prefer auth gateway conventions', {
      layer: 'project',
      scope: 'auth',
      author: currentAgent.agent_name,
    }, workspace.dir);
    createInstruction('OpenClaw must summarize blockers explicitly', {
      layer: 'agent',
      scope: openclaw.agent_name,
      author: currentAgent.agent_name,
    }, workspace.dir);

    const state: State = {
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [
        {
          id: 'dec_auth_context',
          text: 'Auth gateway now handles token validation',
          created_at: iso(40),
          author: currentAgent.agent_name,
          author_id: currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          host_id: 'host-a',
          session_id: 'sess_ctx_decision',
          related_paths: ['auth/routes.ts'],
          tags: ['auth'],
        },
      ],
      known_traps: [],
      open_handoffs: [],
      plan_items: [
        {
          id: 'pln_auth_context',
          text: 'Ship auth gateway rollout',
          created_at: iso(50),
          updated_at: iso(30),
          author: currentAgent.agent_name,
          status: 'in_progress',
          priority: 'high',
          project: 'auth',
          tags: ['auth'],
          related_paths: ['auth/**'],
          depends_on: [],
        },
      ],
    };
    saveState(state, workspace.dir);

    const pending: Candidate = {
      id: 'cnd_auth_pending',
      type: 'decision',
      text: 'Document auth gateway rollback criteria',
      created_at: iso(15),
      author: currentAgent.agent_name,
      author_id: currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      host_id: 'host-a',
      session_id: 'sess_ctx_pending',
      tags: ['auth'],
      status: 'pending',
      related_paths: ['auth/**'],
      star_count: 2,
      starred_by: ['alice', 'bob'],
      usage_count: 1,
      usage_events: [{ by: 'alice', context: 'auth rollout', created_at: iso(10) }],
    };
    saveCandidate(pending, workspace.dir);

    const accepted: Candidate = {
      ...pending,
      id: 'cnd_auth_accepted',
      text: 'Persist auth gateway findings in canonical memory',
      created_at: iso(25),
      status: 'accepted',
      source: 'auto',
      resolved_at: iso(5),
      resolved_by: currentAgent.agent_name,
      resolution_reason: 'Useful and durable.',
    };
    archiveCandidate(accepted, 'accepted', workspace.dir);

    const runtimeNote: RuntimeNote = {
      id: 'rtn_auth_resume',
      agent: currentAgent.agent_name,
      agent_id: currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      session_id: 'sess_ctx_runtime',
      text: 'Observed auth retries during gateway rollout',
      created_at: iso(12),
      project: 'auth',
      plan_id: 'pln_auth_context',
      tags: ['auth', 'gateway'],
      visibility: 'shared',
      host_id: 'host-a',
      note_type: 'observation',
    };
    saveRuntimeNote(runtimeNote, workspace.dir);

    const result = buildContext({
      target: 'auth/routes.ts',
      agent: openclaw.agent_name,
      includePending: true,
      maxItems: 6,
    });

    assert.equal(result.project, 'auth');
    assert.equal(result.agent, openclaw.agent_name);
    assert.equal(result.agent_id, openclaw.agent_id);
    assert.ok(result.resume_summary);
    assert.equal(result.resume_summary?.agent_name, currentAgent.agent_name);
    assert.ok(result.resume_summary && result.resume_summary.internal_trust > 0);
    assert.equal(result.execution_context, undefined);
    assert.equal(result.agent_tooling, undefined);
    assert.deepEqual(
      result.resolved_instructions.map((item) => item.text),
      [
        'Always read project memory before edits',
        'Prefer auth gateway conventions',
        'OpenClaw must summarize blockers explicitly',
      ],
    );
    assert.ok(result.selected.some((item) => item.section === 'candidate' && item.id === pending.id));

    const runtimeItem = result.selected.find((item) => item.section === 'runtime');
    assert.ok(runtimeItem);
    assert.equal(runtimeItem?.provenance?.session_id, 'sess_ctx_runtime');

    const markdown = renderContextMarkdown(result, true);
    assert.match(markdown, /Resume summary for testuser:/);
    assert.match(markdown, /Instructions:/);
    assert.match(markdown, /\{why:/);

    const template = renderContextPromptTemplate(result);
    assert.match(template, /```memory-context/);
    assert.match(template, /resume_summary:/);
    assert.match(template, /instructions:/);
  });

  it('keeps semantic matches ahead of higher-trust but irrelevant memory', () => {
    const trusted = workspace.registerAgent('trusted-bot');
    const novice = workspace.registerAgent('novice-bot');

    for (const index of [1, 2, 3]) {
      archiveCandidate({
        id: `cnd_trusted_${index}`,
        type: 'decision',
        text: `Trusted signal ${index}`,
        created_at: iso(20 + index),
        author: trusted.agent_name,
        author_id: trusted.agent_id,
        project_id: 'prj_ctx_test',
        tags: ['ops'],
        status: 'accepted',
        star_count: 0,
        starred_by: [],
        usage_count: 0,
        usage_events: [],
        resolved_at: iso(5),
        resolved_by: workspace.currentAgent.agent_name,
      }, 'accepted', workspace.dir);
    }

    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [
        {
          id: 'dec_trusted_queue',
          text: 'Queue worker rollout step trusted',
          created_at: iso(8),
          author: trusted.agent_name,
          author_id: trusted.agent_id,
          project_id: 'prj_ctx_test',
          tags: ['queue'],
        },
        {
          id: 'dec_novice_auth',
          text: 'Auth gateway token validation',
          created_at: iso(7),
          author: novice.agent_name,
          author_id: novice.agent_id,
          project_id: 'prj_ctx_test',
          tags: ['auth'],
        },
      ],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const result = buildContext({ target: 'auth', maxItems: 3 });
    assert.equal(result.selected[0].text, 'Auth gateway token validation');
    assert.ok(result.selected[0].reasons.some((reason) => reason.includes('auth')));
  });

  it('uses bounded trust bonus to break otherwise similar ties', () => {
    const trusted = workspace.registerAgent('trusted-bot');
    const novice = workspace.registerAgent('novice-bot');

    for (const index of [1, 2, 3]) {
      archiveCandidate({
        id: `cnd_queue_trusted_${index}`,
        type: 'decision',
        text: `Trusted queue signal ${index}`,
        created_at: iso(25 + index),
        author: trusted.agent_name,
        author_id: trusted.agent_id,
        project_id: 'prj_ctx_test',
        tags: ['queue'],
        status: 'accepted',
        star_count: 0,
        starred_by: [],
        usage_count: 0,
        usage_events: [],
        resolved_at: iso(6),
        resolved_by: workspace.currentAgent.agent_name,
      }, 'accepted', workspace.dir);
    }

    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [
        {
          id: 'dec_queue_trusted',
          text: 'Queue worker rollout step',
          created_at: iso(8),
          author: trusted.agent_name,
          author_id: trusted.agent_id,
          project_id: 'prj_ctx_test',
          tags: ['queue'],
        },
        {
          id: 'dec_queue_novice',
          text: 'Queue worker rollout step',
          created_at: iso(7),
          author: novice.agent_name,
          author_id: novice.agent_id,
          project_id: 'prj_ctx_test',
          tags: ['queue'],
        },
      ],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const result = buildContext({ target: 'queue', maxItems: 2 });
    assert.equal(result.selected[0].provenance?.actor, trusted.agent_name);
    assert.ok(result.selected[0].reasons.some((reason) => reason.includes('reputation signal')));
  });

  it('filters machine-local runtime signals by host and applies character budgets', () => {
    const restoreHost = workspace.setHostId('host-a');

    try {
      saveRuntimeNote({
        id: 'rtn_host_a',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_ctx_test',
        session_id: 'sess_host_a',
        text: 'Local npm workaround on host A',
        created_at: iso(9),
        tags: ['windows', 'npm'],
        visibility: 'machine',
        host_id: 'host-a',
        note_type: 'observation',
      }, workspace.dir);
      saveRuntimeNote({
        id: 'rtn_host_b',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_ctx_test',
        session_id: 'sess_host_b',
        text: 'Remote npm workaround on host B',
        created_at: iso(8),
        tags: ['windows', 'npm'],
        visibility: 'machine',
        host_id: 'host-b',
        note_type: 'observation',
      }, workspace.dir);
      saveOperationalTrap({
        id: 'trp_host_a',
        text: 'Windows npm path workaround',
        created_at: iso(7),
        author: workspace.currentAgent.agent_name,
        author_id: workspace.currentAgent.agent_id,
        project_id: 'prj_ctx_test',
        status: 'active',
        severity: 'medium',
        tags: ['windows'],
        visibility: 'machine',
        host_id: 'host-a',
      }, workspace.dir);

      const localOnly = buildContext({ target: 'npm windows', maxItems: 5 });
      const localTexts = localOnly.selected.map((item) => item.text);
      assert.ok(localTexts.includes('Local npm workaround on host A'));
      assert.ok(localTexts.includes('Windows npm path workaround'));
      assert.ok(!localTexts.includes('Remote npm workaround on host B'));

      const allHosts = buildContext({ target: 'npm windows', allHosts: true, maxItems: 5 });
      assert.ok(allHosts.selected.some((item) => item.text === 'Remote npm workaround on host B'));

      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [
          {
            id: 'dec_long_1',
            text: 'A very long auth decision that should consume most of the available character budget',
            created_at: iso(6),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_ctx_test',
            tags: ['auth'],
          },
          {
            id: 'dec_long_2',
            text: 'Another auth decision that should be excluded when the context payload is tightly bounded',
            created_at: iso(5),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_ctx_test',
            tags: ['auth'],
          },
        ],
        known_traps: [],
        open_handoffs: [],
        plan_items: [],
      }, workspace.dir);

      const budgeted = buildContext({ target: 'auth', maxChars: 120, maxItems: 5 });
      assert.equal(budgeted.selected.length, 1);
    } finally {
      restoreHost();
    }
  });

  it('builds scoped activity and a bounded digest for a target', () => {
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [
        {
          id: 'cst_auth_freeze',
          text: 'Auth rollout is frozen for production deploys',
          created_at: iso(90),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'active',
          tags: ['auth'],
          related_paths: ['auth/**'],
        },
      ],
      recent_decisions: [
        {
          id: 'dec_auth_recent',
          text: 'Auth requests now go through the gateway',
          created_at: iso(20),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          related_paths: ['auth/routes.ts'],
          tags: ['auth'],
        },
      ],
      known_traps: [
        {
          id: 'trp_auth_high',
          text: 'Auth refresh is flaky in CI',
          created_at: iso(10),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'active',
          severity: 'high',
          tags: ['auth'],
          related_paths: ['auth/**'],
          visibility: 'shared',
        },
      ],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    saveCandidate({
      id: 'cnd_auth_scope',
      type: 'decision',
      text: 'Document auth rollback flow',
      created_at: iso(5),
      author: workspace.currentAgent.agent_name,
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      session_id: 'sess_scope_pending',
      related_paths: ['auth/**'],
      tags: ['auth'],
      status: 'pending',
      star_count: 0,
      starred_by: [],
      usage_count: 0,
      usage_events: [],
    }, workspace.dir);

    saveRuntimeNote({
      id: 'rtn_auth_scope',
      agent: workspace.currentAgent.agent_name,
      agent_id: workspace.currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      session_id: 'sess_scope_runtime',
      text: 'Auth runtime note for current rollout',
      created_at: iso(4),
      project: 'auth',
      tags: ['auth'],
      visibility: 'shared',
      note_type: 'observation',
    }, workspace.dir);

    const result = buildContext({
      target: 'auth/routes.ts',
      includePending: true,
      digest: true,
      maxItems: 8,
      cwd: workspace.dir,
    });

    assert.equal(result.scoped_activity?.scope, 'auth/routes.ts');
    assert.equal(result.scoped_activity?.last_decision?.id, 'dec_auth_recent');
    assert.equal(result.scoped_activity?.last_trap?.id, 'trp_auth_high');
    assert.equal(result.scoped_activity?.recent_notes, 1);
    assert.equal(result.scoped_activity?.pending_candidates, 1);
    assert.equal(result.scoped_activity?.last_agent, workspace.currentAgent.agent_name);
    assert.equal(result.scoped_activity?.last_session, 'sess_scope_runtime');
    assert.ok(result.digest);
    assert.ok(result.digest?.includes('High trap: Auth refresh is flaky in CI'));
    assert.ok(result.digest?.includes('Active constraint: Auth rollout is frozen for production deploys'));
    assert.ok(result.digest?.includes('Scoped activity on auth/routes.ts: 1 recent note(s)'));
    assert.ok((result.digest?.split('\n').length ?? 0) <= 5);

    const rebuiltDigest = buildContextDigest(result);
    assert.equal(rebuiltDigest, result.digest);
  });

  function saveDecisions(decisions: Array<{ id: string; text: string; minutesAgo?: number; related_paths?: string[] }>): void {
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: decisions.map(({ minutesAgo = 10, ...decision }) => ({
        ...decision,
        created_at: iso(minutesAgo),
        author: workspace.currentAgent.agent_name,
        tags: [],
      })),
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);
  }

  function claimAsMe(scope: string, extra: { plan_id?: string } = {}): void {
    saveClaim({
      id: generateClaimId(),
      agent: workspace.currentAgent.agent_name,
      agent_id: workspace.currentAgent.agent_id,
      scope,
      description: `Working on ${scope}`,
      created_at: iso(1),
      status: 'active',
      ...extra,
    }, workspace.dir);
  }

  it('serves items linked to a file of the target folder, and none linked only to the files I claimed', () => {
    claimAsMe('docs');
    saveDecisions([
      { id: 'dec_a_elsewhere', text: 'Kept for the release', related_paths: ['docs/guide.md'] },
      { id: 'dec_b_inside', text: 'Tokens expire hourly', related_paths: ['src/auth/routes.ts'] },
      { id: 'dec_c_same', text: 'One module per provider', related_paths: ['src/auth/'] },
    ]);

    const result = buildContext({ target: 'src/auth', agent: workspace.currentAgent.agent_name, cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.selected.map((item) => item.id), ['dec_c_same', 'dec_b_inside']);
  });

  it('ranks what is linked to the target before handoffs that only list it', () => {
    const target = 'src/billing/invoice.ts';
    const base = { author: 'seed', tags: [], created_at: iso(200 * 24 * 60) };
    mutateState((state) => {
      state.known_traps.push({
        ...base, id: 'trp_linked', text: 'Rounding twice loses a cent.', status: 'active', severity: 'high', visibility: 'shared', related_paths: [target],
      });
      state.active_constraints.push({ ...base, id: 'cst_linked', text: 'Totals are integers.', status: 'active', related_paths: [target] });
      state.open_handoffs.push(...Array.from({ length: 8 }, (_, i) => ({
        ...base, id: `hnd_${i}`, text: `Session ended. Files touched:\n- ${target}\n- README.md`, from: 'a', to: 'b', status: 'open' as const,
      })));
    }, workspace.dir);

    const result = buildContext({ target, cwd: workspace.dir, bootstrap: false });
    assert.equal(result.selected.length, 8);
    assert.deepEqual(result.selected.slice(0, 2).map((item) => item.id).sort(), ['cst_linked', 'trp_linked']);
  });

  const servedFor = (target: string): string[] =>
    buildContext({ target, cwd: workspace.dir, bootstrap: false }).selected.map((item) => item.id).sort();

  it('finds the names of a target as whole words only', () => {
    saveDecisions([
      { id: 'dec_score', text: 'Keep the score display stable' },
      { id: 'dec_word', text: 'The core of the product is the queue' },
      { id: 'dec_path', text: 'Nothing under src/core/ reads the network' },
      { id: 'dec_initial', text: 'Definitions of the initial page need a finite timeout' },
      { id: 'dec_init', text: 'Run init twice and nothing changes' },
    ]);

    assert.deepEqual(servedFor('src/core'), ['dec_path']);
    assert.deepEqual(servedFor('src/init.ts'), ['dec_init']);
  });

  it('wants more than one common word to tie an item to a sentence', () => {
    saveDecisions([
      { id: 'dec_mail', text: 'The mail queue drops a message in production' },
      { id: 'dec_page', text: 'We render every page twice' },
      { id: 'dec_login', text: 'The login page keeps no cookie' },
      { id: 'dec_file', text: 'routes.ts is generated' },
    ]);

    assert.deepEqual(servedFor('fix a crash in the login page'), ['dec_login']);
    assert.deepEqual(servedFor('fix src/auth/routes.ts first'), ['dec_file']);
    assert.deepEqual(servedFor('login'), ['dec_login']);
  });

  it('does not search the text for the extension or the folder names of a target path', () => {
    saveDecisions([
      { id: 'dec_a_noise', text: 'Scripts under src and core stay small' },
      { id: 'dec_b_queue', text: 'The queue drains before exit' },
    ]);

    const result = buildContext({ target: 'src/core/queue.ts', cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.selected.map((item) => item.id), ['dec_b_queue']);
    assert.equal(result.scoped_activity?.last_decision?.id, 'dec_b_queue');
  });

  it('serves the constraints of the whole project for any target, but not one that ended', () => {
    const constraint = { author: workspace.currentAgent.agent_name, tags: [], created_at: iso(120) };
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [
        { ...constraint, id: 'cst_project', text: 'Never edit generated files', status: 'active' },
        { ...constraint, id: 'cst_elsewhere', text: 'Written for operators', status: 'active', related_paths: ['docs/'] },
        { ...constraint, id: 'cst_resolved', text: 'Freeze during the migration', status: 'resolved' },
        { ...constraint, id: 'cst_past', text: 'No deploy this week', status: 'active', expires_at: iso(60) },
      ],
      recent_decisions: [],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const result = buildContext({ target: 'src/auth/routes.ts', cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.selected.map((item) => item.id), ['cst_project']);
  });

  it('ranks the newest item first when scores are equal', () => {
    saveDecisions([
      { id: 'dec_a_old', text: 'Logs go to stderr', minutesAgo: 90 },
      { id: 'dec_b_new', text: 'Logs go to a file', minutesAgo: 5 },
      { id: 'dec_c_mid', text: 'Logs rotate daily', minutesAgo: 45 },
    ]);

    const result = buildContext({ target: 'logs', cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.selected.map((item) => item.id), ['dec_b_new', 'dec_c_mid', 'dec_a_old']);
  });

  it('boosts items in my claimed folder, not in a folder whose name starts the same', () => {
    claimAsMe('src/auth');
    saveDecisions([
      { id: 'dec_a_legacy', text: 'Frozen', related_paths: ['src/auth-legacy/routes.ts'] },
      { id: 'dec_b_auth', text: 'Active', related_paths: ['src/auth/routes.ts'] },
    ]);

    const result = buildContext({ cwd: workspace.dir, agent: workspace.currentAgent.agent_name, bootstrap: false });
    const boosted = result.selected.filter((item) => item.reasons.includes('agent-layer: my claimed scope'));
    assert.deepEqual(boosted.map((item) => item.id), ['dec_b_auth']);
  });

  it('excludes resolved traps from active context and scoped activity', () => {
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [],
      known_traps: [
        {
          id: 'trp_active_01',
          text: 'Active auth trap',
          created_at: iso(10),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'active',
          severity: 'high',
          tags: ['auth'],
          related_paths: ['auth/**'],
          visibility: 'shared',
        },
        {
          id: 'trp_resolved_01',
          text: 'Resolved auth trap',
          created_at: iso(5),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'resolved',
          severity: 'high',
          tags: ['auth'],
          related_paths: ['auth/**'],
          visibility: 'shared',
        },
      ],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const result = buildContext({
      target: 'auth/routes.ts',
      digest: true,
      maxItems: 8,
      cwd: workspace.dir,
    });

    assert.ok(result.selected.some((item) => item.id === 'trp_active_01'));
    assert.ok(!result.selected.some((item) => item.id === 'trp_resolved_01'));
    assert.equal(result.scoped_activity?.last_trap?.id, 'trp_active_01');
    assert.ok(result.digest?.includes('High trap: Active auth trap'));
    assert.ok(!result.digest?.includes('Resolved auth trap'));
  });

  it('auto-bootstraps derived signals when canonical memory is sparse', () => {
    fs.writeFileSync(path.join(workspace.dir, 'README.md'), '# Brownfield Auth\n\n## Build\n\n- npm run build\n', 'utf-8');
    fs.writeFileSync(path.join(workspace.dir, 'AGENTS.md'), '# Agent Rules\n\n- Read AGENTS.md before edits\n', 'utf-8');
    fs.writeFileSync(path.join(workspace.dir, 'package.json'), JSON.stringify({
      scripts: { build: 'npm run build', test: 'npm test' },
    }, null, 2), 'utf-8');

    const result = buildContext({
      target: 'src/auth/routes.ts',
      digest: true,
      cwd: workspace.dir,
    });

    assert.equal(result.context_schema, '1.2');
    assert.equal(result.memory_density, 'low');
    assert.equal(result.bootstrap_available, true);
    assert.ok((result.derived_signals?.length ?? 0) > 0);
    assert.ok(result.derived_signals?.some((signal) => signal.seed_kind === 'agent_rule'));
    assert.ok(result.execution_context);
    assert.ok(result.agent_tooling);
    assert.equal(result.agent_tooling?.agents_md_present, true);
    assert.deepEqual(result.agent_tooling?.agents_rules, ['Read AGENTS.md before edits']);
    assert.match(result.digest ?? '', /Derived (agent_rule|command|convention):/);
    assert.match(result.digest ?? '', /Agent rule: Read AGENTS\.md before edits/);

    const markdown = renderContextMarkdown(result, false);
    assert.match(markdown, /Context schema: 1\.2/);
    assert.match(markdown, /Derived signals:/);
    assert.match(markdown, /No relevant canonical memory found\./);
    assert.match(markdown, /Execution context:/);
    assert.match(markdown, /Agent tooling:/);

    const template = renderContextPromptTemplate(result, false);
    assert.match(template, /context_schema: 1\.2/);
  });

  it('resolves a child project store when a workspace target path points into a nested project', () => {
    // Ensure store chain can walk up from child to workspace root even when
    // the tmpdir is outside $HOME (e.g. /tmp on CI Linux vs /home/runner)
    const prevBoundary = process.env.BRAINCLAW_STORE_BOUNDARY;
    process.env.BRAINCLAW_STORE_BOUNDARY = workspace.dir;

    workspace.updateConfig((config) => {
      config.project_mode = 'multi-project';
      config.projects.strategy = 'folder';
    });

    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [
        {
          id: 'cst_workspace_parent',
          text: 'Workspace deploy guardrail',
          created_at: iso(20),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'active',
          tags: ['workspace'],
        },
      ],
      recent_decisions: [],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const childDir = path.join(workspace.dir, 'apps', 'lodestar');
    fs.mkdirSync(childDir, { recursive: true });
    ensureMemoryDir(childDir);
    saveConfig(defaultConfig('lodestar', {
      projectId: 'prj_lodestar',
    }), childDir);
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [
        {
          id: 'dec_lodestar_child',
          text: 'Lodestar uses the new websocket transport',
          created_at: iso(5),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_lodestar',
          related_paths: ['src/app.ts'],
          tags: ['lodestar'],
        },
      ],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, childDir);

    const result = buildContext({
      target: 'apps/lodestar/src/app.ts',
      maxItems: 5,
      cwd: workspace.dir,
    });

    assert.equal(result.project_id, 'prj_lodestar');
    assert.ok(result.selected.some((item) => item.id === 'dec_lodestar_child'));
    assert.ok(result.selected.some((item) => item.id === 'cst_workspace_parent'));
    assert.equal(result.stores?.[0]?.cwd, childDir);
    assert.equal(result.stores?.[1]?.cwd, workspace.dir);

    // Restore boundary
    if (prevBoundary === undefined) delete process.env.BRAINCLAW_STORE_BOUNDARY;
    else process.env.BRAINCLAW_STORE_BOUNDARY = prevBoundary;
  });

  it('can disable bootstrap fallback when memory is sparse', () => {
    fs.writeFileSync(path.join(workspace.dir, 'README.md'), '# Brownfield Auth\n', 'utf-8');
    fs.writeFileSync(path.join(workspace.dir, 'AGENTS.md'), '# Agent Rules\n\n- Read AGENTS.md before edits\n', 'utf-8');

    const result = buildContext({
      target: 'src/auth/routes.ts',
      bootstrap: false,
      cwd: workspace.dir,
    });

    assert.equal(result.memory_density, 'low');
    assert.equal(result.bootstrap_available, false);
    assert.equal(result.derived_signals, undefined);
  });

  it('classifies memory density pre-budget so a tight char budget never reads as low', () => {
    const decisions = Array.from({ length: 8 }, (_, i) => ({
      id: `dec_density_${i}`,
      text: `Rich store decision number ${i} with enough text to consume the character budget`,
      created_at: iso(10 + i),
      author: workspace.currentAgent.agent_name,
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      host_id: 'host-a',
      session_id: 'sess_ctx_density',
      tags: ['auth'],
    }));
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: decisions,
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);

    const result = buildContext({
      maxChars: 10,
      cwd: workspace.dir,
    });

    assert.ok(result.selected.length < 8, 'char budget should have trimmed the selection');
    assert.equal(result.memory_density, 'high');
    assert.equal(result.derived_signals, undefined);
  });

  it('exposes agent tooling when AGENTS rules are present', () => {
    fs.writeFileSync(path.join(workspace.dir, 'AGENTS.md'), '# Agent Rules\n\n- Prefer focused diffs\n', 'utf-8');

    const result = buildContext({
      bootstrap: false,
      cwd: workspace.dir,
    });

    assert.ok(result.agent_tooling);
    assert.deepEqual(result.agent_tooling?.agents_rules, ['Prefer focused diffs']);
  });

  it('includes a compact context diff when sinceSession is requested', () => {
    process.env.BRAINCLAW_SESSION_ID = 'sess_ctx_diff';
    runSessionStart({ context: 'auth', cwd: workspace.dir });
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [
        {
          id: 'cst_ctx_diff',
          text: 'Auth deploys are frozen',
          created_at: new Date().toISOString(),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          status: 'active',
          tags: ['auth'],
        },
      ],
      recent_decisions: [
        {
          id: 'dec_ctx_diff',
          text: 'Auth requests now go through the gateway',
          created_at: new Date().toISOString(),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          tags: ['auth'],
        },
      ],
      known_traps: [],
      open_handoffs: [],
      plan_items: [],
    }, workspace.dir);
    saveCandidate({
      id: 'cnd_ctx_diff',
      type: 'decision',
      text: 'Document auth rollback flow',
      created_at: new Date().toISOString(),
      author: workspace.currentAgent.agent_name,
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      tags: ['auth'],
      status: 'pending',
      star_count: 0,
      starred_by: [],
      usage_count: 0,
      usage_events: [],
    }, workspace.dir);

    const result = buildContext({
      target: 'auth',
      sinceSession: 'sess_ctx_diff',
      digest: true,
      cwd: workspace.dir,
    });

    assert.equal(result.context_schema, '1.2');
    assert.ok(result.context_diff);
    assert.equal(result.context_diff?.since_session, 'sess_ctx_diff');
    assert.equal(result.context_diff?.counts.constraints, 1);
    assert.equal(result.context_diff?.counts.decisions, 1);
    assert.equal(result.context_diff?.counts.pending_candidates, 1);
    assert.match(result.digest ?? '', /New since session started:/);

    const markdown = renderContextMarkdown(result, false);
    assert.match(markdown, /New since session started:/);
    const template = renderContextPromptTemplate(result, false);
    assert.match(template, /context_diff:/);
  });

  it('plans and open handoffs appear in context even when many decisions exist', () => {
    const decisions = Array.from({ length: 10 }, (_, i) => ({
      id: `dec_priority_${i}`,
      text: `Decision signal ${i}`,
      created_at: iso(20 + i),
      author: workspace.currentAgent.agent_name,
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_ctx_test',
      host_id: 'host-a',
      session_id: 'sess_priority',
      related_paths: [] as string[],
      tags: [] as string[],
    }));

    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: decisions,
      known_traps: [],
      open_handoffs: [
        {
          id: 'hnd_priority_open',
          text: 'Open handoff from previous session',
          created_at: iso(5),
          author: workspace.currentAgent.agent_name,
          author_id: workspace.currentAgent.agent_id,
          project_id: 'prj_ctx_test',
          host_id: 'host-a',
          session_id: 'sess_priority',
          from: 'copilot',
          to: workspace.currentAgent.agent_name,
          status: 'open',
          tags: [] as string[],
          related_paths: [] as string[],
        },
      ],
      plan_items: [
        {
          id: 'pln_priority_todo',
          text: 'Ship the next fix',
          created_at: iso(15),
          updated_at: iso(10),
          author: workspace.currentAgent.agent_name,
          status: 'todo',
          priority: 'high',
          tags: [] as string[],
          related_paths: [] as string[],
          depends_on: [],
        },
      ],
    }, workspace.dir);

    // No target — base scoring only. Handoffs must beat decisions; plans have their own list.
    const result = buildContext({ maxItems: 8, cwd: workspace.dir });

    const handoffItem = result.selected.find((i) => i.section === 'handoff');
    assert.ok(handoffItem, 'open handoff should appear in context');
    assert.ok(handoffItem!.reasons.some((r) => r.includes('open handoff signal')), 'handoff should have open handoff signal reason');
    assert.deepEqual(result.plan_summary?.map((plan) => plan.id), ['pln_priority_todo'], 'plan should appear in context');
  });

  function openPlan(id: string, extra: Partial<PlanItem> = {}): PlanItem {
    return {
      id,
      text: `Plan ${id}`,
      created_at: iso(15),
      updated_at: iso(10),
      author: 'someone',
      status: 'todo',
      priority: 'medium',
      tags: [],
      depends_on: [],
      ...extra,
    } as PlanItem;
  }

  it('leaves every ranked place to knowledge and says how many plans are not listed', () => {
    const linked = { related_paths: ['src/auth/routes.ts'] };
    saveDecisions(Array.from({ length: 4 }, (_, i) => ({ id: `dec_${i}`, text: `Auth decision ${i}`, ...linked })));
    mutateState((state) => {
      state.plan_items.push(
        ...Array.from({ length: 7 }, (_, i) => openPlan(`pln_todo_${i}`, linked)),
        openPlan('pln_running', { ...linked, status: 'in_progress' }),
        openPlan('pln_elsewhere', { related_paths: ['docs/guide.md'], status: 'in_progress' }),
      );
    }, workspace.dir);

    const result = buildContext({ target: 'src/auth/routes.ts', maxItems: 4, cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.selected.map((item) => item.section), ['decision', 'decision', 'decision', 'decision']);
    assert.equal(result.plan_summary?.length, 5);
    assert.deepEqual(result.plan_summary?.[0], { id: 'pln_running', short_label: 'Plan pln_running', status: 'in_progress, medium' });
    assert.ok(!result.plan_summary?.some((plan) => plan.id === 'pln_elsewhere'));
    assert.deepEqual(result.omitted, [{ what: 'open plans', count: 4, via: { tool: 'bclaw_context', args: { kind: 'board' } } }]);

    const markdown = renderContextMarkdown(result);
    assert.match(markdown, /- \[pln_running\] <plan> Plan pln_running \(in_progress, medium\)/);
    assert.match(markdown, /- 4 open plans: bclaw_context\({"kind":"board"}\)/);
    assert.match(renderContextPromptTemplate(result), /id=pln_running status="in_progress, medium"/);
  });

  it('keeps the plans I work on visible when they do not name the target', () => {
    const mine = { agent: workspace.currentAgent.agent_name, agent_id: workspace.currentAgent.agent_id };
    claimAsMe('docs', { plan_id: 'pln_claimed' });
    createAssignment({
      agent: mine.agent,
      dispatcher_agent: 'codex',
      scope: 'docs',
      description: 'Dispatched work',
      claim_id: 'clm_dispatched',
      plan_id: 'pln_dispatched',
    }, workspace.dir);
    saveDecisions([]);
    mutateState((state) => {
      state.plan_items.push(
        openPlan('pln_unrelated'),
        openPlan('pln_claimed'),
        openPlan('pln_dispatched'),
        openPlan('pln_assigned', { assignee: mine.agent }),
      );
    }, workspace.dir);

    const result = buildContext({ target: 'src/auth/routes.ts', agent: mine.agent, cwd: workspace.dir, bootstrap: false });
    assert.deepEqual(result.plan_summary?.map((plan) => plan.id), ['pln_claimed', 'pln_dispatched', 'pln_assigned']);
  });

  it('adds compact session metrics for the current session context', () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    const previousAgent = process.env.BRAINCLAW_AGENT_NAME;
    process.env.BRAINCLAW_SESSION_ID = 'sess_ctx_metrics';
    process.env.BRAINCLAW_AGENT_NAME = workspace.currentAgent.agent_name;

    try {
      runSessionStart({ context: 'auth', cwd: workspace.dir });
      saveRuntimeNote({
        id: 'rtn_ctx_metrics',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_ctx_test',
        session_id: 'sess_ctx_metrics',
        text: 'Captured a compact runtime checkpoint',
        created_at: new Date().toISOString(),
        tags: ['auth'],
        visibility: 'shared',
        note_type: 'observation',
      }, workspace.dir);

      const result = buildContext({
        target: 'auth',
        cwd: workspace.dir,
      });

      assert.ok(result.session_metrics);
      assert.equal(result.session_metrics?.active_claims, 0);
      assert.equal(result.session_metrics?.edits_since_last_memory, 0);
      assert.ok((result.session_metrics?.session_duration_minutes ?? -1) >= 0);
      assert.ok(result.session_metrics?.last_brainclaw_write);

      const template = renderContextPromptTemplate(result, false);
      assert.match(template, /session_metrics:/);
      assert.match(template, /active_claims: 0/);
      assert.match(template, /edits_since_last_memory: 0/);
      assert.match(template, /last_brainclaw_write:/);
    } finally {
      if (previousSession === undefined) delete process.env.BRAINCLAW_SESSION_ID;
      else process.env.BRAINCLAW_SESSION_ID = previousSession;
      if (previousAgent === undefined) delete process.env.BRAINCLAW_AGENT_NAME;
      else process.env.BRAINCLAW_AGENT_NAME = previousAgent;
    }
  });

  it('reconciles closed review-loop assignments without exposing stale active work', () => {
    const loop = openLoop({
      kind: 'review',
      title: 'stale review',
      created_by: workspace.currentAgent.agent_name,
      mode: 'symmetric',
      slots: [{ role: 'reviewer', agent: workspace.currentAgent.agent_name }],
    }, workspace.dir);
    const assignment = createAssignment({
      claim_id: 'clm_context_reconcile',
      agent: workspace.currentAgent.agent_name,
      agent_id: workspace.currentAgent.agent_id,
      dispatcher_agent: 'bclaw_coordinate',
      scope: `review-loop:${loop.id}`,
      description: 'stale review assignment',
    }, workspace.dir);
    transitionAssignment(assignment.id, 'offered', { actor: 'bclaw_coordinate' }, workspace.dir);
    closeLoop({ id: loop.id, final_status: 'completed', reason: 'done', actor: workspace.currentAgent.agent_name }, workspace.dir);

    const result = buildContext({ agent: workspace.currentAgent.agent_name, cwd: workspace.dir });

    assert.equal(loadAssignment(assignment.id, workspace.dir)?.status, 'completed');
    assert.ok(!result.open_work?.active_assignments.some((item) => item.id === assignment.id));
  });
});
