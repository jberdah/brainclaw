import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { memoryDir } from '../io.js';

/**
 * Safe canonical artifact resolver (pln#630 §7).
 *
 * `resolveContainedWorkerPath` is the gate every reader of a WORKER-CONTROLLED
 * name must go through (used by hooks/bootstrap-write.ts and
 * hooks/survey-source-reader.ts): joining a `ref` straight onto a store dir is a
 * path-traversal hole (`ref: "../../../etc/passwd"`). The canonical-store
 * copy/read functions below have no production caller yet.
 *
 * The safety protocol, mandatory before any state mutation (§7):
 *   1. Brainclaw-generated target basenames — `<artifact_id>.<ext>`, never a
 *      worker-supplied name.
 *   2. Worker source paths validated by `realpath` CONTAINMENT (reject `../`
 *      escapes and symlink-out) before any read.
 *   3. Atomic temp-copy + fsync + rename into the canonical store.
 *   4. size + sha256 validation against the attempt's expected_artifacts.
 *   5. Deterministic (artifact_id-keyed) target + hash check = per-turn
 *      idempotency: a crash between copy and the artifact/event write retries
 *      without duplicating (re-copy of an identical payload is a no-op).
 *
 * Canonical home (unifies the two conflicting doc paths §7):
 *   .brainclaw/loops/artifacts/<lop_id>/<artifact_id>.<ext>
 * Migration is new-then-legacy on READ, reject-on-hash-mismatch; writes go to the
 * new path only.
 */

export class ArtifactResolverError extends Error {
  constructor(
    public readonly code:
      | 'containment_violation'
      | 'source_missing'
      | 'sha256_mismatch'
      | 'byte_count_mismatch'
      | 'canonical_hash_conflict'
      | 'artifact_missing',
    message: string,
  ) {
    super(message);
    this.name = 'ArtifactResolverError';
  }
}

/** Legacy on-disk home for ref-based payloads (pre-§7). Read fallback only. */
function legacyArtifactsDir(loopId: string, cwd?: string): string {
  return path.join(memoryDir(cwd ?? process.cwd()), 'loops', 'threads', loopId, 'artifacts');
}

/** Canonical home for a loop's artifact payloads (§7). */
export function canonicalArtifactsDir(loopId: string, cwd?: string): string {
  return path.join(memoryDir(cwd ?? process.cwd()), 'loops', 'artifacts', loopId);
}

/**
 * The canonical absolute path for a brainclaw-owned artifact payload. The
 * basename is derived ENTIRELY from brainclaw-generated ids (never a worker
 * string), so it cannot traverse. `ext` is sanitized to a bare alnum extension.
 */
export function canonicalArtifactPath(loopId: string, artifactId: string, ext: string, cwd?: string): string {
  const safeExt = ext.replace(/^\.+/, '').replace(/[^A-Za-z0-9]/g, '') || 'txt';
  return path.join(canonicalArtifactsDir(loopId, cwd), `${artifactId}.${safeExt}`);
}

/**
 * Lexical half of the containment check. Both separators and both absolute-path
 * dialects are judged on EVERY platform: a ref written by a Windows worker can be
 * read by a POSIX coordinator and vice versa, and the verdict must not depend on
 * which one happens to read it.
 */
function escapesLexically(relPath: string): boolean {
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  return normalized === '..'
    || normalized.startsWith('../')
    || normalized.startsWith('/') // POSIX absolute, `\foo`, UNC and `\\?\` device paths
    || /^[A-Za-z]:/.test(normalized); // `C:\foo` and drive-relative `C:foo`
}

/**
 * Validate that a worker-relative path resolves to something CONTAINED within
 * `workerRoot`: no `../` escape, no absolute / drive-letter / UNC path, no
 * symlink or junction pointing outside. Returns the validated real path; throws
 * `containment_violation` / `source_missing` otherwise. This is the mandatory
 * gate before ANY read of a worker-produced artifact (§7 / invariant #7).
 *
 * `workerRoot` itself is trusted. When the worker could also have created the
 * root directory (and thus made it a link), resolve the root through this
 * function too, from the closest ancestor the worker does not own.
 */
