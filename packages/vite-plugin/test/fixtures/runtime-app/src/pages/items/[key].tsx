import { readFileSync } from 'node:fs';
export const page = { mode: 'hybrid' };
export function getStaticPaths() {
  return { paths: [{ params: { key: readFileSync('build-only.key', 'utf8') } }] };
}
export default function Item({params}) { return <p>item:{params.key}</p>; }
