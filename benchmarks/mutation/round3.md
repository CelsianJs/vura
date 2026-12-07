# Mutation sweep, round 3

Method: the round 2 blind grader's (`mut.mjs`). For each site, one small
mutation is written into the source, then only the test files of the same
package that import the mutated module are run (`vitest run` on those files,
4 workers, `nice -n 19`, `VURA_API_URL=http://127.0.0.1:9`). A non-zero exit
is "killed". The file is restored and `git diff` is checked empty before the
next site. No mutation was committed.

"Before" is the tree at `803a905` (head of `candidate/vura-round3`), without
this branch's tests. "After" is the same mutation re-run with this branch's tests. Each
new test was confirmed to fail with its mutation (the failing test names were
read from the run output) and to pass without it.

## Totals

| | Sites |
|---|---|
| Run | 109 |
| Killed before | 65 (60%) |
| Survived before | 44, of which 7 had no test file importing the module |
| Killed after | 109 (100%) |
| Judged equivalent | 0 |

Sites in code that round 2 or round 3 added or changed (`git diff 1c836e7..HEAD -- packages`):
security headers (SH, SV22, SV23, BD1, BD2, CFW, LMB, AP), static serving (SV1 to SV17, SV24),
the access log (SV18 to SV21), logger redaction (LG), the verified session (SC, CH, AU, AC1, AC2, VA),
`vura mcp` (CL5 to CL12), CLI flag and subcommand checks (CL1 to CL4), `tasks list --json` (CL13),
config checks (CF), the generated entries (BD), ranking (MT1, MT5). That is well over 20.

## Sites

