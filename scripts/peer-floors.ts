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
function releasedVersions(git: Git, shallow: boolean) {
  // Even a shallow clone with all tags can only trace HEAD back to the shallow boundary.
  const tags = shallow ? '' : git('tag', '--merged', 'HEAD', '--list', '*@*');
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

/** Later commits can add exports while a release still awaits its tag. */
function versionCommit(git: Git, peer: string, floor: string) {
  const file = `packages/${peer === 'e2e' ? 'e2e' : 'core'}/package.json`;
  // A local changeset version can update the manifest before there is a commit to read.
  const head = git('show', `HEAD:${file}`);
  if (head && (JSON.parse(head) as PackageManifest).version !== floor) return undefined;
  const ref = git('log', '-1', '--format=%H', `-S"version": "${floor}"`, 'HEAD', '--', file)?.trim();
  if (!ref) throw new Error(`Cannot find the version commit for ${peer}@${floor} in ${file}`);
  return ref;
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

/** Changesets keeps a breaking minor under Minor Changes even when a major wins the batch. */
function breakingMinor(previous: string, version: string, changelog: string): boolean {
  const [major, minor] = version.split('.');
  const series = `${major}.${minor}.`;
  if (previous.startsWith(series)) return false;
  // An interrupted publish can add a retry patch above the original announcement.
  const entry = changelog.split(/^## /m).find((section) => section.startsWith(`${series}0\n`));
  const changes = entry?.split(/^### Minor Changes$/m)[1]?.split(/^### /m)[0];
  return changes?.includes(BREAKING) === true;
}

/** Changesets also patches dependents when a pin or peer range stops admitting a sibling. */
function plannedVersions(packages: Package[], changesets: Changeset[], fixed: string[][]) {
  const current = new Map(packages.map(({ manifest }) => [manifest.name, manifest.version ?? '0.0.0']));
  const plan = [...changesets];
  for (;;) {
    const next = nextVersions(plan, current, fixed);
    const releases: Changeset['releases'] = [];
    for (const { manifest } of packages) {
      if (next.has(manifest.name)) continue;
      const deps = { ...manifest.dependencies, ...manifest.optionalDependencies };
      const pinChanged = Object.entries(deps).some(([name, range]) => range === 'workspace:*' && next.has(name));
      const peerOutgrown = Object.entries(manifest.peerDependencies ?? {}).some(([name, range]) => {
        const floor = wideRangeFloor(range);
        const before = current.get(name);
        const after = next.get(name);
        if (!floor || !before || !after) return false;
        // Changesets only follows peers that admit the current workspace version.
        const major = `${floor.split('.')[0]}.`;
        return before.startsWith(major) && versions.compare(before, floor) >= 0 && !after.startsWith(major);
      });
      if (pinChanged || peerOutgrown) {
        releases.push({ name: manifest.name, type: 'patch' });
      }
    }
    if (releases.length === 0) return next;
    plan.push({ releases, summary: '' });
  }
}

/** Check published peer floors, dropped minors, and engine imports against the same release plan. */
export function peerFloors(packages: Package[], changesets: Changeset[], fixed: string[][], git: Git, root = REPO_ROOT) {
  const next = plannedVersions(packages, changesets, fixed);
  const breaking = new Set(changesets.filter(({ summary }) => summary.startsWith(BREAKING))
    .flatMap(({ releases }) => releases.filter(({ type }) => type === 'minor').map(({ name }) => name)));
  const shallow = git('rev-parse', '--is-shallow-repository')?.trim() === 'true';
  const released = releasedVersions(git, shallow);
  const latest = new Map([...released].map(([name, refs]) => [name, [...refs.keys()].toSorted(versions.compare).at(-1)]));
  const versioned = new Map<string, string>();
  const untagged = new Set<string>();
  const notes: string[] = [];
  const problems: string[] = [];
  const siblings = new Set(packages.map(({ manifest }) => manifest.name));
  const exports = new Map<string, Set<string>>();

  if (released.size === 0) {
    const fetch = shallow ? 'git fetch --unshallow --tags' : 'git fetch --tags';
    notes.push(`Incomplete release history: checking floors against changelogs only (${fetch} for previous ranges and engine exports)`);
  }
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
      continue;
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
      const file = relative(root, path).split(sep).join('/');
      const source = git('show', `${released.get(name)?.get(previous)}:${file}`);
      if (!source) throw new Error(`Cannot read ${file} at ${name}@${previous}`);
      baseline = JSON.parse(source) as PackageManifest;
    }
    const imports = engineImports(dirname(path), problems);
    for (const [peer, range] of peers) {
      const floor = wideRangeFloor(range);
      if (floor === undefined) continue;
      const key = `${peer}@${floor}`;
      const tag = released.get(peer)?.get(floor);
      if (!tag && versioned.get(peer) !== floor && next.get(peer) !== floor) {
        if (untagged.has(key)) continue;
        const planned = next.get(peer) ?? versioned.get(peer);
        problems.push(`${name}: ${key} was never released and is not the next release (${planned ?? 'none pending'})`);
        continue;
      }
      if (versioned.get(peer) === floor && next.has(peer)) {
        notes.push(`${name}: publish ${key} before versioning again or update its peer floor to ${next.get(peer)} if that release was skipped`);
      }
      const oldRange = baseline?.peerDependencies?.[peer];
      if (droppedMinor(oldRange, floor, released.get(peer)?.keys() ?? [])) {
        problems.push(`${name}: raising ${peer} from ${oldRange} to ${range} drops a supported minor. Add a minor changeset for ${name} starting with ${BREAKING}`);
      }
      const names = imports.get(peer);
      if (!names) continue;
      let available = exports.get(key);
      if (!available) {
        const ref = tag ?? (versioned.get(peer) === floor ? versionCommit(git, peer, floor) : undefined);
        available = engineExports(peer, (file) =>
          ref === undefined ? readFileSync(join(root, file), 'utf8') : git('show', `${ref}:${file}`));
        exports.set(key, available);
      }
      for (const symbol of names) {
        if (!available.has(symbol)) problems.push(`${name} imports ${symbol} from ${peer}/engine, missing at ${key}. Raise the ${peer} peer floor to a release that exports it.`);
      }
    }
  }
  return { problems, notes };
}
