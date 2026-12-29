import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CandidateSchema, ProvenanceSchema, type Candidate, type CandidateSource, type Provenance, type State } from './schema.js';
import { writerProvenance } from './agent-registry.js';
import { resolveEntityDir } from './io.js';
import { mutate } from './mutation-pipeline.js';
import { nowISO, getNextShortLabel } from './ids.js';
import { JsonStore } from './json-store.js';
import { refreshLiveCompanions } from '../commands/export.js';
import { emitRegistryPostImage, emitRegistryTombstone, registryFaultPoint } from './events/registry-post-image.js';

export interface ListCandidatesFilter {
  /** Filter by a specific source value. */
  source?: CandidateSource;
  /**
   * When false, exclude auto-generated candidates (source === 'auto').
   * When true, include only auto-generated candidates.
   * Omitting this field applies no filter on auto_generated status.
   */
  auto_generated?: boolean;
}

export interface CleanupStaleCandidatesOptions {
  maxAgeDays?: number;
  source?: CandidateSource;
  dryRun?: boolean;
  cwd?: string;
}

export interface CleanupStaleCandidatesResult {
  matched: number;
  deleted: number;
  candidates: Candidate[];
}

/**
 * Return the effective source for a candidate.
 *
 * Resolution order:
 *   1. Explicit `source` field if set to a valid enum value ('auto'|'agent'|'human').
 *   2. Inferred from `origin` free-text pattern (e.g. 'runtime-note:...' → 'agent',
 *      'session-end:...' → 'auto', 'mcp:...' / 'cross-project:...' → 'agent').
 *   3. Default 'human' for legacy items without any provenance.
 *
 * This default is only applied in memory — no files are rewritten.
 */
export function resolvedSource(candidate: Candidate): CandidateSource {
  if (candidate.source) return candidate.source;
  return inferSourceFromOrigin(candidate.origin);
}

/** Infer the enum `source` from a free-text `origin` pattern. */
export function inferSourceFromOrigin(origin?: string): CandidateSource {
  if (!origin) return 'human';
  if (origin.startsWith('session-end:')) return 'auto';
  if (origin.startsWith('runtime-note:')) return 'agent';
  if (origin.startsWith('mcp:')) return 'agent';
  if (origin.startsWith('cross-project:')) return 'agent';
  // Unknown origin pattern — treat as agent since something explicit was set,
  // but not matching an auto pattern. Human sources typically have no origin.
  return 'agent';
}

/**
 * Provenance of the item a candidate is promoted to: still the candidate's
 * writer, not the reviewer who accepted it. Two kinds of stored value are not
 * carried over and are derived from the author instead:
 *   - `legacy` / `auto_reflect` are hidden from default reads, and an item a
 *     reviewer just accepted must not disappear;
 *   - `user` was the default for every writer before the kind was derived, and
 *     it then repeated the author: only a `user` who is not the author is a
 *     human the writer's identity vouched for.
 */
export function promotedProvenance(candidate: Candidate, cwd?: string): Provenance {
  const stored = ProvenanceSchema.safeParse(candidate.provenance).data;
  const isDefault = stored?.kind === 'user' && (stored.author ?? candidate.author) === candidate.author;
  if (stored && !isDefault && stored.kind !== 'legacy' && stored.kind !== 'auto_reflect') return stored;
  return writerProvenance({ name: candidate.author, id: candidate.author_id, sessionId: candidate.session_id }, cwd);
}

/**
 * The item already in memory for this candidate: an accept that failed between
 * promoting and archiving leaves both. Promotion copies these fields unchanged.
 */
export function findPromotedItem(candidate: Candidate, state: State): { id: string } | undefined {
  const items: Array<{ id: string; text: string; created_at: string; author: string }> = {
    constraint: state.active_constraints,
    decision: state.recent_decisions,
    trap: state.known_traps,
    handoff: state.open_handoffs,
  }[candidate.type];
  return items.find((item) =>
    item.text === candidate.text && item.created_at === candidate.created_at && item.author === candidate.author);
}

function inboxDir(cwd?: string, mode: 'read' | 'write' = 'read'): string {
  return resolveEntityDir('inbox', cwd ?? process.cwd(), mode);
}

function acceptedDir(cwd?: string, mode: 'read' | 'write' = 'read'): string {
  return resolveEntityDir('inbox/accepted', cwd ?? process.cwd(), mode);
}

function rejectedDir(cwd?: string, mode: 'read' | 'write' = 'read'): string {
  return resolveEntityDir('inbox/rejected', cwd ?? process.cwd(), mode);
}

