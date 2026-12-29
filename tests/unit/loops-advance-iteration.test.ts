import '../helpers/isolate.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  advance,
  complete_turn,
  computeNextExpected,
  buildIdeationBrief,
  getLoop,
  listLoopEvents,
  openLoop,
  turn,
} from '../../src/core/loops/index.js';
import { addArtifactWithEvidence } from '../../src/core/loops/verbs.js';

/**
 * pln#492 phase 2.b — advance() integration with the iteration engine.
 *
 * Covers:
 *  - phase_advance_blocked event + actionable error when a phase's
 *    advance_gate is unmet (default ideation: critique → revision needs
 *    ≥3 critique artifacts).
 *  - normal iteration: end-of-cycle loops back to first cycle phase,
 *    iteration_count bumps, artifacts in new iteration are tracked.
 *  - max_iterations: at the cap, advance() emits max_iterations_reached
 *    BEFORE phase_advanced (causal order in the journal) and jumps to
 *    the post-cycle phase (synthesis).
 *  - exit_when=no_new_critique_artifacts: iteration that produced no
 *    critiques exits the cycle to synthesis without bumping further.
 */

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bclaw-loops-iter-'));
  fs.mkdirSync(path.join(dir, '.brainclaw'), { recursive: true });
  return dir;
}

function openIdeation(cwd: string) {
  return openLoop(
    {
      kind: 'ideation',
      title: 'phase 2.b integration',
      created_by: 'agt_test',
      slots: [{ role: 'champion', agent: 'claude-code', agent_id: 'agt_c' }],
    },
    cwd,
  );
}

function addCritique(loopId: string, slotId: string, cwd: string, body: string) {
  addArtifactWithEvidence({
    id: loopId,
    actor: 'agt_c',
    evidence_context: {
      channel: 'complete_turn',
      producer_kind: 'slot',
      producer_id: 'agt_c',
      agent_id: 'agt_c',
      slot_id: slotId,
      slot_role: 'critic',
    },
    artifact: { phase: 'critique', type: 'critique', body },
  }, cwd);
}

describe('advance() — phase_advance_blocked on unmet gate (pln#492 phase 2.b)', () => {
  let cwd: string;
  before(() => {
    cwd = makeWorkspace();
  });
  after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('critique → revision blocked when zero critique artifacts produced', () => {
    const loop = openIdeation(cwd);
    // Walk proposal → critique. Proposal has no advance_gate, so this is fine.
    advance({ id: loop.id, actor: 'agt_test' }, cwd);
    // Now at critique with iteration_count=0 and zero critique artifacts.
    // The default ideation gate requires ≥3 critique artifacts in current
    // phase → advance() should refuse + emit phase_advance_blocked.
    assert.throws(
      () => advance({ id: loop.id, actor: 'agt_test' }, cwd),
      /phase_advance_blocked on "critique"/,
    );
    const events = listLoopEvents(loop.id, cwd);
    const blocked = events.filter((e) => e.kind === 'phase_advance_blocked');
    assert.equal(blocked.length, 1, 'one phase_advance_blocked event recorded');
    if (blocked[0].kind === 'phase_advance_blocked') {
      assert.equal(blocked[0].phase, 'critique');
      assert.match(blocked[0].gate_reason, /count of type "critique" = 0 < n=3/);
    }
  });

  it('critique → revision allowed when ≥3 critique artifacts present', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique
    for (let i = 0; i < 3; i++) {
      addCritique(loop.id, loop.slots[0]!.slot_id, cwd, `critique content ${i}`);
    }
    const result = advance({ id: loop.id, actor: 'agt_test' }, cwd);
    assert.equal(result.loop.current_phase, 'revision');
    assert.equal(result.loop.iteration_count, 0);
  });

  it('force=true bypasses the gate', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique
    // No artifacts; force should let us through.
    const result = advance({ id: loop.id, actor: 'agt_test', force: true }, cwd);
    assert.equal(result.loop.current_phase, 'revision');
  });
});

