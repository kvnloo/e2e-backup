import { ConfigurationError, normalizeBaseUrl, siteOf, type NormalizedBaseUrl } from '@e2e-dev/core/engine';

export interface BrowserApp {
  readonly base: NormalizedBaseUrl;
  readonly file: boolean;
  readonly origin: string | undefined;
  readonly site: string | undefined;
}

/** Resolve the browser's navigation base, credential origin and frame site for a fixed URL or a running service. */
export function browserApp(url: string | undefined): BrowserApp {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'a browser needs app.url, such as http://localhost:3000');
  }
  const base = normalizeBaseUrl(url.trim());
  const file = base.origin === 'file://';
  return { base, file, origin: file ? undefined : base.origin, site: file ? undefined : siteOf(new URL(base.href).hostname) };
}
