import { describe, expect, it } from 'vitest';
import { appLocation, appNavigation } from '@e2e-dev/core/lib/cache/route';

describe('appLocation', () => {
  it('keeps a location on the app origin as its path, so another deployment of the app reads alike', () => {
    expect(appLocation('https://pr-12.preview.test/shop?x=1#top', 'https://pr-12.preview.test')).toBe('/shop?x=1#top');
    expect(appLocation('https://other.test/shop', 'https://pr-12.preview.test')).toBe('https://other.test/shop');
    expect(appLocation('https://other.test/shop', undefined)).toBe('https://other.test/shop');
    expect(appLocation('Settings', 'https://pr-12.preview.test')).toBe('Settings');
  });
});

describe('appNavigation', () => {
  const app = 'http://127.0.0.1:4291';

  it('cuts the app origin off an absolute URL and keeps the rest as typed', () => {
    expect(appNavigation('http://127.0.0.1:4291/todos?tab=open#new', app)).toBe('/todos?tab=open#new');
    expect(appNavigation('http://127.0.0.1:4291/companies/a&b c?q=x y', app)).toBe('/companies/a&b c?q=x y');
    expect(appNavigation(' http:////127.0.0.1:4291/todos', app)).toBe('/todos');
    expect(appNavigation('https://app.test:443/x', 'https://app.test')).toBe('/x');
    expect(appNavigation('https://APP.test/x', 'https://app.test')).toBe('/x');
  });

  it('opens a URL with no path at the root, never relative to a base path', () => {
    expect(appNavigation('http://127.0.0.1:4291', app)).toBe('/');
    expect(appNavigation('http://127.0.0.1:4291?q=1', app)).toBe('/?q=1');
    expect(appNavigation('http://127.0.0.1:4291#top', app)).toBe('/#top');
  });

  it('resolves to the URL it was cut from on the recorded origin, and to the same path on another', () => {
    for (const url of ['http://127.0.0.1:4291/todos?tab=open#new', 'http://127.0.0.1:4291/companies/a&b c', 'http://127.0.0.1:4291?q=1', 'http:////127.0.0.1:4291/todos']) {
      expect(new URL(appNavigation(url, app), `${app}/app/`).href).toBe(new URL(url).href);
      expect(new URL(appNavigation(url, app), 'http://127.0.0.1:4292/app/').href).toBe(`http://127.0.0.1:4292${appLocation(url, app)}`);
    }
  });

  it('keeps another origin, a relative reference, credentials, and no app URL as given', () => {
    expect(appNavigation('http://127.0.0.1:4292/todos', app)).toBe('http://127.0.0.1:4292/todos');
    expect(appNavigation('https://docs.example.test/pay', app)).toBe('https://docs.example.test/pay');
    expect(appNavigation('/todos', app)).toBe('/todos');
    expect(appNavigation('todos', app)).toBe('todos');
    expect(appNavigation('about:blank', app)).toBe('about:blank');
    expect(appNavigation('http://user:pass@127.0.0.1:4291/todos', app)).toBe('http://user:pass@127.0.0.1:4291/todos');
    expect(appNavigation('http://127.0.0.1:4291/todos', undefined)).toBe('http://127.0.0.1:4291/todos');
  });

  it('keeps a URL whose rest a parser would read as another host', () => {
    expect(appNavigation('http://127.0.0.1:4291//evil.test/x', app)).toBe('http://127.0.0.1:4291//evil.test/x');
  });
});
