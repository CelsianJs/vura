import { createConnection } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { documentShell } from '../src/document.js';
import { parseIncomingUrl, startVuraServer, type VuraServer } from '../src/runtime/server.js';
import { isTaskAdminRequestAuthorized, timingSafeStringEqual } from '../src/runtime/tasks.js';

function sendRawHttp(port: number, rawRequest: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      const [head = '', body = ''] = data.split('\r\n\r\n');
      const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(head);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, body });
    });
  });
}

describe('documentShell HTML escaping', () => {
  it('escapes stylesheet href, script src, and preload href attributes', () => {
    const { open, close } = documentShell({
      title: 'Test <script>',
      meta: [{ name: 'description', content: 'a"b<c>' }],
      styles: ['https://cdn.example.com/a.css" onload="alert(1)'],
      scripts: ['/app.js" onload="alert(2)'],
      preloads: ['/chunk.js" onload="alert(3)'],
      head: '',
    });

    expect(open).toContain('<title>Test &lt;script&gt;</title>');
    expect(open).toContain('content="a&quot;b&lt;c&gt;"');
    expect(open).toContain('href="https://cdn.example.com/a.css&quot; onload=&quot;alert(1)"');
    expect(open).toContain('href="/chunk.js&quot; onload=&quot;alert(3)"');
    expect(close).toContain('src="/app.js&quot; onload=&quot;alert(2)"');
    expect(open).not.toContain('onload="alert');
    expect(close).not.toContain('onload="alert');
  });

  it('escapes closing style tags inside inline styles regardless of case', () => {
    const { open } = documentShell({
      title: 'Styles',
      meta: [],
      styles: [
        'body { color: red; }</style><script>alert(1)</script>',
        'p { color: blue; }</STYLE><img src=x onerror=alert(2)>',
      ],
      scripts: [],
      head: '',
    });

    expect(open).not.toContain('</style><script>');
    expect(open).not.toContain('</STYLE><img');
    expect(open).toContain('<\\/style><script>alert(1)</script>');
    expect(open).toContain('<\\/STYLE><img src=x onerror=alert(2)>');
  });

  it('rejects invalid meta attribute keys while allowing valid HTML attribute names', () => {
    const valid = documentShell({
      title: 'Meta',
      meta: [{ 'http-equiv': 'refresh', 'data-id': '1', 'xml:lang': 'en' }],
      styles: [],
      scripts: [],
      head: '',
    });
    expect(valid.open).toContain('http-equiv="refresh"');
    expect(valid.open).toContain('data-id="1"');
    expect(valid.open).toContain('xml:lang="en"');

    for (const badKey of ['name" onclick="alert(1)', '1invalid', 'foo bar', 'x>y']) {
      expect(() =>
        documentShell({
          title: 'Bad',
          meta: [{ [badKey]: 'value' }],
          styles: [],
          scripts: [],
          head: '',
        }),
      ).toThrow(/Invalid meta attribute name/);
    }
  });
});

