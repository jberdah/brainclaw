import path from 'node:path';
import { loadActiveProject, saveActiveProject, clearActiveProject } from '../core/active-project.js';
import { buildOperationalIdentity, loadCurrentSession, loadSessionById, resolveCurrentSessionId, saveCurrentSession } from '../core/identity.js';
import { memoryExists } from '../core/io.js';
import { resolveEffectiveCwdInfo, resolveProjectRef, type EffectiveCwdSource } from '../core/store-resolution.js';
import { resolveCrossProjectLinks, resolveProjectCwd } from '../core/cross-project.js';
import { scanNestedBrainclawProjects } from '../core/workspace-projects.js';
import { loadConfig } from '../core/config.js';

export interface SwitchOptions {
  list?: boolean;
  clear?: boolean;
  /**
   * Force session-scoped switch. This is now the DEFAULT for the CLI (F3): a
   * switch never touches the shared global pointer unless `global` is set.
   * Retained for back-compat / explicitness.
   */
  session?: boolean;
  /**
   * Opt-in: write/clear the SHARED workspace default (active-project.json) that
   * every agent on the host sees. This is the ONLY CLI path that mutates the
   * global pointer; it bypasses the session. Intended for a human/operator
   * setting a workspace-wide default, not for per-agent work.
   */
  global?: boolean;
  json?: boolean;
  cwd?: string;
}

export interface SwitchProjectOptions {
  cwd?: string;
  /** Force session-scoped switch (never write to global active-project.json). */
  sessionOnly?: boolean;
  /** Explicit MCP connection/session id. */
  sessionId?: string;
}

export interface SwitchProjectResult {
  switched: boolean;
  path: string;
  name?: string;
  scope: 'session' | 'global';
  workspace_root: string;
  /** Session that owns the switch, so an MCP connection can retain it. */
  session_id?: string;
}

/**
 * Switch to a project programmatically.
 * When sessionOnly=true (default for MCP), ONLY writes to the session state.
 * This prevents agents from cross-contaminating each other's active project.
 */
export function switchProject(projectRef: string, options: SwitchProjectOptions = {}): SwitchProjectResult {
  const cwd = options.cwd ?? process.cwd();
  const wsRoot = findOutermostWorkspaceRoot(cwd);
  if (!wsRoot) {
    throw new Error('No brainclaw workspace found. Run `brainclaw init` first.');
  }

  // pln#515 step 4 — resolution priority:
  // 1. resolveProjectRef: workspace store-chain children (existing path)
  // 2. resolveProjectCwd: cross_project_links (added so bclaw_switch can
  //    target externally-linked projects, not just store-chain children).
  // resolveProjectCwd returns the original cwd on no-match, so we check
  // for a real change before treating it as a resolution.
  let resolved = resolveProjectRef(projectRef, cwd);
  if (!resolved) {
    try {
      const linkResolved = resolveProjectCwd(projectRef, cwd);
      if (linkResolved !== cwd) {
        resolved = linkResolved;
      }
    } catch { /* link resolution failure surfaces as the same error below */ }
  }
  if (!resolved) {
    throw new Error(`Cannot resolve project "${projectRef}". Use bclaw_switch with list=true to see available projects.`);
  }

  let projectName: string | undefined;
  try {
    const config = loadConfig(resolved);
    projectName = config.project_name;
  } catch { /* name is optional */ }

  const now = new Date().toISOString();
  const sessionOnly = options.sessionOnly ?? true;
  let session = options.sessionId ? loadSessionById(options.sessionId, cwd) : loadCurrentSession(cwd);
  if (!session && sessionOnly) {
    if (options.sessionId) {
      const identity = buildOperationalIdentity(undefined, cwd, {
        sessionId: options.sessionId,
        persistImplicitSession: false,
      });
      saveCurrentSession({
        session_id: options.sessionId,
        started_at: now,
        last_seen_at: now,
        agent: identity.agent,
        agent_id: identity.agent_id,
        host_id: identity.host_id,
        user: process.env.USER || process.env.USERNAME || undefined,
        pid: process.pid,
      }, cwd);
    } else {
      buildOperationalIdentity(undefined, cwd, { persistImplicitSession: true });
    }
    session = options.sessionId ? loadSessionById(options.sessionId, cwd) : loadCurrentSession(cwd);
  }

  if (session && sessionOnly) {
    saveCurrentSession({
      ...session,
      active_project: { path: resolved, name: projectName, switched_at: now },
    }, cwd);
    return {
      switched: true,
      path: resolved,
      name: projectName,
      scope: 'session',
      workspace_root: wsRoot,
      session_id: session.session_id,
    };
  }

  if (sessionOnly) {
    throw new Error('Cannot switch project without an active agent session. Start with bclaw_work or bclaw_session_start first.');
  }

  if (session) {
    // Also write to session even when not sessionOnly
    saveCurrentSession({
      ...session,
      active_project: { path: resolved, name: projectName, switched_at: now },
    }, cwd);
  }

  saveActiveProject(wsRoot, {
    path: resolved,
    name: projectName,
    switched_at: now,
    switched_by: process.env.BRAINCLAW_AGENT_NAME ?? process.env.USER ?? 'unknown',
  });
  return { switched: true, path: resolved, name: projectName, scope: 'global', workspace_root: wsRoot };
}

