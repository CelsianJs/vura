/**
 * `/stats` — a second client page.
 */
import { useSignal } from 'what-framework';

export const page = {
  mode: 'client' as const,
  title: 'Pages App — Stats',
  imagePreloads: [{
    srcset: '/stats-480.webp 480w, /stats.webp?v=1&size=960 960w',
    sizes: '(min-width: 960px) 960px, 100vw',
    media: '(min-width: 768px)',
  }],
};

export default function StatsPage() {
  const online = useSignal(1);
  return (
    <div class="stats">
      <h1>Live Stats</h1>
      <p>{() => `online: ${online()}`}</p>
    </div>
  );
}
