# @celsian/vura-compiler-native

Rust compiler prototype for [Vura](https://vura.io) (NAPI-RS), unpublished and source-only.

## What it does

`@celsian/vura-compiler-native` is an SWC AST-based route/page scanner and native file watcher written in Rust via NAPI-RS. It exposes the same API surface as `@celsian/vura-compiler` (`scanRoute`, `transformJsx`, `watchDirectory`). `scanRoute` parses route and page metadata via SWC without evaluating project code; `transformJsx` currently prepends the configured JSX runtime import line for downstream bundlers rather than performing full JSX AST lowering. This package is private and not published to npm (no platform binaries have been released yet). Use `@celsian/vura-compiler` (the pure-JS path) in all current projects.

## Status

Private (`"private": true` in package.json). Source is included in the monorepo for development, unit testing (`cargo test`), and native parity verification. Not available on npm.

## API (for reference)

```ts
import { scanRoute, transformJsx } from '@celsian/vura-compiler-native';

const result = scanRoute(source, 'ts');
const { code } = transformJsx(source, 'what-framework', false);
```

## Documentation

- [JavaScript CLI reference (/reference/cli/)](https://vura.io/reference/cli/)

## License

MIT, and [it will stay MIT](https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md).
