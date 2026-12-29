import { z } from 'zod';

import { CapabilitySnapshotSchema, ExecutionContractRefSchema, RuntimeCapabilityObservationSchema } from './execution-contract.js';

// --- Helpers ---

/** Coerce legacy effort strings ("30min", "2h", "1d") to integer minutes for migration.
 *  Already-numeric values pass through unchanged. Unparseable strings → undefined. */
function coerceEffortToMinutes(val: unknown): unknown {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    let total = 0, matched = false;
    const d = s.match(/(\d+(?:\.\d+)?)\s*d/); if (d) { total += parseFloat(d[1]!) * 8 * 60; matched = true; }
    const h = s.match(/(\d+(?:\.\d+)?)\s*h/); if (h) { total += parseFloat(h[1]!) * 60; matched = true; }
    const m = s.match(/(\d+(?:\.\d+)?)\s*m(?:in)?/); if (m) { total += parseFloat(m[1]!); matched = true; }
    if (!matched) { const bare = parseFloat(s); if (!isNaN(bare) && bare > 0 && /^\d+(\.\d+)?$/.test(s)) return Math.round(bare); return undefined; }
    return total > 0 ? Math.round(total) : undefined;
  }
  return undefined;
}

/** Coerce tags from JSON string to array when MCP clients serialize arrays as strings.
 *  Accepts: string[] (passthrough), '["a","b"]' (JSON parse), 'a,b' (comma split). */
function coerceTags(val: unknown): unknown {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) return parsed; } catch { /* fall through */ }
    }
    if (trimmed.length > 0) return trimmed.split(',').map(t => t.trim()).filter(Boolean);
    return [];
  }
  return val;
}

/** Resilient tags schema that accepts string[] or JSON-serialized string. */
export const TagsSchema = z.preprocess(coerceTags, z.array(z.string()));
export const TagsWithDefaultSchema = z.preprocess(coerceTags, z.array(z.string()).default([]));

// --- Memory lifecycle (pln#544) ---

/**
 * One confirmation/infirmation event on a memory item (decision, constraint,
 * trap). The full history is stored on the item as a bounded list — the
 * `last_confirmed_at` / `last_infirmed_at` / `confirmation_count` /
 * `infirmation_count` denormalisations let read paths avoid scanning the log
 * for the common "is this still trustworthy" question.
 *
 *  - `confirm` / `infirm`: passive observation that the rule still holds /
 *    no longer holds.
 *  - `saved_me`: agent explicitly credits the item with avoiding a bug —
 *    reinforces ranking weight via reputation.ts.
 *  - `misled_me`: agent explicitly blames the item for a wrong move —
 *    sinks ranking weight, mirror of saved_me.
 */
export const MemoryConfirmationKindSchema = z.enum(['confirm', 'infirm', 'saved_me', 'misled_me']);
export type MemoryConfirmationKind = z.infer<typeof MemoryConfirmationKindSchema>;

export const MemoryConfirmationEventSchema = z.object({
  at: z.string(),
  by: z.string(),
  by_id: z.string().optional(),
  session_id: z.string().optional(),
  kind: MemoryConfirmationKindSchema,
  /** Pointer at the evidence — file:line, commit sha, message id, command output. */
  evidence: z.string().optional(),
  /** Free-form note (the one-line "why" the agent attests). */
  note: z.string().optional(),
});
export type MemoryConfirmationEvent = z.infer<typeof MemoryConfirmationEventSchema>;

// --- Entry schemas ---

export const ConstraintStatusSchema = z.enum(['active', 'resolved', 'expired']);
export type ConstraintStatus = z.infer<typeof ConstraintStatusSchema>;

export const ConstraintCategorySchema = z.enum(['architecture', 'performance', 'security', 'reliability', 'compatibility', 'process', 'other']);
export type ConstraintCategory = z.infer<typeof ConstraintCategorySchema>;

export const SeveritySchema = z.enum(['low', 'medium', 'high']);
export type Severity = z.infer<typeof SeveritySchema>;

export const TrapStatusSchema = z.enum(['active', 'resolved', 'expired']);
export type TrapStatus = z.infer<typeof TrapStatusSchema>;

export const PrioritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export type Priority = z.infer<typeof PrioritySchema>;

export const MemoryVisibilitySchema = z.enum(['shared', 'machine', 'private']);
export type MemoryVisibility = z.infer<typeof MemoryVisibilitySchema>;

export const HandoffStatusSchema = z.enum(['open', 'accepted', 'closed']);
export type HandoffStatus = z.infer<typeof HandoffStatusSchema>;

export const ReviewVerdictSchema = z.enum(['approve', 'request_changes']);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const DecisionOutcomeSchema = z.enum(['approved', 'rejected', 'deferred', 'pending']);
export type DecisionOutcome = z.infer<typeof DecisionOutcomeSchema>;

export const MemoryScopeSchema = z.enum(['project', 'machine', 'user']).default('project');
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

/**
 * Typed discriminated-union provenance (Phase 3 slice 3f, P6.3).
 * Tracks how a record entered the store — drives read filters
 * (default excludes `legacy` + low-confidence `auto_reflect`), audit
 * narratives, and federation-safe federation behaviour.
 */
export const ProvenanceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('agent'),
    agent_id: z.string().optional(),
    session_id: z.string().optional(),
  }),
  z.object({
    kind: z.literal('auto_reflect'),
    source_session: z.string().optional(),
    confidence: z.number().min(0).max(1).optional(),
  }),
  z.object({
    kind: z.literal('user'),
    author: z.string().optional(),
  }),
  z.object({
    kind: z.literal('loop_artifact'),
    loop_id: z.string(),
    slot: z.string().optional(),
    turn: z.number().optional(),
  }),
  z.object({
    kind: z.literal('federation'),
    source_project: z.string(),
    remote_id: z.string().optional(),
  }),
  z.object({
    kind: z.literal('correction'),
    supersedes: z.string(),
  }),
  z.object({
    kind: z.literal('legacy'),
  }),
]);
export type Provenance = z.infer<typeof ProvenanceSchema>;

/**
 * Legacy passthrough kept for backwards compatibility with records
 * that predate slice 3f. Entity shapes carry this (permissive) rather
 * than `ProvenanceSchema.optional()` so that existing files do not
 * fail to parse. New writes derive it from the writer's identity with
 * `writerProvenance()` in agent-registry.ts, which returns the typed shape.
 */
export const ProvenancePassthroughSchema = z.unknown().optional();

/** Replayable empirical assertion attached to a perishable memory claim. */
export const MemoryVerificationSchema = z.object({
  kind: z.enum(['command', 'query']),
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  expected: z.string().min(1),
  observed: z.string().optional(),
  verified_at: z.string().datetime(),
  outcome: z.enum(['pass', 'fail']),
  max_age_days: z.number().positive().optional(),
});

export const ConstraintSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  text: z.string(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  status: ConstraintStatusSchema,
  category: ConstraintCategorySchema.optional(),
  scope: MemoryScopeSchema.optional(),
  tags: TagsSchema,
  related_paths: z.array(z.string()).optional(),
  plan_id: z.string().optional(),
  expires_at: z.string().optional(),
  verified_at: z.string().optional(),
  verify_cmd: z.string().optional(),
  // pln#544 — memory-lifecycle (confirm/decay/reinforce). Symmetric across
  // constraint/decision/trap. `verified_at` (pln#530 perishable-fact
  // re-verification) is kept as a narrower legacy signal alongside.
  last_confirmed_at: z.string().optional(),
  last_infirmed_at: z.string().optional(),
  confirmation_count: z.number().int().nonnegative().optional(),
  infirmation_count: z.number().int().nonnegative().optional(),
  saved_me_count: z.number().int().nonnegative().optional(),
  misled_me_count: z.number().int().nonnegative().optional(),
  /** Bounded event log (most recent N) — older events are dropped, the
   *  counts remain accurate. Empty / absent means "never confirmed". */
  confirmations: z.array(MemoryConfirmationEventSchema).optional(),
  verification: MemoryVerificationSchema.optional(),
  provenance: ProvenancePassthroughSchema,
});
export type Constraint = z.infer<typeof ConstraintSchema>;

export const DecisionSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  text: z.string(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  outcome: DecisionOutcomeSchema.optional(),
  scope: MemoryScopeSchema.optional(),
  related_paths: z.array(z.string()).optional(),
  plan_id: z.string().optional(),
  tags: TagsSchema,
  // pln#530 — anti-staleness: ISO timestamp this fact was last empirically
  // verified, and an optional command to re-confirm it. For fast-perishable
  // facts (tool behaviour, config values), probe before trusting the memory.
  verified_at: z.string().optional(),
  verify_cmd: z.string().optional(),
  // pln#544 — memory-lifecycle (see ConstraintSchema).
  last_confirmed_at: z.string().optional(),
  last_infirmed_at: z.string().optional(),
  confirmation_count: z.number().int().nonnegative().optional(),
  infirmation_count: z.number().int().nonnegative().optional(),
  saved_me_count: z.number().int().nonnegative().optional(),
  misled_me_count: z.number().int().nonnegative().optional(),
  confirmations: z.array(MemoryConfirmationEventSchema).optional(),
  verification: MemoryVerificationSchema.optional(),
  provenance: ProvenancePassthroughSchema,
});
export type Decision = z.infer<typeof DecisionSchema>;

