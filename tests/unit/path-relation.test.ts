import '../helpers/isolate.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pathRelation, textMentionsIdentifier, type PathRelation } from '../../src/core/path-relation.js';

describe('core/path-relation', () => {
  const cases: Array<[item: string, target: string, expected: PathRelation | null]> = [
    // exact paths, however they are written
    ['src/auth/routes.ts', 'src/auth/routes.ts', 'same'],
    ['src\\auth\\routes.ts', 'src/auth/routes.ts', 'same'],
    ['./src/auth', 'src/auth/', 'same'],
    ['auth', 'auth', 'same'],
    // folders, both ways
    ['src/auth', 'src/auth/routes.ts', 'contains'],
    ['src/auth/', 'src\\auth\\deep\\routes.ts', 'contains'],
    ['src/auth/routes.ts', 'src/auth', 'inside'],
    ['src/auth/routes.ts', './src/', 'inside'],
    // a shared prefix is not a folder
    ['src/auth', 'src/auth-legacy/routes.ts', null],
    ['src/auth-legacy/routes.ts', 'src/auth', null],
    ['src/auth/routes.ts', 'src/auth/session.ts', null],
    // globs: * stays within a segment, ** crosses them
    ['src/auth/*.ts', 'src/auth/routes.ts', 'contains'],
    ['src/auth/*.ts', 'src/auth/deep/routes.ts', null],
    ['src/auth/**', 'src/auth/deep/routes.ts', 'contains'],
    ['src/auth/**', 'src/auth', 'inside'],
    ['src/auth/**', 'src/billing/routes.ts', null],
    ['src/auth/routes.ts', 'src/auth/*.ts', 'inside'],
    ['src/a.ts', 'src/a*ts', 'inside'],
    ['src/a.b*', 'src/axb.ts', null],
    // several paths in one string: the closest wins
    ['src/a.ts src/b.ts', 'src/b.ts', 'same'],
    ['src/a.ts, src/b.ts', 'src/a.ts', 'same'],
    ['src/a.ts;src/b.ts', 'src/b.ts', 'same'],
    ['src, src/a.ts', 'src/a.ts', 'same'],
    ['src tests', 'tests/unit/a.test.ts', 'contains'],
    ['src/b.ts', 'src/a.ts, src/b.ts', 'same'],
    // a path may hold a space
    ['docs/user guide.md', 'docs/user guide.md', 'same'],
    ['docs/user guide', 'docs/user guide/intro.md', 'contains'],
    // free text is not a path, but a path quoted in it is
    ['src/auth', 'how do we rotate tokens', null],
    ['docs', 'update the docs before release', null],
    ['src/auth/routes.ts', 'fix src/auth/routes.ts first', 'same'],
    // nothing to compare
    ['', 'src/auth', null],
    ['src/auth', '', null],
    ['./', 'src/auth', null],
  ];

  for (const [item, target, expected] of cases) {
    it(`${JSON.stringify(item)} is ${expected ?? 'unrelated'} for ${JSON.stringify(target)}`, () => {
      assert.equal(pathRelation(item, target, false), expected);
    });
  }

  it('finds a name in a text as a whole word', () => {
    const named = ['claims.ts holds the lock', 'see src/core/claims.ts:12', '`CLAIMS.TS`'];
    for (const text of named) assert.ok(textMentionsIdentifier(text, 'claims.ts'), text);
    for (const text of ['release-claims.ts', 'reclaims.ts', 'claims.tsx', 'claimsXts']) {
      assert.ok(!textMentionsIdentifier(text, 'claims.ts'), text);
    }
  });

  it('ignores case only where the file system does', () => {
    assert.equal(pathRelation('SRC/Auth', 'src/auth/routes.ts', true), 'contains');
    assert.equal(pathRelation('SRC/Auth', 'src/auth/routes.ts', false), null);
    assert.equal(pathRelation('SRC/Auth', 'src/auth'), process.platform === 'win32' ? 'same' : null);
  });
});