export interface ListProjectsResult {
  workspace_root: string;
  /**
   * The selector that actually won, straight from `resolveEffectiveCwdInfo` — the SAME
   * value the MCP surfaces echo. It used to be a locally recomputed
   * `'session' | 'global' | 'none'`, which could name only two of the resolver's seven
   * rungs (pln#649 step 5).
   */
  active_source: EffectiveCwdSource;
  projects: Array<{ name?: string; path: string; relative_path: string; active: boolean }>;
  /**
   * Renseigne quand un record de session designait un AUTRE projet que celui retenu
   * (pln#648 SUITE d). Une ecriture cross-projet ne doit plus pouvoir se produire sans
   * trace : le resolveur a tranche, et cette surface le DIT au lieu de le taire.
   */
  session_divergence?: NonNullable<ReturnType<typeof resolveEffectiveCwdInfo>['session_divergence']>;
}

/**
 * List available projects in the workspace.
 */
export function listAvailableProjects(cwd?: string): ListProjectsResult {
  return listAvailableProjectsForSession(cwd);
}

export function listAvailableProjectsForSession(cwd?: string, sessionId?: string): ListProjectsResult {
  const wsRoot = findOutermostWorkspaceRoot(cwd ?? process.cwd());
  if (!wsRoot) {
    throw new Error('No brainclaw workspace found.');
  }

  // ONE RESOLVER, not a second ladder. This recomputed session-then-global locally, so it
  // could report only two of the seven rungs: an agent physically inside a child project
  // (cwd_child), or one anchored by BRAINCLAW_CWD / BRAINCLAW_PROJECT, was marked against
  // the GLOBAL pointer or against nothing at all — while its writes went elsewhere. That
  // divergence between the reader that DISPLAYS and the resolver that WRITES is what kept
  // the pln#648 bug invisible for weeks: green status, data beside it.
  const effective = resolveEffectiveCwdInfo({ baseCwd: cwd, sessionId });
  const activeSource = effective.active_source;
  const active = effective.resolved_project
    ? { path: effective.resolved_project.path, name: effective.resolved_project.name }
    : undefined;
  const projects: ListProjectsResult['projects'] = [];
  const seen = new Set<string>();
  const sessionDivergence = effective.session_divergence;

  const addProject = (project: { name?: string; path: string; relative_path: string }): void => {
    const projectPath = path.resolve(project.path);
    if (seen.has(projectPath)) return;
    seen.add(projectPath);
    projects.push({
      ...project,
      path: projectPath,
      active: active?.path ? path.resolve(active.path) === projectPath : false,
    });
  };

  if (memoryExists(wsRoot)) {
    try {
      const config = loadConfig(wsRoot);
      addProject({ name: config.project_name, path: wsRoot, relative_path: '.' });
    } catch {
      addProject({ path: wsRoot, relative_path: '.' });
    }
  }

  const children = scanNestedBrainclawProjects(wsRoot, 7);
  for (const child of children) {
    const childPath = path.resolve(child.path);
    if (childPath === wsRoot) continue;
    const rel = path.relative(wsRoot, childPath) || '.';
    addProject({ name: child.project_name, path: childPath, relative_path: rel });
  }

  for (const link of resolveCrossProjectLinks(wsRoot)) {
    if (!link.available) continue;
    const linkPath = path.resolve(link.absolutePath);
    addProject({
      name: link.projectName,
      path: linkPath,
      relative_path: path.relative(wsRoot, linkPath) || '.',
    });
  }

  return {
    workspace_root: wsRoot,
    active_source: activeSource,
    projects,
    ...(sessionDivergence ? { session_divergence: sessionDivergence } : {}),
  };
}

