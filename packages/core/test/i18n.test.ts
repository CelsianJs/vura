import { describe, expect, it } from 'vitest';
import { createTranslator, localePath, negotiateLocale, splitLocalePath } from '../src/runtime/i18n.js';

const config = { locales: ['en', 'fr', 'pt-BR'], defaultLocale: 'en', cookie: 'lang' } as const;
const choose = (accept: string, cookie = '', pathname = '/') =>
  negotiateLocale(new Request('https://app.test' + pathname, { headers: { 'accept-language': accept, cookie } }), config);

describe('locale helpers', () => {
  it('prefers a complete URL segment to a known cookie to Accept-Language', () => {
    expect(choose('en', 'lang=fr', '/PT-br/docs')).toBe('pt-BR');
    expect(choose('en', 'lang=FR', '/french')).toBe('fr');
    expect(choose('fr', 'lang=../../__tasks')).toBe('fr');
    expect(choose('fr', 'lang=pt-BR; lang=en')).toBe('pt-BR');
  });
  it.each([
    ['fr-CA, en;q=0.9', 'fr'], ['pt', 'pt-BR'], ['en;q=0.3, fr;q=0.8', 'fr'],
    ['fr;q=0, pt;q=0.8', 'pt-BR'], ['fr;q=nope, en;q=2, pt;q=0.4', 'pt-BR'],
    ['en;q=0, *;q=0.8', 'fr'], ['en;q=0', 'fr'], ['pt;q=0, pt-BR;q=1', 'pt-BR'],
    ['fr, en', 'fr'], ['de', 'en'], ['', 'en'],
  ])('negotiates %s', (header, expected) => expect(choose(header)).toBe(expected));

  it('limits prefixes to supported single segments and requires a configured fallback', () => {
    expect(splitLocalePath('/fr', config.locales)).toEqual({ locale: 'fr', pathname: '/' });
    expect(splitLocalePath('/france', config.locales)).toEqual({ locale: null, pathname: '/france' });
    expect(splitLocalePath('/pt-BR/docs', config.locales)).toEqual({ locale: 'pt-BR', pathname: '/docs' });
    expect(localePath('fr', '/')).toBe('/fr');
    expect(localePath('pt-BR', '/a?x=1')).toBe('/pt-BR/a?x=1');
    expect(() => localePath('../bad', '/docs')).toThrow();
    expect(() => localePath('fr', '/%2e%2e/__tasks')).toThrow();
    expect(() => negotiateLocale(new Request('https://app.test'), { ...config, defaultLocale: 'de' })).toThrow();
  });

  it('falls back by key without sharing request state or reading inherited values', () => {
    const messages = { en: { greeting: 'Hi', help: 'Help' }, fr: { greeting: 'Bonjour' }, 'fr-CA': { local: 'Québec', blank: '' } };
    const t = createTranslator(messages, 'fr-CA', 'en');
    const english = createTranslator(messages, 'en', 'en');
    expect(t('local')).toBe('Québec');
    expect(t('greeting')).toBe('Bonjour');
    expect(t('help')).toBe('Help');
    expect(t('blank')).toBe('');
    expect(t('constructor')).toBe('constructor');
    expect(t('missing')).toBe('missing');
    expect(english('greeting')).toBe('Hi');
  });
});
