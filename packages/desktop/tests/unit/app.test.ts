import { describe, expect, it } from 'vitest';
import { launchArgumentList, validateDesktopApp } from '../../src/app.ts';

describe('launchArgumentList', () => {
  it('passes a list through as given and sends nothing for none, on either OS', () => {
    for (const platform of ['macos', 'windows'] as const) {
      expect(launchArgumentList({ launchArguments: ['-e2e', 'YES'] }, platform)).toEqual(['-e2e', 'YES']);
      expect(launchArgumentList({}, platform)).toEqual([]);
    }
    expect(launchArgumentList({ launchArguments: {} }, 'macos')).toEqual([]);
  });

  it('spells an object as user defaults the way NSUserDefaults reads them', () => {
    expect(launchArgumentList({ launchArguments: { AppleLanguages: ['fr', 'en-GB'], AppleLocale: 'fr_FR', e2e: true, dark: false, retries: 3, offset: -1, mode: '(draft)', flag: '-x', quote: 'say "hi"\\' } }, 'macos')).toEqual([
      '-AppleLanguages', '(fr, en-GB)',
      '-AppleLocale', 'fr_FR',
      '-e2e', 'YES',
      '-dark', 'NO',
      '-retries', '3',
      '-offset', '"-1"',
      '-mode', '"(draft)"',
      '-flag', '"-x"',
      '-quote', '"say \\"hi\\"\\\\"',
    ]);
  });

  it('never spells an object as macOS user defaults for a Windows app', () => {
    expect(() => launchArgumentList({ launchArguments: { e2e: true } }, 'windows')).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});

describe('validateDesktopApp', () => {
  it('launches with the arguments captured at validation even if the caller edits them', () => {
    const args = ['--demo'];
    const windows = validateDesktopApp({ appPath: 'Shop.exe', launchArguments: args }, 'windows');
    const mac = validateDesktopApp({ appPath: 'Shop.app', launchArguments: { flags: args } }, 'macos');
    args.push('--reset');
    expect(launchArgumentList(windows, 'windows')).toEqual(['--demo']);
    expect(launchArgumentList(mac, 'macos')).toEqual(['-flags', '("--demo")']);
  });

  it('refuses object launch arguments on Windows at config load, and takes a list there', () => {
    expect(() => validateDesktopApp({ appPath: 'build/App.exe', launchArguments: { e2e: true } }, 'windows')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('a Windows desktop() target takes a list of command-line arguments') }),
    );
    expect(validateDesktopApp({ appPath: 'build/App.exe', launchArguments: ['--profile', 'test'] }, 'windows')).toEqual({ appPath: 'build/App.exe', launchArguments: ['--profile', 'test'] });
    expect(validateDesktopApp({ appPath: 'build/App.app', launchArguments: { e2e: true } }, 'macos')).toEqual({ appPath: 'build/App.app', launchArguments: { e2e: true } });
  });

  it('validates app.openFiles as an array of non-empty file paths without NUL characters', () => {
    expect(validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: [] }, 'macos')).toEqual({ bundleId: 'com.apple.Preview', openFiles: [] });
    expect(validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['fixtures/sample.png', '/tmp/doc.pdf'] }, 'macos')).toEqual({
      bundleId: 'com.apple.Preview',
      openFiles: ['fixtures/sample.png', '/tmp/doc.pdf'],
    });
    expect(validateDesktopApp({ appPath: 'build/App.exe', openFiles: ['fixtures\\doc.txt'] }, 'windows')).toEqual({
      appPath: 'build/App.exe',
      openFiles: ['fixtures\\doc.txt'],
    });
    const files = ['fixtures/sample.png'];
    const captured = validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: files }, 'macos');
    files.push('fixtures/other.png');
    expect(captured.openFiles).toEqual(['fixtures/sample.png']);
    for (const bad of ['sample.png', null, 42, { path: 'sample.png' }]) {
      expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: bad as never }, 'macos')).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles must be an array of file paths') }),
      );
    }
    for (const badItem of ['', '   ', 42, null, undefined]) {
      expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['ok.png', badItem as never] }, 'macos')).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles item 1 must be a non-empty file path') }),
      );
    }
    expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['ok\u0000.png'] }, 'macos')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles item 0 holds a NUL character') }),
    );
  });
});
