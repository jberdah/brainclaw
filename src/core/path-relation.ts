/** How a memory item's path (file, folder or glob) relates to a target path. */
export type PathRelation = 'same' | 'contains' | 'inside';

const CLOSEST_FIRST: PathRelation[] = ['same', 'contains', 'inside'];

/** The whole string first, then each path when it lists several. */
function listPaths(value: string, ignoreCase: boolean, keep: (part: string) => boolean = () => true): string[] {
  const parts = value.split(/[\s,;]+/).filter(Boolean);
  return [value, ...(parts.length > 1 ? parts.filter(keep) : [])]
    .map((part) => part.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .map((part) => (ignoreCase ? part.toLowerCase() : part))
    .filter(Boolean);
}

/**
 * Whole-word, case-insensitive mention of an identifier or a file name in a text: `Auth` is
 * not found in `author`, nor `claims.ts` in `release-claims.ts`.
 */
export function textMentionsIdentifier(text: string, identifier: string): boolean {
  // Cheap filter first: this runs on every item of the memory.
  if (!text.toLowerCase().includes(identifier.toLowerCase())) return false;
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_$-])${escaped}(?=$|[^A-Za-z0-9_$])`, 'i').test(text);
}

/** True when `outer` is a folder above `inner`, or a glob (`*` within a segment, `**` across them) matching it. */
function covers(outer: string, inner: string): boolean {
  if (!outer.includes('*')) return inner.startsWith(`${outer}/`);
  const source = outer
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*|\*/g, (star) => (star === '**' ? '.*' : '[^/]*'));
  return new RegExp(`^${source}$`).test(inner);
}

/**
 * Relation of `itemPath` to `target`: the same path, a folder or glob containing
 * the target, or a path inside the target folder. Null when they are unrelated or
 * the target is free text. Either side may list several paths: the closest wins.
 */
export function pathRelation(
  itemPath: string,
  target: string,
  ignoreCase = process.platform === 'win32',
): PathRelation | null {
  // A bare word of a longer target is prose more often than a folder.
  const targets = listPaths(target, ignoreCase, (part) => /[\\/.]/.test(part));
  const relations = listPaths(itemPath, ignoreCase).flatMap((item) => targets.map((t) => {
    if (item === t) return 'same';
    if (covers(item, t)) return 'contains';
    return covers(t, item) ? 'inside' : null;
  }));
  // The two whole strings decide first: a path may hold a space.
  return relations[0] ?? CLOSEST_FIRST.find((relation) => relations.includes(relation)) ?? null;
}
