/**
 * Hermes Agent integration tests.
 *
 * Covers:
 *   - Capability profile lookup and alias
 *   - Export and integration registries
 *   - Machine-level MCP config writer
 *   - Auto-detection via Hermes env/config
 */

import '../helpers/isolate.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import {
  AGENT_EXPORT_REGISTRY,
  ensureHermesMcpConfig,
  LOCAL_ONLY_AGENT_WORKSPACE_FILES,
  resolveExportTarget,
} from '../../src/core/agent-files.js';
import {
  getAgentCapabilityProfile,
  resolveAgentAlias,
} from '../../src/core/agent-capability.js';
import { detectAiAgent } from '../../src/core/ai-agent-detection.js';
import { buildAgentInventory } from '../../src/core/agent-inventory.js';
import { buildAgentIntegrationDeclaration } from '../../src/core/agent-integrations.js';
import { renderBrainclawSection, type InstructionTemplateInput } from '../../src/core/instruction-templates.js';
import { MCP_HERMES_WORKFLOW_TOOL_NAMES, REMOVED_IN_V1_TOOLS } from '../../src/core/protocol-tool-policy.js';
import type { State } from '../../src/core/schema.js';

const LEGACY_HERMES_BRAINCLAW_MCP_TOOLS = [
  'bclaw_context',
  'bclaw_work',
  'bclaw_find',
  'bclaw_get',
  'bclaw_create',
  'bclaw_update',
  'bclaw_transition',
];

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function renderHermesInstructions(): string {
  const state: State = {
    version: 1,
    write_version: 1,
    active_constraints: [],
    recent_decisions: [],
    known_traps: [],
    open_handoffs: [],
    plan_items: [],
  };
  const input: InstructionTemplateInput = {
    profile: getAgentCapabilityProfile('hermes')!,
    state,
    projectName: 'test-project',
    brainclawVersion: '0.20.0',
    resolvedInstructions: [],
  };
  return renderBrainclawSection(input).content;
}

describe('Hermes — capability profile', () => {
  it('resolves aliases to hermes', () => {
    assert.equal(resolveAgentAlias('hermes-agent'), 'hermes');
    assert.equal(resolveAgentAlias('hermes'), 'hermes');
  });

  it('returns a Tier B autonomous profile with MCP and skills', () => {
    const profile = getAgentCapabilityProfile('hermes');
    assert.ok(profile, 'profile exists');
    assert.equal(profile!.name, 'hermes');
    assert.equal(profile!.category, 'autonomous-agent');
    assert.equal(profile!.templateTier, 'B');
    assert.equal(profile!.hasMcp, true);
    assert.equal(profile!.hasHooks, false);
    assert.equal(profile!.hasSkills, true);
    assert.equal(profile!.hasRules, false);
    assert.equal(profile!.mcpConfigScope, 'machine');
    assert.equal(profile!.runtime.canBeSpawnedCli, true);
    assert.equal(profile!.invoke_binary, 'hermes');
    assert.equal(profile!.invoke_template, 'hermes chat -q "{prompt}"');
    assert.equal(profile!.invoke_review_template, 'hermes chat -q "{prompt}"');
    assert.equal(profile!.invoke_consult_template, 'hermes chat -q "{prompt}"');
  });
});

describe('Hermes — registries', () => {
  it('AGENT_EXPORT_REGISTRY targets AGENTS.md', () => {
    const target = AGENT_EXPORT_REGISTRY.find((t) => t.agentName === 'hermes');
    assert.ok(target);
    assert.equal(target!.format, 'agents-md');
    assert.equal(target!.relativePath, 'AGENTS.md');
  });

  it('resolveExportTarget("hermes") matches the registry entry', () => {
    const target = resolveExportTarget('hermes');
    assert.equal(target.agentName, 'hermes');
    assert.equal(target.relativePath, 'AGENTS.md');
  });

  it('declares Hermes MCP and universal skill surfaces', () => {
    const declaration = buildAgentIntegrationDeclaration('hermes');
    assert.ok(declaration.surfaces.some((s) => s.kind === 'mcp' && s.location === 'machine' && s.path === '.hermes/config.yaml'));
    assert.ok(declaration.surfaces.some((s) => s.kind === 'skill' && s.path === '.agents/skills/brainclaw/SKILL.md'));
  });

  it('does not classify the machine-level Hermes config as workspace-local', () => {
    assert.ok(!(LOCAL_ONLY_AGENT_WORKSPACE_FILES as readonly string[]).includes('.hermes/config.yaml'));
  });
});

