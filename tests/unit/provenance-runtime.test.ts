import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createEntity, getEntity, listEntities } from '../../src/core/entity-operations.js';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';
import { acceptCandidate } from '../../src/commands/accept.js';
import { runConstraint } from '../../src/commands/constraint.js';
import { runDecision } from '../../src/commands/decision.js';
import { executeMcpToolCall, __resetConnectionPrincipalForTests } from '../../src/commands/mcp.js';
import { runReflect } from '../../src/commands/reflect.js';
import { runReflectRuntimeNote } from '../../src/commands/reflect-runtime-note.js';
import { runRuntimeNote } from '../../src/commands/runtime-note.js';
import { endSession } from '../../src/commands/session-end.js';
import { startSession } from '../../src/commands/session-start.js';
import { runTrap } from '../../src/commands/trap.js';
import {
  findAgentIdentityByName,
  registerAgentIdentity,
  removeAgentIdentity,
  setAgentTrustLevel,
} from '../../src/core/agent-registry.js';
import { loadCandidate, saveCandidate } from '../../src/core/candidates.js';
import type { EntityName } from '../../src/core/entity-registry.js';

/**
 * Phase 3 slice 3f — runtime provenance wiring.
 * Verifies: new creates derive a typed provenance from the writer; default read
 * filter excludes legacy + low-confidence auto_reflect; overrides work.
 */
describe('core/entity-operations — runtime provenance', () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createTestWorkspace({ prefix: 'bclaw-provenance-runtime-' });
  });

  afterEach(() => {
    workspace.cleanup();
  });

  it('stamps user provenance when the named writer is registered as human', () => {
    workspace.registerAgent('alice', 'human');
    const created = createEntity('decision', { text: 'new decision', author: 'alice' }, workspace.dir);
    const item = getEntity('decision', created.id, workspace.dir) as { provenance: unknown };
    assert.deepEqual(item.provenance, { kind: 'user', author: 'alice' });
  });

  it('stamps agent provenance for a registered agent and for a name nobody vouches for', () => {
    const byAgent = createEntity('runtime_note', { agent: 'testuser', text: 'note', author: 'testuser' }, workspace.dir);
    assert.deepEqual(
      (getEntity('runtime_note', byAgent.id, workspace.dir) as { provenance: unknown }).provenance,
      { kind: 'agent', agent_id: workspace.currentAgent.agent_id },
    );
    const byStranger = createEntity('decision', { text: 'unvouched', author: 'nobody-registered' }, workspace.dir);
    assert.deepEqual(
      (getEntity('decision', byStranger.id, workspace.dir) as { provenance: unknown }).provenance,
      { kind: 'agent' },
    );
  });

  it('default list filter excludes records stamped legacy', () => {
    // Seed a legacy record directly.
    const file = path.join(workspace.dir, '.brainclaw', 'memory', 'decisions', 'dec_legacy.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      id: 'dec_legacy', text: 'old', author: 'a',
      created_at: '2025-01-01T00:00:00.000Z', tags: [],
      provenance: { kind: 'legacy' },
    }), 'utf-8');

    // Plus a fresh record.
    createEntity('decision', { text: 'new', author: 'a' }, workspace.dir);

    const defaultList = listEntities('decision', workspace.dir, {});
    assert.equal(defaultList.items.length, 1, 'legacy should be filtered out by default');

    const withLegacy = listEntities('decision', workspace.dir, { includeLegacy: true });
    assert.equal(withLegacy.items.length, 2);
  });

  it('default list filter excludes auto_reflect below 0.6 confidence', () => {
    const lowFile = path.join(workspace.dir, '.brainclaw', 'memory', 'decisions', 'dec_low.json');
    const highFile = path.join(workspace.dir, '.brainclaw', 'memory', 'decisions', 'dec_high.json');
    fs.mkdirSync(path.dirname(lowFile), { recursive: true });
    fs.writeFileSync(lowFile, JSON.stringify({
      id: 'dec_low', text: 'auto-low', author: 'a',
      created_at: '2026-04-19T00:00:00.000Z', tags: [],
      provenance: { kind: 'auto_reflect', confidence: 0.3 },
    }), 'utf-8');
    fs.writeFileSync(highFile, JSON.stringify({
      id: 'dec_high', text: 'auto-high', author: 'a',
      created_at: '2026-04-19T00:01:00.000Z', tags: [],
      provenance: { kind: 'auto_reflect', confidence: 0.9 },
    }), 'utf-8');

    const defaultList = listEntities('decision', workspace.dir, {});
    const ids = (defaultList.items as Array<{ id: string }>).map((i) => i.id).sort();
    assert.deepEqual(ids, ['dec_high']);

    const lowered = listEntities('decision', workspace.dir, { minAutoReflectConfidence: 0.1 });
    const allIds = (lowered.items as Array<{ id: string }>).map((i) => i.id).sort();
    assert.deepEqual(allIds, ['dec_high', 'dec_low']);
  });

  it('records without provenance pass through unchanged (pre-v1 compatibility)', () => {
    const file = path.join(workspace.dir, '.brainclaw', 'memory', 'decisions', 'dec_plain.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      id: 'dec_plain', text: 'no provenance', author: 'a',
      created_at: '2025-06-01T00:00:00.000Z', tags: [],
    }), 'utf-8');

    const list = listEntities('decision', workspace.dir, {});
    assert.equal(list.items.length, 1);
  });
});

