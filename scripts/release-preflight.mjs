import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkReleaseTag(version, tag) {
  if (typeof version !== 'string' || !version.trim()) throw new Error('Package version is missing');
  if (tag !== `v${version}`)
    throw new Error(`Release tag ${tag} does not match package version ${version}`);
  return { version, tag };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const tagIndex = process.argv.indexOf('--tag');
    const tag =
      tagIndex >= 0 ? process.argv[tagIndex + 1] : process.env.TAG_NAME || `v${pkg.version}`;
    const result = checkReleaseTag(pkg.version, tag);
    console.log(`Package version: ${result.version}; release tag: ${result.tag}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Release preflight failed');
    process.exitCode = 1;
  }
}
