/**
 * The user-level store (`~/.brainclaw`) must not turn the home directory into a
 * workspace.
 *
 * Setup and init create that store on every machine, and the store chain ends at
 * home, so "the farthest store" used to be home for any project without a declared
 * workspace. Finding one record by its id then walked the whole user profile, and
 * each store met on the way cost three git processes.
 *
 * These tests give the process a temporary home that holds the user-level store, a
 * project and an unrelated folder, and record which directories are read: a timing
 * assertion would measure the machine.
 */
import '../helpers/isolate.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { registerAgentIdentity } from '../../src/core/agent-registry.js';
import { loadClaim, saveClaim } from '../../src/core/claims.js';
import { defaultConfig, loadConfig, saveConfig, type DefaultConfigOptions } from '../../src/core/config.js';
import { clearEnumerationMemo, enumerateCandidates, locateEntity } from '../../src/core/entity-locator.js';
import { scanProject } from '../../src/core/global-registry.js';
import { ensureUserStore } from '../../src/core/setup-state.js';
import { scanNestedBrainclawProjectsDetailed } from '../../src/core/workspace-projects.js';
import { runListPlans } from '../../src/commands/list-plans.js';
import { executeMcpToolCall } from '../../src/commands/mcp.js';
import { listAvailableProjects } from '../../src/commands/switch.js';

const HOME_KEYS = ['HOME', 'USERPROFILE'] as const;
let savedHome: Record<string, string | undefined> = {};
let home: string;
let app: string;
let unrelated: string;

function store(dir: string, name: string, options: DefaultConfigOptions = {}): string {
  fs.mkdirSync(path.join(dir, '.brainclaw'), { recursive: true });
  saveConfig(defaultConfig(name, { projectId: `prj_${name}`, ...options }), dir);
  return dir;
}

/** `store_type` is read from the YAML but is not part of the typed Config. */
function declareWorkspace(dir: string): void {
  fs.appendFileSync(path.join(dir, '.brainclaw', 'config.yaml'), 'store_type: workspace\n');
}

function monorepo(): { mono: string; api: string; web: string } {
  const mono = store(path.join(home, 'code', 'mono'), 'mono', { projectMode: 'multi-project', projectStrategy: 'folder' });
  return {
    mono,
    api: store(path.join(mono, 'apps', 'api'), 'api'),
    web: store(path.join(mono, 'apps', 'web'), 'web'),
  };
}

function seedClaim(cwd: string, id: string): void {
  saveClaim({
    id, agent: 'worker', scope: 'src/x.ts', description: 'home scan fixture',
    created_at: new Date().toISOString(), status: 'active',
  }, cwd);
}

/** Directories listed while `run` executes, as paths relative to home ('' is home itself). */
function directoriesRead(run: () => void): string[] {
  const original = fs.readdirSync;
  const read: string[] = [];
  (fs as { readdirSync: unknown }).readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    read.push(path.relative(home, path.resolve(String(args[0]))));
    return (original as (...a: unknown[]) => unknown)(...args);
  };
  try {
    run();
  } finally {
    fs.readdirSync = original;
  }
  return read;
}

function assertHomeNotWalked(read: string[]): void {
  assert.ok(!read.includes(''), 'the home directory itself must not be listed');
  assert.deepEqual(read.filter((dir) => dir.split(path.sep)[0] === 'unrelated'), [], 'no folder outside the project may be listed');
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-home-scan-'));
  for (const key of HOME_KEYS) { savedHome[key] = process.env[key]; process.env[key] = home; }
  assert.equal(os.homedir(), home);
  assert.ok(ensureUserStore());
  app = store(path.join(home, 'code', 'app'), 'app');
  unrelated = store(path.join(home, 'unrelated', 'other'), 'other');
  clearEnumerationMemo();
});

afterEach(() => {
  for (const key of HOME_KEYS) {
    if (savedHome[key] === undefined) delete process.env[key];
    else process.env[key] = savedHome[key];
  }
  savedHome = {};
  fs.rmSync(home, { recursive: true, force: true });
});

