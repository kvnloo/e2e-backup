import { ConfigurationError, normalizeBaseUrl, siteOf, type NormalizedBaseUrl } from '@e2e-dev/core/engine';

export type BrowserApp =
  | { readonly base: NormalizedBaseUrl; readonly file: true; readonly origin: undefined; readonly site: undefined }
  | { readonly base: NormalizedBaseUrl; readonly file: false; readonly origin: string; readonly site: string };

/** Resolve the browser's navigation base, credential origin and frame site for a fixed URL or a running service. */
export function browserApp(url: string | undefined): BrowserApp {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'a browser needs app.url, such as http://localhost:3000');
  }
  const base = normalizeBaseUrl(url.trim());
  return base.origin === 'file://'
    ? { base, file: true, origin: undefined, site: undefined }
    : { base, file: false, origin: base.origin, site: siteOf(new URL(base.href).hostname) };
}