describe('advance() — iteration cycle (pln#492 phase 2.b)', () => {
  let cwd: string;
  before(() => {
    cwd = makeWorkspace();
  });
  after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('end-of-cycle revision loops back to critique, iteration_count++', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique
    for (let i = 0; i < 3; i++) {
      addCritique(loop.id, loop.slots[0]!.slot_id, cwd, `critique content ${i}`);
    }
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision
    // From revision (end of cycle): iterate back to critique.
    const result = advance({ id: loop.id, actor: 'agt_test' }, cwd);
    assert.equal(result.loop.current_phase, 'critique');
    assert.equal(result.loop.iteration_count, 1);
  });

  it('artifacts produced after iterate carry the new iteration number', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd);
    for (let i = 0; i < 3; i++) {
      addCritique(loop.id, loop.slots[0]!.slot_id, cwd, `critique content ${i}`);
    }
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // iterate → critique, iteration=1
    addCritique(loop.id, loop.slots[0]!.slot_id, cwd, 'critique content');
    const events = listLoopEvents(loop.id, cwd);
    const lastArtifactEvent = [...events].reverse().find((e) => e.kind === 'artifact_added');
    assert.ok(lastArtifactEvent);
    // Read the actual artifact from the thread to check iteration.
    const updated = events; // we don't have getLoop imported; use thread query indirectly
    // Instead: assert the gate refuses advance until 3 critiques in this iteration
    // (the iteration-aware gate proves iteration tracking works).
    assert.throws(
      () => advance({ id: loop.id, actor: 'agt_test' }, cwd),
      /count of type "critique" = 1 < n=3/,
      'iteration-aware gate sees only the 1 critique in iteration=1, not the 3 from iteration=0',
    );
  });
});

describe('advance() — max_iterations event (pln#492 phase 2.b)', () => {
  let cwd: string;
  before(() => {
    cwd = makeWorkspace();
  });
  after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function fillCritique(loopId: string, slotId: string, cwd: string, n: number) {
    for (let i = 0; i < n; i++) {
      addCritique(loopId, slotId, cwd, `critique content ${i}`);
    }
  }

  it('emits max_iterations_reached then phase_advanced when cap hits', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique iter 0
    fillCritique(loop.id, loop.slots[0]!.slot_id, cwd, 3);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision iter 0
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // iterate → critique iter 1
    fillCritique(loop.id, loop.slots[0]!.slot_id, cwd, 3);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision iter 1
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // iterate → critique iter 2
    fillCritique(loop.id, loop.slots[0]!.slot_id, cwd, 3);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision iter 2
    // From revision iter 2 (end of cycle): iteration_count + 1 = 3 = max → exit_cycle via max_iterations.
    const result = advance({ id: loop.id, actor: 'agt_test' }, cwd);
    assert.equal(result.loop.current_phase, 'synthesis');
    assert.equal(result.loop.iteration_count, 3);

    const events = listLoopEvents(loop.id, cwd);
    const maxEvent = events.find((e) => e.kind === 'max_iterations_reached');
    assert.ok(maxEvent, 'max_iterations_reached event recorded');
    if (maxEvent && maxEvent.kind === 'max_iterations_reached') {
      assert.equal(maxEvent.phase, 'revision');
      assert.equal(maxEvent.iteration, 3);
      assert.equal(maxEvent.max_iterations, 3);
    }

    // Causal order: max_iterations_reached must come before the
    // phase_advanced event from this transition.
    const maxIdx = events.findIndex((e) => e.kind === 'max_iterations_reached');
    const lastAdvanceIdx = events.length -
      1 -
      [...events].reverse().findIndex((e) => e.kind === 'phase_advanced');
    assert.ok(maxIdx < lastAdvanceIdx, 'max_iterations_reached precedes the final phase_advanced');
  });
});

describe('advance() — exit_cycle via no_new_critique_artifacts (pln#492 phase 2.b)', () => {
  let cwd: string;
  before(() => {
    cwd = makeWorkspace();
  });
  after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('iteration with zero new critiques exits the cycle to synthesis', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique iter 0
    for (let i = 0; i < 3; i++) {
      addCritique(loop.id, loop.slots[0]!.slot_id, cwd, `critique content ${i}`);
    }
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision iter 0
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // iterate → critique iter 1
    // Iteration 1: produce 3 critiques (gate met) but they are required
    // to leave critique → advance to revision still works.
    for (let i = 0; i < 3; i++) {
      addCritique(loop.id, loop.slots[0]!.slot_id, cwd, `critique content ${i}`);
    }
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → revision iter 1
    // No NEW critiques in iteration 1's revision phase. The exit_when
    // 'no_new_critique_artifacts' check at end of cycle fires on
    // critique-typed artifacts — both iterations had them, so this exit
    // does NOT fire. The cycle iterates again instead.
    // To test the actual exit_when path we need an iteration with ZERO
    // critique artifacts. Hard to set up because the gate refuses to
    // leave critique without 3. Use force=true on the critique→revision
    // step of iteration 2 to bypass the gate so we can exercise exit_when.
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // iterate → critique iter 2
    // No critiques produced in iteration 2.
    // Absence cannot be observed while the critic turn is still live.
    turn({ id: loop.id, slot_id: loop.slots[0]!.slot_id, actor: 'agt_test' }, cwd);
    assert.throws(
      () => advance({ id: loop.id, actor: 'agt_test' }, cwd),
      /phase_advance_blocked/,
      'an assigned critic turn cannot manufacture saturation by silence',
    );
    // Completing the critic turn with no critique emits the engine-owned
    // critique_window_closed marker for this exact iteration.
    complete_turn({
      id: loop.id,
      slot_id: loop.slots[0]!.slot_id,
      actor: 'agt_c',
      caller_agent_id: 'agt_c',
      outcome: 'done',
    }, cwd);
    const result = advance({ id: loop.id, actor: 'agt_test' }, cwd);
    assert.equal(result.loop.current_phase, 'synthesis');
    assert.ok(result.loop.artifacts.some((artifact) =>
      artifact.type === 'critique_window_closed' && artifact.iteration === 2));
  });

  it('a failed critic turn cannot close the critique window or manufacture saturation', () => {
    const loop = openIdeation(cwd);
    advance({ id: loop.id, actor: 'agt_test' }, cwd); // → critique
    turn({ id: loop.id, slot_id: loop.slots[0]!.slot_id, actor: 'agt_test' }, cwd);
    const failed = complete_turn({
      id: loop.id,
      slot_id: loop.slots[0]!.slot_id,
      actor: 'agt_c',
      caller_agent_id: 'agt_c',
      outcome: 'failed',
    }, cwd);
    assert.equal(failed.slots[0]?.status, 'failed');
    assert.equal(failed.artifacts.some((artifact) => artifact.type === 'critique_window_closed'), false);
    assert.throws(
      () => advance({ id: loop.id, actor: 'agt_test' }, cwd),
      /phase_advance_blocked/,
    );
  });
});

