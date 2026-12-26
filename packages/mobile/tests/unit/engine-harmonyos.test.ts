import { readFileSync, writeFileSync } from 'node:fs';
import { formatPinnedRef } from 'agent-device';
import { launch } from '@e2e-dev/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateApp } from '../../src/app.ts';
import { DevicePool } from '../../src/pool.ts';
import { createFakeClient } from '../helpers/fake-client.ts';
import { mobile, mobileRuntime } from '../../src/engine.ts';
import { decodePng } from '../helpers/png.ts';
import { harness, HOST_TAG, operation, stepFactory, UNREAD_SCREEN } from '../helpers/harness.ts';

afterEach(() => vi.unstubAllEnvs());

describe('local HarmonyOS target', () => {
  const phone = { id: 'HDC-A', name: 'Mate', platform: 'harmonyos', kind: 'device', target: 'mobile', booted: true };
  const other = { ...phone, id: 'HDC-B' };

  it('refuses interactive snapshots at config load before creating a device client', () => {
    const options = { app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', snapshot: 'interactive' } as const;
    const createClient = vi.fn(() => createFakeClient().client);
    // @ts-expect-error Untyped callers must still receive a configuration error.
    expect(() => mobile(options)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // @ts-expect-error The runtime guard also precedes client creation.
    expect(() => mobileRuntime(options, createClient)).toThrow(/HarmonyOS requires.*full/);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('rejects a device provider before an untyped caller can select a local phone', () => {
    const provider = { name: 'hosted', acquire: vi.fn(), release: vi.fn() };
    // @ts-expect-error HarmonyOS accepts only a local phone, including for JavaScript callers.
    expect(() => mobile({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: provider })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('exposes only supported local phone operations', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    await h.start();
    const handle = await h.open();
    expect(handle.actions?.kinds).toEqual(['tap', 'fill', 'swipe', 'scrollTo', 'scrollIntoView']);
    expect(handle.pointerActions?.kinds).toEqual(['tap', 'swipeTo']);
    expect(handle.keyboard?.dismiss).toBeUndefined();
    expect(handle.reset).toBeUndefined();
    expect(handle.navigate).toBeUndefined();
    expect(Object.keys(handle.artifacts!)).toEqual(['screenshot']);
    const extension = handle.extend!(stepFactory(), UNREAD_SCREEN);
    for (const call of [() => extension.context.setAirplaneMode(true), () => extension.context.setLocale('zh-CN'), () => extension.app.install(), () => extension.app.uninstall()]) {
      await expect(call()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(validateApp({ bundleId: 'com.example.counter' }, 'harmonyos')).toMatchObject({ bundleId: 'com.example.counter' });
    for (const app of [{}, { appPath: 'signed.hap' }, { bundleId: 'counter', appPath: 'signed.hap' }, { bundleId: 'counter', permissions: 'all' }]) {
      expect(() => validateApp(app as { bundleId: string }, 'harmonyos')).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    }
    // @ts-expect-error JavaScript callers can still supply an invalid pool.
    expect(() => mobile({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: ['a', 'b'] })).toThrow(/one local phone/);
  });

  it('rejects per-call launch options before sending commands to a HarmonyOS phone', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => [phone]);
    const context = await launch(h.engine);
    try {
      const unsupported = { code: 'UNSUPPORTED_CAPABILITY' };
      await expect(context.app.open({ launchArguments: ['--fresh'] })).rejects.toMatchObject(unsupported);
      await expect(context.app.open({ permissions: { camera: 'grant' } })).rejects.toMatchObject(unsupported);
      expect(h.fake.methods()).not.toContain('apps.open');
      await context.app.open();
      await expect(context.app.open({ permissions: 'all' })).rejects.toMatchObject(unsupported);
      await expect(context.app.open({ restart: true, launchArguments: ['--fresh'] })).rejects.toMatchObject(unsupported);
      expect(h.fake.methods().filter((method) => method === 'apps.open')).toHaveLength(1);
      expect(h.fake.methods()).not.toContain('settings.update');
    } finally {
      await context.dispose();
    }
  });

  it('fills ArkUI fields, types, scrolls and goes back through the public screen', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter', transition: 0 });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({
      refsGeneration: 7,
      nodes: [
        { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 600, height: 1000 } },
        { index: 1, parentIndex: 0, type: 'Scroll', rect: { x: 0, y: 300, width: 600, height: 400 } },
        { index: 2, parentIndex: 1, ref: 'e3', type: 'TextInput', identifier: 'name', focused: true, rect: { x: 20, y: 340, width: 300, height: 60 } },
      ],
    }));
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    await screen.getByTestId('name').fill('Ada');
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: formatPinnedRef('e3', 7), text: 'Ada' });
    await screen.keyboard.type(' Lovelace');
    expect(h.fake.lastArgs('interactions.type')).toEqual({ text: ' Lovelace' });
    await screen.swipe({ direction: 'down', distance: 0.5 });
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, dy: -200 });
    await screen.scrollTo('top');
    expect(h.fake.methods()).toContain('interactions.swipe');
    await screen.back();
    expect(h.fake.methods()).toContain('command.back');
  });

  it('reports unsupported keyboard methods through the public screen', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => [phone]);
    const context = await launch(h.engine);
    try {
      await context.app.open();
      await expect(context.screen.keyboard.dismiss()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await expect(context.screen.keyboard.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await expect(context.screen.keyboard.press('Backspace')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(h.fake.methods()).not.toContain('interactions.type');
    } finally {
      await context.dispose();
    }
  });

  it.each([
    { selection: undefined, inventory: [phone] },
    { selection: 'Mate', inventory: [phone] },
    { selection: 'HDC-A', inventory: [other, phone] },
  ])('resolves $selection to the HDC serial before warm-up and retains it for the worker', async ({ selection, inventory }) => {
    const h = harness({ platform: 'harmonyos', device: selection, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => inventory);
    const prepared = await h.prepare({ demand: 3 });
    expect(prepared.resources).toHaveLength(1);
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.start({ resource: prepared.resources![0]! });
    await h.open();
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ platform: 'harmonyos', serial: 'HDC-A', app: 'com.example.counter', relaunch: true, snapshot: false });
    expect(h.surface.selection()).toEqual({ platform: 'harmonyos', serial: 'HDC-A' });
    expect(h.fake.methods()).not.toContain('devices.boot');
  });

  it('fails when the prepared phone disconnects even if another phone has its serial as a name', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    const prepared = await h.prepare({ demand: 3 });
    h.fake.respond('devices.list', () => [{ ...other, name: phone.id }]);
    await expect(h.start({ resource: prepared.resources![0]! })).rejects.toThrow(/No connected HarmonyOS phone matches HDC-A/);
    expect(h.fake.methods()).not.toContain('devices.boot');
  });

  it('saves HDC JPEG captures as PNG artifacts through the engine', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({ nodes: [{ type: 'Application', rect: { x: 0, y: 0, width: 2, height: 2 } }] }));
    const jpeg = readFileSync(new URL('../fixtures/square.jpg', import.meta.url));
    h.fake.respond('capture.screenshot', (args) => {
      const file = (args as { path: string }).path;
      writeFileSync(file, jpeg);
      return { path: file };
    });
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const shot = await h.handle.artifacts!.screenshot({}, operation());
    const bytes = new Uint8Array(await shot.arrayBuffer());
    expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(decodePng(bytes)).toMatchObject({ width: 2, height: 2 });
  });

  it.each([
    { snapshot: undefined, type: 'TextInput', password: false },
    { snapshot: 'full', type: 'TextInput', password: false },
    { snapshot: 'full', type: 'Search', password: false },
    { snapshot: 'full', type: 'RichEditor', password: false },
    { snapshot: 'full', type: 'CustomControl', password: true },
    { snapshot: 'full', type: 'CustomCombo', password: false },
  ] as const)('masks an ArkUI $type with snapshot $snapshot', async ({ snapshot, type, password }) => {
    const h = harness({ platform: 'harmonyos', device: phone.id, snapshot });
    h.fake.respond('devices.list', () => [phone]);
    let generation = 0;
    const field = { index: 1, parentIndex: 0, depth: 1, type, password, ...(type === 'CustomCombo' ? { roleDescription: 'combo box' } : {}), value: '  secret-password\n' };
    const root = { index: 0, depth: 0, type: 'Application', rect: { x: 0, y: 0, width: 2, height: 2 } };
    const button = { ref: '@e3', index: 3, parentIndex: 0, depth: 1, type: 'Button', label: 'Continue', value: 'Continue', rect: { x: 1, y: 1, width: 1, height: 1 } };
    h.fake.respond('capture.snapshot', (args) => {
      generation += 1;
      return {
        refsGeneration: generation,
        nodes: (args as { interactiveOnly?: boolean }).interactiveOnly ? [button] : [
          { ...root, value: 'Form: ' + field.value },
          { index: 6, parentIndex: 0, depth: 1, type: 'Button', label: field.value.trim() },
          { index: 7, parentIndex: 0, depth: 1, type: 'Button', label: ('Form: ' + field.value).trim() },
          { ...field, label: field.value, rect: { x: 0, y: 0, width: 1, height: 1 } },
          { index: 4, parentIndex: 1, depth: 2, type: 'Stack', label: field.value },
          { index: 5, parentIndex: 4, depth: 3, type: 'Text', value: field.value },
          { index: 2, parentIndex: 0, depth: 1, type: 'Text', value: 'static caption' },
          button,
        ],
      };
    });
    h.fake.respond('interactions.press', (args) => {
      expect((args as { ref: string }).ref).toBe(formatPinnedRef(button.ref, generation));
      return {};
    });
    const jpeg = readFileSync(new URL('../fixtures/square.jpg', import.meta.url));
    h.fake.respond('capture.screenshot', (args) => {
      const { path } = args as { path: string };
      writeFileSync(path, jpeg);
      return { path };
    });
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const treeOnly = await h.handle.observe!({}, operation());
    const observation = await h.handle.observe!({ pixels: true }, operation());
    expect(JSON.stringify(observation.root)).toContain('static caption');
    expect(JSON.stringify(treeOnly.root)).toContain('static caption');
    expect(JSON.stringify(treeOnly.root)).not.toContain(field.value.trim());
    expect(JSON.stringify(observation.root)).not.toContain(field.value.trim());
    expect(observation.maskedRegionCount).toBe(1);
    const nodes = observation.root.children!.flatMap((node) => [node, ...(node.children ?? [])]);
    const masked = nodes.find((node) => node.states?.secure);
    expect(masked).toBeDefined();
    expect(masked!.inputPurpose).toBe(password ? 'password' : undefined);
    const target = nodes.find((node) => node.name === 'Continue')!;
    await h.handle.perform!(target.ref, { kind: 'tap' }, operation());
    expect(h.fake.methods()).toContain('interactions.press');
    const artifact = await h.handle.artifacts!.screenshot({}, operation());
    for (const bytes of [observation.pixels!.data, new Uint8Array(await artifact.arrayBuffer())]) {
      expect([...decodePng(bytes).pixels.subarray(0, 8)]).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    }
    for (const size of [{ width: 1, height: 2 }, { width: 2, height: 1 }]) {
      h.fake.respond('capture.snapshot', () => ({ nodes: [
        { ...root, rect: { ...root.rect, ...size } },
        { ...field, rect: { x: 0, y: 0, width: 1, height: 1 } },
      ] }));
      expect((await h.handle.observe!({ pixels: true }, operation())).pixels).toBeUndefined();
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    for (const unsafe of [
      { nodes: [root, field] },
      { nodes: [root, { ...field, rect: { x: 0, y: 0, width: 0, height: 1 } }] },
      { nodes: [root, { ...field, rect: { x: 0, y: 0, width: 1, height: 0 } }] },
      { nodes: [root, { ...button, label: 'borrowed private text', value: 'borrowed private text' }], truncated: true },
      { nodes: [] },
    ]) {
      h.fake.respond('capture.snapshot', () => unsafe);
      const withheld = await h.handle.observe!({ pixels: true }, operation());
      expect(withheld.pixels).toBeUndefined();
      expect(JSON.stringify(withheld.root)).not.toContain('borrowed private text');
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
  });

  it('withholds a label borrowed from an input whose originalText is missing from the snapshot', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({ nodes: [
      { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 10, height: 30 }, value: 'Summary: synthetic input' },
      { index: 1, parentIndex: 0, type: 'Stack', rect: { x: 0, y: 0, width: 10, height: 9 } },
      { index: 2, parentIndex: 1, type: 'Button', hittable: true, label: 'synthetic input', rect: { x: 0, y: 0, width: 3, height: 3 } },
      { index: 3, parentIndex: 1, type: 'TextInput', value: ' ', rect: { x: 4, y: 0, width: 3, height: 3 } },
      { index: 4, parentIndex: 0, type: 'Button', hittable: true, label: 'Help', rect: { x: 0, y: 20, width: 3, height: 3 } },
      { index: 5, parentIndex: 0, type: 'Button', value: 'Continue', rect: { x: 5, y: 20, width: 3, height: 3 } },
    ] }));
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const tree = JSON.stringify((await h.handle.observe!({}, operation())).root);
    expect(tree).not.toContain('synthetic input');
    expect(tree).toContain('Continue');
    expect(tree).toContain('Help');
  });

  it.each([
    { name: 'a row four times the control height', rowHeight: 12, inputRect: { x: 4, y: 0, width: 3, height: 3 }, container: false, buttonText: 'Continue' },
    { name: 'an input outside its row geometry', rowHeight: 9, inputRect: { x: 20, y: 20, width: 3, height: 3 }, container: false, buttonText: 'Continue' },
    { name: 'a hittable ancestor around an unknown-text input', rowHeight: 9, inputRect: undefined, container: true, buttonText: 'Continue' },
  ])('withholds borrowed labels for $name', async ({ rowHeight, inputRect, container, buttonText }) => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({ nodes: [
      { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 30, height: 30 }, value: 'Summary: synthetic input' },
      { index: 1, parentIndex: 0, type: 'Stack', rect: { x: 0, y: 0, width: 10, height: rowHeight }, ...(container ? { hittable: true, label: 'synthetic input' } : {}) },
      { index: 2, parentIndex: 1, type: 'Button', hittable: true, label: 'synthetic input', rect: { x: 0, y: 0, width: 3, height: 3 } },
      { index: 3, parentIndex: 1, type: 'TextInput', hittable: false, value: ' ', ...(inputRect === undefined ? {} : { rect: inputRect }) },
      { index: 4, parentIndex: 0, type: 'Button', hittable: true, label: 'Help', rect: { x: 0, y: 20, width: 3, height: 3 } },
      { index: 5, parentIndex: 0, type: 'Button', value: 'Continue', rect: { x: 5, y: 20, width: 3, height: 3 } },
    ] }));
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const tree = JSON.stringify((await h.handle.observe!({}, operation())).root);
    expect(tree).not.toContain('synthetic input');
    expect(tree).toContain('Continue');
    expect(tree).toContain('Help');
    expect(tree).toContain(buttonText);
  });

  it('keeps unrelated captions and button text when an input holds a short value', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({ nodes: [
      { index: 0, type: 'Application' },
      { index: 1, parentIndex: 0, type: 'TextInput', value: 'a', label: 'Account', placeholder: 'Name' },
      { index: 2, parentIndex: 0, type: 'Text', value: 'Account' },
      { index: 3, parentIndex: 0, type: 'Button', value: 'Save Name' },
    ] }));
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const tree = JSON.stringify((await h.handle.observe!({}, operation())).root);
    expect(tree).toContain('Account');
    expect(tree).toContain('Save Name');
  });

  it('reports a refused close for an engine-owned HarmonyOS session', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    const prepared = await h.prepare();
    h.fake.respond('sessions.close', () => { throw new Error('daemon refused'); });
    await expect(prepared.dispose!({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', message: expect.stringContaining('daemon refused'),
    });
  });

  it('reclaims a dead local owner', async () => {
    const owner = `e2e-h${HOST_TAG}-p2000000000-boot-0123abcd`;
    const caller = createFakeClient({ 'devices.list': () => [{ ...phone, claimedBy: { session: owner } }] });
    const ownerClient = createFakeClient();
    const events: string[] = [];
    ownerClient.respond('sessions.close', () => { events.push('close owner'); });
    caller.respond('apps.open', () => { events.push('open app'); return {}; });
    const pool = new DevicePool({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: phone.id }, (session) => session === owner ? ownerClient.client : caller.client);
    const prepared = await pool.prepareLocal({
      runId: 'new-run', targetName: 'harmony', app: { bundleId: 'com.example.counter' },
      projectRoot: '/project', slots: 1, env: {}, signal: AbortSignal.timeout(1000), log: () => undefined,
    });
    expect(ownerClient.methods()).toEqual(['sessions.close']);
    expect(events).toEqual(['close owner']);
    expect(caller.methods()).not.toContain('apps.open');
    await prepared.dispose?.({ signal: AbortSignal.timeout(1000), timeoutMs: 1000 });
  });

  it('leaves a live local owner alone', async () => {
    const owner = `e2e-h${HOST_TAG}-p${process.pid}-boot-0123abcd`;
    const caller = createFakeClient({ 'devices.list': () => [{ ...phone, claimedBy: { session: owner } }] });
    const ownerClient = createFakeClient();
    const events: string[] = [];
    ownerClient.respond('sessions.close', () => { events.push('close owner'); });
    caller.respond('apps.open', () => { events.push('open app'); return {}; });
    const pool = new DevicePool({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: phone.id }, (session) => session === owner ? ownerClient.client : caller.client);
    const selected = pool.prepareLocal({
      runId: 'new-run', targetName: 'harmony', app: { bundleId: 'com.example.counter' },
      projectRoot: '/project', slots: 1, env: {}, signal: AbortSignal.timeout(1000), log: () => undefined,
    });
    await expect(selected).rejects.toThrow(/held by session/);
    expect(ownerClient.methods()).not.toContain('sessions.close');
    expect(events).toEqual([]);
  });

  it.each([
    { override: other.id, expected: other.id },
    { override: ' ', expected: phone.id },
  ])('handles --device value $override before opening an app', async ({ override, expected }) => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone, other]);
    vi.stubEnv('E2E_DEVICE', override);
    const prepared = await h.prepare();
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.start({ resource: prepared.resources![0]! });
    await h.open();
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ serial: expected });
  });

  it.each([
    { inventory: [], error: /No connected/ },
    { inventory: [{ ...phone, kind: 'emulator' }], error: /No connected/ },
    { inventory: [{ ...phone, booted: false }], error: /No connected/ },
    { inventory: [phone, other], error: /Multiple connected/ },
    { inventory: [{ ...phone, claimedBy: { session: 'busy' } }], error: /held by session "busy"/ },
  ])('refuses an unusable inventory before any device action', async ({ inventory, error }) => {
    const h = harness({ platform: 'harmonyos' });
    h.fake.respond('devices.list', () => inventory);
    await expect(h.prepare()).rejects.toThrow(error);
    await expect(h.start()).rejects.toThrow(error);
    expect(h.fake.methods()).toEqual(['devices.list', 'devices.list', 'sessions.close']);
  });

});