export function resolveContainedWorkerPath(workerRoot: string, workerRelPath: string): string {
  // realpath the containment ROOT first (it must exist and be a directory).
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(workerRoot);
  } catch {
    throw new ArtifactResolverError('source_missing', `resolveContainedWorkerPath: worker root ${workerRoot} does not resolve`);
  }
  // Lexical check BEFORE touching the FS: an escape is refused without revealing
  // whether its target exists.
  if (escapesLexically(workerRelPath)) {
    throw new ArtifactResolverError('containment_violation', `resolveContainedWorkerPath: "${workerRelPath}" is not a path relative to and inside the worker root`);
  }
  // realpath the target and check containment again — defeats a link inside the
  // root that points outside it (the lexical check alone would pass).
  let targetReal: string;
  try {
    targetReal = fs.realpathSync(path.resolve(rootReal, workerRelPath));
  } catch {
    throw new ArtifactResolverError('source_missing', `resolveContainedWorkerPath: "${workerRelPath}" does not resolve to a file under the worker root`);
  }
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  if (targetReal !== rootReal && !targetReal.startsWith(rootWithSep)) {
    throw new ArtifactResolverError('containment_violation', `resolveContainedWorkerPath: "${workerRelPath}" resolves (via a link) outside the worker root`);
  }
  return targetReal;
}

function sha256OfFile(absPath: string): { sha256: string; byte_count: number } {
  const buf = fs.readFileSync(absPath);
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), byte_count: buf.length };
}

export interface CopyArtifactInput {
  loopId: string;
  artifactId: string;
  ext: string;
  /** Absolute, already containment-validated source path (from resolveContainedWorkerPath). */
  sourceAbsPath: string;
  /** Expected hash from the attempt's expected_artifacts — validated before commit. */
  expectedSha256?: string;
  /** Expected byte count — validated before commit. */
  expectedByteCount?: number;
  cwd?: string;
}

export interface CopyArtifactResult {
  canonicalPath: string;
  sha256: string;
  byte_count: number;
  /** True when the canonical target already existed with a matching hash (no-op re-copy). */
  idempotent: boolean;
}

/**
 * Copy a containment-validated worker source into the canonical store — atomically
 * (temp + fsync + rename), with size/sha256 validation and per-turn idempotency
 * (§7). Idempotent: if the deterministic target already holds the same bytes, this
 * is a no-op; if it holds DIFFERENT bytes, that is a hard `canonical_hash_conflict`
 * (a deterministic-id collision or corruption — never silently overwrite).
 */
