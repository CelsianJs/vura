# @celsian/vura-compiler

Pure-JS static scanner for [Vura](https://vura.io): static route/page config scanning and JSX runtime import prepending.

[![npm version](https://img.shields.io/npm/v/@celsian/vura-compiler)](https://www.npmjs.com/package/@celsian/vura-compiler)

## What it does

`@celsian/vura-compiler` extracts HTTP methods, route config, and page modes without executing app code. Its restricted literal parser accepts strings, finite numbers, booleans, null, arrays, objects, and `as const`, rejecting dynamic expressions with source-located errors. Presentation references such as `styles: [baseStyles]` are omitted from the manifest. `transformJsx` prepends the JSX runtime import line for esbuild/downstream bundlers. Used internally by `@celsian/vura-core`.

## Install

```sh
npm install @celsian/vura-compiler
```

## Example

```ts
import { scanRoute } from '@celsian/vura-compiler';

const result = scanRoute(`
  export const route = { compute: { class: 'dedicated', size: 'large' } };
  export function websocket(peer, req) {}
`, 'ts');
// result.kind === 'hot', result.methods === []
```

## Documentation

- [CLI build reference](/reference/cli/) (https://vura.io/reference/cli/)

## License

MIT, and [it will stay MIT](https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md).