describe('locating a record on a machine with a user-level store', () => {
  it('does not walk the home directory, and a store elsewhere in the profile is not a candidate', () => {
    seedClaim(app, 'clm_mine');
    seedClaim(unrelated, 'clm_mine');
    let result: ReturnType<typeof locateEntity> | undefined;
    const read = directoriesRead(() => { result = locateEntity('claim', 'clm_mine', app); });

    assertHomeNotWalked(read);
    assert.equal(result?.status, 'found', 'a copy in a project nobody linked must not make the id ambiguous');
    assert.equal(result?.location?.cwd, app);
    assert.equal(result?.enumeration_incomplete, false, 'nothing reachable from here was cut');
  });

  for (const committed of [false, true]) {
    it(`a worker in a git worktree reaches its project (${committed ? '.brainclaw committed' : '.brainclaw ignored'})`, () => {
      const git = (...args: string[]): void => {
        childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: app, stdio: 'pipe' });
      };
      fs.writeFileSync(path.join(app, '.gitignore'), committed ? '.brainclaw/coordination/\n' : '.brainclaw/\n');
      git('init', '-q');
      git('add', '-A');
      git('commit', '-q', '-m', 'fixture');
      const worktree = path.join(home, '.brainclaw', 'worktrees', 'lane');
      git('worktree', 'add', '-q', '-b', 'lane', worktree);
      assert.equal(fs.existsSync(path.join(worktree, '.brainclaw', 'config.yaml')), committed);
      seedClaim(app, 'clm_lane');
      seedClaim(unrelated, 'clm_lane');

      for (const cwd of [worktree, path.join(worktree, 'src')]) {
        const read = directoriesRead(() => {
          const result = locateEntity('claim', 'clm_lane', cwd);
          assert.equal(result.status, 'found');
          assert.equal(fs.realpathSync.native(result.location!.cwd), fs.realpathSync.native(app));
        });
        assertHomeNotWalked(read);
      }
    });
  }

  it('a miss says how to reach a project that is not linked', async () => {
    registerAgentIdentity({ agentName: 'worker', kind: 'agent', cwd: app });
    seedClaim(unrelated, 'clm_elsewhere');
    const { response } = await executeMcpToolCall({
      name: 'bclaw_release_claim', args: { id: 'clm_elsewhere', agent: 'worker' }, cwd: app,
    });
    assert.ok(response.isError);
    assert.match(JSON.stringify(response.content), /call from the project that owns the record or link it/);
  });

  it('bclaw_release_claim answers from the project, without walking home', async () => {
    registerAgentIdentity({ agentName: 'worker', kind: 'agent', cwd: app });
    seedClaim(app, 'clm_release');
    seedClaim(unrelated, 'clm_release');

    const { response } = await executeMcpToolCall({
      name: 'bclaw_release_claim', args: { id: 'clm_release', agent: 'worker' }, cwd: app,
    });

    assert.ok(!response.isError, JSON.stringify(response.content));
    assert.equal(loadClaim('clm_release', app).status, 'released');
    assert.equal(loadClaim('clm_release', unrelated).status, 'active');
  });

  it('keeps the user-level store as a candidate: a plan or a claim can live there', () => {
    seedClaim(home, 'clm_user');
    const fromProject = locateEntity('claim', 'clm_user', app);
    assert.equal(fromProject.status, 'found');
    assert.equal(fromProject.location?.cwd, home);

    seedClaim(app, 'clm_user');
    assert.equal(locateEntity('claim', 'clm_user', app).status, 'ambiguous', 'the user-level store counts for ambiguity too');
  });

  it('called from the home directory, only looks in the user-level store', () => {
    const read = directoriesRead(() => {
      assert.deepEqual(enumerateCandidates(home).stores, [home]);
    });
    assertHomeNotWalked(read);
  });

  it('a cross-project link to the user-level store does not walk home either', () => {
    saveConfig({ ...loadConfig(app), cross_project_links: [{ path: home, role: 'subscriber' }] }, app);
    const read = directoriesRead(() => {
      assert.deepEqual(enumerateCandidates(app).stores, [app, home]);
    });
    assertHomeNotWalked(read);
  });

  for (const declared of [false, true]) {
    it(`a child reaches its siblings and its workspace root (${declared ? 'store_type: workspace' : 'no declared role'})`, () => {
      const { mono, api, web } = monorepo();
      if (declared) declareWorkspace(mono);
      seedClaim(web, 'clm_sibling');
      seedClaim(mono, 'clm_root');

      const read = directoriesRead(() => {
        assert.equal(locateEntity('claim', 'clm_sibling', api).location?.cwd, web);
        assert.equal(locateEntity('claim', 'clm_root', api).location?.cwd, mono);
      });
      assertHomeNotWalked(read);
    });
  }

  it('the same id in two siblings is still ambiguous', () => {
    const { api, web } = monorepo();
    seedClaim(api, 'clm_dup');
    seedClaim(web, 'clm_dup');
    const result = locateEntity('claim', 'clm_dup', api);
    assert.equal(result.status, 'ambiguous');
    assert.deepEqual(result.matches.map((match) => match.cwd).sort(), [api, web].sort());
  });

  it('a branch cut below the workspace root is still reported', () => {
    const { mono, api } = monorepo();
    fs.mkdirSync(path.join(mono, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'), { recursive: true });
    assert.equal(locateEntity('claim', 'clm_absent', api).enumeration_incomplete, true);
  });

  it('home is scanned when its own config declares a workspace', () => {
    saveConfig(defaultConfig('user-global'), home);
    declareWorkspace(home);
    assert.ok(enumerateCandidates(app).stores.includes(unrelated), 'store_type: workspace');

    saveConfig(defaultConfig('user-global', { projectMode: 'multi-project' }), home);
    clearEnumerationMemo();
    assert.ok(enumerateCandidates(app).stores.includes(unrelated), 'project_mode: multi-project');
  });

  it('recognises the user-level store after a config rewrite dropped its store_type', () => {
    saveConfig(loadConfig(home), home);
    assert.doesNotMatch(fs.readFileSync(path.join(home, '.brainclaw', 'config.yaml'), 'utf-8'), /store_type/);
    assert.ok(!enumerateCandidates(app).stores.includes(unrelated));
  });
});