export const TrapSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  text: z.string(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  session_id: z.string().optional(),
  status: TrapStatusSchema.default('active'),
  severity: SeveritySchema,
  scope: MemoryScopeSchema.optional(),
  tags: TagsSchema,
  related_paths: z.array(z.string()).optional(),
  plan_id: z.string().optional(),
  visibility: MemoryVisibilitySchema.default('shared'),
  host_id: z.string().optional(),
  expires_at: z.string().optional(),
  platform_scope: z.string().optional(),
  // pln#530 — anti-staleness (see DecisionSchema): when did we last verify this
  // is still true, and how to re-confirm it. Critical for environment/tool-fix
  // traps that go stale (e.g. a service_tier value that the API later rejects).
  verified_at: z.string().optional(),
  verify_cmd: z.string().optional(),
  // pln#544 — memory-lifecycle (see ConstraintSchema).
  last_confirmed_at: z.string().optional(),
  last_infirmed_at: z.string().optional(),
  confirmation_count: z.number().int().nonnegative().optional(),
  infirmation_count: z.number().int().nonnegative().optional(),
  saved_me_count: z.number().int().nonnegative().optional(),
  misled_me_count: z.number().int().nonnegative().optional(),
  confirmations: z.array(MemoryConfirmationEventSchema).optional(),
  verification: MemoryVerificationSchema.optional(),
  provenance: ProvenancePassthroughSchema,
});
export type Trap = z.infer<typeof TrapSchema>;

export const HandoffContractSchema = z.object({
  files_touched: z.array(z.string()).optional(),
  pre_conditions: z.array(z.string()).optional(),
  post_conditions: z.array(z.string()).optional(),
  tests_to_verify: z.array(z.string()).optional(),
  linked_plans: z.array(z.string()).optional(),
});
export type HandoffContract = z.infer<typeof HandoffContractSchema>;

export const HandoffReviewSchema = z.object({
  requester: z.string().optional(),
  reviewer: z.string().optional(),
  requested_at: z.string().optional(),
  thread_id: z.string().optional(),
  message_id: z.string().optional(),
  verdict: ReviewVerdictSchema.optional(),
  reviewed_at: z.string().optional(),
  reviewed_by: z.string().optional(),
  summary: z.string().optional(),
  blocking_issues: z.array(z.string()).optional(),
  suggestions: z.array(z.string()).optional(),
});
export type HandoffReview = z.infer<typeof HandoffReviewSchema>;

export const HandoffSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  from: z.string(),
  to: z.string(),
  text: z.string(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  status: HandoffStatusSchema,
  project: z.string().optional(),
  plan_id: z.string().optional(),
  narrative: z.string().optional(),
  tags: TagsSchema,
  related_paths: z.array(z.string()).optional(),
  contract: HandoffContractSchema.optional(),
  review: HandoffReviewSchema.optional(),
  snapshot: z.object({
    diff: z.string().optional(),
    /**
     * pln#569 — digest of the FULL uncommitted diff when `diff` holds only a
     * capped preview (auto-handoffs). Lets a reader know the inline diff is a
     * prefix (and verify a re-fetched full diff) without storing the whole
     * ~450 KB on the handoff. Absent ⇒ `diff` is complete.
     */
    diff_digest: z.object({
      full_bytes: z.number().int().nonnegative(),
      sha256: z.string(),
      truncated: z.boolean(),
    }).optional(),
  }).optional(),
  provenance: ProvenancePassthroughSchema,
  /**
   * Tombstone pointer (P6.1). Present on correction handoffs that
   * supersede an earlier, incorrect handoff. The original is left
   * immutable; federation and history still carry both.
   */
  superseded_by: z.string().optional(),
  supersedes: z.string().optional(),
  /**
   * pln#365 finalization: opt-in cloud federation. Optional (no default) so
   * existing on-disk handoffs without the field continue to parse, AND so
   * an unset value means "stay local" rather than "implicitly shared". To
   * opt a handoff into cloud push, set `visibility: 'shared'` explicitly
   * when building it. Session-end push uses literal `visibility === 'shared'`
   * (cf. session-end.ts:isExplicitlyShared). Risk it mitigates: a session
   * handoff with `snapshot.diff` carrying secrets would otherwise leak the
   * moment cloud_sync flips on, by virtue of being created at all.
   */
  visibility: MemoryVisibilitySchema.optional(),
});
export type Handoff = z.infer<typeof HandoffSchema>;

export const PlanStatusSchema = z.enum(['todo', 'in_progress', 'blocked', 'done', 'dropped']);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const PlanStepStatusSchema = z.enum(['todo', 'in_progress', 'testing', 'done', 'blocked']);
export type PlanStepStatus = z.infer<typeof PlanStepStatusSchema>;

export const PlanStepSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: PlanStepStatusSchema.default('todo'),
  assignee: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  // Step-level effort (pln#495). estimated_effort accepts legacy duration
  // strings ("2h", "30m") via the same preprocess as plan-level; actual_effort
  // stays a free string parsed by parseEffortMinutes when reported. started_at /
  // completed_at are set on the todo→in_progress→done transitions so the
  // estimation report can sum per-step durations and exclude inter-step idle.
  estimated_effort: z.preprocess(coerceEffortToMinutes, z.number().int().positive().optional()),
  actual_effort: z.string().optional(),
  started_at: z.string().optional(),
  completed_at: z.string().optional(),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const PlanTypeEnumSchema = z.enum(['feat', 'fix', 'chore', 'spike', 'doc']);
export const PlanTypeSchema = PlanTypeEnumSchema.default('feat');
export type PlanType = z.infer<typeof PlanTypeSchema>;

export const PlanItemSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  text: z.string(),
  type: PlanTypeSchema.optional(),
  created_at: z.string(),
  updated_at: z.string(),
  author: z.string(),
  model: z.string().optional(),
  status: PlanStatusSchema,
  priority: PrioritySchema,
  assignee: z.string().optional(),
  project: z.string().optional(),
  tags: TagsSchema,
  related_paths: z.array(z.string()).optional(),
  depends_on: z.array(z.string()).default([]),
  steps: z.array(PlanStepSchema).optional(),
  estimated_effort: z.preprocess(coerceEffortToMinutes, z.number().int().positive().optional()),
  actual_effort: z.string().optional(),
  started_at: z.string().optional(),
  completed_at: z.string().optional(),
});
export type PlanItem = z.infer<typeof PlanItemSchema>;

export const SequenceStatusSchema = z.enum(['draft', 'active', 'archived']);
export type SequenceStatus = z.infer<typeof SequenceStatusSchema>;

export const SequenceItemSchema = z.object({
  planId: z.string(),
  stepId: z.string().optional(), // Reference a specific step within the plan
  rank: z.number().int().positive(),
  hard_after: z.array(z.string()).default([]),
  soft_after: z.array(z.string()).default([]),
  lane: z.string().optional(),
  scope_hint: z.string().optional(),
  rationale: z.string().optional(),
});
export type SequenceItemInput = z.input<typeof SequenceItemSchema>;
export type SequenceItem = z.infer<typeof SequenceItemSchema>;

export const SequenceSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  status: SequenceStatusSchema.default('draft'),
  items: z.array(SequenceItemSchema).default([]),
  owner: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  tags: TagsSchema,
});
export type Sequence = z.infer<typeof SequenceSchema>;

export const InstructionLayerSchema = z.enum(['global', 'project', 'agent']);
export type InstructionLayer = z.infer<typeof InstructionLayerSchema>;

export const InstructionEntrySchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  layer: InstructionLayerSchema,
  scope: z.string().optional(),
  text: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  author: z.string(),
  model: z.string().optional(),
  tags: TagsWithDefaultSchema,
  active: z.boolean().default(true),
  supersedes: z.string().optional(),
});
export type InstructionEntry = z.infer<typeof InstructionEntrySchema>;

export const CapabilityStatusSchema = z.enum(['stable', 'experimental', 'deprecated']);
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export const ProjectCapabilitySchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  name: z.string(),
  description: z.string(),
  category: z.string(), // e.g. "auth", "api", "storage", "testing"
  provided_by: z.string().optional(), // path to implementation
  requires: z.array(z.string()).optional(), // capability IDs this depends on
  tags: TagsSchema,
  example_usage: z.string().optional(),
  status: CapabilityStatusSchema.default('stable'),
  related_paths: z.array(z.string()).optional(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
});
export type ProjectCapability = z.infer<typeof ProjectCapabilitySchema>;

export const ToolTypeSchema = z.enum(['workflow', 'validator', 'generator', 'utility', 'explorer']);
export type ToolType = z.infer<typeof ToolTypeSchema>;

export const ProjectToolSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  name: z.string(),
  description: z.string(),
  type: ToolTypeSchema,
  implementation: z.string(), // path or command
  mcp_name: z.string().optional(), // if exposed as MCP tool
  cli_command: z.string().optional(), // if exposed as CLI command
  requires: z.array(z.string()).optional(), // tool IDs this depends on
  suggests_for: z.array(z.string()).optional(), // agent types or domains
  invocation_example: z.string().optional(),
  tags: TagsSchema,
  status: CapabilityStatusSchema.default('stable'),
  related_paths: z.array(z.string()).optional(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
});
export type ProjectTool = z.infer<typeof ProjectToolSchema>;