export function runSwitch(projectRef: string | undefined, options: SwitchOptions = {}): void {
  // Use real cwd, not effective cwd — switch must see the full workspace
  const cwd = options.cwd ?? process.cwd();
  // Walk up from real cwd to find the outermost .brainclaw/ (workspace root)
  const wsRoot = findOutermostWorkspaceRoot(cwd);

  if (!wsRoot) {
    console.error('Error: no brainclaw workspace found. Run `brainclaw init` first.');
    process.exit(1);
  }

  // --list: show available projects
  if (options.list) {
    listProjects(wsRoot, cwd, options.json ?? false);
    return;
  }

  // --clear: remove active project. Session-scoped by default (F3) — clearing
  // the SHARED global pointer is an opt-in (--global) so one agent's clear no
  // longer wipes every other agent's resolution.
  if (options.clear) {
    let scope: 'session' | 'global';
    if (options.global) {
      clearActiveProject(wsRoot);
      scope = 'global';
    } else {
      const session = loadCurrentSession(cwd);
      if (session?.active_project) {
        const { active_project: _removed, ...rest } = session;
        saveCurrentSession(rest, cwd);
      }
      scope = 'session';
    }
    if (options.json) {
      console.log(JSON.stringify({ cleared: true, scope }));
    } else {
      const hint = scope === 'session' ? ' (session-scoped)' : ' (global)';
      console.log(`✔ Active project cleared${hint}. Commands will use current directory.`);
    }
    return;
  }

  // No argument: show current active project
  if (!projectRef) {
    showCurrent(wsRoot, cwd, options.json ?? false);
    return;
  }

  // Switch to project
  const now = new Date().toISOString();
  let scope: 'session' | 'global';
  let switchedPath: string;
  let switchedName: string | undefined;

  if (options.global) {
    // Opt-in, audited: set the SHARED workspace default for every agent on the
    // host. Bypasses the session entirely (an operator setting a default).
    // Resolve store-chain children AND cross-project links (mirror switchProject)
    // so `switch <linked> --global` matches what --list shows and what the
    // session path can target (Codex final review F3-F5 finding).
    let resolved = resolveProjectRef(projectRef, cwd);
    if (!resolved) {
      try {
        const linkResolved = resolveProjectCwd(projectRef, cwd);
        if (linkResolved !== cwd) resolved = linkResolved;
      } catch { /* falls through to the error below */ }
    }
    if (!resolved) {
      console.error(`Error: cannot resolve project "${projectRef}".`);
      console.error('Use `brainclaw switch --list` to see available projects.');
      process.exit(1);
    }
    let projectName: string | undefined;
    try {
      projectName = loadConfig(resolved).project_name;
    } catch { /* name is optional */ }
    saveActiveProject(wsRoot, {
      path: resolved,
      name: projectName,
      switched_at: now,
      switched_by: process.env.BRAINCLAW_AGENT_NAME ?? process.env.USER ?? 'unknown',
    });
    scope = 'global';
    switchedPath = resolved;
    switchedName = projectName;
  } else {
    // F3 default: session-scoped + isolated. Delegate to switchProject — the
    // safe model that auto-creates the session, honours an explicit
    // BRAINCLAW_SESSION_ID (resolveCurrentSessionId returns it WITHOUT
    // persisting, so the session file must be created), resolves cross-project
    // links, and never touches the shared global pointer.
    try {
      const explicitSessionId = resolveCurrentSessionId(process.env, cwd) || undefined;
      const result = switchProject(projectRef, { cwd, sessionOnly: true, sessionId: explicitSessionId });
      scope = 'session';
      switchedPath = result.path;
      switchedName = result.name;
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      console.error('Use `brainclaw switch --list` to see available projects.');
      process.exit(1);
    }
  }

  if (options.json) {
    console.log(JSON.stringify({ switched: true, path: switchedPath, name: switchedName, scope }));
  } else {
    const rel = path.relative(wsRoot, switchedPath) || '.';
    const scopeHint = scope === 'session' ? ' (session-scoped)' : ' (global — all agents)';
    console.log(`✔ Switched to ${switchedName ? `"${switchedName}" (${rel})` : rel}${scopeHint}`);
  }
}

/**
 * pln#649 step 5 — status derives from the SAME call that routes a write.
 *
 * This used to walk its own session-then-global ladder, so it could only ever name two of
 * the resolver's seven rungs. An agent inside a child project read back the workspace's
 * GLOBAL pointer — a different project from the one its writes reached. Reporting a source
 * the writer does not use is the exact shape of the defect this plan exists to close, and
 * it is why that defect stayed invisible: the status surface kept saying the reassuring
 * thing.
 *
 * `active_source` is now the resolver's own vocabulary, matching what the MCP surfaces
 * already echo. `cwd` — the resolver's "nothing pointed anywhere, use the directory" rung —
 * keeps the previous no-active-project output, so the operator-facing text is unchanged for
 * the case it described.
 */