/**
 * The kind must say who WROTE the record on every write surface, not repeat the
 * author the writer put in the payload. Each case runs with a registered agent
 * and a registered human in the same store.
 */
describe('provenance names the writer on every write surface', () => {
  let workspace: TestWorkspace;
  let restoreCwd: () => void;
  let agentId: string;
  const savedUser = { USER: process.env.USER, USERNAME: process.env.USERNAME };

  function actAs(name: string | undefined): void {
    for (const key of ['BRAINCLAW_AGENT', 'BRAINCLAW_AGENT_NAME', 'BRAINCLAW_AGENT_ID']) delete process.env[key];
    if (name) process.env.BRAINCLAW_AGENT_NAME = name;
    __resetConnectionPrincipalForTests();
  }

  async function mcp(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { response } = await executeMcpToolCall({ name, args, cwd: workspace.dir });
    assert.equal(response.isError, false, JSON.stringify(response));
    return { ...response, ...(response.structuredContent as Record<string, unknown> | undefined) };
  }

  /** Read back through the default filter: a wrong kind could also hide the record. */
  function provenanceOf(entity: EntityName, id: unknown): Record<string, unknown> {
    const { items } = listEntities(entity, workspace.dir, {});
    const item = (items as Array<{ id: string; provenance?: Record<string, unknown> }>).find((i) => i.id === id);
    assert.ok(item, `${entity} ${String(id)} must stay visible in default reads`);
    assert.ok(item.provenance, `${entity} ${String(id)} must carry a provenance`);
    return item.provenance;
  }

  function assertAgent(entity: EntityName, id: unknown): void {
    const provenance = provenanceOf(entity, id);
    assert.equal(provenance.kind, 'agent', `${entity}: ${JSON.stringify(provenance)}`);
    assert.equal(provenance.agent_id, agentId);
  }

  /** The CLI commands print instead of returning an id: find the record they added. */
  function createdBy(entity: EntityName, run: () => void): string {
    const ids = () => (listEntities(entity, workspace.dir, {}).items as Array<{ id: string }>).map((i) => i.id);
    const before = new Set(ids());
    run();
    const added = ids().filter((id) => !before.has(id));
    assert.equal(added.length, 1, `${entity}: exactly one visible record expected`);
    return added[0];
  }

  beforeEach(() => {
    workspace = createTestWorkspace({ prefix: 'bclaw-provenance-writer-' });
    restoreCwd = workspace.useCwd();
    agentId = workspace.registerAgent('codex').agent_id;
    workspace.registerAgent('alice', 'human');
    setAgentTrustLevel('alice', 'curator', workspace.dir);
    process.env.USER = 'os-account';
    process.env.USERNAME = 'os-account';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedUser)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    __resetConnectionPrincipalForTests();
    restoreCwd();
    workspace.cleanup();
  });

  it('bclaw_create: an agent stays the writer whatever author it declares', async () => {
    actAs('codex');
    for (const author of [undefined, 'alice']) {
      const base = author ? { author } : {};
      for (const [entity, extra] of [
        ['decision', {}], ['constraint', {}], ['trap', {}], ['runtime_note', {}], ['candidate', { type: 'decision' }],
      ] as Array<[EntityName, Record<string, unknown>]>) {
        const created = await mcp('bclaw_create', { entity, data: { text: `${entity} by ${author ?? 'codex'}`, ...base, ...extra } });
        assertAgent(entity, created.id);
      }
    }
  });

  it('bclaw_create: a curator agent overriding the identity is still the writer', async () => {
    setAgentTrustLevel('codex', 'curator', workspace.dir);
    actAs('codex');
    const created = await mcp('bclaw_create', { entity: 'decision', agent: 'alice', data: { text: 'written on behalf' } });
    assertAgent('decision', created.id);
  });

  it('bclaw_create and bclaw_write_note: a registered human is recorded as user', async () => {
    actAs('alice');
    const decision = await mcp('bclaw_create', { entity: 'decision', data: { text: 'decided by alice' } });
    assert.deepEqual(provenanceOf('decision', decision.id), { kind: 'user', author: 'alice' });
    const note = await mcp('bclaw_write_note', { text: 'noted by alice' });
    assert.deepEqual(provenanceOf('runtime_note', note.note_id), { kind: 'user', author: 'alice' });
  });

  it('bclaw_write_note and bclaw_quick_capture (note, candidate, write-through)', async () => {
    actAs('codex');
    assertAgent('runtime_note', (await mcp('bclaw_write_note', { text: 'plain note' })).note_id);
    assertAgent('runtime_note', (await mcp('bclaw_quick_capture', { text: 'plain capture', type: 'note' })).note_id);
    assertAgent('candidate', (await mcp('bclaw_quick_capture', { text: 'pending capture', type: 'trap' })).candidate_id);
    setAgentTrustLevel('codex', 'trusted', workspace.dir);
    for (const type of ['decision', 'constraint', 'trap'] as const) {
      const captured = await mcp('bclaw_quick_capture', { text: `promoted ${type}`, type });
      assertAgent(type, captured.promoted_item_id);
    }
  });

  it('accept: the promoted item keeps the writer, not the human reviewer', () => {
    for (const type of ['decision', 'constraint', 'trap', 'handoff'] as const) {
      const { id } = createEntity('candidate', { type, text: `proposed ${type}`, author: 'codex' }, workspace.dir);
      assertAgent(type, acceptCandidate(id, 'alice', workspace.dir).promoted_item_id);
    }
  });

  it('accept: an older candidate neither hides the promoted item nor claims a human', () => {
    for (const stored of [undefined, { kind: 'legacy' }, { kind: 'auto_reflect', confidence: 0.1 }, { kind: 'user', author: 'codex' }]) {
      const { id } = createEntity('candidate', { type: 'decision', text: 'older proposal', author: 'codex' }, workspace.dir);
      saveCandidate({ ...loadCandidate(id, workspace.dir), provenance: stored }, workspace.dir);
      assertAgent('decision', acceptCandidate(id, 'alice', workspace.dir).promoted_item_id);
    }
  });

  it('accept: a human who proposed under an agent name stays the writer', async () => {
    actAs('alice');
    const { id } = await mcp('bclaw_create', { entity: 'candidate', data: { type: 'decision', text: 'on behalf of codex', author: 'codex' } });
    const { promoted_item_id } = acceptCandidate(String(id), 'alice', workspace.dir);
    assert.deepEqual(provenanceOf('decision', promoted_item_id), { kind: 'user', author: 'alice' });
  });

  it('bclaw_correct_handoff: the correction names its writer, not the original one', async () => {
    const proposed = createEntity('candidate', { type: 'handoff', text: 'from a human', author: 'alice' }, workspace.dir);
    const original = acceptCandidate(proposed.id, 'alice', workspace.dir).promoted_item_id;
    assert.equal(provenanceOf('handoff', original).kind, 'user');
    setAgentTrustLevel('codex', 'trusted', workspace.dir);
    actAs('codex');
    const correction = await mcp('bclaw_correct_handoff', { originalId: original, reason: 'outdated' });
    assertAgent('handoff', correction.id);
  });

  it('session notes are written by the agent whose session it is', async () => {
    actAs('codex');
    const { session_id: session } = await startSession({ cwd: workspace.dir });
    await endSession({ session, summary: 'done', cwd: workspace.dir });
    const { items } = listEntities('runtime_note', workspace.dir, {});
    const notes = (items as Array<{ id: string; note_type?: string }>).filter((n) => n.note_type?.startsWith('session_'));
    assert.deepEqual(notes.map((n) => n.note_type).sort(), ['session_end', 'session_start']);
    for (const note of notes) assertAgent('runtime_note', note.id);
  });

  it('CLI commands: the detected agent is the writer, the bare OS account is a human', () => {
    const commands: Array<[EntityName, (author?: string) => void]> = [
      ['decision', (author) => runDecision('cli decision', { cwd: workspace.dir, author })],
      ['constraint', (author) => runConstraint('cli constraint', { cwd: workspace.dir, author })],
      ['trap', (author) => runTrap('cli trap', { cwd: workspace.dir, author })],
    ];
    for (const [entity, run] of commands) {
      actAs('codex');
      assertAgent(entity, createdBy(entity, () => run()));
      assertAgent(entity, createdBy(entity, () => run('alice')));
      actAs(undefined);
      const byHuman = createdBy(entity, () => run());
      assert.deepEqual(provenanceOf(entity, byHuman), { kind: 'user', author: 'os-account' });
    }
    assertAgent('runtime_note', runRuntimeNote('cli note', { cwd: workspace.dir, agent: 'codex' }).noteId);
    assert.equal(
      provenanceOf('runtime_note', runRuntimeNote('cli note', { cwd: workspace.dir, agent: 'alice' }).noteId).kind,
      'user',
    );
  });

  it('CLI reflect and runtime-note: a detected agent stays the writer whatever name it passes', () => {
    actAs('codex');
    const note = runRuntimeNote('cli note', { cwd: workspace.dir, agent: 'alice' }).noteId;
    assertAgent('runtime_note', note);
    // alice is a curator: the candidate is written straight to active memory.
    assertAgent('trap', createdBy('trap', () => runReflect('cli reflect', { cwd: workspace.dir, type: 'trap', author: 'alice' })));
    assertAgent('decision', createdBy('decision', () => runReflectRuntimeNote(note, 'reflected note', { type: 'decision' })));

    const auto = runRuntimeNote('build fails: tool missing, needs a workaround', { cwd: workspace.dir, agent: 'alice', autoReflect: true });
    assertAgent('trap', auto.promotedItemId);

    actAs(undefined);
    process.env.BRAINCLAW_AGENT_ID = 'agt_from_another_store';
    const foreign = runRuntimeNote('cli note', { cwd: workspace.dir, agent: 'alice' }).noteId;
    assert.equal(provenanceOf('runtime_note', foreign).kind, 'agent');
  });

  describe('store where `brainclaw init` registered a human and nobody else', () => {
    beforeEach(() => {
      for (const name of ['testuser', 'codex']) removeAgentIdentity(name, { cwd: workspace.dir, force: true });
      actAs(undefined);
    });

    /** One record through every MCP tool that stamps a provenance, session notes included. */
    async function writeEverything(identity: Record<string, unknown>): Promise<Array<[EntityName, unknown]>> {
      const { session_id: session } = await mcp('bclaw_session_start', { maintenanceMode: 'fast', ...identity });
      await mcp('bclaw_work', { intent: 'consult', ...identity });
      const written: Array<[EntityName, unknown]> = [
        ['decision', (await mcp('bclaw_create', { entity: 'decision', data: { text: 'no author' }, ...identity })).id],
        ['decision', (await mcp('bclaw_create', { entity: 'decision', data: { text: 'declared author', author: 'alice' }, ...identity })).id],
        ['runtime_note', (await mcp('bclaw_write_note', { text: 'a note', ...identity })).note_id],
      ];
      const capture = await mcp('bclaw_quick_capture', { text: 'a capture', type: 'trap', ...identity });
      written.push(capture.promoted_item_id ? ['trap', capture.promoted_item_id] : ['candidate', capture.candidate_id]);
      await mcp('bclaw_session_end', { session, summary: 'done', ...identity });
      const notes = (listEntities('runtime_note', workspace.dir, {}).items as Array<{ id: string; note_type?: string }>)
        .filter((note) => note.note_type?.startsWith('session_'));
      assert.deepEqual(notes.map((note) => note.note_type).sort(), ['session_end', 'session_start', 'session_start']);
      return [...written, ...notes.map((note): [EntityName, unknown] => ['runtime_note', note.id])];
    }

    it('MCP: an anonymous connection is not taken for that human', async () => {
      const human = findAgentIdentityByName('alice', workspace.dir)!;
      for (const [entity, id] of await writeEverything({})) {
        const provenance = provenanceOf(entity, id);
        assert.equal(provenance.kind, 'agent', `${entity}: ${JSON.stringify(provenance)}`);
        assert.notEqual(provenance.agent_id, human.agent_id, 'the human must not be named as the agent either');
      }
    });

    it('MCP: the agent named by the call is the writer', async () => {
      agentId = workspace.registerAgent('cline').agent_id;
      for (const [entity, id] of await writeEverything({ agent: 'cline' })) assertAgent(entity, id);
    });

    it('MCP: an agent named for the first time is the writer', async () => {
      const created = await mcp('bclaw_create', { entity: 'decision', agent: 'cline', data: { text: 'first call' } });
      agentId = findAgentIdentityByName('cline', workspace.dir)!.agent_id;
      assertAgent('decision', created.id);
    });

    it('MCP: naming the human in the call proves nothing, naming it in the environment does', async () => {
      const guessed = await mcp('bclaw_create', { entity: 'decision', agent: 'alice', data: { text: 'sole identity' } });
      assert.deepEqual(provenanceOf('decision', guessed.id), { kind: 'agent' });
      workspace.registerAgent('codex'); // two identities: the connection has no principal at all
      __resetConnectionPrincipalForTests();
      const unpinned = await mcp('bclaw_create', { entity: 'decision', agent: 'alice', data: { text: 'no principal' } });
      assert.deepEqual(provenanceOf('decision', unpinned.id), { kind: 'agent' });
      actAs('alice');
      const named = await mcp('bclaw_create', { entity: 'decision', data: { text: 'configured' } });
      assert.deepEqual(provenanceOf('decision', named.id), { kind: 'user', author: 'alice' });
    });

    it('CLI: that human in a plain shell is still recorded as user', () => {
      const note = runRuntimeNote('typed by hand', { cwd: workspace.dir }).noteId;
      assert.deepEqual(provenanceOf('runtime_note', note), { kind: 'user', author: 'alice' });
      const trap = createdBy('trap', () => runReflect('typed by hand', { cwd: workspace.dir, type: 'trap' }));
      assert.deepEqual(provenanceOf('trap', trap), { kind: 'user', author: 'alice' });
    });
  });

  it('a known agent that an older setup registered as human is still an agent', async () => {
    agentId = registerAgentIdentity({ agentName: 'codex', kind: 'human', cwd: workspace.dir }).agent_id;
    actAs('codex');
    assertAgent('decision', (await mcp('bclaw_create', { entity: 'decision', data: { text: 'after an old setup' } })).id);
    assertAgent('trap', createdBy('trap', () => runTrap('after an old setup', { cwd: workspace.dir })));
  });
});