// --- Message schema (inter-agent inbox) ---

export const MessageTypeSchema = z.enum(['assign', 'review', 'rfc', 'info', 'reply']);
export type MessageType = z.infer<typeof MessageTypeSchema>;

export const MessageStatusSchema = z.enum(['pending', 'read', 'acknowledged', 'archived']);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const InboxMessageSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  /** Sender agent name */
  from: z.string(),
  /** Target agent name */
  to: z.string(),
  /** Message type: assign (work), review (feedback request), rfc (ideation), info (notification), reply (response in thread) */
  type: MessageTypeSchema,
  /** Human-readable message body */
  text: z.string(),
  /** Reference to a plan, sequence, handoff, or RFC thread */
  ref: z.string().optional(),
  /** Structured payload — brief, context, criteria, or any structured data */
  payload: z.record(z.string(), z.unknown()).optional(),
  /** File scope relevant to this message */
  scope: z.string().optional(),
  /** Whether the recipient must acknowledge */
  requires_ack: z.boolean().default(false),
  /** Thread ID for multi-turn conversations (RFC ideation, review rounds) */
  thread_id: z.string().optional(),
  /** Status tracking */
  status: MessageStatusSchema.default('pending'),
  /** When the message was read */
  read_at: z.string().optional(),
  /** When the message was acknowledged */
  ack_at: z.string().optional(),
  /** True when the body was truncated at WRITE time because it exceeded the
   *  inline size cap (pln#627 Phase B). Unlike read-time previews, the omitted
   *  tail is NOT stored inline — the full artifact belongs in a dedicated store
   *  (e.g. ideation responses), with the message carrying only a pointer. */
  truncated_at_write: z.boolean().optional(),
  /** Original body length in characters before write-time truncation. */
  original_text_length: z.number().int().nonnegative().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  /** Top-level claim_id for dispatch routing. Instances filter their inbox by this field.
   *  Also present in payload.claim_id for backward compat — this top-level field is authoritative. */
  claim_id: z.string().optional(),
  /** Top-level assignment_id for Agent SDK protocol. Enables filtering/display without parsing payload. */
  assignment_id: z.string().optional(),
  tags: TagsWithDefaultSchema,
});
export type InboxMessage = z.infer<typeof InboxMessageSchema>;

// --- State schema ---

export const StateSchema = z.object({
  version: z.literal(1),
  write_version: z.number().default(1),
  active_constraints: z.array(ConstraintSchema),
  recent_decisions: z.array(DecisionSchema),
  known_traps: z.array(TrapSchema),
  open_handoffs: z.array(HandoffSchema),
  plan_items: z.array(PlanItemSchema).default([]),
});
export type State = z.infer<typeof StateSchema>;

// --- Config schema ---

export const RedactionConfigSchema = z.object({
  enabled: z.boolean(),
  patterns: z.array(z.string()),
});

export const PreinstallThresholdsSchema = z.object({
  composite_pass: z.number().min(0).max(100).default(70),
  composite_warn: z.number().min(0).max(100).default(50),
  supply_chain_block: z.number().min(0).max(100).default(30),
  vulnerability_block: z.number().min(0).max(100).default(20),
});
export type PreinstallThresholds = z.infer<typeof PreinstallThresholdsSchema>;

export const PreinstallWeightsSchema = z.object({
  supply_chain: z.number().min(0).max(1).default(0.35),
  vulnerability: z.number().min(0).max(1).default(0.30),
  quality: z.number().min(0).max(1).default(0.15),
  maintenance: z.number().min(0).max(1).default(0.15),
  license: z.number().min(0).max(1).default(0.05),
});
export type PreinstallWeights = z.infer<typeof PreinstallWeightsSchema>;

export const PreinstallConfigSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(['advisory', 'enforced']).default('advisory'),
  thresholds: PreinstallThresholdsSchema.prefault({}),
  weights: PreinstallWeightsSchema.prefault({}),
  cache_ttl_hours: z.number().positive().default(24),
  fallback_on_error: z.enum(['warn', 'pass', 'block']).default('warn'),
  allowlist: z.array(z.string()).default([]),
  denylist: z.array(z.string()).default([]),
  socket_endpoint: z.string().default('https://mcp.socket.dev/'),
});
export type PreinstallConfig = z.infer<typeof PreinstallConfigSchema>;

export const TokenDetectionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Entropy-based detection for high-randomness strings (typically API keys / tokens). */
  entropy: z.object({
    enabled: z.boolean().default(true),
    /** Minimum string length to consider as a potential secret. */
    min_length: z.number().int().min(8).max(1024).default(32),
    /** Minimum Shannon entropy (bits per char) to flag the string. ~4.0 is a reasonable line. */
    min_entropy: z.number().min(0).max(8).default(4.0),
  }).prefault({}),
  /** Per-detector overrides: { aws_access_key: false } disables that detector. */
  detectors: z.record(z.string(), z.boolean()).default({}),
});
export type TokenDetectionConfig = z.infer<typeof TokenDetectionConfigSchema>;

export const SecurityConfigSchema = z.object({
  mode: z.enum(['warn', 'strict']).default('warn'),
  strict_redaction: z.boolean().default(false),
  block_sensitive_paths: z.boolean().default(true),
  preinstall: PreinstallConfigSchema.optional(),
  token_detection: TokenDetectionConfigSchema.prefault({}),
});

export const MarkdownConfigSchema = z.object({
  max_items_per_section: z.number().default(20),
  compact_mode: z.boolean().default(false),
});

// --- Reflective memory schemas ---

export const CandidateTypeSchema = z.enum([
  'constraint', 'decision', 'trap', 'handoff',
]);
export type CandidateType = z.infer<typeof CandidateTypeSchema>;

/** Who originated this candidate. 'auto' = session-end auto-reflect; 'agent' = intentional agent action; 'human' = human-created or unknown legacy item. */
export const CandidateSourceSchema = z.enum(['auto', 'agent', 'human']);
export type CandidateSource = z.infer<typeof CandidateSourceSchema>;

export const CandidateStatusSchema = z.enum(['pending', 'accepted', 'rejected']);
export type CandidateStatus = z.infer<typeof CandidateStatusSchema>;

export const CandidateUseSchema = z.object({
  by: z.string(),
  context: z.string(),
  created_at: z.string(),
});
export type CandidateUse = z.infer<typeof CandidateUseSchema>;

export const ContradictionSeveritySchema = z.enum(['low', 'medium', 'high']);
export type ContradictionSeverity = z.infer<typeof ContradictionSeveritySchema>;

export const CandidateContradictionSchema = z.object({
  item_id: z.string(),
  conflicts_with: z.string(),
  reason: z.string(),
  section: z.string(),
  severity: ContradictionSeveritySchema,
  score: z.number(),
  kind: z.string(),
});
export type CandidateContradiction = z.infer<typeof CandidateContradictionSchema>;

/** Legacy candidates stored `source` as free-text (e.g. 'session-end:git-diff:sess_xxx',
 *  'runtime-note:agent:id'). Worker 2 narrowed `source` to an enum. To preserve
 *  provenance without rewriting files, we migrate free-text values to `origin`
 *  on read via this preprocess. Files are NOT rewritten — preprocess only
 *  affects parsed in-memory values. */
const CANDIDATE_SOURCE_ENUM = new Set(['auto', 'agent', 'human']);
const candidatePreprocess = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  const src = obj.source;
  if (typeof src === 'string' && !CANDIDATE_SOURCE_ENUM.has(src)) {
    // Free-text source → preserve into origin (if not already set), drop from source.
    const clone: Record<string, unknown> = { ...obj };
    if (clone.origin === undefined) clone.origin = src;
    clone.source = undefined;
    return clone;
  }
  return raw;
};

export const CandidateSchema = z.preprocess(candidatePreprocess, z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  type: CandidateTypeSchema,
  text: z.string(),
  created_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  model: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  /** Normalized category of the originator. Missing field / unknown legacy value
   *  falls back to `origin`-based inference, then to 'human'. */
  source: CandidateSourceSchema.optional().catch(undefined),
  /** Free-text provenance string preserved for reputation/audit. Examples:
   *  'session-end:git-diff:sess_xxx', 'runtime-note:<agent>:<note_id>',
   *  'mcp:quick-capture', 'cross-project:<project>'. Used alongside `source`
   *  (which is the enum); not narrowed by Zod. */
  origin: z.string().optional(),
  tags: TagsSchema,
  status: CandidateStatusSchema,
  // type-specific optional fields
  severity: SeveritySchema.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  related_paths: z.array(z.string()).optional(),
  star_count: z.number().default(0),
  starred_by: z.array(z.string()).default([]),
  last_starred_at: z.string().optional(),
  usage_count: z.number().default(0),
  usage_events: z.array(CandidateUseSchema).default([]),
  last_used_at: z.string().optional(),
  plan_id: z.string().optional(),
  narrative: z.string().optional(),
  contradictions_detected: z.array(CandidateContradictionSchema).optional(),
  contradiction_summary: z.string().optional(),
  promotion_blocked_reason: z.string().optional(),
  resolved_at: z.string().optional(),
  resolved_by: z.string().optional(),
  resolution_reason: z.string().optional(),
  provenance: ProvenancePassthroughSchema,
  /**
   * pln#365 finalization: opt-in cloud federation. Mirrors HandoffSchema —
   * optional (no default) so unset means "stay local" and an agent must
   * explicitly set `visibility: 'shared'` to opt a candidate into cloud
   * push. Conservative because candidate.text can carry secrets.
   */
  visibility: MemoryVisibilitySchema.optional(),
}));
export type Candidate = z.infer<typeof CandidateSchema>;

