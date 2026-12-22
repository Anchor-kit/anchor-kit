import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('publishes the same tarball that the release step checks', () => {
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  expect(workflow).toContain('node scripts/check-pack-contents.mjs "$TARBALL"');
  expect(workflow).toContain('RELEASE_TARBALL=$TARBALL');
  expect(workflow).toContain('npm publish "$RELEASE_TARBALL"');
  expect(workflow).toContain('sha256sum --check');
});
