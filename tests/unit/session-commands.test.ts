import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { clearCurrentSession, loadCurrentSession } from '../../src/core/identity.js';
import { endSession, runSessionEnd } from '../../src/commands/session-end.js';
import { loadSessionSnapshot, runSessionStart, startSession } from '../../src/commands/session-start.js';
import { listCandidates, saveCandidate } from '../../src/core/candidates.js';
import { saveClaim } from '../../src/core/claims.js';
import { saveRuntimeNote } from '../../src/core/runtime.js';
import { loadState, saveState } from '../../src/core/state.js';
import { appendAuditEntry } from '../../src/core/audit.js';
import { DEFAULT_CHECKPOINT_INTERVAL } from '../../src/core/events/checkpoint.js';
import { forceAppendJournalRecords, journalDir } from '../../src/core/events/journal.js';
import { verifyProjectionsAgainstJournal } from '../../src/core/events/verify.js';
import { EntityNotFoundError, getEntity } from '../../src/core/entity-operations.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';

async function captureLogs(fn: () => void | Promise<void>): Promise<string[]> {
  const originalLog = console.log;
  const originalError = console.error;
  const logs: string[] = [];

  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    throw new Error(args.map(String).join(' '));
  };

  try {
    await fn();
    return logs;
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function git(args: string[], cwd: string): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf-8',
  });
  assert.equal(result.status, 0, result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}