export const ReflectiveMemoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  auto_accept: z.boolean().default(false),
  max_pending: z.number().default(50),
  promotion_stars_threshold: z.number().default(3),
  promotion_uses_threshold: z.number().default(2),
  prune_rejected_after_days: z.number().default(30),
  auto_promote_trusted: z.boolean().default(false),
  auto_promote_score_threshold: z.number().default(5),
  circuit_breaker_threshold: z.number().int().positive().default(5),
  circuit_breaker_window_days: z.number().int().positive().default(7),
});

export const GovernanceConfigSchema = z.object({
  approval_policy: z.enum(['none', 'review', 'strict']).default('review'),
  curators: z.array(z.string()).default([]),
  review_sla_hours: z.number().default(24),
});

export const ReputationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  visibility: z.enum(['internal-only', 'summary', 'full']).default('internal-only'),
  decay_days: z.number().default(30),
  ranking_weight: z.number().default(0.15),
  resume_weight: z.number().default(0.35),
  mcp_exposure: z.boolean().default(false),
});
export type ReputationConfig = z.infer<typeof ReputationConfigSchema>;

// --- Work claims schemas ---

export const ClaimStatusSchema = z.enum(['active', 'released', 'stale']);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const ClaimHandoffModeSchema = z.enum(['self-commit', 'integrator']);
export type ClaimHandoffMode = z.infer<typeof ClaimHandoffModeSchema>;

export const ClaimSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  agent: z.string(),
  agent_id: z.string().optional(),
  /** OS user who created this claim. */
  user: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  scope: z.string(),
  description: z.string(),
  created_at: z.string(),
  project: z.string().optional(),
  plan_id: z.string().optional(),
  status: ClaimStatusSchema,
  released_at: z.string().optional(),
  expires_at: z.string().optional(),
  model: z.string().optional(),
  /** Absolute path to the git worktree associated with this claim, if one was created. */
  worktree_path: z.string().optional(),
  /** Handoff mode: "self-commit" = worker commits+merges, "integrator" = another agent reviews+merges. */
  handoff_mode: ClaimHandoffModeSchema.optional(),
  /** ISO timestamp when a spawned instance adopted this claim via session_start. */
  adopted_at: z.string().optional(),
  /** Message ID of the dispatch assignment that created this claim. For tracing claim→message→instance. */
  assignment_message_id: z.string().optional(),
  /** Assignment ID from the Agent SDK runtime protocol. Links claim to its Assignment lifecycle entity. */
  assignment_id: z.string().optional(),
  /**
   * pln#636 C0-b — commit the claim's work started FROM, recorded at creation.
   *
   * This is the immutable baseline any "what did this claim actually touch?"
   * comparison needs. The design review settled the question by rejecting both
   * options it offered: neither `git diff` against HEAD nor the worktree's dirty
   * set is authoritative, because a lane that commits mid-work moves the ground
   * under both. A fixed point recorded up front is the only honest basis.
   *
   * Optional and never backfilled: the 613 claims that predate this field simply
   * have no baseline, and a conformity check must treat that as `unverifiable`
   * rather than guessing one (see core/claim-scope.ts on the inverted default).
   */
  base_sha: z.string().optional(),
  /**
   * pln#636 C0-b — file footprint the claim DECLARES, when its creator knows it.
   *
   * Raises conformity coverage above what classifying a free-string `scope` can
   * reach (57.6% of the live corpus is path-resolvable). Purely additive: absent
   * means "fall back to classifying `scope`", never "no files allowed".
   */
  paths: z.array(z.string()).optional(),
});
export type Claim = z.infer<typeof ClaimSchema>;

// --- Assignment schemas (Agent SDK runtime protocol) ---

export const AssignmentStatusSchema = z.enum([
  'created',     // Record exists, not yet offered to agent
  'offered',     // Brief delivered to agent inbox
  'accepted',    // Worker acknowledged receipt
  'started',     // Worker reports active work begun
  'completed',   // Worker reports successful completion
  'cancelled',   // Supervisor/admin aborted the assignment explicitly
  'failed',      // Worker reports failure
  'blocked',     // Worker reports external blocker
  'timed_out',   // Sweeper detected no heartbeat within TTL
  'expired',     // Offered but never accepted within TTL
  'retrying',    // Failed/timed-out assignment being requeued
  'rerouted',    // Blocked assignment rerouted to different agent
]);
export type AssignmentStatus = z.infer<typeof AssignmentStatusSchema>;

export const AssignmentArtifactSchema = z.object({
  type: z.string(),
  ref: z.string(),
  description: z.string().optional(),
});
export type AssignmentArtifact = z.infer<typeof AssignmentArtifactSchema>;

export const AssignmentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),

  // Cross-references (links, not replacement)
  claim_id: z.string(),
  message_id: z.string().optional(),
  plan_id: z.string().optional(),
  sequence_id: z.string().optional(),
  /** For retry chains: original assignment_id. */
  correlation_id: z.string().optional(),

  // Actors
  agent: z.string(),
  agent_id: z.string().optional(),
  session_id: z.string().optional(),
  dispatcher_agent: z.string(),
  dispatcher_session_id: z.string().optional(),

  /**
   * OWNER project (pln#649 step 1, dec#153): the `project_id` of the store this
   * assignment was created in, captured once and never re-derived. Every
   * read/mutation of this assignment must reach THAT store — that is what makes
   * entity-authoritative routing possible instead of ambient resolution.
   * OPTIONAL by design: assignments written before this field existed must stay
   * loadable — a required field would make every pre-existing record fail
   * schema.parse and drop out of the loaded state. An absent owner means "legacy,
   * fall back to current behaviour", never "refuse".
   *
   * Always derived from the store being written to (createAssignment via
   * resolveOwnerProjectId(cwd)); there is deliberately NO caller override. An
   * override let a record be saved in store A while declaring owner B, which the
   * step-4 refusal would then read as a divergence and reject a correctly routed
   * mutation (review P1-1).
   */
  project_id: z.string().optional(),

  // Task metadata
  scope: z.string(),
  description: z.string(),
  lane: z.string().optional(),
  worktree_path: z.string().optional(),
  /** Immutable attempt contract identity; optional for legacy records. */
  execution_contract_ref: ExecutionContractRefSchema.optional(),
  capability_snapshot: CapabilitySnapshotSchema.optional(),
  // Status FSM
  status: AssignmentStatusSchema,
  status_reason: z.string().optional(),

  // Timestamps
  created_at: z.string(),
  updated_at: z.string().optional(),
  offered_at: z.string().optional(),
  accepted_at: z.string().optional(),
  started_at: z.string().optional(),
  completed_at: z.string().optional(),
  cancelled_at: z.string().optional(),
  failed_at: z.string().optional(),
  blocked_at: z.string().optional(),
  timed_out_at: z.string().optional(),
  expired_at: z.string().optional(),
  rerouted_at: z.string().optional(),
  last_heartbeat_at: z.string().optional(),

  // Result
  artifacts: z.array(AssignmentArtifactSchema).default([]),
  error_message: z.string().optional(),
  retry_count: z.number().int().default(0),
  max_retries: z.number().int().default(2),

  // Timeout config (ms)
  heartbeat_ttl_ms: z.number().int().default(30 * 60_000),   // 30 min
  acceptance_ttl_ms: z.number().int().default(15 * 60_000),  // 15 min

  tags: TagsWithDefaultSchema,
});
export type Assignment = z.infer<typeof AssignmentSchema>;

// --- AgentRun schemas (execution-layer runtime state) ---

export const AgentRunTransportSchema = z.enum([
  'cli_spawn',
  'manual_command',
  'inbox_only',
]);
export type AgentRunTransport = z.infer<typeof AgentRunTransportSchema>;

