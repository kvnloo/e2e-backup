import { describe, expect, it } from 'vitest';
import { urlResolver } from '../../src/page-members.ts';

describe('urlResolver', () => {
  it('keeps an app.url path that starts with // on the run origin, never reading it as a host', () => {
    const origin = 'http://127.0.0.1:4100';
    expect(urlResolver({ declared: { url: 'http://localhost:3000//' }, origin })('/page')).toBe(`${origin}/page`);
    expect(urlResolver({ declared: { url: 'http://localhost:3000//' }, origin })('page')).toBe(`${origin}//page`);
    expect(urlResolver({ declared: { url: 'http://localhost:3000//evil.test/app/' }, origin })('next')).toBe(`${origin}//evil.test/app/next`);
  });
});
