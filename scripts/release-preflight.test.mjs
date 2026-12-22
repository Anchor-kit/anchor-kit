import { expect, it } from 'vitest';
import { checkReleaseTag } from '../scripts/release-preflight.mjs';

it('accepts the matching release tag and rejects mismatches', () => {
  expect(checkReleaseTag('1.2.3', 'v1.2.3')).toEqual({ version: '1.2.3', tag: 'v1.2.3' });
  expect(() => checkReleaseTag('1.2.3', 'v2.0.0')).toThrow('does not match');
});
