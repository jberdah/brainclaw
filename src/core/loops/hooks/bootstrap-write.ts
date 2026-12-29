import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { memoryDir, writeFileAtomic } from '../../io.js';
import { nowISO } from '../../ids.js';
import { ArtifactResolverError, resolveContainedWorkerPath } from '../artifact-resolver.js';
import {
  LoopArtifactSchema,
  RefBasedArtifactBodySchema,
  type LoopArtifact,
  type LoopThread,
  type RefBasedArtifactBody,
} from '../types.js';

/**
 * pln#512 step 1 — `writeProjectMdSafe` (close hook, IMPL only).
 *
 * Resolves the latest `project_md_final` artifact on a bootstrap loop and,
 * depending on whether PROJECT.md already exists at the workspace root,
 * either writes it atomically OR returns a `file_diff` artifact the caller
 * must hand back to the operator for explicit approval.
 *
 * Wiring into `closeLoop` + the `file_overwrite_approval` request_input flow
 * is pln#512 step 2 — this module only ships the function itself.
 */

export interface WriteProjectMdResult {
  needs_approval: boolean;
  target_path: string;
  /** When needs_approval=true: file_diff artifact the caller splices onto the loop. */
  diff_artifact?: LoopArtifact;
  /** When needs_approval=false: did we actually write the target file? */
  written?: boolean;
  reason: 'absent' | 'empty' | 'present_non_empty' | 'no_final_artifact';
}

/**
 * pln#512 step 2 — caller-side option toggle.
 *
 * `approved_artifact_id` means "the operator already said yes to the overwrite
 * via a resolved file_overwrite_approval question; skip the diff path and write
 * atomically". Used by the provideInput post-hook to finalize the file write
 * after the operator approves an existing PROJECT.md overwrite. It names the
 * artifact whose diff was approved: a worker can attach a newer one while the
 * loop is paused. When absent, the hook still returns a file_diff artifact when
 * target is present_non_empty.
 */
export interface WriteProjectMdOptions {
  approved_artifact_id?: string;
}

/**
 * Real directory where ref-based artifact payloads for a given loop live:
 *
 *   <memoryDir>/loops/threads/<loop_id>/artifacts/<ref>
 *
 * Brainclaw creates `threads/`; the worker creates everything below it, so the
 * directory is itself contained — a `<loop_id>` or `artifacts` link would
 * otherwise make an outside directory the "trusted" root of every ref.
 */
function loopArtifactsDir(loopId: string, cwd: string): string {
  return resolveContainedWorkerPath(
    path.join(memoryDir(cwd), 'loops', 'threads'),
    path.join(loopId, 'artifacts'),
  );
}

/**
 * Returns the most recently produced `project_md_final` artifact on the loop,
 * or `undefined` if none has been added yet. Artifacts on `loop.artifacts` are
 * appended in production order, so the last match is "latest".
 */
function findLatestFinal(loop: LoopThread): LoopArtifact | undefined {
  for (let i = loop.artifacts.length - 1; i >= 0; i--) {
    const a = loop.artifacts[i];
    if (a.type === 'project_md_final') return a;
  }
  return undefined;
}

/**
 * Parse the ref-based body off a known-typed loop artifact. The
 * LoopArtifactSchema validator already enforces the JSON shape, so any failure
 * here points at a corrupt thread file rather than schema drift.
 */
function parseRefBody(artifact: LoopArtifact): RefBasedArtifactBody {
  if (!artifact.body) {
    throw new Error(
      `writeProjectMdSafe: artifact ${artifact.artifact_id} (type=${artifact.type}) has no body — expected ref-based payload`,
    );
  }
  return RefBasedArtifactBodySchema.parse(JSON.parse(artifact.body));
}

/**
 * Read the payload behind a worker-supplied ref: contained in the loop's
 * artifacts directory, and byte-for-byte the content the artifact declared at
 * attach time. The content ends up in PROJECT.md, which every agent reads, so a
 * payload that changed since it was attached (or since the operator approved its
 * diff) must stop the write, not slip through. The digest covers the very bytes
 * returned, so swapping or linking the file after the path check gains nothing.
 */
function readRefPayload(artifactsDir: string, body: RefBasedArtifactBody): string {
  const sourcePath = resolveContainedWorkerPath(artifactsDir, body.ref);
  const payload = fs.readFileSync(sourcePath);
  if (payload.length !== body.byte_count) {
    throw new ArtifactResolverError(
      'byte_count_mismatch',
      `writeProjectMdSafe: "${body.ref}" is ${payload.length} bytes, artifact declares ${body.byte_count}; attach a new project_md_final describing the file on disk`,
    );
  }
  const sha256 = sha256Hex(payload);
  if (sha256 !== body.sha256) {
    throw new ArtifactResolverError(
      'sha256_mismatch',
      `writeProjectMdSafe: "${body.ref}" has sha256 ${sha256}, artifact declares ${body.sha256}; attach a new project_md_final describing the file on disk`,
    );
  }
  return payload.toString('utf8');
}

