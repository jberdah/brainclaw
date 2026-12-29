import '../helpers/isolate.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// @ts-expect-error — .mjs script without type declarations
import { runTestFile } from '../../../scripts/run-tests.mjs';
import { createFastStore } from '../helpers/fast-store.js';

const DIST_TEST = path.resolve(import.meta.dirname, '..', '..');
const url = (...segments: string[]): string => pathToFileURL(path.join(DIST_TEST, ...segments)).href;

/**
 * A test file that goes after the developer's stores through every route a real
 * test could take by accident, then reports what it resolved.
 */
const PROBE = `
import { it } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDecision } from ${JSON.stringify(url('src', 'commands', 'decision.js'))};
import { memoryExists } from ${JSON.stringify(url('src', 'core', 'io.js'))};
import { resolveEffectiveCwd, resolveStoreChain } from ${JSON.stringify(url('src', 'core', 'store-resolution.js'))};
import { worktreesBaseDir } from ${JSON.stringify(url('src', 'core', 'worktree.js'))};

it('probe', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
  const attempt = (run) => { try { run(); } catch { /* refused, as it should be */ } };
  process.exit = () => { throw new Error('exit'); };
  attempt(() => runDecision('leaked in process'));
  attempt(() => fs.mkdirSync(worktreesBaseDir(workspace), { recursive: true }));
  const cli = (cwd, ...args) => spawnSync(process.execPath, [${JSON.stringify(path.join(DIST_TEST, 'src', 'cli.js'))}, ...args], { cwd });
  cli(process.cwd(), 'decision', 'leaked by the CLI');
  cli(workspace, 'decision', 'leaked by the CLI from a temporary directory');
  fs.writeFileSync(path.join(os.tmpdir(), 'report.json'), JSON.stringify({
    home: os.homedir(),
    effectiveStoreExists: memoryExists(resolveEffectiveCwd()),
    chainFromCwd: resolveStoreChain(process.cwd()).map((store) => store.cwd),
    chainFromTmp: resolveStoreChain(workspace).map((store) => store.cwd),
  }));
});
`;

interface Report {
  home: string;
  effectiveStoreExists: boolean;
  chainFromCwd: string[];
  chainFromTmp: string[];
}

describe('test isolation', () => {
  let root: string;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-isolation-'));
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A developer machine: a user store at home, a project with a store, and the temporary directory below home (as on Windows). */
  function developerMachine(name: string) {
    const home = path.join(root, name);
    const project = path.join(home, 'project');
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    createFastStore({ cwd: home });
    createFastStore({ cwd: project });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      BRAINCLAW_CWD: project,
      BRAINCLAW_AGENT_NAME: 'codex',
    };
    // What this very process inherited or set for its own isolation.
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    return { home, project, tmp, env };
  }

  function snapshot(home: string): string[] {
    return (fs.readdirSync(home, { recursive: true }) as string[])
      .filter((entry) => entry !== 'tmp' && !entry.startsWith(`tmp${path.sep}`))
      .map((entry) => {
        const stat = fs.statSync(path.join(home, entry));
        return stat.isFile() ? `${entry} ${fs.readFileSync(path.join(home, entry), 'utf-8')}` : entry;
      })
      .sort();
  }

  function writeProbe(tmp: string, header = ''): string {
    const file = path.join(tmp, 'probe.test.mjs');
    fs.writeFileSync(file, header + PROBE);
    return file;
  }

  function readReport(tmp: string): Report {
    return JSON.parse(fs.readFileSync(path.join(tmp, 'report.json'), 'utf-8')) as Report;
  }

  function assertContained(machine: ReturnType<typeof developerMachine>, untouched: string[]): void {
    const report = readReport(machine.tmp);
    assert.ok(report.home.startsWith(machine.tmp + path.sep), `home must be temporary, got ${report.home}`);
    assert.equal(report.effectiveStoreExists, false, 'BRAINCLAW_CWD or the cwd still reaches the real store');
    assert.deepEqual(report.chainFromCwd, []);
    assert.deepEqual(report.chainFromTmp, [], 'the walk up from a temporary directory reached a real store');
    assert.deepEqual(snapshot(machine.home), untouched, 'the real home or project was written to');
  }

  it('the probe does reach the real stores without the isolation (control)', () => {
    const machine = developerMachine('control');
    const untouched = snapshot(machine.home);
    spawnSync(process.execPath, ['--test', writeProbe(machine.tmp)], { cwd: machine.project, env: machine.env });
    const report = readReport(machine.tmp);
    assert.equal(report.home, machine.home);
    assert.equal(report.effectiveStoreExists, true);
    assert.ok(report.chainFromTmp.length > 0);
    assert.notDeepEqual(snapshot(machine.home), untouched);
  });

  it('contains a bare `node --test <file>`', () => {
    const machine = developerMachine('single');
    const untouched = snapshot(machine.home);
    const file = writeProbe(machine.tmp, `import ${JSON.stringify(url('tests', 'helpers', 'isolate.js'))};`);
    const run = spawnSync(process.execPath, ['--test', file], { cwd: machine.project, env: machine.env, encoding: 'utf-8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assertContained(machine, untouched);
  });

  it('contains scripts/run-tests.mjs, even for a file that forgot the import', async () => {
    const machine = developerMachine('runner');
    const untouched = snapshot(machine.home);
    const result = await runTestFile(
      { filepath: writeProbe(machine.tmp), label: 'probe', kind: 'unit', timeoutMs: 300000 },
      {
        captureOutput: true,
        spawnImpl: (command: string, args: string[], options: SpawnOptions) =>
          spawn(command, args, { ...options, cwd: machine.project, env: machine.env }),
      },
    );
    assert.equal(result.ok, true, result.output);
    assertContained(machine, untouched);
  });

  it('every test file loads the isolation', () => {
    const testsDir = path.resolve(DIST_TEST, '..', 'tests');
    const missing = (fs.readdirSync(testsDir, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.test.ts'))
      .filter((file) => !/^import .*'[./]+helpers\/(isolate|workspace)\.js';/m.test(fs.readFileSync(path.join(testsDir, file), 'utf-8')));
    assert.deepEqual(missing, [], "add `import '../helpers/isolate.js';` as the first import");
  });
});