export const AgentRunStatusSchema = z.enum([
  'created',
  'launching',
  'waiting_input',
  'running',
  'blocked',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

export const AgentRunSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),

  assignment_id: z.string(),
  claim_id: z.string(),
  message_id: z.string().optional(),
  plan_id: z.string().optional(),
  sequence_id: z.string().optional(),
  retry_of_run_id: z.string().optional(),
  attempt_index: z.number().int().positive().default(1),

  agent: z.string(),
  agent_id: z.string().optional(),
  session_id: z.string().optional(),

  /**
   * OWNER project — same contract as Assignment.project_id (pln#649 step 1,
   * dec#153): the `project_id` of the store this run was created in, captured
   * once at creation, always derived from the write cwd and never overridable.
   * Optional so pre-existing records stay loadable.
   */
  project_id: z.string().optional(),

  transport: AgentRunTransportSchema,
  status: AgentRunStatusSchema,
  status_reason: z.string().optional(),

  scope: z.string(),
  description: z.string(),
  worktree_path: z.string().optional(),
  command: z.string().optional(),
  shell: z.string().optional(),
  pid: z.number().int().positive().optional(),
  provider_run_id: z.string().optional(),
  /** Immutable attempt contract identity; optional for legacy records. */
  execution_contract_ref: ExecutionContractRefSchema.optional(),
  capability_snapshot: CapabilitySnapshotSchema.optional(),
  /** Runtime observation is additive and never mutates the hashed capability snapshot. */
  runtime_capability_observation: RuntimeCapabilityObservationSchema.optional(),
  harness_exit_diagnostic: z.object({
    adapter_id: z.string().min(1),
    adapter_version: z.string().min(1),
    transport_status: z.enum(['completed', 'failed', 'timed_out', 'cancelled']),
    protocol_status: z.enum(['valid', 'invalid', 'partial', 'absent']),
    message: z.string().min(1).optional(),
  }).optional(),
  /** Monotone fence: once present, no reconciler may auto-converge or respawn this generation. */
  execution_contract_anomaly: z.object({
    detected_at: z.string().min(1),
    source: z.enum(['bootstrap_ack', 'completion_signal', 'lane_result', 'reconciler']),
    reason: z.string().min(1),
    accepted_contract_hash: z.string().optional(),
    accepted_capability_snapshot_hash: z.string().optional(),
  }).optional(),

  created_at: z.string(),
  updated_at: z.string().optional(),
  launched_at: z.string().optional(),
  started_at: z.string().optional(),
  blocked_at: z.string().optional(),
  completed_at: z.string().optional(),
  failed_at: z.string().optional(),
  cancelled_at: z.string().optional(),
  timed_out_at: z.string().optional(),
  interrupted_at: z.string().optional(),
  last_event_at: z.string().optional(),

  artifacts: z.array(AssignmentArtifactSchema).default([]),
  error_message: z.string().optional(),
  tags: TagsWithDefaultSchema,
});
export type AgentRun = z.infer<typeof AgentRunSchema>;

// --- ActionRequired schema (runtime pause/resume) ---

export const ActionRequiredKindSchema = z.enum(['approval', 'user_input', 'clarification', 'plan_approval']);
export type ActionRequiredKind = z.infer<typeof ActionRequiredKindSchema>;

export const ActionRequiredStatusSchema = z.enum(['pending', 'resolved', 'rejected', 'cancelled', 'expired']);
export type ActionRequiredStatus = z.infer<typeof ActionRequiredStatusSchema>;

export const ActionRequiredResponseSchema = z.object({
  outcome: z.enum(['resolved', 'rejected', 'cancelled']),
  text: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  responded_by: z.string(),
  responded_by_id: z.string().optional(),
  responded_at: z.string(),
});
export type ActionRequiredResponse = z.infer<typeof ActionRequiredResponseSchema>;

export const ActionRequiredTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assignment'), assignment_id: z.string() }),
  z.object({ kind: z.literal('continuation'), continuation_id: z.string().regex(/^ctn_[a-f0-9]{24}$/) }),
]);
export type ActionRequiredTarget = z.infer<typeof ActionRequiredTargetSchema>;

export const ActionRequiredSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  /** Legacy top-level assignment link; retained for v1 records. */
  assignment_id: z.string().optional(),
  /** Discriminated approval target. New records always persist this field. */
  target: ActionRequiredTargetSchema.optional(),
  run_id: z.string().optional(),
  claim_id: z.string().optional(),
  message_id: z.string().optional(),
  plan_id: z.string().optional(),
  sequence_id: z.string().optional(),
  agent: z.string(),
  agent_id: z.string().optional(),
  session_id: z.string().optional(),
  kind: ActionRequiredKindSchema,
  status: ActionRequiredStatusSchema.default('pending'),
  scope: z.string().optional(),
  title: z.string(),
  prompt: z.string(),
  options: z.array(z.string()).default([]),
  response_schema: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string().optional(),
  resolved_at: z.string().optional(),
  response: ActionRequiredResponseSchema.optional(),
  tags: TagsWithDefaultSchema,
}).superRefine((action, ctx) => {
  const target = action.target ?? (action.assignment_id ? { kind: 'assignment' as const, assignment_id: action.assignment_id } : undefined);
  if (!target) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'ActionRequired requires an assignment or continuation target' });
  }
  if (target?.kind === 'assignment' && action.assignment_id && target.assignment_id !== action.assignment_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'assignment target must match assignment_id' });
  }
});
export type ActionRequired = z.infer<typeof ActionRequiredSchema>;

// --- Runtime notes schemas ---

export const RuntimeNoteTypeSchema = z.enum(['observation', 'session_start', 'session_end']);

export const RuntimeNoteSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  agent: z.string(),
  agent_id: z.string().optional(),
  project_id: z.string().optional(),
  session_id: z.string().optional(),
  text: z.string(),
  created_at: z.string(),
  project: z.string().optional(),
  plan_id: z.string().optional(),
  tags: TagsSchema,
  visibility: MemoryVisibilitySchema.default('shared'),
  host_id: z.string().optional(),
  expires_at: z.string().optional(),
  note_type: RuntimeNoteTypeSchema.default('observation'),
  model: z.string().optional(),
  provenance: ProvenancePassthroughSchema,
});
export type RuntimeNote = z.infer<typeof RuntimeNoteSchema>;

// --- AI surface task request schemas ---

export const AiSurfaceTaskStatusSchema = z.enum(['queued', 'in_progress', 'completed', 'cancelled', 'failed']);
export type AiSurfaceTaskStatus = z.infer<typeof AiSurfaceTaskStatusSchema>;

export const AiSurfaceTaskKindSchema = z.enum(['visual_asset', 'draft', 'summary', 'analysis', 'research', 'custom']);
export type AiSurfaceTaskKind = z.infer<typeof AiSurfaceTaskKindSchema>;

export const AiSurfaceTaskRequestSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  short_label: z.string().optional(),
  title: z.string(),
  instructions: z.string(),
  target_surface: z.string(),
  kind: AiSurfaceTaskKindSchema.default('custom'),
  created_at: z.string(),
  updated_at: z.string(),
  author: z.string(),
  author_id: z.string().optional(),
  project_id: z.string().optional(),
  session_id: z.string().optional(),
  status: AiSurfaceTaskStatusSchema.default('queued'),
  requested_outputs: z.array(z.string()).default([]),
  related_paths: z.array(z.string()).optional(),
  tags: TagsWithDefaultSchema,
  claimed_at: z.string().optional(),
  completed_at: z.string().optional(),
  result_note: z.string().optional(),
  model: z.string().optional(),
});
export type AiSurfaceTaskRequest = z.infer<typeof AiSurfaceTaskRequestSchema>;

// --- Runtime event schemas ---

export const RuntimeEventTypeSchema = z.enum([
  'task_started',
  'observation',
  'risk_detected',
  'handoff_requested',
  'task_finished',
  'session_start',
  'session_end',
  'assignment_created',
  'assignment_offered',
  'assignment_accepted',
  'assignment_started',
  'assignment_progress',
  'assignment_completed',
  'assignment_cancelled',
  'assignment_failed',
  'assignment_blocked',
  'assignment_timed_out',
  'assignment_expired',
  'assignment_retrying',
  'assignment_rerouted',
  'run_created',
  'run_launching',
  'run_waiting_input',
  'run_running',
  'run_blocked',
  'run_completed',
  'run_failed',
  'run_cancelled',
  'run_timed_out',
  'run_interrupted',
  'plan_cascade_to_done',
  'candidate_harvested',
  'lane_result_harvested',
  'lane_integrated',
  // pln#521 P4 — a turn-owned loop artifact was harvested + integrated into the loop
  // by reconcileTurn (observability for the harvest path).
  'loop_artifact_harvested',
  // AttemptAuthority v2 — causal takeover telemetry. The immutable close cell
  // remains authoritative; this event is an operator-facing projection only.
  'attempt_takeover',
]);
export type RuntimeEventType = z.infer<typeof RuntimeEventTypeSchema>;

/**
 * pln#526 — LANE-RESULT convention. A dispatched worker writes a single
 * `LANE-RESULT.json` at its worktree root as its final step (a fallback that
 * works even when bclaw_assignment_update / MCP is unavailable in the worker's
 * environment, e.g. a genuinely MCP-less agent). The coordinator ingests it with
 * `brainclaw harvest <assignment_id>`.
 */
/**
 * Largest inline worker body accepted in a LANE-RESULT. This is deliberately
 * larger than a loop artifact body: harvest persists the original body in its
 * durable runtime event before a loop closer applies its smaller display cap.
 */
export const LANE_RESULT_BODY_MAX_BYTES = 64 * 1024;

export const LaneResultArtifactSchema = z.union([
  z.string().min(1),
  z.object({
    type: z.string().min(1),
    ref: z.string().min(1),
    description: z.string().optional(),
  }),
]);

