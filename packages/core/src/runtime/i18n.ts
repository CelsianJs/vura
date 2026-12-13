import { parseCookieHeader } from '../cookie-header.js';

export interface LocaleConfig {
  /** Use the same spelling here as in the URL and dictionary keys. */
  locales: readonly string[];
  defaultLocale: string;
  /** Optional preference cookie. It selects only a configured locale. */
  cookie?: string;
}

export interface LocaleMatch {
  locale: string | null;
  pathname: string;
}

export type LocaleDictionary = Readonly<Record<string, string>>;

// Language tags are also used as single path segments. Do not accept
// arbitrary header or cookie text as a URL prefix.
const tag = /^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/i;
function exact(locales: readonly string[], value: string): string | undefined {
  return locales.find(locale => locale.toLowerCase() === value.toLowerCase());
}

function* parents(locale: string) {
  while (locale) {
    yield locale;
    const last = locale.lastIndexOf('-');
    if (last < 0) return;
    locale = locale.slice(0, last);
  }
}

/** Remove only a configured, complete first segment; never strip a slug. */
export function splitLocalePath(pathname: string, locales: readonly string[]): LocaleMatch {
  const segment = pathname.split('/', 2)[1];
  const locale = pathname.startsWith('/') && segment && tag.test(segment) ? exact(locales, segment) : undefined;
  return locale ? { locale, pathname: pathname.slice(locale.length + 1) || '/' } : { locale: null, pathname };
}

/** Prefix an unlocalized application path, including its optional query. */
export function localePath(locale: string, pathname = '/'): string {
  if (!tag.test(locale) || !pathname.startsWith('/') || pathname.startsWith('//') ||
      /[\\\x00-\x1f\x7f]/.test(pathname) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname.split(/[?#]/, 1)[0]!)) {
    throw new TypeError('Expected a locale tag and an application path');
  }
  return '/' + locale + (pathname === '/' ? '' : pathname);
}

/** URL prefix, explicit preference, weighted Accept-Language, then default. */
export function negotiateLocale(request: Request, config: LocaleConfig): string {
  const { locales, defaultLocale, cookie } = config;
  if (!locales.includes(defaultLocale) || locales.some(locale => !tag.test(locale))) {
    throw new TypeError('Expected a configured defaultLocale and valid locale tags');
  }
  const prefix = splitLocalePath(new URL(request.url).pathname, locales).locale;
  if (prefix) return prefix;
  if (cookie) {
    const preferred = exact(locales, parseCookieHeader(request.headers.get('cookie'))[cookie] ?? '');
    if (preferred) return preferred;
  }
  const ranges: { range: string; weight: number }[] = [];
  for (const item of (request.headers.get('accept-language') ?? '').split(',')) {
    const match = /^([\w-]+|\*)(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim());
    if (!match || (match[1] !== '*' && !tag.test(match[1]!))) continue;
    ranges.push({ range: match[1]!.toLowerCase(), weight: Number(match[2] ?? 1) });
  }
  // An explicit region can opt back in when the broader language was
  // refused. Conversely, a wildcard must not silently restore a refused tag.
  const weights = new Map(ranges.map(({ range, weight }) => [range, weight]));
  const allowed = locales.filter(locale => {
    for (const part of parents(locale.toLowerCase())) {
      if (weights.has(part)) return weights.get(part) !== 0;
    }
    return true;
  });
  const fallback = allowed.includes(defaultLocale) ? defaultLocale : allowed[0] ?? defaultLocale;
  for (const { range, weight } of ranges.sort((a, b) => b.weight - a.weight)) {
    if (!weight) break;
    if (range === '*') return fallback;
    // Prefer an exact supported tag, then progressively less specific tags.
    for (const part of parents(range)) {
      const found = exact(allowed, part) ?? allowed.find(locale => locale.toLowerCase().startsWith(part + '-'));
      if (found) return found;
    }
  }
  return fallback;
}

/** A request-local text lookup: requested tag → parent tags → default → key. */
export function createTranslator(
  dictionaries: Readonly<Record<string, LocaleDictionary>>,
  locale: string,
  defaultLocale: string,
): (key: string) => string {
  const names = Object.keys(dictionaries);
  const chain: LocaleDictionary[] = [];
  for (const part of parents(locale)) {
    const name = exact(names, part);
    if (name) chain.push(dictionaries[name]!);
  }
  const fallback = exact(names, defaultLocale);
  if (fallback) chain.push(dictionaries[fallback]!);
  return key => {
    for (const dictionary of chain) if (Object.hasOwn(dictionary, key)) return dictionary[key]!;
    return key;
  };
}
