import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { BREAKING, type Changeset } from './changeset-bumps.ts';
import { changelogVersions, nextVersions } from './docs-versions.ts';
import { engineExports, engineImports } from './engine-exports.ts';
import { REPO_ROOT, siblingPeers, wideRangeFloor, type PackageManifest } from './public-packages.ts';

type Git = (...args: string[]) => string | undefined;
type Package = { path: string; manifest: PackageManifest };

const versions = new Intl.Collator('en', { numeric: true });

/** Stable versions reachable from this branch, mapped to their source revisions. */
function releasedVersions(git: Git) {
  const tags = git('tag', '--merged', 'HEAD', '--list', '*@*');
  if (tags === undefined) throw new Error('check-peer-ranges: git could not list release tags');
  const releases = new Map<string, Map<string, string>>();
  for (const tag of tags.split('\n')) {
    const [, name, version] = /^(.+)@(\d+\.\d+\.\d+)$/.exec(tag) ?? [];
    if (!name || !version) continue;
    const refs = releases.get(name) ?? new Map<string, string>();
    refs.set(version, tag);
    releases.set(name, refs);
  }
  // The first stable release predates package tags. Earlier changelog entries
  // include versions published under different package names.
  const first = '079a50e36d4dda6a71a8a329e4ca576040441008';
  releases.get('e2e')?.set('0.15.0', first);
  releases.get('@e2e-dev/web')?.set('0.11.0', first);
  releases.get('@e2e-dev/mobile')?.set('0.8.0', first);
  return releases;
}

/** Correcting a skipped patch to the first published version in its range drops no real minor. */
function droppedMinor(range: string | undefined, floor: string, released: Iterable<string>): boolean {
  const before = wideRangeFloor(range ?? '');
  if (!before?.startsWith('0.')) return false;
  return [...released].some((version) =>
    version.startsWith('0.') && versions.compare(version, before) >= 0 && versions.compare(version, floor) < 0 &&
    !floor.startsWith(`0.${version.split('.')[1]}.`),
  );
}

/** On the version PR the pending changesets have already moved to the changelog. */
function breakingMinor(previous: string, version: string, changelog: string): boolean {
  const entry = changelog.split(/^## /m)[1] ?? '';
  const minor = entry.split(/^### Minor Changes$/m)[1]?.split(/^### /m)[0];
  return version.startsWith('0.') && version.split('.')[1] !== previous.split('.')[1]
    && entry.startsWith(`${version}\n`) && minor?.includes(BREAKING) === true;
}

/** Check published peer floors, dropped minors, and engine imports against the same release plan. */
export function peerFloors(packages: Package[], changesets: Changeset[], fixed: string[][], git: Git) {
  const current = new Map(packages.map(({ manifest }) => [manifest.name, manifest.version ?? '0.0.0']));
  const next = nextVersions(changesets, current, fixed);
  const breaking = new Set(changesets.filter(({ summary }) => summary.startsWith(BREAKING))
    .flatMap(({ releases }) => releases.filter(({ type }) => type === 'minor').map(({ name }) => name)));
  const released = releasedVersions(git);
  const latest = new Map([...released].map(([name, refs]) => [name, [...refs.keys()].toSorted(versions.compare).at(-1)]));
  const versioned = new Map<string, string>();
  const untagged = new Set<string>();
  const notes: string[] = [];
  const problems: string[] = [];
  const siblings = new Set(current.keys());
  const exports = new Map<string, Set<string>>();

  if (released.size === 0) notes.push('No release tags: checking floors against changelogs only (git fetch --tags for previous ranges and engine exports)');
  // New changesets can arrive after the version commit but before publication creates the tags.
  for (const { path, manifest } of packages) {
    const { name, version } = manifest;
    const previous = latest.get(name);
    if (!version || (previous && versions.compare(version, previous) <= 0)) continue;
    const file = join(dirname(path), 'CHANGELOG.md');
    if (!existsSync(file)) continue;
    const changelog = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const listed = changelogVersions(changelog);
    if (released.size === 0) {
      for (const release of listed) untagged.add(`${name}@${release}`);
    }
    if (!listed.has(version)) continue;
    versioned.set(name, version);
    if (previous && breakingMinor(previous, version, changelog)) breaking.add(name);
  }

  for (const { path, manifest } of packages) {
    const { name } = manifest;
    const peers = siblingPeers(manifest.peerDependencies, siblings);
    if (peers.length === 0) continue;
    const previous = latest.get(name);
    let baseline: PackageManifest | undefined;
    if (previous?.startsWith('0.') && !breaking.has(name)) {
      const file = relative(REPO_ROOT, path).split(sep).join('/');
      const source = git('show', `${released.get(name)?.get(previous)}:${file}`);
      if (!source) throw new Error(`Cannot read ${file} at ${name}@${previous}`);
      baseline = JSON.parse(source) as PackageManifest;
    }
    const imports = engineImports(dirname(path));
    for (const [peer, range] of peers) {
      const floor = wideRangeFloor(range);
      if (floor === undefined) continue;
      const key = `${peer}@${floor}`;
      const ref = released.get(peer)?.get(floor);
      if (!ref && versioned.get(peer) !== floor && next.get(peer) !== floor) {
        if (untagged.has(key)) continue;
        problems.push(`${name}: ${key} was never released and is not the next release (${next.get(peer) ?? 'none pending'})`);
        continue;
      }
      const oldRange = baseline?.peerDependencies?.[peer];
      if (droppedMinor(oldRange, floor, released.get(peer)?.keys() ?? [])) {
        problems.push(`${name}: raising ${peer} from ${oldRange} to ${range} drops a supported minor. Add a minor changeset for ${name} starting with ${BREAKING}`);
      }
      const names = imports.get(peer);
      if (!names) continue;
      const available = exports.get(key) ?? engineExports(peer, (file) =>
        ref === undefined ? readFileSync(join(REPO_ROOT, file), 'utf8') : git('show', `${ref}:${file}`));
      exports.set(key, available);
      for (const symbol of names) {
        if (!available.has(symbol)) problems.push(`${name} imports ${symbol} from ${peer}/engine, missing at ${key}. Raise the ${peer} peer floor to a release that exports it.`);
      }
    }
  }
  return { problems, notes };
}
