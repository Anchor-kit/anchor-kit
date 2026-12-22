import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('CI and publishing use the same pinned Bun version', () => {
  const versions = ['ci', 'publish'].map((workflow) => {
    const contents = readFileSync(`.github/workflows/${workflow}.yml`, 'utf8');
    return contents.match(/bun-version:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1];
  });
  expect(versions[0]).toBeDefined();
  expect(versions[1]).toBe(versions[0]);
});