function initGitRepo(dir: string): void {
  git(['init'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test User'], dir);
}

describe('session commands', { concurrency: false }, () => {
  let workspace: TestWorkspace;
  let previousBrainclawAgentName: string | undefined;
  let previousBrainclawAgent: string | undefined;

  beforeEach(() => {
    workspace = createTestWorkspace({
      prefix: 'bclaw-session-',
      projectId: 'prj_session_test',
      currentAgent: 'copilot',
    });
    previousBrainclawAgentName = process.env.BRAINCLAW_AGENT_NAME;
    previousBrainclawAgent = process.env.BRAINCLAW_AGENT;
    process.env.BRAINCLAW_AGENT_NAME = workspace.currentAgent.agent_name;
    delete process.env.BRAINCLAW_AGENT;
  });

  afterEach(() => {
    if (previousBrainclawAgentName === undefined) delete process.env.BRAINCLAW_AGENT_NAME;
    else process.env.BRAINCLAW_AGENT_NAME = previousBrainclawAgentName;
    if (previousBrainclawAgent === undefined) delete process.env.BRAINCLAW_AGENT;
    else process.env.BRAINCLAW_AGENT = previousBrainclawAgent;
    workspace.cleanup();
  });

  it('starts a session by storing a snapshot and a session_start runtime note', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_start_test';
    try {
      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [
          {
            id: 'dec_session',
            text: 'Auth gateway routes OAuth',
            created_at: new Date().toISOString(),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_session_test',
            tags: ['auth'],
          },
        ],
        known_traps: [],
        open_handoffs: [],
        plan_items: [],
      }, workspace.dir);

      const logs = await captureLogs(async () => {
        await runSessionStart({ context: 'auth', cwd: workspace.dir });
      });

      assert.ok(logs[0].includes('Session started: sess_start_test'));
      const snapshot = loadSessionSnapshot('sess_start_test', workspace.dir);
      assert.ok(snapshot);
      assert.equal(snapshot?.agent, workspace.currentAgent.agent_name);
      assert.equal(snapshot?.context_target, 'auth');
      assert.equal(snapshot?.initial_context_hash, undefined);
      assert.equal(loadCurrentSession(workspace.dir)?.session_id, 'sess_start_test');

      const sessionDir = path.join(workspace.dir, '.brainclaw', 'coordination', 'runtime', workspace.currentAgent.agent_name);
      const sessionNotes = fs.readdirSync(sessionDir)
        .filter((file) => file.endsWith('.json'))
        .map((file) => JSON.parse(fs.readFileSync(path.join(sessionDir, file), 'utf-8')));
      assert.ok(sessionNotes.some((note) => note.note_type === 'session_start' && note.session_id === 'sess_start_test'));
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });

  it('ends a session, reports memory changes, and auto-reflects observation notes', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_end_test';
    try {
      await captureLogs(async () => {
        await runSessionStart({ context: 'auth', cwd: workspace.dir });
      });

      saveRuntimeNote({
        id: 'rtn_session_obs',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_session_test',
        session_id: 'sess_end_test',
        text: 'Use auth rollout gateway policy for this session',
        created_at: new Date().toISOString(),
        tags: ['auth'],
        visibility: 'shared',
        note_type: 'observation',
      }, workspace.dir);

      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [
          {
            id: 'dec_session_end',
            text: 'Auth context changed during session',
            created_at: new Date().toISOString(),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_session_test',
            tags: ['auth'],
          },
        ],
        known_traps: [],
        open_handoffs: [],
        plan_items: [],
      }, workspace.dir);

      const logs = await captureLogs(async () => {
        await runSessionEnd({ session: 'sess_end_test', autoReflect: true, cwd: workspace.dir });
      });

      assert.ok(logs[0].includes('Session ended: sess_end_test'));
      assert.ok(logs.some((line) => line.includes('Candidates created from auto-reflect: 1')));
      assert.ok(logs.some((line) => line.includes('1 decision')));

      const pending = listCandidates('pending', workspace.dir);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].text, 'Use auth rollout gateway policy for this session');
      assert.equal(pending[0].session_id, 'sess_end_test');
      assert.equal(loadCurrentSession(workspace.dir), undefined);
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });

  it('supports JSON session start/end flows without auto-reflect when no memory changes occur', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_json_test';
    try {
      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [
          {
            id: 'dec_session_json',
            text: 'Stable auth gateway context',
            created_at: new Date().toISOString(),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_session_test',
            tags: ['auth'],
          },
        ],
        known_traps: [],
        open_handoffs: [],
        plan_items: [],
      }, workspace.dir);

      const startLogs = await captureLogs(async () => {
        await runSessionStart({ context: 'auth', json: true, cwd: workspace.dir });
      });
      const startResult = JSON.parse(startLogs[0] ?? '{}') as { session_id?: string; context_target?: string };
      assert.equal(startResult.session_id, 'sess_json_test');
      assert.equal(startResult.context_target, 'auth');

      const endLogs = await captureLogs(async () => {
        await runSessionEnd({
          session: 'sess_json_test',
          summary: 'Stable session summary',
          autoReflect: false,
          json: true,
          cwd: workspace.dir,
        });
      });
      const endResult = JSON.parse(endLogs[0] ?? '{}') as {
        session_id?: string;
        candidates_created?: number;
        context_diff?: string;
        summary?: string;
      };
      assert.equal(endResult.session_id, 'sess_json_test');
      assert.equal(endResult.candidates_created, 0);
      assert.equal(endResult.context_diff, 'No memory changes detected');
      assert.equal(endResult.summary, 'Stable session summary');
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });

  it('includes local agent git hygiene warnings in session-start result when generated files are not ignored', async () => {
    initGitRepo(workspace.dir);
    fs.writeFileSync(path.join(workspace.dir, '.mcp.json'), '{}\n', 'utf-8');

    const result = await startSession({ cwd: workspace.dir });
    assert.deepEqual(result.agent_git_hygiene?.missing_gitignore_paths, ['.mcp.json']);
    assert.deepEqual(result.agent_git_hygiene?.tracked_paths, []);
  });

  it('runs non-critical maintenance work when maintenanceMode is full', async () => {
    saveState({
      version: 1,
      write_version: 1,
      active_constraints: [],
      recent_decisions: [],
      known_traps: [],
      open_handoffs: [],
      plan_items: Array.from({ length: 50 }, (_, index) => ({
        id: `pln_done_${index}`,
        text: `Completed plan ${index}`,
        status: 'done',
        priority: 'medium',
        type: 'chore',
        created_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
        updated_at: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString(),
        completed_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        author: workspace.currentAgent.agent_name,
        author_id: workspace.currentAgent.agent_id,
        project_id: 'prj_session_test',
        tags: [],
        depends_on: [],
      })),
    }, workspace.dir);

    const result = await startSession({ cwd: workspace.dir, maintenanceMode: 'full' });
    assert.equal(result.memory_pressure?.memory_pressure, true);
    assert.equal(result.memory_pressure?.done_plans, 50);
  });

  it('writes a journal checkpoint at session start only when checkpoint reads are enabled', async () => {
    const savedFlag = process.env.BRAINCLAW_PRIMARY_CHECKPOINT_READ;
    const checkpoints = () => {
      const dir = path.join(journalDir(workspace.dir), 'checkpoints');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.snapshot.json')) : [];
    };
    try {
      forceAppendJournalRecords(Array.from({ length: DEFAULT_CHECKPOINT_INTERVAL }, (_, i) => ({
        action: 'create' as const, item_type: 'decision' as const, item_id: `dec_${i}`, agent: 'system', payload: { id: `dec_${i}` },
      })), workspace.dir);

      delete process.env.BRAINCLAW_PRIMARY_CHECKPOINT_READ;
      await startSession({ cwd: workspace.dir, maintenanceMode: 'full' });
      assert.deepEqual(checkpoints(), []);

      process.env.BRAINCLAW_PRIMARY_CHECKPOINT_READ = '1';
      await startSession({ cwd: workspace.dir, maintenanceMode: 'full' });
      assert.equal(checkpoints().length, 1);
    } finally {
      if (savedFlag === undefined) delete process.env.BRAINCLAW_PRIMARY_CHECKPOINT_READ;
      else process.env.BRAINCLAW_PRIMARY_CHECKPOINT_READ = savedFlag;
    }
  });

  it('parks an old accepted auto-generated handoff at session start, in the state and in the journal', async () => {
    const savedMode = process.env.BRAINCLAW_JOURNAL_MODE;
    process.env.BRAINCLAW_JOURNAL_MODE = 'dual';
    try {
      const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
      const handoff = (id: string, status: 'open' | 'accepted', narrative?: string) => ({
        id, status, from: 'claude-code', to: 'reviewer', author: 'claude-code', tags: ['auto-handoff'],
        text: `Session sess_${id} — auto-generated handoff\nCommits:\nabc123 fix`,
        created_at: old.toISOString(), snapshot: { diff: 'diff --git a/x b/x' }, narrative,
      });
      const state = loadState(workspace.dir);
      state.open_handoffs.push(
        handoff('hnd_accepted', 'accepted'), handoff('hnd_open', 'open'), handoff('hnd_told', 'accepted', 'Do not retry X.'),
      );
      saveState(state, workspace.dir);
      const handoffsDir = path.join(workspace.dir, '.brainclaw', 'coordination', 'handoffs');
      for (const id of ['hnd_accepted', 'hnd_open', 'hnd_told']) fs.utimesSync(path.join(handoffsDir, `${id}.json`), old, old);
      assert.deepEqual(verifyProjectionsAgainstJournal(workspace.dir), []);

      await startSession({ cwd: workspace.dir, maintenanceMode: 'full' });

      assert.deepEqual(loadState(workspace.dir).open_handoffs.map((h) => h.id).sort(), ['hnd_open', 'hnd_told']);
      assert.throws(() => getEntity('handoff', 'hnd_accepted', workspace.dir), EntityNotFoundError);
      assert.deepEqual(verifyProjectionsAgainstJournal(workspace.dir), []);
      const parked = JSON.parse(fs.readFileSync(path.join(handoffsDir, 'compacted.jsonl'), 'utf-8'));
      assert.equal(parked.id, 'hnd_accepted');
      assert.equal(parked.snapshot.diff, 'diff --git a/x b/x');
    } finally {
      if (savedMode === undefined) delete process.env.BRAINCLAW_JOURNAL_MODE;
      else process.env.BRAINCLAW_JOURNAL_MODE = savedMode;
    }
  });

  it('materializes a reflected handoff and auto-dispatches review when requested', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_review_loop';
    try {
      workspace.registerAgent('codex');
      initGitRepo(workspace.dir);
      fs.writeFileSync(path.join(workspace.dir, 'tracked.ts'), 'export const value = 1;\n', 'utf-8');
      git(['add', '-A'], workspace.dir);
      git(['commit', '-m', 'init'], workspace.dir);

      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [],
        known_traps: [],
        open_handoffs: [],
        plan_items: [{
          id: 'pln_review_loop',
          text: 'Implement the review loop handoff',
          status: 'done',
          priority: 'high',
          type: 'feat',
          created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          updated_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          completed_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
          author: workspace.currentAgent.agent_name,
          tags: ['review-loop'],
          depends_on: [],
        }],
      }, workspace.dir);
      saveClaim({
        schema_version: 2,
        id: 'clm_review_loop',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        scope: 'tracked.ts',
        description: 'Completed the review loop slice',
        created_at: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
        released_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        plan_id: 'pln_review_loop',
        status: 'released',
      }, workspace.dir);

      const originalLog = console.log;
      const originalError = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        await runSessionStart({ cwd: workspace.dir });
      } finally {
        console.log = originalLog;
        console.error = originalError;
      }

      fs.writeFileSync(path.join(workspace.dir, 'tracked.ts'), 'export const value = 2;\n', 'utf-8');
      git(['add', 'tracked.ts'], workspace.dir);
      git(['commit', '-m', 'feat: update tracked value'], workspace.dir);

      const result = await endSession({
        session: 'sess_review_loop',
        reflectHandoff: true,
        dispatchReview: true,
        reviewer: 'codex',
        cwd: workspace.dir,
      });

      assert.ok(result.handoff);
      assert.equal(result.handoff?.plan_id, 'pln_review_loop');
      assert.equal(result.handoff?.review_dispatched, true);
      assert.equal(result.handoff?.reviewer, 'codex');

      const state = loadState(workspace.dir);
      assert.equal(state.open_handoffs.length, 1);
      assert.equal(state.open_handoffs[0]?.plan_id, 'pln_review_loop');
      assert.equal(state.open_handoffs[0]?.to, 'codex');
      assert.ok(state.open_handoffs[0]?.text.includes('feat: update tracked value'));
      assert.ok(state.open_handoffs[0]?.contract?.linked_plans?.includes('pln_review_loop'));

      const inboxDir = path.join(workspace.dir, '.brainclaw', 'coordination', 'inbox', 'codex');
      const [reviewFile] = fs.readdirSync(inboxDir).filter((file) => file.endsWith('.json'));
      assert.ok(reviewFile);
      const reviewMessage = JSON.parse(fs.readFileSync(path.join(inboxDir, reviewFile), 'utf-8')) as { type: string; ref: string; text: string };
      assert.equal(reviewMessage.type, 'review');
      assert.equal(reviewMessage.ref, result.handoff?.handoff_id);
      assert.ok(reviewMessage.text.includes('Code Review Request'));
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });

  it('only clears the active implicit session when the ended session matches it', async () => {
    clearCurrentSession(workspace.dir);
    await captureLogs(async () => {
      await runSessionStart({ context: 'auth', cwd: workspace.dir });
    });
    const active = loadCurrentSession(workspace.dir);
    assert.ok(active);

    await captureLogs(async () => {
      await runSessionEnd({ session: 'sess_other', summary: 'Other session', cwd: workspace.dir });
    });

    assert.equal(loadCurrentSession(workspace.dir)?.session_id, active?.session_id);
  });

  it('does not auto-promote contradictory session observations', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_contradiction_test';
    try {
      await captureLogs(async () => {
        await runSessionStart({ context: 'auth', cwd: workspace.dir });
      });

      saveState({
        version: 1,
        write_version: 1,
        active_constraints: [],
        recent_decisions: [
          {
            id: 'dec_auth_existing',
            text: 'Use auth gateway policy and always enable OAuth fallback',
            created_at: new Date(Date.now() - 15 * 60_000).toISOString(),
            author: workspace.currentAgent.agent_name,
            author_id: workspace.currentAgent.agent_id,
            project_id: 'prj_session_test',
            tags: ['auth'],
            related_paths: ['src/auth/**'],
          },
        ],
        known_traps: [],
        open_handoffs: [],
        plan_items: [],
      }, workspace.dir);

      saveRuntimeNote({
        id: 'rtn_session_conflict',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_session_test',
        session_id: 'sess_contradiction_test',
        text: 'Use auth gateway policy and never enable OAuth fallback',
        created_at: new Date().toISOString(),
        tags: ['auth'],
        visibility: 'shared',
        note_type: 'observation',
      }, workspace.dir);

      await captureLogs(async () => {
        await runSessionEnd({ session: 'sess_contradiction_test', autoReflect: true, cwd: workspace.dir });
      });

      const pending = listCandidates('pending', workspace.dir);
      assert.equal(pending.length, 1);
      // Advisory contract (pln#542): contradictions are candidate metadata,
      // never a promotion blocker.
      assert.equal(pending[0].promotion_blocked_reason, undefined);
      assert.ok((pending[0].contradictions_detected?.length ?? 0) > 0);
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });

  it('emits session discipline stats from session activity', async () => {
    const previousSession = process.env.BRAINCLAW_SESSION_ID;
    process.env.BRAINCLAW_SESSION_ID = 'sess_stats_test';
    try {
      initGitRepo(workspace.dir);
      fs.writeFileSync(path.join(workspace.dir, 'tracked.ts'), 'export const value = 1;\n', 'utf-8');
      git(['add', '-A'], workspace.dir);
      git(['commit', '-m', 'init'], workspace.dir);

      await captureLogs(async () => {
        await runSessionStart({ context: 'auth', cwd: workspace.dir });
      });

      fs.writeFileSync(path.join(workspace.dir, 'tracked.ts'), 'export const value = 2;\n', 'utf-8');
      saveRuntimeNote({
        id: 'rtn_stats_obs',
        agent: workspace.currentAgent.agent_name,
        agent_id: workspace.currentAgent.agent_id,
        project_id: 'prj_session_test',
        session_id: 'sess_stats_test',
        text: 'Observed a stats-worthy checkpoint',
        created_at: new Date().toISOString(),
        tags: ['auth'],
        visibility: 'shared',
        note_type: 'observation',
      }, workspace.dir);
      appendAuditEntry({
        action: 'claim',
        actor: workspace.currentAgent.agent_name,
        actor_id: workspace.currentAgent.agent_id,
        item_id: 'clm_stats_01',
        item_type: 'claim',
        session_id: 'sess_stats_test',
      }, workspace.dir);
      appendAuditEntry({
        action: 'update',
        actor: workspace.currentAgent.agent_name,
        actor_id: workspace.currentAgent.agent_id,
        item_id: 'pln_stats_01',
        item_type: 'plan',
        session_id: 'sess_stats_test',
      }, workspace.dir);
      saveCandidate({
        id: 'cnd_stats_01',
        type: 'decision',
        text: 'Track this as a session-created candidate',
        created_at: new Date().toISOString(),
        author: workspace.currentAgent.agent_name,
        author_id: workspace.currentAgent.agent_id,
        project_id: 'prj_session_test',
        session_id: 'sess_stats_test',
        tags: ['auth'],
        status: 'pending',
        star_count: 0,
        starred_by: [],
        usage_count: 0,
        usage_events: [],
      }, workspace.dir);

      const result = JSON.parse((await captureLogs(async () => {
        await runSessionEnd({ session: 'sess_stats_test', json: true, cwd: workspace.dir });
      }))[0] ?? '{}') as {
        session_stats?: {
          file_edits_count: number;
          claims_created: number;
          memory_writes: number;
          plan_updates: number;
          candidates_created: number;
          warnings: string[];
        };
      };

      assert.ok(result.session_stats);
      assert.ok((result.session_stats?.file_edits_count ?? 0) >= 1);
      assert.equal(result.session_stats?.claims_created, 1);
      assert.equal(result.session_stats?.memory_writes, 2);
      assert.equal(result.session_stats?.plan_updates, 1);
      assert.equal(result.session_stats?.candidates_created, 1);
      assert.deepEqual(result.session_stats?.warnings, []);
    } finally {
      if (previousSession === undefined) {
        delete process.env.BRAINCLAW_SESSION_ID;
      } else {
        process.env.BRAINCLAW_SESSION_ID = previousSession;
      }
    }
  });
});
