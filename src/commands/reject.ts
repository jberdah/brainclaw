import { memoryExists } from '../core/io.js';
import { mutate } from '../core/mutation-pipeline.js';
import { loadUndecidedCandidate, archiveCandidate, deleteArchivedCandidate, findPromotedItem } from '../core/candidates.js';
import { loadState } from '../core/state.js';
import { nowISO } from '../core/ids.js';
import { appendAuditEntry } from '../core/audit.js';
import { requireMinimumTrustLevel, requireRegisteredAgentIdentity } from '../core/agent-registry.js';

export interface RejectResult {
  candidate_id: string;
  actor: string;
}

export function runReject(id: string, reason?: string, by?: string, cwd?: string): void {
  try {
    rejectCandidate(id, reason, by, cwd);
    console.log(`✔ Candidate [${id}] rejected and archived.`);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`Error: ${msg}`);
    process.exit(1);
  }
}

export function rejectCandidate(id: string, reason?: string, by?: string, cwd?: string, byId?: string): RejectResult {
  if (!memoryExists(cwd)) {
    throw new Error('.brainclaw/ not found. Run `brainclaw init` first.');
  }

  const actorIdentity = requireRegisteredAgentIdentity({
    agentName: by,
    agentId: byId,
    cwd,
    allowCurrent: true,
    allowEnv: true,
  });
  requireMinimumTrustLevel(actorIdentity, 'trusted');
  const actor = actorIdentity.agent_name;

  return mutate({ cwd }, () => {
    const candidate = loadUndecidedCandidate(id, cwd);
    const promoted = findPromotedItem(candidate, loadState(cwd));
    if (promoted) {
      throw new Error(
        `Candidate '${id}' is already in memory as ${candidate.type} [${promoted.id}]: an accept was interrupted. `
        + `Run \`brainclaw accept ${id} --by <reviewer>\` to finish it.`,
      );
    }
    candidate.status = 'rejected';
    candidate.resolved_at = nowISO();
    candidate.resolved_by = actor;
    if (reason) {
      candidate.resolution_reason = reason;
    }

    archiveCandidate(candidate, 'rejected', cwd);
    // Exists only when the proposal had been archived as accepted without being promoted.
    deleteArchivedCandidate(candidate.id, 'accepted', cwd);
    appendAuditEntry({
      actor,
      actor_id: actorIdentity.agent_id,
      action: 'reject',
      item_id: candidate.id,
      item_type: candidate.type,
      reason,
    }, cwd);
    return { candidate_id: candidate.id, actor };
  });
}
