export const page = { mode: 'hybrid' };
export function getStaticPaths() { return { paths: [{ params: { slug: 'welcome' } }] }; }
export default function Post({ params }) { return <main>article:{params.slug}</main>; }