function showCurrent(wsRoot: string, cwd: string, json: boolean): void {
  const effective = resolveEffectiveCwdInfo({ baseCwd: cwd });
  const source = effective.active_source;
  // The pointer records carry switched_at / switched_by; the resolver carries authority.
  // Read the metadata from whichever pointer actually won, and never from the other one.
  const pointer = source === 'session'
    ? loadCurrentSession(cwd)?.active_project
    : source === 'global' ? loadActiveProject(wsRoot) : undefined;
  const active = pointer
    ?? (source === 'cwd' || !effective.resolved_project
      ? undefined
      : { path: effective.resolved_project.path, name: effective.resolved_project.name, switched_at: undefined });

  if (!active) {
    if (json) {
      console.log(JSON.stringify({ active: false, scope: 'none' }));
    } else {
      console.log('No active project. Commands use current directory.');
      console.log('Use `brainclaw switch <project>` to set one.');
    }
    return;
  }

  const rel = path.relative(wsRoot, active.path) || '.';
  const switchedBy = 'switched_by' in active ? active.switched_by : undefined;
  const divergence = effective.session_divergence;
  if (json) {
    console.log(JSON.stringify({
      active: true, ...active, relative_path: rel, scope: source,
      ...(divergence ? { session_divergence: divergence } : {}),
    }));
  } else {
    const scopeHint = source === 'session' ? ' (session-scoped)' : ' (global — all agents)';
    console.log(`Active project: ${active.name ? `"${active.name}" (${rel})` : rel}${scopeHint}`);
    console.log(`  switched at: ${active.switched_at}`);
    if (switchedBy) console.log(`  switched by: ${switchedBy}`);
    if (divergence) {
      // Le defaut d'origine n'etait pas qu'un lecteur se trompait : c'est que deux
      // lecteurs pouvaient diverger EN SILENCE. Le dire est tout l'objet de ce bloc.
      const label = divergence.session_project_name
        ? `"${divergence.session_project_name}"`
        : divergence.session_project_path;
      console.log('');
      console.log(`  ⚠ Divergence : un record de session designe ${label},`);
      console.log(`    mais la resolution a retenu ce projet via '${divergence.resolved_via}'.`);
      console.log(`    Les ecritures suivent la resolution, pas la session.`);
    }
  }
}

function listProjects(wsRoot: string, cwd: string, json: boolean): void {
  // F5: delegate to the session-aware lister so the active marker reflects the
  // agent's own session active project, falling back to the global pointer.
  const result = listAvailableProjectsForSession(cwd);

  if (json) {
    console.log(JSON.stringify({
      workspace: result.workspace_root,
      active_source: result.active_source,
      projects: result.projects,
      ...(result.session_divergence ? { session_divergence: result.session_divergence } : {}),
    }, null, 2));
    return;
  }

  if (result.projects.length === 0) {
    console.log('No brainclaw projects found in this workspace.');
    return;
  }

  console.log(`Projects in ${result.workspace_root}:\n`);
  for (const p of result.projects) {
    const marker = p.active ? '→ ' : '  ';
    const name = p.name ? `${p.name} (${p.relative_path})` : p.relative_path;
    console.log(`${marker}${name}`);
  }

  // `cwd` is the resolver's equivalent of the old locally-computed 'none': no pointer won,
  // so commands operate on the current directory (pln#649 step 5).
  if (result.active_source === 'cwd') {
    console.log('\nNo active project. Use `brainclaw switch <project>` to set one.');
  }
}

/**
 * Find the outermost .brainclaw/ workspace root by walking UP from cwd.
 * Unlike resolveWorkspaceRoot which may return the closest store,
 * this returns the farthest one — the true multi-project workspace root.
 */
function findOutermostWorkspaceRoot(startDir: string): string | undefined {
  const envWorkspace = process.env.BRAINCLAW_CWD?.trim();
  if (envWorkspace && memoryExists(path.resolve(envWorkspace))) {
    return path.resolve(envWorkspace);
  }

  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  const home = process.env.HOME || process.env.USERPROFILE || root;
  let outermost: string | undefined;

  // Compared as paths, not as strings: an editor can start us with a lower-case
  // drive letter and HOME can end with a separator. A missed match goes past home
  // and makes the user-level store the workspace, so --list walks the whole profile.
  while (dir !== root && path.relative(home, dir) !== '') {
    if (memoryExists(dir)) {
      outermost = dir; // keep going — we want the outermost
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return outermost;
}
