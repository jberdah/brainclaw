/**
 * Keeps a test process away from the developer's real stores.
 *
 * Importing this module is the whole API. Every test file reaches it, directly
 * or through helpers/workspace.js (enforced by tests/unit/test-isolation.test.ts),
 * so a bare `node --test <file>` is as contained as scripts/run-tests.mjs.
 *
 * A test process could reach a real store in three ways, all closed here:
 *   1. inherited BRAINCLAW_* variables: agent shells export BRAINCLAW_CWD, which
 *      wins over the cwd a test passes to the CLI it spawns;
 *   2. the home directory: ~/.brainclaw holds the user store, the project
 *      registry, the keys and every managed worktree;
 *   3. the working directory: tests run from the repository root, which has a
 *      store of its own on a developer machine, and a walk up from a temporary
 *      directory passes through the real home on Windows.
 *
 * The first two are redirected. The third cannot be (tests read repository files
 * relative to the cwd), so a `.brainclaw` outside the temporary directory simply
 * does not exist for the process, nor for the node processes it spawns.
 *
 * Must not import from src/: it is preloaded into every spawned CLI.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * All environment variable keys that influence agent detection.
 * Tests that check agent resolution must clear these to avoid
 * host-machine leakage (e.g. CLAUDE_CODE_VERSION, ~/.gemini/).
 */
export const AGENT_ENV_KEYS = [
  'BRAINCLAW_AGENT', 'BRAINCLAW_AGENT_NAME', 'BRAINCLAW_AGENT_ID',
  'CLAUDE_CODE_VERSION', 'CLAUDECODE', 'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_AI_PRODUCT',
  'CURSOR_TRACE_ID', 'WINDSURF_SESSION_ID', 'CODEX_HOME',
  'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'CODEX_AGENT', 'CODEX_SESSION_ID',
  'GITHUB_COPILOT_TOKEN', 'GITHUB_COPILOT_CHAT',
  'OPENCODE_SESSION_ID', 'OPENCODE_AGENT',
  'ANTIGRAVITY_SESSION_ID', 'ANTIGRAVITY_AGENT',
  'OPENCLAW_SESSION_ID', 'OPENCLAW_AGENT',
] as const;

/**
 * Harness-owned flags that MUST propagate to the code under test (the test
 * runner sets them intentionally; they carry no store-location state).
 */
const HARNESS_ENV_KEYS = new Set([
  'BRAINCLAW_TEST_MODE',
  'BRAINCLAW_SKIP_SETUP_REQUIREMENT',
  'BRAINCLAW_SKIP_REPO_ANALYSIS',
  'BRAINCLAW_SKIP_AGENT_BOOTSTRAP',
  'BRAINCLAW_NO_SPAWN',
]);

/** True for a variable that ties a process to the shell of the agent or developer running the tests. */
export function isHostEnvKey(key: string): boolean {
  return (key.startsWith('BRAINCLAW_') && !HARNESS_ENV_KEYS.has(key))
    || (AGENT_ENV_KEYS as readonly string[]).includes(key);
}

/**
 * A temporary home that already holds the answer of the update check. Without
 * it, every session start or end calls npm: up to 15 s when npm does not answer,
 * and on Windows the process left behind then blocks the deletion of the test's
 * directory.
 */
export function createTestHome(prefix: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const updates = path.join(home, '.brainclaw', 'cache', 'installable-updates');
  fs.mkdirSync(updates, { recursive: true });
  fs.writeFileSync(path.join(updates, 'brainclaw.json'), JSON.stringify({
    version: 1, package_name: 'brainclaw', fetched_at: new Date().toISOString(), dist_tags: { latest: '0.0.0' },
  }));
  return home;
}

function redirectEnvironment(): void {
  for (const key of Object.keys(process.env)) {
    if (isHostEnvKey(key)) delete process.env[key];
  }
  process.env.BRAINCLAW_SKIP_SETUP_REQUIREMENT ??= '1';

  const home = createTestHome('bclaw-test-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.HOMEDRIVE;
  delete process.env.HOMEPATH;
  // Windows only: where src/ looks for installed agents.
  if (process.env.APPDATA) process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  if (process.env.LOCALAPPDATA) process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.on('exit', () => {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch { /* a detached child still holds it (Windows); it is in the temporary directory */ }
  });
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEMP_ROOTS = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isRealStorePath(target: unknown): target is string {
  if (typeof target !== 'string' || !target.includes('.brainclaw')) return false;
  const absolute = path.resolve(target);
  const inRepo = isInside(REPO_ROOT, absolute);
  if (!inRepo && TEMP_ROOTS.some((root) => isInside(root, absolute))) return false;
  // The checkout can itself be a managed worktree under ~/.brainclaw/worktrees.
  const scoped = inRepo ? path.relative(REPO_ROOT, absolute) : absolute;
  return scoped.split(path.sep).some((segment) => segment.startsWith('.brainclaw'));
}

/** The synchronous fs calls that take a path; src/ uses no asynchronous ones on stores. */
const ONE_PATH = [
  'accessSync', 'appendFileSync', 'createWriteStream', 'existsSync', 'lstatSync', 'mkdirSync', 'openSync',
  'readFileSync', 'readdirSync', 'rmSync', 'rmdirSync', 'statSync', 'unlinkSync', 'writeFileSync',
];
const TWO_PATHS = ['copyFileSync', 'cpSync', 'linkSync', 'renameSync', 'symlinkSync'];

function hideRealStores(): void {
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of [...ONE_PATH, ...TWO_PATHS]) {
    const original = target[name];
    target[name] = (...args: unknown[]) => {
      const refused = args.slice(0, TWO_PATHS.includes(name) ? 2 : 1).find(isRealStorePath);
      if (refused === undefined) return original(...args);
      if (name === 'existsSync') return false;
      if ((args[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined;
      throw Object.assign(
        new Error(`ENOENT: test isolation refused fs.${name} on a store outside the temporary directory, '${refused}'`),
        { code: 'ENOENT', path: refused },
      );
    };
  }
  syncBuiltinESMExports();
}

// A spawned node process inherits the redirected environment, plus whatever its
// test set on purpose: only the guard has to be installed again.
const inherited = process.env.NODE_OPTIONS ?? '';
if (!inherited.includes(import.meta.url)) {
  redirectEnvironment();
  process.env.NODE_OPTIONS = `${inherited} --import=${import.meta.url}`.trim();
}
hideRealStores();
