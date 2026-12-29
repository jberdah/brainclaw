import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';
import { initMemoryRepo, hasMemoryRepo, commitMemoryChange, getMemoryLog, rollbackMemory, getMemoryHead } from '../../src/core/memory-git.js';
import { saveState, loadState, emptyState } from '../../src/core/state.js';

describe('memory-git', () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createTestWorkspace({
      prefix: 'bclaw-memgit-',
      projectId: 'prj_memgit_test',
      currentAgent: 'testuser',
    });
  });

  afterEach(() => {
    workspace.cleanup();
  });

  it('initializes a git repo in .brainclaw/', () => {
    assert.equal(hasMemoryRepo(workspace.dir), false);
    const created = initMemoryRepo(workspace.dir);
    assert.equal(created, true);
    assert.equal(hasMemoryRepo(workspace.dir), true);
  });

  it('is idempotent — second init returns false', () => {
    initMemoryRepo(workspace.dir);
    assert.equal(initMemoryRepo(workspace.dir), false);
  });

  it('auto-commits state changes', () => {
    initMemoryRepo(workspace.dir);

    const state = emptyState();
    state.recent_decisions.push({
      id: 'dec_gittest',
      text: 'Git test decision',
      created_at: new Date().toISOString(),
      author: 'testuser',
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_memgit_test',
      tags: ['test'],
    } as any);
    saveState(state, workspace.dir);

    const log = getMemoryLog(10, workspace.dir);
    assert.ok(log.length >= 2); // initial + state update
    assert.ok(log[0].includes('state update'));
  });

  it('returns HEAD hash', () => {
    initMemoryRepo(workspace.dir);
    const head = getMemoryHead(workspace.dir);
    assert.ok(head);
    assert.match(head, /^[a-f0-9]+$/);
  });

  it('rollback removes files added after target ref', () => {
    initMemoryRepo(workspace.dir);
    const initialHead = getMemoryHead(workspace.dir)!;

    // Add a decision
    const state = emptyState();
    state.recent_decisions.push({
      id: 'dec_rollback',
      text: 'Will be rolled back',
      created_at: new Date().toISOString(),
      author: 'testuser',
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_memgit_test',
      tags: [],
    } as any);
    saveState(state, workspace.dir);

    // Verify decision exists
    const afterState = loadState(workspace.dir);
    assert.equal(afterState.recent_decisions.length, 1);

    // Rollback
    const success = rollbackMemory(initialHead, workspace.dir);
    assert.equal(success, true);

    // Decision should be gone
    const rolledBack = loadState(workspace.dir);
    assert.equal(rolledBack.recent_decisions.length, 0);
  });

  it('rollback preserves durable audit, archive, backup, and compaction artifacts', () => {
    initMemoryRepo(workspace.dir);
    const initialHead = getMemoryHead(workspace.dir)!;

    const state = emptyState();
    state.recent_decisions.push({
      id: 'dec_rollback',
      text: 'Will be rolled back',
      created_at: new Date().toISOString(),
      author: 'testuser',
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_memgit_test',
      tags: [],
    } as any);
    saveState(state, workspace.dir);

    const auditPath = path.join(workspace.dir, '.brainclaw', 'audit.log');
    fs.writeFileSync(auditPath, '{"action":"update"}\n', 'utf-8');

    const archivePath = path.join(workspace.dir, '.brainclaw', 'coordination', 'plans', 'archive.jsonl');
    fs.mkdirSync(path.dirname(archivePath), { recursive: true });
    fs.writeFileSync(archivePath, '{"id":"pln_archived"}\n', 'utf-8');

    const backupPath = path.join(workspace.dir, '.brainclaw', 'gc-backups', 'compact-test.jsonl');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, '{"id":"backup"}\n', 'utf-8');

    const compactedPath = path.join(workspace.dir, '.brainclaw', 'memory', 'decisions', 'compacted.jsonl');
    fs.mkdirSync(path.dirname(compactedPath), { recursive: true });
    fs.writeFileSync(compactedPath, '{"id":"dec_old"}\n', 'utf-8');

    assert.equal(commitMemoryChange('durable artifacts', workspace.dir), false, 'none of them is versioned');

    const success = rollbackMemory(initialHead, workspace.dir);
    assert.equal(success, true);

    const rolledBack = loadState(workspace.dir);
    assert.equal(rolledBack.recent_decisions.length, 0);
    assert.equal(fs.readFileSync(auditPath, 'utf-8'), '{"action":"update"}\n');
    assert.equal(fs.readFileSync(archivePath, 'utf-8'), '{"id":"pln_archived"}\n');
    assert.equal(fs.readFileSync(backupPath, 'utf-8'), '{"id":"backup"}\n');
    assert.equal(fs.readFileSync(compactedPath, 'utf-8'), '{"id":"dec_old"}\n');
  });

  it('rollback only affects the current project memory store', () => {
    initMemoryRepo(workspace.dir);
    const initialHead = getMemoryHead(workspace.dir)!;

    const state = emptyState();
    state.recent_decisions.push({
      id: 'dec_local',
      text: 'Current project decision',
      created_at: new Date().toISOString(),
      author: 'testuser',
      author_id: workspace.currentAgent.agent_id,
      project_id: 'prj_memgit_test',
      tags: [],
    } as any);
    saveState(state, workspace.dir);

    const siblingDir = fs.mkdtempSync(path.join(path.dirname(workspace.dir), 'bclaw-memgit-sibling-'));
    try {
      const siblingStore = path.join(siblingDir, '.brainclaw');
      fs.mkdirSync(siblingStore, { recursive: true });
      fs.writeFileSync(path.join(siblingStore, 'config.yaml'), 'project_name: sibling\nproject_id: prj_sibling\n', 'utf-8');
      assert.equal(initMemoryRepo(siblingDir), true);

      fs.mkdirSync(path.join(siblingDir, '.brainclaw', 'memory', 'decisions'), { recursive: true });
      const siblingDecisionPath = path.join(siblingDir, '.brainclaw', 'memory', 'decisions', 'dec_sibling.json');
      fs.writeFileSync(
        siblingDecisionPath,
        JSON.stringify({
          id: 'dec_sibling',
          text: 'Sibling project decision',
          created_at: new Date().toISOString(),
          author: 'other-user',
          tags: [],
        }),
        'utf-8',
      );
      assert.equal(commitMemoryChange('sibling baseline', siblingDir), true);
      const siblingHeadBefore = getMemoryHead(siblingDir);

      const success = rollbackMemory(initialHead, workspace.dir);
      assert.equal(success, true);

      const rolledBack = loadState(workspace.dir);
      assert.equal(rolledBack.recent_decisions.length, 0);
      assert.equal(fs.existsSync(siblingDecisionPath), true);
      const sibling = JSON.parse(fs.readFileSync(siblingDecisionPath, 'utf-8')) as { id: string; text: string };
      assert.equal(sibling.id, 'dec_sibling');
      assert.equal(sibling.text, 'Sibling project decision');
      assert.equal(getMemoryHead(siblingDir), siblingHeadBefore);
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('rollback restores config, state, session, and legacy yaml live files', () => {
    initMemoryRepo(workspace.dir);

    const configPath = path.join(workspace.dir, '.brainclaw', 'config.yaml');
    const statePath = path.join(workspace.dir, '.brainclaw', 'state.yaml');
    const sessionPath = path.join(workspace.dir, '.brainclaw', 'coordination', 'sessions', 'sess_rollback.json');
    const legacyConstraintPath = path.join(workspace.dir, '.brainclaw', 'constraints', 'cst_legacy.yaml');
    const durableArchivePath = path.join(workspace.dir, '.brainclaw', 'coordination', 'plans', 'archive.jsonl');

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, 'project_name: before\nproject_id: prj_before\n', 'utf-8');
    fs.writeFileSync(statePath, 'version: 1\nwrite_version: 1\n', 'utf-8');
    fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
    fs.writeFileSync(sessionPath, '{"session_id":"sess_rollback","phase":"before"}\n', 'utf-8');
    fs.mkdirSync(path.dirname(legacyConstraintPath), { recursive: true });
    fs.writeFileSync(legacyConstraintPath, 'id: cst_legacy\ntext: before\n', 'utf-8');
    fs.mkdirSync(path.dirname(durableArchivePath), { recursive: true });
    fs.writeFileSync(durableArchivePath, '{"id":"pln_archived_before"}\n', 'utf-8');
    assert.equal(commitMemoryChange('baseline managed files', workspace.dir), true);

    const baselineHead = getMemoryHead(workspace.dir)!;

    fs.writeFileSync(configPath, 'project_name: after\nproject_id: prj_after\n', 'utf-8');
    fs.writeFileSync(statePath, 'version: 9\nwrite_version: 9\n', 'utf-8');
    fs.writeFileSync(sessionPath, '{"session_id":"sess_rollback","phase":"after"}\n', 'utf-8');
    fs.writeFileSync(legacyConstraintPath, 'id: cst_legacy\ntext: after\n', 'utf-8');
    // Durable archives should not be part of rollback-managed paths.
    fs.writeFileSync(durableArchivePath, '{"id":"pln_archived_after"}\n', 'utf-8');
    assert.equal(commitMemoryChange('mutated managed files', workspace.dir), true);

    const success = rollbackMemory(baselineHead, workspace.dir);
    assert.equal(success, true);

    assert.equal(fs.readFileSync(configPath, 'utf-8'), 'project_name: before\nproject_id: prj_before\n');
    assert.equal(fs.readFileSync(statePath, 'utf-8'), 'version: 1\nwrite_version: 1\n');
    assert.equal(fs.readFileSync(sessionPath, 'utf-8'), '{"session_id":"sess_rollback","phase":"before"}\n');
    assert.equal(fs.readFileSync(legacyConstraintPath, 'utf-8'), 'id: cst_legacy\ntext: before\n');
    // Preserved as durable artifact even after rollback.
    assert.equal(fs.readFileSync(durableArchivePath, 'utf-8'), '{"id":"pln_archived_after"}\n');
  });

  describe('journals and derived data', () => {
    // One file per kind of unversioned data, at the depth brainclaw writes it.
    const DERIVED = [
      'events.jsonl', 'usage.jsonl', 'audit.log', 'audit.1700000000000.log',
      'events/meta.json', 'events/seg-00000001.jsonl', 'events/checkpoints/000000000500.snapshot.json',
      '.cursors/testuser.json', 'code/manifest.json', 'gc-backups/compact-test.jsonl',
      'migration-backups/genesis-test/state.json', 'recovery-backups/restore-test/plan.json',
      'loops/events/lop_1.jsonl', 'coordination/runtime/log/run_1.stdout.log',
      'coordination/plans/archive.jsonl', 'memory/decisions/compacted.jsonl',
    ];
    const inStore = (rel: string) => path.join(workspace.dir, '.brainclaw', rel);
    const git = (args: string[], input?: string) =>
      execFileSync('git', args, { cwd: inStore('.'), encoding: 'utf-8', input, maxBuffer: 64 * 1024 * 1024 });
    const tracked = () => new Set(git(['ls-files']).split('\n').filter(Boolean));
    const writeDerived = (content: string) => {
      for (const rel of DERIVED) {
        fs.mkdirSync(path.dirname(inStore(rel)), { recursive: true });
        fs.writeFileSync(inStore(rel), content);
      }
    };
    const saveDecision = (id: string) => {
      const state = loadState(workspace.dir);
      state.recent_decisions.push({
        id, text: id, created_at: new Date().toISOString(), author: 'testuser', tags: [],
      } as any);
      saveState(state, workspace.dir);
    };
    /** A repo as older versions left it: everything but temp files is versioned. */
    const initLegacyRepo = (gitignore = '*.tmp\n*.lock\n') => {
      git(['init', '--quiet']);
      git(['config', 'user.name', 'brainclaw']);
      git(['config', 'user.email', 'brainclaw@local']);
      fs.writeFileSync(inStore('.gitignore'), gitignore);
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', 'legacy snapshot']);
    };
    const assertOnDiskOnly = (content: string) => {
      const files = tracked();
      assert.deepEqual(DERIVED.filter((rel) => files.has(rel)), [], 'none is versioned');
      for (const rel of DERIVED) assert.equal(fs.readFileSync(inStore(rel), 'utf-8'), content, rel);
    };

    it('a new store never versions them', () => {
      writeDerived('v1');
      initMemoryRepo(workspace.dir);
      assertOnDiskOnly('v1');

      writeDerived('v2');
      saveDecision('dec_new');
      fs.writeFileSync(inStore('events.jsonl'), 'v2'); // saveState appended to it
      assertOnDiskOnly('v2');
      assert.ok(tracked().has('memory/decisions/dec_new.json'));
      assert.ok(tracked().has('config.yaml'));
    });

    it('an existing store stops versioning them at its next write and can still roll back past it', () => {
      saveDecision('dec_before');
      writeDerived('v1');
      fs.writeFileSync(inStore('mine.jsonl'), 'x');
      initLegacyRepo('*.tmp\n*.lock\n\n# my rules\nnotes/\n!mine.jsonl\n');
      assert.deepEqual(DERIVED.filter((rel) => !tracked().has(rel)), [], 'the legacy repo versions them');
      const legacyHead = getMemoryHead(workspace.dir)!;

      saveDecision('dec_after');
      const files = tracked();
      assert.deepEqual(DERIVED.filter((rel) => files.has(rel)), []);
      for (const rel of DERIVED) assert.ok(fs.readFileSync(inStore(rel), 'utf-8').startsWith('v1'), rel);

      const ignoreLines = fs.readFileSync(inStore('.gitignore'), 'utf-8').split('\n');
      for (const line of ['*.tmp', '*.lock', '# my rules', 'notes/', '!mine.jsonl']) {
        assert.equal(ignoreLines.filter((l) => l === line).length, 1, `"${line}" is kept once`);
      }
      assert.ok(files.has('mine.jsonl'), 'a user rule has the last word');

      assert.equal(rollbackMemory(legacyHead, workspace.dir), true);
      assert.deepEqual(loadState(workspace.dir).recent_decisions.map((d) => d.id), ['dec_before']);
      assert.equal(fs.readFileSync(inStore('audit.log'), 'utf-8'), 'v1');
    });

    it('runs once: a later edit of .gitignore belongs to the user', () => {
      initMemoryRepo(workspace.dir);
      fs.writeFileSync(inStore('.gitignore'), '*.tmp\n*.lock\n');
      saveDecision('dec_later');
      assert.equal(fs.readFileSync(inStore('.gitignore'), 'utf-8'), '*.tmp\n*.lock\n');
    });

    it('runs once when .git is a file naming the repo (submodule, separate git dir)', () => {
      git(['init', '--quiet', '--separate-git-dir', path.join(workspace.dir, 'store.git')]);
      git(['config', 'user.name', 'brainclaw']);
      git(['config', 'user.email', 'brainclaw@local']);
      writeDerived('v1');
      saveDecision('dec_first');
      assert.equal(tracked().has('audit.log'), false);

      fs.writeFileSync(inStore('.gitignore'), '*.tmp\n*.lock\n');
      saveDecision('dec_later');
      assert.equal(fs.readFileSync(inStore('.gitignore'), 'utf-8'), '*.tmp\n*.lock\n');
    });

    it('keeps the first rule of a .gitignore that starts with a BOM', () => {
      initLegacyRepo('\uFEFFsecret.txt\n');
      fs.writeFileSync(inStore('secret.txt'), 'x');
      assert.equal(git(['check-ignore', 'secret.txt']).trim(), 'secret.txt');
      saveDecision('dec_bom');
      assert.equal(tracked().has('secret.txt'), false);
      assert.ok(tracked().has('memory/decisions/dec_bom.json'));
    });

    it('a locked index postpones the change without blocking writes', () => {
      writeDerived('v1');
      initLegacyRepo();
      fs.writeFileSync(inStore('.git/index.lock'), '');
      saveDecision('dec_locked');
      assert.equal(loadState(workspace.dir).recent_decisions.length, 1, 'the write itself succeeds');
      assert.ok(tracked().has('audit.log'));

      fs.rmSync(inStore('.git/index.lock'));
      assert.equal(commitMemoryChange('retry', workspace.dir), true);
      assert.equal(tracked().has('audit.log'), false);
      assert.ok(tracked().has('memory/decisions/dec_locked.json'));
    });

    it('untracks more paths than a default output buffer holds', () => {
      initLegacyRepo();
      const blob = git(['hash-object', '-w', '--stdin'], 'x').trim();
      const entries = Array.from({ length: 8000 }, (_, i) => `100644 ${blob}\tgc-backups/${'x'.repeat(130)}-${i}.jsonl\n`);
      git(['update-index', '--index-info'], entries.join(''));
      git(['commit', '--quiet', '-m', 'many backups']);
      assert.equal(commitMemoryChange('first write', workspace.dir), true);
      assert.equal([...tracked()].filter((f) => f.startsWith('gc-backups/')).length, 0);
    });
  });

  it('no-ops when no memory repo exists', () => {
    assert.equal(commitMemoryChange('test', workspace.dir), false);
    assert.equal(rollbackMemory('abc', workspace.dir), false);
    assert.deepEqual(getMemoryLog(10, workspace.dir), []);
    assert.equal(getMemoryHead(workspace.dir), undefined);
  });
});
