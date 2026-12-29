import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createTestWorkspace, type TestWorkspace, sanitizedProcessEnv } from '../helpers/workspace.js';
import { registerAgentIdentity, listAgentIdentities } from '../../src/core/agent-registry.js';
import { runInit } from '../../src/commands/init.js';
import { initReposAndConfigureAgents } from '../../src/commands/setup.js';

describe('init first-agent curator', () => {
  describe('registerAgentIdentity — no trust downgrade', () => {
    let workspace: TestWorkspace;

    before(() => {
      workspace = createTestWorkspace({ prefix: 'bclaw-curator-' });
    });
    after(() => workspace.cleanup());

    it('does not downgrade curator to trusted', () => {
      const agent = registerAgentIdentity({ agentName: 'owner', kind: 'human', trustLevel: 'curator', cwd: workspace.dir });
      assert.equal(agent.trust_level, 'curator');

      const reregistered = registerAgentIdentity({ agentName: 'owner', kind: 'human', trustLevel: 'trusted', cwd: workspace.dir });
      assert.equal(reregistered.trust_level, 'curator', 'trust should not be downgraded');
    });

    it('does not downgrade trusted to contributor', () => {
      registerAgentIdentity({ agentName: 'dev', kind: 'agent', trustLevel: 'trusted', cwd: workspace.dir });
      const reregistered = registerAgentIdentity({ agentName: 'dev', kind: 'agent', trustLevel: 'contributor', cwd: workspace.dir });
      assert.equal(reregistered.trust_level, 'trusted', 'trust should not be downgraded');
    });

    it('allows upgrading contributor to curator', () => {
      registerAgentIdentity({ agentName: 'newbie', kind: 'agent', trustLevel: 'contributor', cwd: workspace.dir });
      const promoted = registerAgentIdentity({ agentName: 'newbie', kind: 'agent', trustLevel: 'curator', cwd: workspace.dir });
      assert.equal(promoted.trust_level, 'curator');
    });
  });

  describe('init creates curator', () => {
    it('the agent running init gets curator trust level', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-init-fresh-'));
      const prev = process.cwd();
      try {
        process.chdir(tmpDir);
        await runInit({ yes: true });
        const agents = listAgentIdentities(tmpDir);
        const curator = agents.find((a) => a.trust_level === 'curator');
        assert.ok(curator, 'at least one agent should be curator after init');
      } finally {
        process.chdir(prev);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    // `brainclaw setup` and the MCP bclaw_setup tool initialise repositories
    // through this function, without registering the detected agent separately.
    it('setup registers the agent the environment names as an agent, the OS account as a human', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-init-setup-'));
      const keys = ['BRAINCLAW_AGENT', 'OPENCLAW_AGENT', 'USERNAME', 'USER', 'BRAINCLAW_TEST_MODE'] as const;
      const saved = keys.map((key) => [key, process.env[key]] as const);
      try {
        for (const [key, name, kind] of [
          ['BRAINCLAW_AGENT', 'codex', 'agent'],
          ['OPENCLAW_AGENT', 'in-house-agent', 'agent'],
          ['USERNAME', 'os-account', 'human'],
        ] as const) {
          for (const other of keys) delete process.env[other];
          process.env[key] = name;
          process.env.BRAINCLAW_TEST_MODE = '1'; // no scan of the AI applications of this machine
          const repo = path.join(root, name);
          fs.mkdirSync(repo);
          await initReposAndConfigureAgents([{ path: repo, name, alreadyInitialised: false }], []);
          assert.deepEqual(listAgentIdentities(repo).map((a) => [a.agent_name, a.kind]), [[name, kind]]);
        }
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('fresh init succeeds when detected agent export needs config state', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-init-gemini-'));
      const initModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', '..', 'src', 'commands', 'init.js')).href;
      try {
        const script = [
          `import { runInit } from ${JSON.stringify(initModuleUrl)};`,
          'await runInit({ yes: true, skipSetupRequirement: true });',
        ].join('\n');
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: tmpDir,
          encoding: 'utf-8',
          env: {
            ...sanitizedProcessEnv(),
            BRAINCLAW_AGENT: 'antigravity',
            BRAINCLAW_SKIP_SETUP_REQUIREMENT: '1',
          },
        });

        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.ok(fs.existsSync(path.join(tmpDir, '.brainclaw', 'config.yaml')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'GEMINI.md')));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
