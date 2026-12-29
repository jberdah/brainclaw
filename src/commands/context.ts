import { memoryExists } from '../core/io.js';
import { buildContext, renderContextMarkdown, renderContextPromptTemplate } from '../core/context.js';
import { writeContextMarker } from '../core/freshness.js';
import { nowISO } from '../core/ids.js';
import { logger } from '../core/logger.js';
import { resolveContextStoreCwd } from '../core/store-resolution.js';

export interface ContextCommandOptions {
  for?: string;
  project?: string;
  agent?: string;
  host?: string;
  allHosts?: boolean;
  json?: boolean;
  template?: boolean;
  compactTemplate?: boolean;
  explain?: boolean;
  includePending?: boolean;
  profile?: 'dev' | 'openclaw' | 'ops' | 'research';
  maxItems?: number;
  maxChars?: number;
  digest?: boolean;
  bootstrap?: boolean;
  refreshBootstrap?: boolean;
  sinceSession?: string;
  cwd?: string;
}

export function runContext(options: ContextCommandOptions = {}): void {
  const cwd = options.cwd ?? process.cwd();
  if (!memoryExists(cwd)) {
    if (options.json) {
      console.log(JSON.stringify({
        initialized: false,
        action_required: 'Run `brainclaw init` to initialize project memory.',
      }, null, 2));
    } else {
      console.log('brainclaw: project memory not initialized. Run `brainclaw init` first.');
    }
    return;
  }

  const contextCwd = resolveContextStoreCwd(cwd, options.for);
  const result = buildContext({
    target: options.for,
    project: options.project,
    agent: options.agent,
    host: options.host,
    allHosts: options.allHosts,
    includePending: options.includePending,
    profile: options.profile,
    maxItems: options.maxItems,
    maxChars: options.maxChars,
    sizeOf: (served) => renderResult(served, options).length,
    digest: options.digest,
    bootstrap: options.bootstrap,
    refreshBootstrap: options.refreshBootstrap,
    sinceSession: options.sinceSession,
    cwd,
  });

  console.log(renderResult(result, options));

  writeLastContextMarker(result, options, contextCwd);
}

function renderResult(result: ReturnType<typeof buildContext>, options: ContextCommandOptions): string {
  if (options.json) return JSON.stringify(result, null, 2);
  if (options.template) {
    return renderContextPromptTemplate(result, options.compactTemplate || result.profile === 'openclaw');
  }
  return renderContextMarkdown(result, options.explain);
}

function writeLastContextMarker(result: ReturnType<typeof buildContext>, options: ContextCommandOptions, cwd?: string): void {
  try {
    writeContextMarker({
      read_at: nowISO(),
      memory_version: result.memory_version,
      host_id: result.current_host,
      target: options.for,
      project: result.project,
      all_hosts: options.allHosts ?? false,
    }, cwd);
  } catch (err) {
    logger.debug('Failed to write context marker:', err);
  }
}
