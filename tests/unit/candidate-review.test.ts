import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestWorkspace, type TestWorkspace } from '../helpers/workspace.js';
import { acceptCandidate } from '../../src/commands/accept.js';
import { rejectCandidate } from '../../src/commands/reject.js';
import { executeMcpToolCall, __resetConnectionPrincipalForTests } from '../../src/commands/mcp.js';
import { setAgentTrustLevel } from '../../src/core/agent-registry.js';
import { readAuditLog } from '../../src/core/audit.js';
import { archiveCandidate, listArchivedCandidates, listCandidates, loadCandidate } from '../../src/core/candidates.js';
import { loadConfig, saveConfig } from '../../src/core/config.js';
import { createEntity, getEntity, listEntities, transitionEntity } from '../../src/core/entity-operations.js';
import type { EntityName } from '../../src/core/entity-registry.js';

const TYPES = ['decision', 'constraint', 'trap', 'handoff'] as const;

function propose(dir: string, type: string = 'decision', text = `proposed ${type}`): string {
  return createEntity('candidate', { type, text, author: 'codex' }, dir).id;
}

/** What bclaw_transition used to leave behind: archived as accepted, still pending, not in memory. */
function proposeUnpromoted(dir: string, type?: string): string {
  const id = propose(dir, type);
  archiveCandidate(loadCandidate(id, dir), 'accepted', dir);
  return id;
}

function count(entity: EntityName, dir: string): number {
  return listEntities(entity, dir, { includeLegacy: true }).total;
}

async function review(cwd: string, args: Record<string, unknown>, connectionSessionId?: string) {
  const { response } = await executeMcpToolCall({
    name: 'bclaw_transition',
    args: { entity: 'candidate', ...args },
    cwd,
    connectionSessionId,
  });
  return {
    isError: response.isError,
    text: response.content.map((part) => part.text).join('\n'),
    data: (response.structuredContent ?? {}) as Record<string, unknown> & { error?: { kind: string } },
  };
}

