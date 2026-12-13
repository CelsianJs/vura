import { h, mount, useEffect, useSignal, type VNodeChild } from 'what-framework';

export interface ServerFragmentProps {
  /** Root-relative, same-origin Vura API endpoint. Never put secrets in this URL. */
  src: string;
  /** Part of the public prerendered shell. Remains visible if loading fails. */
  fallback: VNodeChild;
}

// This is a display-only subset of What SSR, not a general HTML insertion API.
// Parse as XML (no HTML error recovery), then construct fresh What nodes. Never
// adopt response nodes, hydrate server event handlers or forward arbitrary props.
const tags = new Set('article section div span p strong em b i small time code pre blockquote h1 h2 h3 h4 h5 h6 ul ol li dl dt dd'.split(' '));
const attributes = new Set(['class', 'title', 'lang', 'dir', 'datetime', 'aria-label']);

function readNode(node: Node): VNodeChild {
  if (node.nodeType === 3) return node.textContent;
  const el = node as Element;
  if (node.nodeType !== 1 || el.namespaceURI || !tags.has(el.tagName)) {
    throw new Error('[vura] Unsupported fragment element.');
  }
  const props: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    if (!attributes.has(attr.name)) throw new Error('[vura] Unsupported fragment attribute.');
    props[attr.name] = attr.value;
  }
  return h(el.tagName, props, Array.from(el.childNodes, readNode));
}

async function fetchFragment(src: string, signal?: AbortSignal) {
  const url = new URL(src, location.origin);
  if (!src.startsWith('/api/') || url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
    throw new Error('[vura] Expected a same-origin /api/ fragment URL.');
  }
  const res = await fetch(url, {
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (!res.ok || res.headers.get('x-vura-fragment') !== '1' ||
      res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/html') {
    throw new Error('[vura] Expected a Vura fragment response.');
  }
  const html = await res.text();
  if (!html.trim() || /<[!?]/.test(html)) throw new Error('[vura] Invalid fragment markup.');
  const doc = new DOMParser().parseFromString(`<fragment>${html}</fragment>`, 'application/xml');
  if (doc.documentElement.tagName !== 'fragment') throw new Error('[vura] Invalid fragment markup.');
  return Array.from(doc.documentElement.childNodes, readNode);
}

/** What renders only the fallback at build time. Hybrid pages load after hydration. */
export function ServerFragment({ src, fallback }: ServerFragmentProps) {
  const content = useSignal<VNodeChild[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchFragment(src, controller.signal).then(nodes => {
      if (!controller.signal.aborted) content.set(nodes);
    }, () => { /* Keep the working fallback on network, HTTP and content errors. */ });
    return () => controller.abort();
  }, []);
  return h('div', { 'data-vura-fragment': src, 'aria-live': 'polite' }, () => content() ?? fallback);
}

/** For non-hydrating static pages only. Return the number of fallbacks replaced. */
export async function loadFragments(root: ParentNode = document): Promise<number> {
  const targets = root.querySelectorAll<HTMLElement>('[data-vura-fragment]');
  const results = await Promise.all(Array.from(targets, async target => {
    const src = target.dataset.vuraFragment!;
    try {
      const nodes = await fetchFragment(src);
      if (target.dataset.vuraFragment !== src) return false;
      mount(nodes, target);
      delete target.dataset.vuraFragment;
      return true;
    } catch {
      return false;
    }
  }));
  return results.filter(Boolean).length;
}