| Id | Site | Mutation | Tests run (before) | Before | Now killed by |
|---|---|---|---|---|---|
| SH1 | `packages/core/src/security-headers.ts:69` | security.headers false no longer turns defaults off | security-headers.test.ts | killed |  |
| SH2 | `packages/core/src/security-headers.ts:72` | override names not lowercased in merge | security-headers.test.ts | killed |  |
| SH3 | `packages/core/src/security-headers.ts:75` | removed (false) defaults still listed | security-headers.test.ts | killed |  |
| SH4 | `packages/core/src/security-headers.ts:88` | setSecurityHeaders overwrites app header | security-headers.test.ts | killed |  |
| SH5 | `packages/core/src/security-headers.ts:103` | withSecurityHeaders overwrites app header | security-headers.test.ts | killed |  |
| SH6 | `packages/core/src/security-headers.ts:109` | immutable Response returned without headers | security-headers.test.ts | killed |  |
| SH7 | `packages/core/src/security-headers.ts:140` | inlined withSecurityHeaderRecord overwrites app header | security-headers.test.ts | survived | killed by `core/test/security-headers.test.ts` › withSecurityHeaderRecord keeps an app header whatever its case, and adds the rest |
| SH8 | `packages/core/src/security-headers.ts:139` | inlined record check case-sensitive | security-headers.test.ts | survived | killed by `core/test/security-headers.test.ts` › withSecurityHeaderRecord keeps an app header whatever its case, and adds the rest |
| SH9 | `packages/core/src/security-headers.ts:57` | config value newline (header injection) accepted | security-headers.test.ts | survived | killed by `core/test/security-headers.test.ts` › checkSecurityConfig rejects %j naming the key (new bare \n, \r and \0 cases) |
| SH10 | `packages/core/src/security-headers.ts:53` | invalid header name accepted | security-headers.test.ts | killed |  |
| SC1 | `packages/core/src/signed-cookie.ts:237` | session size cap off by one (> to >=) | read-session.test.ts, signed-cookie.test.ts | survived | killed by `core/test/signed-cookie.test.ts` › verifySessionCookie reads a cookie of exactly MAX_SESSION_COOKIE_BYTES and refuses one byte more |
| SC2 | `packages/core/src/signed-cookie.ts:237` | session size cap dropped | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC3 | `packages/core/src/signed-cookie.ts:185` | signature length check dropped | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC4 | `packages/core/src/signed-cookie.ts:188` | signature compare keeps only the last char | read-session.test.ts, signed-cookie.test.ts | survived | killed by `core/test/signed-cookie.test.ts` › accepts its own signature and rejects every neighbour of it (every position); refuses a signature tampered with anywhere, not only at the end |
| SC5 | `packages/core/src/signed-cookie.ts:248` | array session payload accepted | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC6 | `packages/core/src/signed-cookie.ts:222` | prototype keys copied into session data | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC7 | `packages/core/src/signed-cookie.ts:220` | session data gets Object prototype | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC8 | `packages/core/src/signed-cookie.ts:313` | Secure default flipped | read-session.test.ts, signed-cookie.test.ts | killed |  |
| SC9 | `packages/core/src/signed-cookie.ts:262` | control char boundary 0x1f excluded | read-session.test.ts, signed-cookie.test.ts | survived | killed by `core/test/signed-cookie.test.ts` › refuses names and attributes that would inject a header (new \x1f and \x7f cases) |
| SC10 | `packages/core/src/signed-cookie.ts:304` | cookie path with ; accepted | read-session.test.ts, signed-cookie.test.ts | killed |  |
| CH1 | `packages/core/src/cookie-header.ts:24` | __proto__ cookie name accepted | (none import the module) | survived (no test imports it) | killed by `core/test/cookie-header.test.ts (new)` › never carries a prototype key onto the jar |
| CH2 | `packages/core/src/cookie-header.ts:20` | split at last = (values with =) | (none import the module) | survived (no test imports it) | killed by `core/test/cookie-header.test.ts (new)` › keeps everything after the first = in a value |
| CH3 | `packages/core/src/cookie-header.ts:53` | array cookie header keeps only first entry | (none import the module) | survived (no test imports it) | killed by `core/test/cookie-header.test.ts (new)` › joins a repeated cookie header, so no entry is lost |
| CH4 | `packages/core/src/cookie-header.ts:29` | malformed escape drops the cookie value | (none import the module) | survived (no test imports it) | killed by `core/test/cookie-header.test.ts (new)` › keeps the raw value of a malformed escape and decodes a good one |
| SV1 | `packages/core/src/runtime/server.ts:160` | traversal guard accepts sibling dir sharing the prefix (drop + sep) | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/static-precompressed.test.ts` › refuses a symlink into a sibling directory whose name starts with the static dir name |
| SV2 | `packages/core/src/runtime/server.ts:395` | public/ gets index.html fallback (index > 0 to >= 0) | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV3 | `packages/core/src/runtime/server.ts:191` | q=0 refused encoding still served | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV4 | `packages/core/src/runtime/server.ts:190` | Accept-Encoding wildcard ignored | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV5 | `packages/core/src/runtime/server.ts:285` | tie between q-values picks the later encoding, not br | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV6 | `packages/core/src/runtime/server.ts:230` | precompressed copy older than the file is served | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV7 | `packages/core/src/runtime/server.ts:228` | precompressed copy symlink guard dropped | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/static-precompressed.test.ts` › skips only the copy that links outside, and still sends the gzip copy beside it |
| SV8 | `packages/core/src/runtime/server.ts:223` | variant cache ignores mtime | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV9 | `packages/core/src/runtime/server.ts:261` | openCopy skips the size/mtime recheck | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV10 | `packages/core/src/runtime/server.ts:255` | openCopy follows symlinks for direct copies | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/static-precompressed.test.ts` › refuses a copy swapped for a symlink to a file of the same size and mtime |
| SV11 | `packages/core/src/runtime/server.ts:307` | If-None-Match: * no longer matches | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV12 | `packages/core/src/runtime/server.ts:309` | If-None-Match strong compare (weak W/ prefix not stripped) | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV13 | `packages/core/src/runtime/server.ts:314` | If-Modified-Since boundary <= to < | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV14 | `packages/core/src/runtime/server.ts:296` | ETag no longer distinct per encoding | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV15 | `packages/core/src/runtime/server.ts:341` | existing Vary replaced instead of extended | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/static-precompressed.test.ts` › extends a Vary already on the response instead of replacing it |
| SV16 | `packages/core/src/runtime/server.ts:393` | public/ ignores static.publicCacheControl | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV17 | `packages/core/src/runtime/server.ts:389` | middleware-matched static reply cacheable (private dropped) | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/runtime-server.test.ts` › sends the security headers on every reply, lets middleware replace one, and keeps its static replies private |
| SV18 | `packages/core/src/runtime/server.ts:73` | VURA_ACCESS_LOG case-sensitive | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV19 | `packages/core/src/runtime/server.ts:92` | access log trusts any x-request-id (log injection) | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV20 | `packages/core/src/runtime/server.ts:94` | access log keeps the query string | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV21 | `packages/core/src/runtime/server.ts:96` | aborted request logged with its status, not 499 | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| SV22 | `packages/core/src/runtime/server.ts:876` | middleware value for a security header no longer replaces the default | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/runtime-server.test.ts` › sends the security headers on every reply, lets middleware replace one, and keeps its static replies private |
| SV23 | `packages/core/src/runtime/server.ts:642` | security headers not applied by the Node server | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | survived | killed by `core/test/runtime-server.test.ts` › sends the security headers on every reply, lets middleware replace one, and keeps its static replies private |
| SV24 | `packages/core/src/runtime/server.ts:369` | 12-hex hashed bundle no longer immutable | access-log.test.ts, hot-routes.test.ts, runtime-server.test.ts, runtime-tasks.test.ts, static-fs-calls.test.ts, static-precompressed.test.ts, task-steps.test.ts | killed |  |
| AC1 | `packages/core/src/runtime/actions.ts:249` | 64-hex CSRF cookie format check dropped | actions.test.ts | killed |  |
| AC2 | `packages/core/src/runtime/actions.ts:149` | CSRF token regex end anchor dropped | actions.test.ts | survived | killed by `core/test/actions.test.ts` › rejects a token with anything after its 64 hex digits, even when the header repeats it |
| AC3 | `packages/core/src/runtime/actions.ts:170` | timingSafeEqual length check dropped (prefix header accepted) | actions.test.ts | survived | killed by `core/test/actions.test.ts` › compares tokens without an early exit (new prefix cases); rejects a header that is only a prefix of the cookie token |
| AC4 | `packages/core/src/runtime/actions.ts:190` | request with neither Sec-Fetch-Site nor Origin accepted | actions.test.ts | killed |  |
| AC5 | `packages/core/src/runtime/actions.ts:192` | Origin compare ignores port (host to hostname) | actions.test.ts | survived | killed by `core/test/actions.test.ts` › counts the port as part of the origin |
| AC6 | `packages/core/src/runtime/actions.ts:271` | argument size boundary > to >= | actions.test.ts | survived | killed by `core/test/actions.test.ts` › accepts an argument list exactly at maxBodyBytes and refuses one byte more |
| AC7 | `packages/core/src/runtime/actions.ts:266` | non-array args accepted | actions.test.ts | killed |  |
| AU1 | `packages/core/src/auth.ts:100` | secret length boundary < to <= | auth.test.ts, read-session.test.ts | killed |  |
| AU2 | `packages/core/src/auth.ts:206` | unchanged session still emits Set-Cookie | auth.test.ts, read-session.test.ts | killed |  |
| AU3 | `packages/core/src/auth.ts:150` | readSession ignores a custom cookie name | auth.test.ts, read-session.test.ts | killed |  |
| AU4 | `packages/core/src/auth.ts:189` | session cookie Path=/ default dropped | auth.test.ts, read-session.test.ts | killed |  |
| AU5 | `packages/core/src/auth.ts:147` | readSession secret check dropped | auth.test.ts, read-session.test.ts | killed |  |
| VA1 | `packages/core/src/validation.ts:432` | inlined validateRequest passes a request with one failing target | task-input-schema.test.ts, validation.test.ts | survived | killed by `core/test/validation.test.ts` › VALIDATE_REQUEST_SOURCE refuses a request when a single target fails, and attaches nothing |
| VA2 | `packages/core/src/validation.ts:425` | inlined validateRequest leaves raw query in req.query | task-input-schema.test.ts, validation.test.ts | survived | killed by `core/test/validation.test.ts` › VALIDATE_REQUEST_SOURCE replaces query and params with the coerced output |
| VA3 | `packages/core/src/validation.ts:430` | inlined validateRequest drops coerced params | task-input-schema.test.ts, validation.test.ts | survived | killed by `core/test/validation.test.ts` › VALIDATE_REQUEST_SOURCE replaces query and params with the coerced output |
| LG1 | `packages/core/src/logger.ts:242` | cookie field no longer redacted | access-log.test.ts, errors.test.ts, hooks.test.ts, logger.test.ts | killed |  |
| LG2 | `packages/core/src/logger.ts:242` | redaction case-sensitive | access-log.test.ts, errors.test.ts, hooks.test.ts, logger.test.ts | killed |  |
| LG3 | `packages/core/src/logger.ts:226` | pretty format skips redaction | access-log.test.ts, errors.test.ts, hooks.test.ts, logger.test.ts | killed |  |
| MT1 | `packages/core/src/match.ts:112` | more static segments rank a catch-all later | match.test.ts | killed |  |
| MW1 | `packages/core/src/runtime/middleware.ts:157` | matcher end anchor dropped (prefix match) | middleware.test.ts, read-session.test.ts | killed |  |
| MW2 | `packages/core/src/runtime/middleware.ts:238` | internal /_then and /__vura paths run middleware | middleware.test.ts, read-session.test.ts | killed |  |
| MW3 | `packages/core/src/runtime/middleware.ts:154` | catch-all matcher no longer matches its bare prefix | middleware.test.ts, read-session.test.ts | killed |  |
| CF1 | `packages/core/src/config.ts:113` | bodyLimit 0 (limit off) rejected (< 0 to <= 0) | public-cache-control.test.ts, smoke-build.test.ts, task-entry.test.ts | survived | killed by `core/test/api-body-limit.test.ts` › checkBodyLimit accepts unset, 0 (no limit) and any whole number of bytes |
| CF2 | `packages/core/src/config.ts:113` | fractional bodyLimit accepted | public-cache-control.test.ts, smoke-build.test.ts, task-entry.test.ts | survived | killed by `core/test/api-body-limit.test.ts` › checkBodyLimit rejects %j naming the key |
| CF3 | `packages/core/src/config.ts:130` | publicCacheControl with a newline accepted | public-cache-control.test.ts, smoke-build.test.ts, task-entry.test.ts | survived | killed by `core/test/public-cache-control.test.ts` › static.publicCacheControl rejects %j naming the key (new bare \n, \r and \0 cases) |
| BD1 | `packages/core/src/build.ts:510` | generated function entry fetch skips security headers | build.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | killed |  |
| BD2 | `packages/core/src/build.ts:544` | generated task entry JSON reply skips security headers | build.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | survived | killed by `core/test/task-entry.test.ts` › rejects non-POST with 405 and oversized bodies with 413 (now asserts the security headers) |
| CP1 | `packages/compiler/src/index.ts:678` | getServerData page without mode becomes static | scanner.test.ts | killed |  |
| CP2 | `packages/compiler/src/index.ts:232` | spread in route config no longer refused by name | scanner.test.ts | killed |  |
| CL1 | `packages/cli/src/usage.ts:143` | single-dash unknown flag accepted | index.test.ts, json-output.test.ts, mcp.test.ts | survived | killed by `cli/test/index.test.ts` › refuses single-dash flags a command does not take, but not a bare - |
| CL2 | `packages/cli/src/usage.ts:150` | --flag=value hint dropped | index.test.ts, json-output.test.ts, mcp.test.ts | killed |  |
| CL3 | `packages/cli/src/usage.ts:174` | flag in subcommand position not reported as missing subcommand | index.test.ts, json-output.test.ts, mcp.test.ts | survived | killed by `cli/test/index.test.ts` › treats a flag where the subcommand belongs as a missing subcommand |
| CL4 | `packages/cli/src/usage.ts:175` | unknown subcommand accepted | index.test.ts, json-output.test.ts, mcp.test.ts | killed |  |
| CL5 | `packages/cli/src/commands/mcp.ts:159` | one extra tool argument accepted (> 0 to > 1) | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › refuses a single argument a tool does not take, before running anything |
| CL6 | `packages/cli/src/commands/mcp.ts:154` | array tool arguments not refused with -32602 | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › uses the JSON-RPC error codes: -32600 invalid request, -32601 unknown method, -32602 bad params |
| CL7 | `packages/cli/src/commands/mcp.ts:37` | read-only tools not annotated read-only | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › marks every tool but vura_build read-only and non-destructive |
| CL8 | `packages/cli/src/commands/mcp.ts:192` | jsonrpc 2.0 check dropped | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › uses the JSON-RPC error codes: -32600 invalid request, -32601 unknown method, -32602 bad params |
| CL9 | `packages/cli/src/commands/mcp.ts:199` | requested protocol version ignored | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › answers a supported older protocol version with that version, and an unknown one with the newest |
| CL10 | `packages/cli/src/commands/mcp.ts:223` | RpcError code lost (always -32603) | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › uses the JSON-RPC error codes: -32600 invalid request, -32601 unknown method, -32602 bad params |
| CL11 | `packages/cli/src/commands/mcp.ts:166` | vura_help accepts inherited names like toString | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › vura_help refuses names that exist only on Object.prototype |
| CL12 | `packages/cli/src/commands/mcp.ts:152` | unknown tool not refused | mcp.test.ts | survived | killed by `cli/test/mcp-protocol.test.ts (new)` › uses the JSON-RPC error codes: -32600 invalid request, -32601 unknown method, -32602 bad params |
| CL13 | `packages/cli/src/commands/tasks.ts:42` | tasks list --json omits schedule for unscheduled tasks | tasks-command.test.ts | killed |  |
| AP1 | `packages/core/src/adapter-pages.ts:314` | _headers names compared case-sensitively (project X-Frame-Options duplicated) | (none import the module) | survived (no test imports it) | killed by `core/test/asset-security-headers.test.ts (new)` › leaves a header the project names in any case, and starts its rule after a blank line |
| AP2 | `packages/core/src/adapter-pages.ts:320` | default block glued to the project's last rule (no blank line) | (none import the module) | survived (no test imports it) | killed by `core/test/asset-security-headers.test.ts (new)` › leaves a header the project names in any case, and starts its rule after a blank line |
| AP3 | `packages/core/src/adapter-pages.ts:317` | empty /* block written when the project names every header | (none import the module) | survived (no test imports it) | killed by `core/test/asset-security-headers.test.ts (new)` › writes nothing when the project already names every default |
| CFW1 | `packages/adapter-cloudflare/src/index.ts:608` | Cloudflare runtime handler skips security headers | adapter.test.ts, artifact.test.ts, cookie-session.test.ts, global-hooks.test.ts, on-response-errors.test.ts, pages.test.ts, security-headers.test.ts, stale-route-pruning.test.ts | killed |  |
| CFW2 | `packages/adapter-cloudflare/src/index.ts:547` | generated Worker fetch skips security headers | adapter.test.ts, artifact.test.ts, cookie-session.test.ts, global-hooks.test.ts, on-response-errors.test.ts, pages.test.ts, security-headers.test.ts, stale-route-pruning.test.ts | killed |  |
| LMB1 | `packages/adapter-lambda/src/index.ts:292` | createLambdaHandler skips security headers | adapter.test.ts, artifact.test.ts, asset-caching.test.ts, cookie-session.test.ts, global-hooks.test.ts, on-response-errors.test.ts, pages.test.ts, security-headers.test.ts | killed |  |
| LMB2 | `packages/adapter-lambda/src/index.ts:701` | generated Lambda API handler skips security headers | adapter.test.ts, artifact.test.ts, asset-caching.test.ts, cookie-session.test.ts, global-hooks.test.ts, on-response-errors.test.ts, pages.test.ts, security-headers.test.ts | killed |  |
| LMB3 | `packages/adapter-lambda/src/index.ts:976` | generated Lambda pages handler skips security headers | adapter.test.ts, artifact.test.ts, asset-caching.test.ts, cookie-session.test.ts, global-hooks.test.ts, on-response-errors.test.ts, pages.test.ts, security-headers.test.ts | killed |  |
| BD3 | `packages/core/src/build.ts:391` | generated routeParams accepts extra trailing segments | build.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | survived | killed by `core/test/build.test.ts` › hands the handler params only for a path the pattern matches exactly |
| BD4 | `packages/core/src/build.ts:388` | generated routeParams ignores a static segment mismatch | build.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | survived | killed by `core/test/build.test.ts` › hands the handler params only for a path the pattern matches exactly |
| ER1 | `packages/core/src/errors.ts:121` | production error body carries stack and details | actions.test.ts, enqueue.test.ts, errors.test.ts, hooks.test.ts, reported-errors.test.ts | killed |  |
| MF1 | `packages/core/src/manifest.ts:173` | _private directories scanned as routes | build.test.ts, hot-routes.test.ts, manifest-contract.test.ts, manifest.test.ts, match.test.ts, named-catchall-streaming.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, reported-errors.test.ts, scanner-pattern-parity.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | survived | killed by `core/test/manifest.test.ts` › skips _-prefixed directories, so private components and helpers never become routes |
| MF2 | `packages/core/src/manifest.ts:126` | [...rest] not turned into a catch-all | build.test.ts, hot-routes.test.ts, manifest-contract.test.ts, manifest.test.ts, match.test.ts, named-catchall-streaming.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, reported-errors.test.ts, scanner-pattern-parity.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | killed |  |
| MF3 | `packages/core/src/manifest.ts:129` | route groups kept in the URL | build.test.ts, hot-routes.test.ts, manifest-contract.test.ts, manifest.test.ts, match.test.ts, named-catchall-streaming.test.ts, node-manifest-reader.test.ts, on-response-errors.test.ts, production-static-smoke.test.ts, public-cache-control.test.ts, reported-errors.test.ts, scanner-pattern-parity.test.ts, security-headers.test.ts, server-entry-runtime.test.ts, server-pages.test.ts, smoke-build.test.ts, stale-output-pruning.test.ts, task-entry.test.ts | killed |  |
| PG1 | `packages/core/src/runtime/pages.ts:450` | page that read the request is not marked private | named-catchall-streaming.test.ts, read-session.test.ts, runtime-cache-privacy.test.ts, runtime-pages.test.ts, streaming-ssr.test.ts | killed |  |
| MT2 | `packages/core/src/match.ts:55` | a :param matches across slashes | match.test.ts | killed |  |
| MT3 | `packages/core/src/match.ts:69` | dot in a pattern not escaped | match.test.ts | killed |  |
| MT4 | `packages/core/src/match.ts:79` | route regex end anchor dropped | match.test.ts | killed |  |
| MT5 | `packages/core/src/match.ts:112` | more params before a catch-all rank it earlier | match.test.ts | killed |  |

## Sites only reached through `dist/`

`mcp.test.ts` drives the built CLI (`bin.js` to `dist/`), and the Cloudflare
adapter tests reach `core/src/adapter-pages.ts` through core's `dist/`. The
grader's method does not rebuild, so those mutants survived above. Re-run with
`pnpm build` after writing the mutant (and again after restoring it), the
existing tests kill 7 of 11:

| Id | Site | Tests run | With a rebuild |
|---|---|---|---|
| CL5 | `packages/cli/src/commands/mcp.ts:159` | mcp.test.ts | killed |
| CL6 | `packages/cli/src/commands/mcp.ts:154` | mcp.test.ts | survived |
| CL7 | `packages/cli/src/commands/mcp.ts:37` | mcp.test.ts | killed |
| CL8 | `packages/cli/src/commands/mcp.ts:192` | mcp.test.ts | killed |
| CL9 | `packages/cli/src/commands/mcp.ts:199` | mcp.test.ts | survived |
| CL10 | `packages/cli/src/commands/mcp.ts:223` | mcp.test.ts | killed |
| CL11 | `packages/cli/src/commands/mcp.ts:166` | mcp.test.ts | survived |
| CL12 | `packages/cli/src/commands/mcp.ts:152` | mcp.test.ts | killed |
| AP1 | `packages/core/src/adapter-pages.ts:314` | security-headers.test.ts, pages.test.ts | killed |
| AP2 | `packages/core/src/adapter-pages.ts:320` | security-headers.test.ts, pages.test.ts | killed |
| AP3 | `packages/core/src/adapter-pages.ts:317` | security-headers.test.ts, pages.test.ts | survived |

`mcp-protocol.test.ts` and `asset-security-headers.test.ts` now import the
source directly, so every one of these is killed without a build.

## After #201 and #202

VA1 to VA3 above ran on the generated validator at `803a905`. #201 replaced it with one that answers the Node server's body, and #202 made the path join safe for symbols. The same runner, on the merged branch:

| Id | Site | Mutation | Tests run | Result | Killed by |
|---|---|---|---|---|---|
| VA1b | `packages/core/src/validation.ts:433` | generated validateRequest lets a failing body through | task-input-schema, validation, validation-parity, validation-zod4 | killed | validation-parity (3 tests), validation (2 tests) |
| VA2b | `packages/core/src/validation.ts:443` | generated validateRequest leaves raw query in req.query | same | killed | validation › replaces query and params with the coerced output |
| VA3b | `packages/core/src/validation.ts:448` | generated validateRequest drops coerced params | same | killed | validation › replaces query and params with the coerced output |
| VA5b | `packages/core/src/validation.ts:370` | issue path joined without `String()`, so a symbol segment throws | same | killed | validation-zod4 › reports a symbol path segment instead of throwing |

A fifth site (params checked before query) was not run: its search string occurs twice in the file. Totals after the merge: 113 sites run, 113 killed.

## Reproduce

`round3-sites.json` holds every site (`find` and `replace` strings) and
`run.mjs` is the runner: `node benchmarks/mutation/run.mjs . benchmarks/mutation/round3-sites.json out.jsonl [ids]`.
Run `pnpm build` first. For the rebuild variants above, give a site
`"build": true` and a `"tests"` list; the runner then rebuilds before the tests and
again after restoring the file.

## Independent round 3 review follow-up

The four matched substitutions below now fail in the grader's original
targeted suites. Each unmodified suite passed on Node 22.23.5. Each source
file was restored byte for byte after its mutation.

| Substitution | Test that fails |
|---|---|
| Remove `OPTIONS` from the API scanner | `compiler/test/scanner.test.ts`, detects HTTP method exports |
| Let inference overwrite explicit static mode | `core/test/manifest.test.ts`, keeps an explicitly static page with a loader static |
| Log 400 through 403 at info level | `core/test/logger.test.ts`, logs a warning for HTTP 400, 401, 402 and 403 |
| Require streaming only when the API config explicitly says false | `contract/test/manifest.test.ts`, derives API streaming for streaming=true and streaming=false |

The fifth substitution changed the default memory capacity from 1,000 to 1
on the `max` key. What ISR 0.15 declares that key but reads `maxEntries` at
runtime, so changing `max` alone cannot change eviction. The new configured
capacity test failed on the reviewed source with three entries retained at
a capacity of two. After correcting the option, the default capacity test
failed when the effective default was changed to one and passed when it
was restored to 1,000. The same test covers disabling storage with zero.