describe('the nested scan', () => {
  it('starts no process, while scanProject still records the git data of the registry', () => {
    const { mono, api, web } = monorepo();
    const original = childProcess.spawnSync;
    const spawned: string[] = [];
    (childProcess as { spawnSync: unknown }).spawnSync = (command: string, args: string[]) => {
      spawned.push([command, ...args].join(' '));
      return { status: 0, stdout: `${args.at(-1)}\n` };
    };
    syncBuiltinESMExports();
    try {
      const scan = scanNestedBrainclawProjectsDetailed(mono);
      assert.deepEqual(scan.projects, [
        { project_id: 'prj_api', project_name: 'api', path: api },
        { project_id: 'prj_web', project_name: 'web', path: web },
      ]);
      assert.deepEqual(spawned, []);

      const registered = scanProject(api);
      assert.equal(registered?.git_remote, 'origin');
      assert.deepEqual(registered?.git_users, [{ name: 'user.name', email: 'user.email' }]);
      assert.equal(spawned.length, 3);
    } finally {
      childProcess.spawnSync = original;
      syncBuiltinESMExports();
    }
  });
});

describe('other surfaces that scan for projects', () => {
  it('switch --list stops at home however the path is spelled', () => {
    const { mono, api } = monorepo();
    process.env.HOME = home + path.sep;
    const read = directoriesRead(() => {
      const listed = listAvailableProjects(api);
      assert.equal(listed.workspace_root, mono);
      assert.deepEqual(listed.projects.map((project) => project.name), ['mono', 'api', 'web']);
    });
    assertHomeNotWalked(read);
  });

  it('listing plans from home does not walk it for the "descendant project" hint', () => {
    const log = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      assertHomeNotWalked(directoriesRead(() => runListPlans({ cwd: home })));
    } finally {
      console.log = log;
    }
    assert.deepEqual(lines, ['No plan items found.']);
  });
});