describe('ideation sequential conversation across reusable slots', () => {
  let cwd: string;
  before(() => { cwd = makeWorkspace(); });
  after(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

  it('rotates A → B → C, exposes same-round critiques, then starts a new round after revision', () => {
    const loop = openLoop({
      kind: 'ideation',
      title: 'sequential multi-turn ideation',
      created_by: 'agt_champion',
      slots: [
        { role: 'champion', agent: 'codex', agent_id: 'agt_champion' },
        { role: 'critic', agent: 'codex', agent_id: 'agt_a', perspective: 'challenge assumptions' },
        { role: 'critic', agent: 'codex', agent_id: 'agt_b', perspective: 'challenge failure modes' },
        { role: 'critic', agent: 'codex', agent_id: 'agt_c', perspective: 'challenge alternatives' },
      ],
    }, cwd);
    advance({ id: loop.id, actor: 'agt_champion' }, cwd);
    const critics = loop.slots.filter((slot) => slot.role === 'critic');

    for (let index = 0; index < critics.length; index++) {
      const expected = computeNextExpected(getLoop(loop.id, cwd)!);
      assert.equal(expected?.slot_id, critics[index]!.slot_id, `turn ${index + 1} rotates to the next critic`);
      turn({ id: loop.id, slot_id: critics[index]!.slot_id, actor: 'agt_champion' }, cwd);
      complete_turn({
        id: loop.id,
        slot_id: critics[index]!.slot_id,
        actor: critics[index]!.agent_id!,
        caller_agent_id: critics[index]!.agent_id!,
        artifact: { phase: 'critique', type: 'critique', body: `critique ${index + 1}` },
      }, cwd);

      if (index === 0) {
        const current = getLoop(loop.id, cwd)!;
        const nextBrief = buildIdeationBrief({
          thread: current,
          slotRole: 'critic',
          slotPerspective: critics[1]!.perspective,
          memoryProvider: { fetch: () => [] },
        });
        assert.match(nextBrief.text, /critique_history \(conversation so far\)/);
        assert.match(nextBrief.text, /critique 1/);
        assert.match(nextBrief.text, /perspective: challenge failure modes/);
      }
    }

    advance({ id: loop.id, actor: 'agt_champion' }, cwd); // critique → revision
    let current = getLoop(loop.id, cwd)!;
    assert.equal(computeNextExpected(current)?.role, 'champion');
    const champion = current.slots.find((slot) => slot.role === 'champion')!;
    turn({ id: loop.id, slot_id: champion.slot_id, actor: 'agt_champion' }, cwd);
    complete_turn({
      id: loop.id,
      slot_id: champion.slot_id,
      actor: 'agt_champion',
      caller_agent_id: 'agt_champion',
      artifact: { phase: 'revision', type: 'revision', body: 'revision after the three challenges' },
    }, cwd);
    advance({ id: loop.id, actor: 'agt_champion' }, cwd); // revision → critique round 2
    current = getLoop(loop.id, cwd)!;
    assert.equal(current.iteration_count, 1);
    assert.equal(computeNextExpected(current)?.slot_id, critics[0]!.slot_id, 'round 2 restarts the ordered conversation at A');
  });
});