describe('Hermes — MCP config writer', () => {
  it('creates ~/.hermes/config.yaml with a filtered brainclaw server', () => {
    const home = tempDir('bclaw-hermes-home-');
    try {
      const workspace = tempDir('bclaw-hermes-workspace-');
      const result = ensureHermesMcpConfig(home, workspace);
      assert.ok(result);
      assert.equal(result!.created, true);
      assert.equal(result!.updated, false);
      assert.equal(result!.relativePath, '.hermes/config.yaml');

      const written = fs.readFileSync(path.join(home, '.hermes', 'config.yaml'), 'utf-8');
      const parsed = yaml.parse(written);
      assert.deepEqual(parsed.skills.external_dirs, [path.join(workspace, '.agents', 'skills')]);
      assert.equal(parsed.mcp_servers.brainclaw.env.BRAINCLAW_AGENT, 'hermes');
      assert.deepEqual(
        parsed.mcp_servers.brainclaw.tools.include,
        MCP_HERMES_WORKFLOW_TOOL_NAMES.filter((name) => !REMOVED_IN_V1_TOOLS.has(name)),
      );
      assert.equal(parsed.mcp_servers.brainclaw.tools.prompts, false);
      assert.equal(parsed.mcp_servers.brainclaw.tools.resources, false);
      fs.rmSync(workspace, { recursive: true, force: true });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('advertises every Brainclaw tool named in its generated instructions', () => {
    const instructionTools = new Set(
      Array.from(renderHermesInstructions().matchAll(/`(bclaw_[a-z_]+)/g), (match) => match[1]),
    );
    const configuredTools = new Set(
      MCP_HERMES_WORKFLOW_TOOL_NAMES.filter((name) => !REMOVED_IN_V1_TOOLS.has(name)),
    );

    for (const name of instructionTools) {
      assert.ok(configuredTools.has(name), `${name} is required by Hermes instructions but absent from tools.include`);
    }
  });

  it('preserves existing Hermes settings and custom brainclaw command', () => {
    const home = tempDir('bclaw-hermes-preserve-');
    try {
      const filePath = path.join(home, '.hermes', 'config.yaml');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, yaml.stringify({
        default_model: 'openrouter/auto',
        skills: {
          external_dirs: ['C:/existing/skills'],
          auto_update: false,
        },
        mcp_servers: {
          brainclaw: {
            command: '/custom/brainclaw',
            args: ['mcp', '--debug'],
            tools: { include: ['bclaw_work'] },
          },
        },
      }), 'utf-8');

      const workspace = tempDir('bclaw-hermes-preserve-workspace-');
      const result = ensureHermesMcpConfig(home, workspace);
      assert.ok(result);
      assert.equal(result!.created, false);
      assert.equal(result!.updated, true);

      const parsed = yaml.parse(fs.readFileSync(filePath, 'utf-8'));
      assert.equal(parsed.default_model, 'openrouter/auto');
      assert.equal(parsed.skills.auto_update, false);
      assert.deepEqual(parsed.skills.external_dirs, ['C:/existing/skills', path.join(workspace, '.agents', 'skills')]);
      assert.equal(parsed.mcp_servers.brainclaw.command, '/custom/brainclaw');
      assert.deepEqual(parsed.mcp_servers.brainclaw.args, ['mcp', '--debug']);
      assert.deepEqual(parsed.mcp_servers.brainclaw.tools.include, ['bclaw_work']);
      assert.equal(parsed.mcp_servers.brainclaw.env.BRAINCLAW_AGENT, 'hermes');
      fs.rmSync(workspace, { recursive: true, force: true });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('migrates the exact legacy managed tool list to the workflow surface', () => {
    const home = tempDir('bclaw-hermes-migrate-');
    try {
      const filePath = path.join(home, '.hermes', 'config.yaml');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, yaml.stringify({
        mcp_servers: {
          brainclaw: {
            command: '/custom/brainclaw',
            args: ['mcp'],
            tools: { include: LEGACY_HERMES_BRAINCLAW_MCP_TOOLS },
          },
        },
      }), 'utf-8');

      const result = ensureHermesMcpConfig(home);
      assert.ok(result);
      assert.equal(result!.updated, true);

      const parsed = yaml.parse(fs.readFileSync(filePath, 'utf-8'));
      assert.deepEqual(
        parsed.mcp_servers.brainclaw.tools.include,
        MCP_HERMES_WORKFLOW_TOOL_NAMES.filter((name) => !REMOVED_IN_V1_TOOLS.has(name)),
      );
      assert.equal(parsed.mcp_servers.brainclaw.command, '/custom/brainclaw');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Hermes — auto-detection', () => {
  it('detects via HERMES_HOME env var', () => {
    const detected = detectAiAgent({ HERMES_HOME: '/custom/hermes' });
    assert.ok(detected);
    assert.equal(detected!.name, 'hermes');
    assert.equal(detected!.kind, 'autonomous');
    assert.match(detected!.detection_source, /HERMES_HOME/);
  });

  // pln#562 step 1 — directory presence proves installation (inventory),
  // never identity: detectAiAgent is env-only.
  it('~/.hermes directory presence marks hermes installed in the inventory, not detected', () => {
    const home = tempDir('bclaw-hermes-detect-dir-');
    try {
      fs.mkdirSync(path.join(home, '.hermes'));
      assert.equal(detectAiAgent({}), undefined, 'no env markers → no detected identity');
      const inv = buildAgentInventory(home, {}, { spawnableResolver: () => false });
      const hermes = inv.agents.find((a) => a.name === 'hermes');
      assert.equal(hermes?.installed, true);
      assert.match(hermes!.detection_method, /~\/\.hermes directory/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