export const LaneResultSchema = z.object({
  assignment_id: z.string(),
  /**
   * pln#630 PR2b-a (§13 R2/R3) — turn-attempt correlation keys. Optional for
   * backward compat (legacy lanes are assignment-keyed only); a loop-dispatched
   * lane echoes all three so the read-strict acceptance path can prove WHICH
   * attempt+generation produced this result. `nonce` == the consumed launch
   * token (the epoch-unique generation id), NOT a turn_id-bound value.
   */
  turn_id: z.string().optional(),
  run_id: z.string().optional(),
  nonce: z.string().optional(),
  /** AttemptAuthority v2 full-fence coordinates (required by v2 acceptance). */
  attempt_epoch: z.number().int().nonnegative().optional(),
  workspace_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** ExecutionContract v1 acceptance echoed by the worker/bootstrap. */
  execution_contract_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  capability_snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  status: z.enum(['completed', 'blocked', 'failed']),
  summary: z.string(),
  /** Paths or refs the worker produced (commits, files, docs). */
  artifacts: z.array(LaneResultArtifactSchema).optional(),
  /** Files the worker changed in the worktree. */
  files_changed: z.array(z.string()).optional(),
  /** Free-form notes (blockers, follow-ups). */
  notes: z.string().optional(),
  /**
   * Full worker reasoning or review content. Unlike `summary`, this is the
   * durable handoff payload and is copied into the coordinator-side harvest
   * event, so it survives worktree cleanup. Optional for legacy workers.
   */
  body: z.string().refine((body) => Buffer.byteLength(body, 'utf8') <= LANE_RESULT_BODY_MAX_BYTES, `LANE-RESULT.body must be ≤ ${LANE_RESULT_BODY_MAX_BYTES} bytes`).optional(),
  /**
   * Type the worker associated with `body`. Optional because legacy
   * `artifacts` remains a list of opaque labels/refs. A loop harvester may
   * reconcile this to its phase's required artifact type.
   */
  artifact_type: z.string().min(1).optional(),
  /** Synthesis-only executable acceptance policy for the downstream implementation loop. */
  implementation_verify: z.object({
    command: z.array(z.string().min(1)).min(1),
    timeout_ms: z.number().int().positive().max(15 * 60 * 1000).optional(),
  }).optional(),
  /**
   * pln#628 Focus 4B — review-loop verdict. A worker running a review-loop turn
   * sets this to signal whether the change is good to merge (`approve`) or needs
   * fixes (`request_changes`). The coordinator's harvest maps it onto a loop
   * `verdict` artifact so `reviewer_green` can fire and the loop auto-closes
   * without a human driving complete_turn/advance by hand. Absent on
   * non-review lanes — harvest simply skips the loop-close callback then.
   */
  review_verdict: z.enum(['approve', 'request_changes']).optional(),
  /** One-line rationale accompanying review_verdict (shown in the verdict artifact). */
  review_summary: z.string().optional(),
});
export type LaneResult = z.infer<typeof LaneResultSchema>;

export const RuntimeEventSchema = z.object({
  id: z.string(),
  agent: z.string(),
  agent_id: z.string().optional(),
  project_id: z.string().optional(),
  host_id: z.string().optional(),
  session_id: z.string().optional(),
  event_type: RuntimeEventTypeSchema,
  created_at: z.string(),
  text: z.string(),
  tags: TagsWithDefaultSchema,
  assignment_id: z.string().optional(),
  run_id: z.string().optional(),
  // pln#630 PR2b-a (§13 R2/R3) — turn-attempt correlation on runtime signals.
  // `run_id` already present above; `nonce` == launch-generation token.
  turn_id: z.string().optional(),
  nonce: z.string().optional(),
  attempt_epoch: z.number().int().nonnegative().optional(),
  workspace_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  claim_id: z.string().optional(),
  message_id: z.string().optional(),
  plan_id: z.string().optional(),
  sequence_id: z.string().optional(),
  correlation_id: z.string().optional(),
  scope: z.string().optional(),
  transport: z.enum(['cli_spawn', 'manual_command', 'inbox_only']).optional(),
  status: z.string().optional(),
  status_reason: z.string().optional(),
  // Optional routing and type hints for candidate generation
  candidate_type: CandidateTypeSchema.optional(),
  severity: SeveritySchema.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  related_paths: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  model: z.string().optional(),
});
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

// --- Profile schema ---

export const ProfileSchema = z.enum(['dev', 'openclaw', 'ops', 'research']);
export type Profile = z.infer<typeof ProfileSchema>;

export const ProjectModeSchema = z.enum(['single-project', 'multi-project', 'auto']);
export type ProjectMode = z.infer<typeof ProjectModeSchema>;

export const ProjectStrategySchema = z.enum(['manual', 'folder']);
export type ProjectStrategy = z.infer<typeof ProjectStrategySchema>;

export const TopologyModeSchema = z.enum(['embedded', 'sidecar', 'local-only']);
export type TopologyMode = z.infer<typeof TopologyModeSchema>;

export const IgnoreStrategySchema = z.enum(['project-gitignore', 'none']);
export type IgnoreStrategy = z.infer<typeof IgnoreStrategySchema>;

export const AgentKindSchema = z.enum(['agent', 'autonomous', 'human', 'unknown']);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const AgentTrustLevelSchema = z.enum(['observer', 'contributor', 'trusted', 'curator']);
export type AgentTrustLevel = z.infer<typeof AgentTrustLevelSchema>;

export const AgentIdentityKeySchema = z.object({
  algorithm: z.literal('ed25519'),
  public_key: z.string(),
  fingerprint: z.string(),
  created_at: z.string(),
});
export type AgentIdentityKey = z.infer<typeof AgentIdentityKeySchema>;

export const ProjectIdentityDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  version: z.literal(1),
  project_id: z.string(),
  project_name: z.string(),
  created_at: z.string(),
  storage_dir: z.string(),
  topology: TopologyModeSchema,
});
export type ProjectIdentityDocument = z.infer<typeof ProjectIdentityDocumentSchema>;

// --- Agent profile schemas ---

export const AgentProfileTriggerSchema = z.enum(['manual', 'schedule', 'memory_pressure']);
export type AgentProfileTrigger = z.infer<typeof AgentProfileTriggerSchema>;

export const AgentProfileSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  trust_level: AgentTrustLevelSchema.default('contributor'),
  trigger: AgentProfileTriggerSchema.default('manual'),
  scope: z.string().optional(),
  prompt: z.string().min(1),
  invoke: z.string().min(1),
  tags: TagsWithDefaultSchema,
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const AgentInvokeSchema = z.object({
  /** CLI command template with {prompt} and {cwd} placeholders */
  command: z.string(),
  /** Delivery channel: spawn (launch CLI process) or inbox (deposit message) */
  channel: z.enum(['spawn', 'inbox']).default('spawn'),
  /** Max execution time in seconds (default: 600 = 10min) */
  timeout: z.number().int().positive().default(600),
  /** Environment variables to set when spawning */
  env: z.record(z.string(), z.string()).optional(),
}).strict();
export type AgentInvoke = z.infer<typeof AgentInvokeSchema>;

export const AgentIdentityDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  version: z.literal(1),
  agent_id: z.string(),
  agent_name: z.string(),
  created_at: z.string(),
  kind: AgentKindSchema.default('unknown'),
  trust_level: AgentTrustLevelSchema.default('contributor'),
  capabilities: z.array(z.string()).default([]),
  identity_key: AgentIdentityKeySchema.optional(),
  model: z.string().optional(),
  context_profile: z.enum(['dev', 'dense', 'compact', 'copilot', 'quick', 'openclaw', 'ops', 'research']).optional(),
  /** CLI invoke template for autonomous spawning by coordinator agents */
  invoke: AgentInvokeSchema.optional(),
});
export type AgentIdentityDocument = z.infer<typeof AgentIdentityDocumentSchema>;

export const ProjectsConfigSchema = z.object({
  strategy: ProjectStrategySchema.default('manual'),
  known: z.array(z.string()).default([]),
});
export type ProjectsConfig = z.infer<typeof ProjectsConfigSchema>;

export const RemoteSyncSchema = z.object({
  url: z.string(),
  provider: z.enum(['github', 'gitlab', 'bitbucket', 'other']).optional(),
  ssh_key_path: z.string().optional(),
  sync_strategy: z.enum(['pull-only', 'push-pull', 'pr-based']).default('push-pull'),
});
export type RemoteSync = z.infer<typeof RemoteSyncSchema>;

export const SessionSnapshotSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  session_id: z.string(),
  agent: z.string(),
  agent_id: z.string().optional(),
  model: z.string().optional(),
  started_at: z.string(),
  context_target: z.string().optional(),
  initial_context_hash: z.string().optional(),
  git_sha: z.string().optional(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const SessionActiveProjectSchema = z.object({
  /** Absolute path to the project directory. */
  path: z.string(),
  /** Project name from config.yaml (when available). */
  name: z.string().optional(),
  /** ISO timestamp of the switch. */
  switched_at: z.string(),
}).strict();
export type SessionActiveProject = z.infer<typeof SessionActiveProjectSchema>;

export const IsolationModeSchema = z.enum(['shared-checkout', 'dedicated-worktree']);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const CurrentSessionStateSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  session_id: z.string(),
  started_at: z.string(),
  last_seen_at: z.string(),
  agent: z.string(),
  agent_id: z.string(),
  host_id: z.string(),
  /** OS user who started this session. */
  user: z.string().optional(),
  /** Process ID of the agent process (for liveness detection). */
  pid: z.number().int().positive().optional(),
  /** LLM model used in this session (e.g. "claude-opus-4-6", "gpt-4.1"). */
  model: z.string().optional(),
  /** Session-scoped active project (overrides global active-project.json). */
  active_project: SessionActiveProjectSchema.optional(),
  /** Git worktree path for this session (undefined = main worktree / shared checkout). */
  worktree_path: z.string().optional(),
  /** Git branch this session is working on. */
  branch: z.string().optional(),
  /** Isolation mode: shared-checkout (default) or dedicated-worktree. */
  isolation_mode: IsolationModeSchema.optional(),
  /**
   * True when the session was materialized by an auto-repair path (e.g. a
   * canonical write arriving without a prior session). Tag lets aggressive
   * harvesting distinguish worker-authored sessions from operator sessions
   * (pln#602 lesson on the pln#578 887-file blowup).
   */
  auto_created: z.boolean().optional(),
});
export type CurrentSessionState = z.infer<typeof CurrentSessionStateSchema>;