export function copyArtifactToCanonicalStore(input: CopyArtifactInput): CopyArtifactResult {
  const { loopId, artifactId, ext, sourceAbsPath, expectedSha256, expectedByteCount, cwd } = input;
  if (!fs.existsSync(sourceAbsPath)) {
    throw new ArtifactResolverError('source_missing', `copyArtifactToCanonicalStore: source ${sourceAbsPath} missing`);
  }
  // Read the source EXACTLY ONCE (review Finding 4): hash + validate + write the
  // SAME buffer, so a source mutation between a validate-read and a copy-read can
  // never let bytes whose hash differs from the reported/validated sha256 become
  // canonical state.
  const buf = fs.readFileSync(sourceAbsPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const byte_count = buf.length;
  // Validate against the attempt's declared expectations BEFORE any write.
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    throw new ArtifactResolverError('sha256_mismatch', `copyArtifactToCanonicalStore: sha256 ${sha256} != expected ${expectedSha256}`);
  }
  if (expectedByteCount !== undefined && expectedByteCount !== byte_count) {
    throw new ArtifactResolverError('byte_count_mismatch', `copyArtifactToCanonicalStore: byte_count ${byte_count} != expected ${expectedByteCount}`);
  }

  const canonicalPath = canonicalArtifactPath(loopId, artifactId, ext, cwd);
  // Idempotency: a matching target is a no-op; a mismatching target is a conflict.
  if (fs.existsSync(canonicalPath)) {
    const existing = sha256OfFile(canonicalPath);
    if (existing.sha256 === sha256) {
      return { canonicalPath, sha256, byte_count, idempotent: true };
    }
    throw new ArtifactResolverError(
      'canonical_hash_conflict',
      `copyArtifactToCanonicalStore: ${canonicalPath} already exists with a DIFFERENT hash (${existing.sha256} vs ${sha256}) — refusing to overwrite`,
    );
  }

  const dir = path.dirname(canonicalPath);
  fs.mkdirSync(dir, { recursive: true });
  // Atomic temp-copy + fsync + rename of the ALREADY-HASHED buffer. The temp name
  // is process/id-scoped so concurrent copies of distinct artifacts never collide.
  const tmpPath = path.join(dir, `.${artifactId}.${process.pid}.tmp`);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, canonicalPath);
  } catch (err) {
    // A racing writer may have created the target between our existence check and
    // the rename. Re-check idempotency rather than clobbering.
    fs.rmSync(tmpPath, { force: true });
    if (fs.existsSync(canonicalPath) && sha256OfFile(canonicalPath).sha256 === sha256) {
      return { canonicalPath, sha256, byte_count, idempotent: true };
    }
    throw err;
  }
  return { canonicalPath, sha256, byte_count, idempotent: false };
}

/** The legacy payload behind a worker-supplied ref, or undefined when there is none. */
function resolveLegacyRef(loopId: string, legacyRef: string, cwd?: string): string | undefined {
  try {
    return resolveContainedWorkerPath(legacyArtifactsDir(loopId, cwd), legacyRef);
  } catch (err) {
    if (err instanceof ArtifactResolverError && err.code === 'source_missing') return undefined;
    throw err;
  }
}

/**
 * Read an artifact payload from the canonical store, falling back to the legacy
 * `loops/threads/<loop_id>/artifacts/<ref>` path for pre-§7 artifacts. When BOTH
 * exist, their hashes MUST match (reject-on-mismatch migration safety §7). An
 * `expectedSha256` is validated against whichever copy is returned.
 */
export function readCanonicalArtifact(
  loopId: string,
  artifactId: string,
  ext: string,
  opts: { legacyRef?: string; expectedSha256?: string; cwd?: string } = {},
): Buffer {
  const { legacyRef, expectedSha256, cwd } = opts;
  const canonicalPath = canonicalArtifactPath(loopId, artifactId, ext, cwd);
  const legacyPath = legacyRef ? resolveLegacyRef(loopId, legacyRef, cwd) : undefined;

  const canonicalExists = fs.existsSync(canonicalPath);
  const legacyExists = legacyPath !== undefined;

  if (!canonicalExists && !legacyExists) {
    throw new ArtifactResolverError('artifact_missing', `readCanonicalArtifact: ${artifactId} not found (canonical nor legacy)`);
  }
  if (canonicalExists && legacyExists) {
    // Migration overlap — both must agree, else refuse (never trust a divergent legacy copy).
    const c = sha256OfFile(canonicalPath);
    const l = sha256OfFile(legacyPath!);
    if (c.sha256 !== l.sha256) {
      throw new ArtifactResolverError('canonical_hash_conflict', `readCanonicalArtifact: ${artifactId} canonical/legacy hash mismatch (${c.sha256} vs ${l.sha256})`);
    }
  }
  const readPath = canonicalExists ? canonicalPath : legacyPath!;
  const buf = fs.readFileSync(readPath);
  if (expectedSha256 !== undefined) {
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== expectedSha256) {
      throw new ArtifactResolverError('sha256_mismatch', `readCanonicalArtifact: ${artifactId} sha256 ${actual} != expected ${expectedSha256}`);
    }
  }
  return buf;
}
