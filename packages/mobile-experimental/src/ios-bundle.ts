import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parsePlistDict } from './plist.ts';

/**
 * The bundle id an iOS app bundle (a `.app` directory) installs as, from its
 * `Info.plist`. `undefined` when the path is no app bundle, such as an
 * `.ipa`, or its `Info.plist` names none.
 */
export async function readIosBundleId(appPath: string): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(appPath, 'Info.plist'));
  } catch {
    return undefined;
  }
  const bundleId = parsePlistDict(bytes)?.['CFBundleIdentifier'];
  return typeof bundleId === 'string' && bundleId !== '' ? bundleId : undefined;
}