describe('parseIncomingUrl', () => {
  it('accepts valid origin-form paths and standard Host headers', () => {
    expect(parseIncomingUrl('/api/hello?a=1', '127.0.0.1:3000')?.href).toBe('http://127.0.0.1:3000/api/hello?a=1');
    expect(parseIncomingUrl('/items', '[::1]:8080')?.hostname).toBe('[::1]');
    expect(parseIncomingUrl('/items', 'example.com:80')?.host).toBe('example.com');
    expect(parseIncomingUrl(undefined, undefined)?.href).toBe('http://localhost/');
  });

  it('accepts RFC 9112 absolute-form targets matching Host and OPTIONS *', () => {
    const httpAbs = parseIncomingUrl('http://127.0.0.1:3000/api/hello?a=1', '127.0.0.1:3000');
    expect(httpAbs?.pathname).toBe('/api/hello');
    expect(httpAbs?.search).toBe('?a=1');

    const httpsAbs = parseIncomingUrl('https://example.com:443/docs?page=2', 'example.com:443');
    expect(httpsAbs?.pathname).toBe('/docs');
    expect(httpsAbs?.search).toBe('?page=2');

    const optStar = parseIncomingUrl('*', '127.0.0.1:3000', 'OPTIONS');
    expect(optStar?.pathname).toBe('/');
    expect(parseIncomingUrl('*', '127.0.0.1:3000', 'GET')).toBeNull();
    expect(parseIncomingUrl('*', '127.0.0.1:3000')).toBeNull();
    expect(parseIncomingUrl('*', 'evil.com/bad', 'OPTIONS')).toBeNull();
  });

  it('rejects protocol-relative and foreign-origin request targets', () => {
    expect(parseIncomingUrl('//evil.com/__vura/action', '127.0.0.1:3000')).toBeNull();
    expect(parseIncomingUrl('/\\evil.com/__vura/action', '127.0.0.1:3000')).toBeNull();
    expect(parseIncomingUrl('http://evil.com/api/hello', '127.0.0.1:3000')).toBeNull();
    expect(parseIncomingUrl('http://127.0.0.1:4000/api/hello', '127.0.0.1:3000')).toBeNull();
    expect(parseIncomingUrl('http://user@127.0.0.1:3000/api/hello', '127.0.0.1:3000')).toBeNull();
  });

  it('rejects malformed Host headers', () => {
    for (const badHost of ['', '   ', 'bad host', 'evil.com/path', 'user@evil.com', 'evil.com?x=1', 'evil.com#a', 'host:notaport']) {
      expect(parseIncomingUrl('/__health', badHost)).toBeNull();
    }
  });
});

describe('startVuraServer HTTP host and target hardening', () => {
  let server: VuraServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('answers 400 on protocol-relative URLs and malformed Host headers without 500ing', async () => {
    server = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [],
      installSignalHandlers: false,
    });

    const ok = await sendRawHttp(
      server.port,
      `GET /__health HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(ok.status).toBe(200);

    const protoRel = await sendRawHttp(
      server.port,
      `GET //evil.com/__health HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protoRel.status).toBe(400);

    const badHost = await sendRawHttp(
      server.port,
      'GET /__health HTTP/1.1\r\nHost: evil.com/injected\r\nConnection: close\r\n\r\n',
    );
    expect(badHost.status).toBe(400);

    const userInfoHost = await sendRawHttp(
      server.port,
      'GET /__health HTTP/1.1\r\nHost: user@evil.com\r\nConnection: close\r\n\r\n',
    );
    expect(userInfoHost.status).toBe(400);

    const absSameHost = await sendRawHttp(
      server.port,
      `GET http://127.0.0.1:${server.port}/__health HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(absSameHost.status).toBe(200);

    const absMismatch = await sendRawHttp(
      server.port,
      `GET http://evil.com/__health HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(absMismatch.status).toBe(400);

    const optionsStar = await sendRawHttp(
      server.port,
      `OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(optionsStar.status).not.toBe(400);
  });
});

describe('timingSafeStringEqual and VURA_TASK_SECRET', () => {
  it('compares secrets safely across equal and unequal lengths', () => {
    expect(timingSafeStringEqual('secret-token-123', 'secret-token-123')).toBe(true);
    expect(timingSafeStringEqual('secret-token-123', 'secret-token-124')).toBe(false);
    expect(timingSafeStringEqual('short', 'much-longer-secret')).toBe(false);
  });

  it('prefers VURA_TASK_SECRET and falls back to THEN_TASK_SECRET', () => {
    expect(
      isTaskAdminRequestAuthorized(
        { authorization: 'Bearer vura-secret' },
        '10.0.0.1',
        { VURA_TASK_SECRET: 'vura-secret', THEN_TASK_SECRET: 'legacy-secret', NODE_ENV: 'production' },
      ),
    ).toBe(true);
    expect(
      isTaskAdminRequestAuthorized(
        { authorization: 'Bearer legacy-secret' },
        '10.0.0.1',
        { VURA_TASK_SECRET: 'vura-secret', THEN_TASK_SECRET: 'legacy-secret', NODE_ENV: 'production' },
      ),
    ).toBe(false);
    expect(
      isTaskAdminRequestAuthorized(
        { authorization: 'Bearer legacy-secret' },
        '10.0.0.1',
        { THEN_TASK_SECRET: 'legacy-secret', NODE_ENV: 'production' },
      ),
    ).toBe(true);
  });
});