export const MemorySeedKindSchema = z.enum([
  'command',
  'convention',
  'entrypoint',
  'hotspot',
  'agent_rule',
  'warning',
  'environment',
  'tooling',
  'decision',
  'constraint',
  'trap',
]);
export type MemorySeedKind = z.infer<typeof MemorySeedKindSchema>;

export const MemorySeedSourceKindSchema = z.enum([
  'readme',
  'agents_md',
  'native_instruction',
  'manifest',
  'repo_analysis',
  'git',
  'inference',
  'machine',
  'skill',
  'mcp',
  'ci_config',
  'contributing',
  'changelog',
  'docker',
  'env_example',
  'adr',
]);
export type MemorySeedSourceKind = z.infer<typeof MemorySeedSourceKindSchema>;

export const MemorySeedConfidenceSchema = z.enum(['low', 'medium', 'high']);
export type MemorySeedConfidence = z.infer<typeof MemorySeedConfidenceSchema>;

export const MemorySeedDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  derived_at: z.string(),
  text: z.string(),
  seed_kind: MemorySeedKindSchema,
  source_kind: MemorySeedSourceKindSchema,
  source_ref: z.string(),
  confidence: MemorySeedConfidenceSchema,
  related_paths: z.array(z.string()).optional(),
  tags: TagsWithDefaultSchema,
  promotion_hint: z.enum(['constraint', 'decision', 'trap']).optional(),
});
export type MemorySeedDocument = z.infer<typeof MemorySeedDocumentSchema>;

export const BootstrapProfileDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  derived_at: z.string(),
  repo_fingerprint: z.string().optional(),
  source_fingerprint: z.string().optional(),
  summary: z.string(),
  sources_scanned: z.array(z.string()).default([]),
  git_available: z.boolean().default(false),
  agents_md_present: z.boolean().default(false),
  seed_count: z.number().int().nonnegative(),
  target: z.string().optional(),
  workspace_kind: z.enum(['empty', 'existing']).optional(),
  onboarding_mode: z.enum(['empty_workspace', 'existing_documented', 'existing_sparse']).optional(),
  confidence: MemorySeedConfidenceSchema.optional(),
  native_instruction_files: z.array(z.string()).default([]),
  gaps: z.array(z.string()).default([]),
});
export type BootstrapProfileDocument = z.infer<typeof BootstrapProfileDocumentSchema>;

export const BootstrapSuggestionTargetSchema = z.enum(['instruction', 'decision', 'constraint', 'trap']);
export type BootstrapSuggestionTarget = z.infer<typeof BootstrapSuggestionTargetSchema>;

export const BootstrapSuggestionDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  id: z.string(),
  target: BootstrapSuggestionTargetSchema,
  text: z.string(),
  rationale: z.string(),
  confidence: MemorySeedConfidenceSchema,
  source_seed_ids: z.array(z.string()).default([]),
  source_refs: z.array(z.string()).default([]),
  layer: z.enum(['global', 'project', 'agent']).optional(),
  scope: z.string().optional(),
  tags: TagsWithDefaultSchema,
  related_paths: z.array(z.string()).optional(),
  category: ConstraintCategorySchema.optional(),
  outcome: DecisionOutcomeSchema.optional(),
  severity: SeveritySchema.optional(),
  reversible: z.boolean().default(true),
});
export type BootstrapSuggestionDocument = z.infer<typeof BootstrapSuggestionDocumentSchema>;

export const BootstrapInterviewAudienceSchema = z.enum(['cli', 'ide_chat', 'any']);
export type BootstrapInterviewAudience = z.infer<typeof BootstrapInterviewAudienceSchema>;

export const BootstrapInterviewQuestionSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  rationale: z.string(),
  priority: z.enum(['high', 'medium', 'low']),
  audience: BootstrapInterviewAudienceSchema.default('any'),
  response_kind: z.enum(['short_text', 'long_text', 'boolean', 'list']).default('short_text'),
  gap_keys: z.array(z.string()).default([]),
  target_hints: z.array(BootstrapSuggestionTargetSchema).default([]),
});
export type BootstrapInterviewQuestion = z.infer<typeof BootstrapInterviewQuestionSchema>;

export const BootstrapInterviewPlanSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  derived_at: z.string(),
  workspace_kind: z.enum(['empty', 'existing']).optional(),
  audience: BootstrapInterviewAudienceSchema.default('any'),
  summary: z.string(),
  question_count: z.number().int().nonnegative(),
  questions: z.array(BootstrapInterviewQuestionSchema).default([]),
});
export type BootstrapInterviewPlan = z.infer<typeof BootstrapInterviewPlanSchema>;

export const BootstrapInterviewAnswerSuggestionSchema = z.object({
  target: BootstrapSuggestionTargetSchema,
  text: z.string(),
  rationale: z.string().optional(),
  confidence: MemorySeedConfidenceSchema.optional(),
  layer: z.enum(['global', 'project', 'agent']).optional(),
  scope: z.string().optional(),
  tags: TagsWithDefaultSchema,
  related_paths: z.array(z.string()).optional(),
  category: ConstraintCategorySchema.optional(),
  outcome: DecisionOutcomeSchema.optional(),
  severity: SeveritySchema.optional(),
});
export type BootstrapInterviewAnswerSuggestion = z.infer<typeof BootstrapInterviewAnswerSuggestionSchema>;

export const BootstrapInterviewAnswerSchema = z.object({
  question_id: z.string(),
  response_text: z.string().optional(),
  response_items: z.array(z.string()).default([]),
  response_boolean: z.boolean().optional(),
  suggestions: z.array(BootstrapInterviewAnswerSuggestionSchema).default([]),
});
export type BootstrapInterviewAnswer = z.infer<typeof BootstrapInterviewAnswerSchema>;

export const BootstrapImportPlanDocumentSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  derived_at: z.string(),
  target: z.string().optional(),
  workspace_kind: z.enum(['empty', 'existing']).optional(),
  onboarding_mode: z.enum(['empty_workspace', 'existing_documented', 'existing_sparse']).optional(),
  confidence: MemorySeedConfidenceSchema.optional(),
  summary: z.string(),
  requires_confirmation: z.boolean().default(true),
  gaps: z.array(z.string()).default([]),
  confirmed_suggestion_count: z.number().int().nonnegative().default(0),
  interview_answer_count: z.number().int().nonnegative().default(0),
  suggestion_count: z.number().int().nonnegative(),
  suggestions: z.array(BootstrapSuggestionDocumentSchema).default([]),
  interview: BootstrapInterviewPlanSchema.optional(),
});
export type BootstrapImportPlanDocument = z.infer<typeof BootstrapImportPlanDocumentSchema>;

export const BootstrapManagedArtifactSchema = z.object({
  kind: z.enum(['instruction', 'decision', 'constraint', 'trap']),
  id: z.string(),
  suggestion_id: z.string(),
  rollback_action: z.enum(['deactivate', 'delete']).default('delete'),
});
export type BootstrapManagedArtifact = z.infer<typeof BootstrapManagedArtifactSchema>;

export const BootstrapApplicationReceiptSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  applied_at: z.string(),
  proposal_derived_at: z.string(),
  target: z.string().optional(),
  workspace_kind: z.enum(['empty', 'existing']).optional(),
  managed_artifacts: z.array(BootstrapManagedArtifactSchema).default([]),
  suggestion_ids: z.array(z.string()).default([]),
  uninstalled_at: z.string().optional(),
});
export type BootstrapApplicationReceipt = z.infer<typeof BootstrapApplicationReceiptSchema>;

export const AgentIntegrationNameSchema = z.enum([
  'github-copilot',
  'claude-code',
  'cursor',
  'windsurf',
  'cline',
  'codex',
  'opencode',
  'antigravity',
  'continue',
  'roo',
  'kilocode',
  'mistral-vibe',
  'hermes',
  'openclaw',
  'nanoclaw',
  'nemoclaw',
  'picoclaw',
  'zeroclaw',
]);
export type AgentIntegrationName = z.infer<typeof AgentIntegrationNameSchema>;

export const AgentIntegrationSurfaceKindSchema = z.enum(['instructions', 'mcp', 'skill', 'rule', 'hook', 'permissions']);
export type AgentIntegrationSurfaceKind = z.infer<typeof AgentIntegrationSurfaceKindSchema>;

export const AgentIntegrationLocationSchema = z.enum(['workspace', 'machine']);
export type AgentIntegrationLocation = z.infer<typeof AgentIntegrationLocationSchema>;