export function ensureInboxDirs(cwd?: string): void {
  for (const dir of [inboxDir(cwd, 'write'), acceptedDir(cwd, 'write'), rejectedDir(cwd, 'write')]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

function candidateStore(dest: 'pending' | 'accepted' | 'rejected' = 'pending', cwd?: string): JsonStore<Candidate> {
  const dir = dest === 'accepted'
    ? acceptedDir(cwd)
    : dest === 'rejected'
      ? rejectedDir(cwd)
      : inboxDir(cwd);
  return new JsonStore<Candidate>({
    dirPath: dir,
    documentType: 'candidate',
    getId: (candidate) => candidate.id,
    sort: (a, b) => a.created_at.localeCompare(b.created_at),
  });
}

export function saveCandidate(candidate: Candidate, cwd?: string): void {
  mutate({ cwd }, () => {
    ensureInboxDirs(cwd);
    const store = candidateStore('pending', cwd);
    const parsed = CandidateSchema.parse(candidate);
    // pln#568 (I2): journal the pending post-image BEFORE the projection write.
    const created = !store.exists(parsed.id);
    emitRegistryPostImage('candidate', parsed, { created, agent: parsed.author, agent_id: parsed.author_id, session_id: parsed.session_id, cwd });
    registryFaultPoint('after_registry_journal');
    store.save(parsed);
    // Auto-refresh live companions after candidate changes (non-fatal)
    try { refreshLiveCompanions(cwd); } catch { /* best-effort */ }
  });
}

export function loadCandidate(id: string, cwd?: string): Candidate {
  return candidateStore('pending', cwd).load(id);
}

/**
 * Load a proposal nobody has decided on yet, by id or short label: pending in
 * the inbox, or left `pending` in inbox/accepted by the versions whose
 * bclaw_transition archived an accepted proposal without promoting it.
 */
export function loadUndecidedCandidate(input: string, cwd?: string): Candidate {
  const matches = (candidate: Candidate): boolean => candidate.id === input || candidate.short_label === input;
  if (!listCandidates(undefined, cwd).some(matches)) {
    const accepted = listArchivedCandidates('accepted', cwd).find(matches);
    if (accepted?.status === 'pending') return accepted;
    if (accepted || listArchivedCandidates('rejected', cwd).some(matches)) {
      throw new Error(`Candidate '${input}' is already ${accepted ? 'accepted' : 'rejected'}.`);
    }
  }
  const candidate = loadCandidate(resolveIdOrAlias(input, cwd), cwd);
  if (candidate.status !== 'pending') {
    throw new Error(`Candidate '${input}' is already ${candidate.status}.`);
  }
  return candidate;
}

export function updateCandidate(candidate: Candidate, cwd?: string): void {
  saveCandidate(candidate, cwd);
}

export function listCandidates(status?: 'pending' | 'accepted' | 'rejected', cwd?: string, filter?: ListCandidatesFilter): Candidate[] {
  const candidates = candidateStore('pending', cwd).list();
  const byStatus = status ? candidates.filter((candidate) => candidate.status === status) : candidates;
  return applySourceFilter(byStatus, filter);
}

function applySourceFilter(candidates: Candidate[], filter?: ListCandidatesFilter): Candidate[] {
  if (!filter) return candidates;
  let result = candidates;
  if (filter.source !== undefined) {
    result = result.filter((c) => resolvedSource(c) === filter.source);
  }
  if (filter.auto_generated === false) {
    result = result.filter((c) => resolvedSource(c) !== 'auto');
  } else if (filter.auto_generated === true) {
    result = result.filter((c) => resolvedSource(c) === 'auto');
  }
  return result;
}

export function archiveCandidate(candidate: Candidate, dest: 'accepted' | 'rejected', cwd?: string): void {
  mutate({ cwd }, () => {
    ensureInboxDirs(cwd);
    // pln#568 (I2): the candidate leaves the pending inbox — tombstone it in the
    // journal BEFORE the projection delete, so the journal-materialized live set
    // (and the observer's pending view) drops it. The accepted/rejected archive
    // dirs are not journaled (the observer only tracks pending candidates).
    emitRegistryTombstone('candidate', candidate.id, { agent: candidate.author, agent_id: candidate.author_id, session_id: candidate.session_id, cwd });
    registryFaultPoint('after_registry_journal');
    candidateStore(dest, cwd).save(CandidateSchema.parse(candidate));
    candidateStore('pending', cwd).delete(candidate.id);
    // Auto-refresh live companions after candidate archive (non-fatal)
    try { refreshLiveCompanions(cwd); } catch { /* best-effort */ }
  });
}

export function listArchivedCandidates(dest: 'accepted' | 'rejected', cwd?: string): Candidate[] {
  return candidateStore(dest, cwd).list();
}

export function deleteArchivedCandidate(id: string, dest: 'accepted' | 'rejected', cwd?: string): boolean {
  const dir = dest === 'accepted' ? acceptedDir(cwd) : rejectedDir(cwd);
  const filepath = path.join(dir, `${id}.json`);
  if (fs.existsSync(filepath)) {
    fs.unlinkSync(filepath);
    return true;
  }
  return false;
}

export function cleanupStaleCandidates(options: CleanupStaleCandidatesOptions = {}): CleanupStaleCandidatesResult {
  const maxAgeDays = options.maxAgeDays ?? 30;
  const source = options.source ?? 'auto';
  const cutoffMs = Date.now() - maxAgeDays * 86_400_000;
  const candidates = listCandidates('pending', options.cwd).filter((candidate) => {
    if (resolvedSource(candidate) !== source) return false;
    return Date.parse(candidate.created_at) <= cutoffMs;
  });

  if (options.dryRun || candidates.length === 0) {
    return {
      matched: candidates.length,
      deleted: 0,
      candidates,
    };
  }

  mutate({ cwd: options.cwd }, () => {
    const store = candidateStore('pending', options.cwd);
    for (const candidate of candidates) {
      emitRegistryTombstone('candidate', candidate.id, {
        agent: candidate.author,
        agent_id: candidate.author_id,
        session_id: candidate.session_id,
        cwd: options.cwd,
      });
      registryFaultPoint('after_registry_journal');
      store.delete(candidate.id);
    }
    try { refreshLiveCompanions(options.cwd); } catch { /* best-effort */ }
  });

  return {
    matched: candidates.length,
    deleted: candidates.length,
    candidates,
  };
}

export function addCandidateStar(id: string, by: string, cwd?: string): { candidate: Candidate; added: boolean } {
  const candidate = loadCandidate(id, cwd);
  if (candidate.status !== 'pending') {
    throw new Error(`Candidate '${id}' is already ${candidate.status}.`);
  }

  const actor = by.trim();
  if (!actor) {
    throw new Error('Star actor must not be empty.');
  }

  if (candidate.starred_by.includes(actor)) {
    return { candidate, added: false };
  }

  candidate.starred_by = [...candidate.starred_by, actor].sort((a, b) => a.localeCompare(b));
  candidate.star_count = candidate.starred_by.length;
  candidate.last_starred_at = nowISO();
  updateCandidate(candidate, cwd);
  return { candidate, added: true };
}

export function addCandidateUse(id: string, by: string, context: string, cwd?: string): { candidate: Candidate; added: boolean } {
  const candidate = loadCandidate(id, cwd);
  if (candidate.status !== 'pending') {
    throw new Error(`Candidate '${id}' is already ${candidate.status}.`);
  }

  const actor = by.trim();
  const usageContext = context.trim();
  if (!actor) {
    throw new Error('Usage actor must not be empty.');
  }
  if (!usageContext) {
    throw new Error('Usage context must not be empty.');
  }

  const exists = candidate.usage_events.some((event) => event.by === actor && event.context === usageContext);
  if (exists) {
    return { candidate, added: false };
  }

  candidate.usage_events = [
    ...candidate.usage_events,
    { by: actor, context: usageContext, created_at: nowISO() },
  ].sort((a, b) => a.created_at.localeCompare(b.created_at));
  candidate.usage_count = candidate.usage_events.length;
  candidate.last_used_at = nowISO();
  updateCandidate(candidate, cwd);
  return { candidate, added: true };
}

export function generateCandidateId(): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return `cnd_${rand}`;
}

/** Generate both a hash candidate ID and a short label (e.g. `cnd#47`). */
export function generateCandidateIdWithLabel(cwd?: string): { id: string; short_label: string } {
  const rand = crypto.randomBytes(4).toString('hex');
  const id = `cnd_${rand}`;
  const short_label = getNextShortLabel('cnd', cwd);
  return { id, short_label };
}

/**
 * Resolve a candidate alias (`cnd#47`) or hash ID to the canonical hash ID.
 * Searches the pending inbox only.
 */
export function resolveIdOrAlias(input: string, cwd?: string): string {
  if (!/^[a-z]+#\d+$/.test(input)) return input;
  const candidates = listCandidates(undefined, cwd);
  const found = candidates.find(c => c.short_label === input);
  if (!found) {
    throw new Error(`No pending candidate found with alias '${input}'.`);
  }
  return found.id;
}