/** Every file of a store with its content, to prove that a refused call wrote nothing. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const root = path.join(dir, '.brainclaw');
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(root, file)] = fs.readFileSync(file, 'utf-8');
  }
  return files;
}

describe('bclaw_transition reviews a candidate', () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createTestWorkspace({ prefix: 'bclaw-candidate-review-', currentAgent: 'alice' });
    setAgentTrustLevel('alice', 'trusted', workspace.dir);
  });

  afterEach(() => {
    workspace.cleanup();
    __resetConnectionPrincipalForTests();
  });

  for (const type of TYPES) {
    it(`accepted promotes a ${type}`, async () => {
      const id = propose(workspace.dir, type);
      const result = await review(workspace.dir, { id, to: 'accepted', reason: 'agreed' });

      assert.equal(result.isError, false, result.text);
      assert.equal(result.data.candidate_type, type);
      const promotedId = String(result.data.promoted_item_id);
      assert.equal((getEntity(type, promotedId, workspace.dir) as { text: string }).text, `proposed ${type}`);
      assert.match(result.text, new RegExp(`promoted to ${type} \\[${promotedId}\\]`));

      assert.deepEqual(listCandidates(undefined, workspace.dir), []);
      const [archived] = listArchivedCandidates('accepted', workspace.dir);
      assert.equal(archived.status, 'accepted');
      assert.equal(archived.resolved_by, 'alice');
      assert.ok(archived.resolved_at);
      assert.equal(archived.resolution_reason, 'agreed');
      const audit = readAuditLog({ itemId: id }, workspace.dir);
      assert.deepEqual(audit.map((entry) => [entry.action, entry.actor, entry.reason]), [['accept', 'alice', 'agreed']]);
    });
  }

  it('rejected keeps the reason and the reviewer', async () => {
    const id = propose(workspace.dir);
    const result = await review(workspace.dir, { id, to: 'rejected', reason: 'too vague' });

    assert.equal(result.isError, false, result.text);
    assert.equal(result.data.promoted_item_id, undefined);
    const [archived] = listArchivedCandidates('rejected', workspace.dir);
    assert.equal(archived.status, 'rejected');
    assert.equal(archived.resolved_by, 'alice');
    assert.ok(archived.resolved_at);
    assert.equal(archived.resolution_reason, 'too vague');
    assert.equal(count('decision', workspace.dir), 0);
    const audit = readAuditLog({ itemId: id }, workspace.dir);
    assert.deepEqual(audit.map((entry) => [entry.action, entry.actor, entry.reason]), [['reject', 'alice', 'too vague']]);
  });

  it('refuses a contributor, names who can review, and writes nothing', async () => {
    workspace.registerAgent('codex');
    const id = propose(workspace.dir);
    process.env.BRAINCLAW_AGENT = process.env.BRAINCLAW_AGENT_NAME = 'codex';
    delete process.env.BRAINCLAW_AGENT_ID;
    const before = snapshot(workspace.dir);

    for (const [to, command] of [['accepted', 'accept'], ['rejected', 'reject']]) {
      const refused = await review(workspace.dir, { id, to });
      assert.equal(refused.isError, true);
      assert.equal(refused.data.error?.kind, 'trust_error');
      assert.match(refused.text, new RegExp(`Ask alice to run \`brainclaw ${command} ${id} --by`));
      assert.match(refused.text, /'codex' has level 'contributor'/);
    }
    assert.deepEqual(snapshot(workspace.dir), before);
  });

  it('a curator reviews under its own name only', async () => {
    workspace.registerAgent('codex');
    setAgentTrustLevel('codex', 'curator', workspace.dir);
    const id = propose(workspace.dir);
    process.env.BRAINCLAW_AGENT = process.env.BRAINCLAW_AGENT_NAME = 'codex';
    delete process.env.BRAINCLAW_AGENT_ID;
    const before = snapshot(workspace.dir);

    for (const to of ['accepted', 'rejected']) {
      const refused = await review(workspace.dir, { id, to, agent: 'alice' });
      assert.equal(refused.data.error?.kind, 'identity_error', refused.text);
      assert.match(refused.text, /knows this connection as 'codex'/);
    }
    assert.deepEqual(snapshot(workspace.dir), before);

    assert.equal((await review(workspace.dir, { id, to: 'accepted' })).data.actor, 'codex');
  });

  it('does not send a contributor to a reviewer for a proposal nobody can review', async () => {
    workspace.registerAgent('codex');
    const accepted = propose(workspace.dir);
    acceptCandidate(accepted, 'alice', workspace.dir);
    process.env.BRAINCLAW_AGENT = process.env.BRAINCLAW_AGENT_NAME = 'codex';
    delete process.env.BRAINCLAW_AGENT_ID;
    const before = snapshot(workspace.dir);

    for (const [id, expected] of [['cnd_missing', /not found/], [accepted, /already accepted/]] as const) {
      const refused = await review(workspace.dir, { id, to: 'accepted' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, expected);
      assert.doesNotMatch(refused.text, /Ask alice/);
    }
    assert.deepEqual(snapshot(workspace.dir), before);
  });

  it('a second call reports the first decision and creates nothing', async () => {
    const accepted = propose(workspace.dir);
    await review(workspace.dir, { id: accepted, to: 'accepted' });
    for (const to of ['accepted', 'rejected']) {
      const again = await review(workspace.dir, { id: accepted, to });
      assert.equal(again.isError, true);
      assert.match(again.text, /already accepted/);
    }
    assert.equal(count('decision', workspace.dir), 1);

    const rejected = propose(workspace.dir);
    await review(workspace.dir, { id: rejected, to: 'rejected' });
    assert.match((await review(workspace.dir, { id: rejected, to: 'accepted' })).text, /already rejected/);
    assert.equal(count('decision', workspace.dir), 1);

    assert.match((await review(workspace.dir, { id: 'cnd_missing', to: 'accepted' })).text, /not found/);
  });

  it('transitionEntity refuses to mark a candidate accepted', () => {
    const id = propose(workspace.dir);
    assert.throws(() => transitionEntity('candidate', id, 'accepted', workspace.dir), /must be promoted to memory/);
    assert.equal(loadCandidate(id, workspace.dir).status, 'pending');
    assert.deepEqual(listArchivedCandidates('accepted', workspace.dir), []);
  });

  // The VS Code extension strips the identity variables and runs as an observer.
  describe('from a connection that names nobody', () => {
    beforeEach(() => {
      delete process.env.BRAINCLAW_AGENT;
      delete process.env.BRAINCLAW_AGENT_ID;
      delete process.env.BRAINCLAW_AGENT_NAME;
      process.env.BRAINCLAW_OBSERVER = '1';
    });

    afterEach(() => {
      delete process.env.BRAINCLAW_OBSERVER;
    });

    it('the only registered identity reviews', async () => {
      const result = await review(workspace.dir, { id: propose(workspace.dir), to: 'accepted' });
      assert.equal(result.isError, false, result.text);
      assert.equal(result.data.actor, 'alice');
      assert.equal(count('decision', workspace.dir), 1);
    });

    it('with several identities, the error says who can review and how', async () => {
      delete process.env.BRAINCLAW_OBSERVER;
      workspace.registerAgent('codex');
      workspace.registerAgent('claude-code');
      process.env.BRAINCLAW_OBSERVER = '1';
      const id = propose(workspace.dir);
      const before = snapshot(workspace.dir);
      const refused = await review(workspace.dir, { id, to: 'accepted' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, new RegExp(`Ask alice to run \`brainclaw accept ${id} --by`));
      assert.deepEqual(snapshot(workspace.dir), before);
    });

    it('naming a reviewer, in the call or for the session, does not make the caller that reviewer', async () => {
      delete process.env.BRAINCLAW_OBSERVER;
      workspace.registerAgent('codex');
      const id = propose(workspace.dir);
      const { nextConnectionSessionId } = await executeMcpToolCall({
        name: 'bclaw_session_start',
        args: { agent: 'alice' },
        cwd: workspace.dir,
      });
      assert.ok(nextConnectionSessionId);

      for (const [args, sessionId] of [
        [{ agent: 'alice' }, undefined],
        [{ agentId: workspace.currentAgent.agent_id }, undefined],
        [{}, nextConnectionSessionId],
      ] as const) {
        const refused = await review(workspace.dir, { id, to: 'accepted', ...args }, sessionId);
        assert.equal(refused.data.error?.kind, 'identity_error', refused.text);
        assert.match(refused.text, /BRAINCLAW_AGENT_NAME/);
      }
      assert.equal(loadCandidate(id, workspace.dir).status, 'pending');
      assert.equal(count('decision', workspace.dir), 0);
    });
  });

  describe('with a project', () => {
    let source: TestWorkspace;

    // `workspace` is the project whose memory changes; the caller works in `source`.
    beforeEach(() => {
      source = createTestWorkspace({ prefix: 'bclaw-candidate-review-source-', currentAgent: 'codex' });
      const config = loadConfig(source.dir);
      config.cross_project_links = [{ path: workspace.dir, name: 'target', role: 'publisher' }];
      saveConfig(config, source.dir);
      setAgentTrustLevel('codex', 'curator', source.dir);
    });

    afterEach(() => {
      source.cleanup();
    });

    it('the trust the caller has in its own project does not count', async () => {
      const id = propose(workspace.dir);
      const unregistered = snapshot(workspace.dir);
      const stranger = await review(source.dir, { id, to: 'accepted', project: 'target' });
      assert.equal(stranger.data.error?.kind, 'trust_error');
      assert.match(stranger.text, /'codex' is not registered in that project/);
      assert.match(stranger.text, /identity of project 'target'.*Ask alice to run `brainclaw accept/);
      assert.deepEqual(snapshot(workspace.dir), unregistered);

      workspace.registerAgent('codex');
      const contributor = await review(source.dir, { id, to: 'accepted', project: 'target' });
      assert.equal(contributor.data.error?.kind, 'trust_error');
      assert.match(contributor.text, /'codex' has level 'contributor'/);
      const elsewhere = await review(source.dir, { id: propose(source.dir), to: 'accepted', project: 'target' });
      assert.match(elsewhere.text, /not found/);
      assert.doesNotMatch(elsewhere.text, /Ask alice/);
      assert.equal(loadCandidate(id, workspace.dir).status, 'pending');
      assert.equal(count('decision', workspace.dir), 0);
    });

    it('a reviewer trusted in the target promotes there', async () => {
      workspace.registerAgent('codex');
      setAgentTrustLevel('codex', 'trusted', workspace.dir);
      const id = propose(workspace.dir);
      const result = await review(source.dir, { id, to: 'accepted', project: 'target' });
      assert.equal(result.isError, false, result.text);
      assert.equal(count('decision', workspace.dir), 1);
      assert.equal(count('decision', source.dir), 0);
      assert.equal(listArchivedCandidates('accepted', workspace.dir)[0].resolved_by, 'codex');
      assert.equal(readAuditLog({ itemId: id }, workspace.dir).length, 1);
      assert.equal(readAuditLog({ itemId: id }, source.dir).length, 0);
    });

    it('a caller unknown in its own project does not become the only identity of the target', async () => {
      source.registerAgent('cursor');
      delete process.env.BRAINCLAW_AGENT;
      delete process.env.BRAINCLAW_AGENT_ID;
      delete process.env.BRAINCLAW_AGENT_NAME;
      const refused = await review(source.dir, { id: propose(workspace.dir), to: 'accepted', project: 'target' });
      assert.equal(refused.data.error?.kind, 'identity_error');
      assert.equal(count('decision', workspace.dir), 0);
    });
  });

  describe('an accept interrupted once the item is in memory', () => {
    function interruptAccept(id: string): void {
      process.env.BRAINCLAW_FAULT_POINT = 'after_registry_journal';
      try {
        assert.throws(() => acceptCandidate(id, 'alice', workspace.dir), /fault-injection/);
      } finally {
        delete process.env.BRAINCLAW_FAULT_POINT;
      }
    }

    function assertAcceptedOnce(id: string, type: EntityName, promotedId: string): void {
      assert.equal(count(type, workspace.dir), 1);
      assert.ok(getEntity(type, promotedId, workspace.dir));
      assert.deepEqual(listCandidates(undefined, workspace.dir), []);
      assert.deepEqual(listArchivedCandidates('accepted', workspace.dir).map((c) => [c.id, c.status]), [[id, 'accepted']]);
      assert.deepEqual(readAuditLog({ itemId: id }, workspace.dir).map((entry) => entry.action), ['accept']);
    }

    for (const type of TYPES) {
      it(`is finished by the retry, without a second ${type}`, () => {
        const id = propose(workspace.dir, type);
        interruptAccept(id);
        assert.equal(count(type, workspace.dir), 1);
        assertAcceptedOnce(id, type, acceptCandidate(id, 'alice', workspace.dir).promoted_item_id);
      });
    }

    it('is finished by the retry when another program held the proposal open', async (t) => {
      const id = propose(workspace.dir);
      const unlink = fs.unlinkSync;
      const held = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
        if (path.basename(String(file)) === `${id}.json`) throw new Error('EBUSY: resource busy or locked');
        unlink(file);
      });
      assert.match((await review(workspace.dir, { id, to: 'accepted' })).text, /EBUSY/);
      held.mock.restore();
      assert.equal(count('decision', workspace.dir), 1);

      const retry = await review(workspace.dir, { id, to: 'accepted' });
      assert.equal(retry.isError, false, retry.text);
      assertAcceptedOnce(id, 'decision', String(retry.data.promoted_item_id));
    });

    it('cannot turn into a rejection that leaves the item in memory', () => {
      const id = propose(workspace.dir);
      interruptAccept(id);
      assert.throws(() => rejectCandidate(id, 'obsolete', 'alice', workspace.dir), /already in memory as decision \[/);
      assertAcceptedOnce(id, 'decision', acceptCandidate(id, 'alice', workspace.dir).promoted_item_id);
    });
  });

  describe('a proposal archived as accepted without being promoted', () => {
    for (const type of TYPES) {
      it(`accept promotes the ${type} once`, () => {
        const id = proposeUnpromoted(workspace.dir, type);
        const { promoted_item_id } = acceptCandidate(id, 'alice', workspace.dir);
        assert.equal((getEntity(type, promoted_item_id, workspace.dir) as { text: string }).text, `proposed ${type}`);
        const archived = listArchivedCandidates('accepted', workspace.dir);
        assert.deepEqual(archived.map((c) => [c.id, c.status, c.resolved_by]), [[id, 'accepted', 'alice']]);
        assert.throws(() => acceptCandidate(id, 'alice', workspace.dir), /already accepted/);
        assert.equal(count(type, workspace.dir), 1);
      });
    }

    it('reject moves it to the rejected proposals', () => {
      const id = proposeUnpromoted(workspace.dir);
      rejectCandidate(id, 'obsolete', 'alice', workspace.dir);
      assert.deepEqual(listArchivedCandidates('accepted', workspace.dir), []);
      const [archived] = listArchivedCandidates('rejected', workspace.dir);
      assert.deepEqual([archived.id, archived.status, archived.resolution_reason], [id, 'rejected', 'obsolete']);
      assert.equal(count('decision', workspace.dir), 0);
    });
  });
});