export const AgentIntegrationDeclarationSourceSchema = z.enum(['manual', 'detected']);
export type AgentIntegrationDeclarationSource = z.infer<typeof AgentIntegrationDeclarationSourceSchema>;

export const AgentIntegrationSurfaceSchema = z.object({
  kind: AgentIntegrationSurfaceKindSchema,
  location: AgentIntegrationLocationSchema,
  path: z.string().optional(),
});
export type AgentIntegrationSurface = z.infer<typeof AgentIntegrationSurfaceSchema>;

export const AgentIntegrationLevelSchema = z.enum(['full', 'standard', 'limited', 'custom']);
export type AgentIntegrationLevel = z.infer<typeof AgentIntegrationLevelSchema>;

export const AgentIntegrationDeclarationSchema = z.object({
  agent_name: AgentIntegrationNameSchema,
  declaration_source: AgentIntegrationDeclarationSourceSchema.default('manual'),
  level: AgentIntegrationLevelSchema.optional(),
  surfaces: z.array(AgentIntegrationSurfaceSchema).default([]),
  notes: z.string().optional(),
});
export type AgentIntegrationDeclaration = z.infer<typeof AgentIntegrationDeclarationSchema>;

export const AgentIntegrationsConfigSchema = z.object({
  declarations: z.array(AgentIntegrationDeclarationSchema).default([]),
});
export type AgentIntegrationsConfig = z.infer<typeof AgentIntegrationsConfigSchema>;

export const CrossProjectLinkSchema = z.object({
  path: z.string(),
  name: z.string().optional(),
  role: z.enum(['subscriber', 'publisher']).default('subscriber'),
  channels: z.array(z.string()).optional(),
});
export type CrossProjectLink = z.infer<typeof CrossProjectLinkSchema>;

export const BrainclawUpdateSourceLocalPackSchema = z.object({
  type: z.literal('local-pack'),
  manifest_path: z.string(),
});
export type BrainclawUpdateSourceLocalPack = z.infer<typeof BrainclawUpdateSourceLocalPackSchema>;

export const BrainclawUpdateSourceNpmSchema = z.object({
  type: z.literal('npm'),
  package_name: z.string().default('brainclaw'),
  dist_tag: z.string().default('latest'),
});
export type BrainclawUpdateSourceNpm = z.infer<typeof BrainclawUpdateSourceNpmSchema>;

export const BrainclawUpdateSourceSchema = z.discriminatedUnion('type', [
  BrainclawUpdateSourceLocalPackSchema,
  BrainclawUpdateSourceNpmSchema,
]);
export type BrainclawUpdateSource = z.infer<typeof BrainclawUpdateSourceSchema>;

export const AgentReleaseNotesSchema = z.object({
  /** One-line summary an agent can surface directly to the operator. */
  summary: z.string().min(1),
  /** Concrete impact on agent workflows: new MCP tools, changed behaviour, removed commands. */
  agent_relevance: z.string().optional(),
  /** How risky is upgrading without reading the changelog first. */
  breaking_risk: z.enum(['none', 'low', 'medium', 'high']).default('none'),
  /** Audience tags ('all', 'multi-agent', 'large-teams'). Absent means 'all'. */
  recommended_for: z.array(z.string()).optional(),
  /** Short bullet points the agent can list (max ~5). */
  highlights: z.array(z.string()).optional(),
  /** What the agent should tell the operator, e.g. "Safe to auto-install" or "Needs review before upgrading". */
  action_recommendation: z.string().optional(),
});
export type AgentReleaseNotes = z.infer<typeof AgentReleaseNotesSchema>;

export const BrainclawLocalReleaseManifestSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  version: z.literal(1),
  channel: z.literal('local-pack').default('local-pack'),
  package_name: z.string().default('brainclaw'),
  latest_installable_version: z.string(),
  published_at: z.string().optional(),
  artifact_path: z.string().optional(),
  install_command: z.string().optional(),
  release_notes: z.string().optional(),
  agent_release_notes: AgentReleaseNotesSchema.optional(),
});
export type BrainclawLocalReleaseManifest = z.infer<typeof BrainclawLocalReleaseManifestSchema>;

/**
 * Coordination-hygiene overrides (pln#602). Declared here so ConfigSchema does
 * NOT strip the `hygiene` key at parse time — the earlier untyped read
 * (`loadConfig() as { hygiene? }`) was silently unreachable because zod strips
 * unknown keys by default (Codex review of PR #48, HIGH). Every field is an
 * optional override on DEFAULT_HYGIENE_POLICY; the numeric TTLs/budgets are
 * validated positive so a bad value fails loudly rather than disabling a sweep.
 * Unknown sub-keys still follow the store-wide strip convention (a typo is
 * ignored, consistent with reputation/governance/etc.) — the load path logs
 * them via loadHygienePolicy so the drop is not fully silent.
 */
export const HygieneConfigSchema = z.object({
  disabled: z.boolean().optional(),
  assignment_offered_ttl_ms: z.number().int().positive().optional(),
  assignment_accepted_ttl_ms: z.number().int().positive().optional(),
  assignment_started_ttl_ms: z.number().int().positive().optional(),
  handoff_closed_ttl_ms: z.number().int().positive().optional(),
  stale_warning_serve_k: z.number().int().positive().optional(),
  workflow_hint_serve_k: z.number().int().positive().optional(),
  read_path_sweep_budget: z.number().int().positive().optional(),
});
export type HygieneConfig = z.infer<typeof HygieneConfigSchema>;

export const ConfigSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  version: z.literal(1),
  project_name: z.string(),
  project_id: z.string().optional(),
  minimum_brainclaw_version: z.string().optional(),
  recommended_brainclaw_version: z.string().optional(),
  brainclaw_upgrade_message: z.string().optional(),
  brainclaw_upgrade_command: z.string().optional(),
  brainclaw_update_source: BrainclawUpdateSourceSchema.optional(),
  current_agent: z.string().optional(),
  current_agent_id: z.string().optional(),
  storage_dir: z.string().default('.brainclaw'),
  topology: TopologyModeSchema.default('embedded'),
  ignore_strategy: IgnoreStrategySchema.default('none'),
  project_mode: ProjectModeSchema.default('auto'),
  projects: ProjectsConfigSchema.default({ strategy: 'manual', known: [] }),
  profile: ProfileSchema.optional(),
  target_audience: z.enum(['human', 'agent']).optional().default('human'),
  openclaw_bridge: z.boolean().optional().default(false),
  remote_sync: RemoteSyncSchema.optional(),
  telemetry: z.literal(false),
  allow_network: z.literal(false),
  redaction: RedactionConfigSchema,
  sensitive_paths: z.array(z.string()),
  security: SecurityConfigSchema.optional(),
  markdown: MarkdownConfigSchema.optional(),
  reflective_memory: ReflectiveMemoryConfigSchema.optional(),
  governance: GovernanceConfigSchema.optional(),
  reputation: ReputationConfigSchema.optional(),
  hygiene: HygieneConfigSchema.optional(),
  agent_integrations: AgentIntegrationsConfigSchema.default({ declarations: [] }),
  cross_project_links: z.array(CrossProjectLinkSchema).optional().default([]),
  implicit_session_ttl: z.string().default('4h'),
  auto_reflect_notes: z.boolean().default(false),
  auto_refresh_live: z.boolean().default(true),
  claims: z.object({
    auto_release_after_hours: z.number().default(24),
  }).prefault({}),
  worktree: z.object({
    shared_paths: z.array(z.string()).default([]),
    exclude_shared: z.array(z.string()).default([]),
    /**
     * How a dispatched worktree gets its JS dependencies (`node_modules`).
     * trp_37b05a15 — the default `link` (out-of-root junction) is rejected by
     * `next dev` / Turbopack. Set `install` (real per-worktree install, native
     * package manager) or `copy` (recursive copy from the main tree) for a
     * Turbopack-compatible in-root `node_modules`; `none` provisions no deps.
     * Env `BRAINCLAW_WORKTREE_DEPS_MODE` overrides this; `BRAINCLAW_NO_LINK_DEPS=1`
     * still forces `none`.
     */
    deps_mode: z.enum(['link', 'install', 'copy', 'none']).optional(),
  }).optional(),
  // Event-log store (pln#543). Absent ⇒ off — fresh and existing stores keep
  // today's behavior; the journal only activates when explicitly set here (or
  // via the BRAINCLAW_JOURNAL_MODE env override). The cutover (step 5) flips
  // the default to dual/primary.
  store: z.object({
    journal: z.object({
      mode: z.enum(['off', 'dual', 'primary', 'registryPrimary']).optional(),
      fsync: z.enum(['mutation', 'never']).optional(),
      /**
       * Phase-3 per-capability sub-flags (pln#566). Each ships + soaks GREEN
       * independently before its capability is trusted; all default off so a
       * bare `mode: primary` changes nothing until a capability is enabled.
       */
      primary: z.object({
        checkpointRead: z.boolean().optional(),
        readReconcile: z.boolean().optional(),
        tombstoneDelete: z.boolean().optional(),
        perEntityPatch: z.boolean().optional(),
      }).optional(),
    }).optional(),
  }).optional(),
});
export type Config = z.infer<typeof ConfigSchema>;
