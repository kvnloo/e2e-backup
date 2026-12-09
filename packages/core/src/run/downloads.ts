/**
 * The files an app downloads, as an attempt keeps them: each one the engine
 * reported (a `download` event) moved under the attempt's artifact directory
 * and registered there, where a text download is scanned against the
 * session's secret ledger.
 */

import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TargetSession } from '../engine/surface.ts';
import type { ArtifactSink } from './fixtures.ts';

/**
 * The extensions a download keeps, so its media type (and whether it is text
 * to scan) reads off its name. Only these: the page chose the suggested
 * name, and an extension of its own (`report.sk_live_...`) would carry what
 * the page put there into a report path. Any other keeps no extension.
 */
const KEPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.7z', '.avif', '.bin', '.bmp', '.bz2', '.css', '.csv', '.doc', '.docx', '.epub', '.gif', '.gz', '.htm', '.html', '.ics', '.jpeg', '.jpg',
  '.js', '.json', '.jsonl', '.log', '.md', '.mov', '.mp3', '.mp4', '.ndjson', '.odp', '.ods', '.odt', '.ogg', '.pdf', '.png', '.ppt', '.pptx',
  '.rtf', '.svg', '.tar', '.tgz', '.tif', '.tiff', '.tsv', '.txt', '.vcf', '.wav', '.webm', '.webp', '.xls', '.xlsx', '.xml', '.xz', '.yaml',
  '.yml', '.zip',
]);

/**
 * The extension a download keeps: one on the allowlist, in lower case, else
 * none. A name that is only an allowlisted extension (`.txt`) keeps it too:
 * `path.extname` reads that as a dotfile with no extension, and a text
 * download stored without one would skip the secret scan.
 */
function downloadExtension(suggested: string): string {
  const base = path.basename(suggested).toLowerCase();
  if (KEPT_EXTENSIONS.has(base)) return base;
  const extension = path.extname(base);
  return KEPT_EXTENSIONS.has(extension) ? extension : '';
}

/**
 * Sends every download of `session` to `sink`: the file moved to
 * `downloads/NNN.ext`, then registered, then `attach` given its artifact ID.
 * The name is the attempt's own: the page chose the suggested one, and a
 * report path must never carry what the page put there. `NNN` follows the
 * highest number already in the directory, so the members of a serial group,
 * which share it, never write over one another's. A file that cannot be
 * moved is registered as missing: never measured, so the next download that
 * takes its freed number is not read as it.
 */
export function routeDownloads(session: TargetSession, sink: ArtifactSink, attach: (artifactId: string) => void): void {
  session.downloads.route((download) => {
    const directory = path.join(sink.dir, 'downloads');
    const extension = downloadExtension(download.suggestedFilename ?? download.path);
    let relative = path.join('downloads', `000${extension}`);
    let claimed = false;
    let missing = false;
    try {
      relative = path.join('downloads', claimName(directory, extension));
      claimed = true;
      moveFile(download.path, path.join(sink.dir, relative));
    } catch {
      // The claimed name is an empty placeholder until the move lands; left
      // behind, it would register as a 0-byte download.
      if (claimed) rmSync(path.join(sink.dir, relative), { force: true });
      // Registered all the same: the report lists the download, without a file.
      missing = true;
    }
    attach(sink.register('download', relative, missing ? { missing: true } : undefined));
  });
}

/**
 * The next free `NNN.ext` in `directory`, claimed by creating it empty and
 * exclusively: one past the highest number there, and further while a name
 * is taken, so two routes writing into one directory never share a name.
 */
function claimName(directory: string, extension: string): string {
  mkdirSync(directory, { recursive: true });
  const taken = readdirSync(directory).map((name) => Number.parseInt(name, 10)).filter((index) => Number.isSafeInteger(index));
  for (let index = Math.max(0, ...taken) + 1; ; index += 1) {
    const name = `${String(index).padStart(3, '0')}${extension}`;
    try {
      writeFileSync(path.join(directory, name), '', { flag: 'wx' });
      return name;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}

/** Moves one file, copying it when it lives on another device. Synchronous, so registration never measures a file still moving. */
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EXDEV') throw cause;
    copyFileSync(from, to);
    try {
      rmSync(from, { force: true });
    } catch {
      // The copy is the download now; a source left behind is the engine's to clean up.
    }
  }
}