/**
 * Hand-rolled unified-diff renderer.
 *
 * Phase 0 spec §file_overwrite_approval explicitly accepts a coarse diff for
 * v1 — the operator reads it; nothing automated patches with it. So we render
 * every old line as `-` and every new line as `+` under a single `@@` hunk
 * header. Output is stable and deterministic.
 */
function generateUnifiedDiff(
  oldContent: string,
  newContent: string,
  oldLabel: string,
  newLabel: string,
): string {
  const oldLines = oldContent.length === 0 ? [] : oldContent.split(/\r?\n/);
  const newLines = newContent.length === 0 ? [] : newContent.split(/\r?\n/);
  const oldCount = oldLines.length;
  const newCount = newLines.length;
  const oldStart = oldCount === 0 ? 0 : 1;
  const newStart = newCount === 0 ? 0 : 1;

  const lines: string[] = [];
  lines.push(`--- ${oldLabel}`);
  lines.push(`+++ ${newLabel}`);
  lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
  for (const l of oldLines) lines.push(`-${l}`);
  for (const l of newLines) lines.push(`+${l}`);
  return lines.join('\n');
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * pln#512 step 1 — IMPL.
 *
 * @see WriteProjectMdResult
 * @see WriteProjectMdOptions
 */
export function writeProjectMdSafe(
  loop: LoopThread,
  cwd?: string,
  opts?: WriteProjectMdOptions,
): WriteProjectMdResult {
  const resolvedCwd = cwd ?? process.cwd();
  const target_path = path.join(resolvedCwd, 'PROJECT.md');

  const approvedId = opts?.approved_artifact_id;
  const finalArtifact = approvedId
    ? loop.artifacts.find((a) => a.artifact_id === approvedId)
    : findLatestFinal(loop);
  if (approvedId && !finalArtifact) {
    throw new Error(`writeProjectMdSafe: approved artifact ${approvedId} is not on loop ${loop.id}`);
  }
  if (!finalArtifact) {
    return {
      needs_approval: false,
      target_path,
      written: false,
      reason: 'no_final_artifact',
    };
  }

  const body = parseRefBody(finalArtifact);
  const artifactsDir = loopArtifactsDir(loop.id, resolvedCwd);
  const sourceContent = readRefPayload(artifactsDir, body);

  const exists = fs.existsSync(target_path);
  const isEmpty = exists && fs.statSync(target_path).size === 0;

  if (!exists || isEmpty) {
    writeFileAtomic(target_path, sourceContent);
    return {
      needs_approval: false,
      target_path,
      written: true,
      reason: exists ? 'empty' : 'absent',
    };
  }

  // pln#512 step 2 — approval short-circuit. When the operator has already
  // signed off on the overwrite (via a resolved file_overwrite_approval
  // question), the caller names the approved artifact and we write atomically
  // without re-generating a diff artifact. Mirrors the absent/empty branch
  // semantics so callers see a unified shape.
  if (approvedId) {
    writeFileAtomic(target_path, sourceContent);
    return {
      needs_approval: false,
      target_path,
      written: true,
      reason: 'present_non_empty',
    };
  }

  // Present + non-empty → build a file_diff artifact for operator approval.
  // We do NOT touch the loop thread or the target file; the caller (step 2)
  // splices the artifact onto the thread under request_input.
  const existingContent = fs.readFileSync(target_path, 'utf8');
  const diff = generateUnifiedDiff(existingContent, sourceContent, 'PROJECT.md', 'PROJECT.md (proposed)');

  const artifactId = `art_${crypto.randomBytes(6).toString('hex')}`;
  const patchRef = `${artifactId}.patch`;
  writeFileAtomic(path.join(artifactsDir, patchRef), diff);

  const refBody: RefBasedArtifactBody = {
    ref: patchRef,
    byte_count: Buffer.byteLength(diff, 'utf8'),
    sha256: sha256Hex(diff),
  };

  const diff_artifact = LoopArtifactSchema.parse({
    artifact_id: artifactId,
    phase: finalArtifact.phase,
    type: 'file_diff',
    body: JSON.stringify(refBody),
    produced_at: nowISO(),
  });

  return {
    needs_approval: true,
    target_path,
    diff_artifact,
    reason: 'present_non_empty',
  };
}
