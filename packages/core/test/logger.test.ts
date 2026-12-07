import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Logger, ChildLogger, createLogger, getLogger, setDefaultLogger } from '../src/logger.js';

describe('Logger', () => {
  it('defaults to info level, pretty output, and JSON when NODE_ENV is production', () => {
    vi.stubEnv('THEN_LOG_LEVEL', undefined);
    vi.stubEnv('THEN_LOG_FORMAT', undefined);
    vi.stubEnv('NODE_ENV', 'development');
    try {
      const output: string[] = [];
      const logger = createLogger({ write: (s) => output.push(s) });
      expect(logger).toBeInstanceOf(Logger);
      logger.debug('hidden');
      logger.info('shown');
      expect(output).toHaveLength(1);
      expect(output[0]).toContain('INFO');
      expect(() => JSON.parse(output[0]!)).toThrow();

      vi.stubEnv('NODE_ENV', 'production');
      const prod: string[] = [];
      createLogger({ write: (s) => prod.push(s) }).info('shown');
      expect(JSON.parse(prod[0]!)).toMatchObject({ level: 'info', msg: 'shown' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('logs in JSON format', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      write: (s) => output.push(s),
    });

    logger.info('test message', { key: 'value' });

    expect(output).toHaveLength(1);
    const entry = JSON.parse(output[0]);
    expect(entry.level).toBe('info');
    expect(entry.msg).toBe('test message');
    expect(entry.key).toBe('value');
    expect(entry.timestamp).toBeDefined();
  });

  it('logs in pretty format', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'pretty',
      write: (s) => output.push(s),
    });

    logger.warn('something happened');

    expect(output).toHaveLength(1);
    expect(output[0]).toContain('WARN');
    expect(output[0]).toContain('something happened');
  });

  it('respects log level filtering', () => {
    const output: string[] = [];
    const logger = createLogger({
      level: 'warn',
      format: 'json',
      write: (s) => output.push(s),
    });

    logger.debug('debug msg');
    logger.info('info msg');
    logger.warn('warn msg');
    logger.error('error msg');

    expect(output).toHaveLength(2);
    expect(JSON.parse(output[0]).level).toBe('warn');
    expect(JSON.parse(output[1]).level).toBe('error');
  });

  it('generates request IDs', () => {
    const logger = createLogger();
    const id1 = logger.generateRequestId();
    const id2 = logger.generateRequestId();

    expect(id1).toBeDefined();
    expect(id2).toBeDefined();
    expect(id1).not.toBe(id2);
    // UUID format: 8-4-4-4-12
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('tracks request start and end', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      write: (s) => output.push(s),
    });

    const ctx = logger.requestStart('GET', '/api/test');
    expect(ctx.requestId).toBeDefined();
    expect(ctx.method).toBe('GET');
    expect(ctx.path).toBe('/api/test');

    logger.requestEnd(ctx, 200);

    expect(output).toHaveLength(2);
    const start = JSON.parse(output[0]);
    const end = JSON.parse(output[1]);
    expect(start.msg).toBe('request start');
    expect(start.requestId).toBe(ctx.requestId);
    expect(end.msg).toBe('request end');
    expect(end.status).toBe(200);
    expect(end.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('logs errors at error level for 5xx responses', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      write: (s) => output.push(s),
    });

    const ctx = logger.requestStart('POST', '/api/fail');
    logger.requestEnd(ctx, 500);

    const end = JSON.parse(output[1]);
    expect(end.level).toBe('error');
  });

  it.each([400, 401, 402, 403, 404])('logs a warning for HTTP %i', (status) => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      write: (s) => output.push(s),
    });

    const ctx = logger.requestStart('GET', '/api/items');
    logger.requestEnd(ctx, status);

    const end = JSON.parse(output[1]);
    expect(end.level).toBe('warn');
  });
});

describe('ChildLogger', () => {
  it('attaches requestId to all log entries', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      write: (s) => output.push(s),
    });

    const child = logger.child('req-123');
    child.info('child message', { extra: true });

    const entry = JSON.parse(output[0]);
    expect(entry.requestId).toBe('req-123');
    expect(entry.msg).toBe('child message');
    expect(entry.extra).toBe(true);
  });

  it('supports all log levels', () => {
    const output: string[] = [];
    const logger = createLogger({
      format: 'json',
      level: 'debug',
      write: (s) => output.push(s),
    });

    const child = logger.child('req-456');
    child.debug('d');
    child.info('i');
    child.warn('w');
    child.error('e');

    expect(output).toHaveLength(4);
    expect(output.every(o => JSON.parse(o).requestId === 'req-456')).toBe(true);
  });
});

describe('getLogger / setDefaultLogger', () => {
  it('returns a singleton', () => {
    const a = getLogger();
    const b = getLogger();
    expect(a).toBe(b);
  });

  it('can be replaced', () => {
    const original = getLogger();
    try {
      const custom = createLogger({ level: 'error' });
      setDefaultLogger(custom);
      expect(getLogger()).toBe(custom);
    } finally {
      setDefaultLogger(original);
    }
  });
});

describe('credential redaction', () => {
  const secretData = {
    password: 'hunter2',
    token: 'tok_live_1',
    apiKey: 'key_live_2',
    'x-api-key': 'key_live_3',
    accessToken: 'tok_live_4',
    session_token: 'tok_live_5',
    headers: { authorization: 'Bearer tok_live_6', cookie: 'sid=tok_live_7', accept: 'text/html' },
    user: { email: 'a@example.com', secret: 'tok_live_8' },
    tokenCount: 42,
    cookieName: 'sid',
  };

  for (const format of ['json', 'pretty'] as const) {
    it(`masks credential fields at any depth in ${format} output and keeps the rest`, () => {
      const output: string[] = [];
      const logger = createLogger({ format, write: (s) => output.push(s) });
      logger.info('login', secretData);
      logger.child('req-1').warn('retry', { password: 'hunter2' });

      const text = output.join('');
      expect(text).not.toMatch(/hunter2|tok_live|key_live/);
      expect(text).toContain('[REDACTED]');
      expect(text).toContain('a@example.com');
      expect(text).toContain('text/html');
      expect(text).toContain('42');
      expect(text).toContain('req-1');
      if (format === 'json') {
        const entry = JSON.parse(output[0]!);
        expect(entry.password).toBe('[REDACTED]');
        expect(entry.headers).toEqual({ authorization: '[REDACTED]', cookie: '[REDACTED]', accept: 'text/html' });
        expect(entry.tokenCount).toBe(42);
        expect(entry.cookieName).toBe('sid');
        expect(entry.msg).toBe('login');
      }
    });
  }

  it('masks the default logger the docs show, in production JSON', () => {
    const original = getLogger();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('THEN_LOG_FORMAT', undefined);
    const output: string[] = [];
    try {
      setDefaultLogger(createLogger({ write: (s) => output.push(s) }));
      getLogger().info('x', { password: 'hunter2' });
      expect(JSON.parse(output[0]!)).toMatchObject({ msg: 'x', password: '[REDACTED]' });
    } finally {
      setDefaultLogger(original);
      vi.unstubAllEnvs();
    }
  });
});
