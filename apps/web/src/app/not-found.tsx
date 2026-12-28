import type { Metadata } from 'next';
import { PageColumn } from '../components/PageColumn.tsx';
import { Link } from '../components/ui/Link.ts';

// The root layout's title template does not reach a file of its own segment: the title in full.
export const metadata: Metadata = { title: { absolute: 'Page not found · AIM' } };

/**
 * A URL no page answers: a 404 in the root layout (no session gate, no top bar). Next's own page
 * has no way back and no <main> for the skip link to go to.
 */
export default function NotFound() {
  return (
    <PageColumn className="py-4">
      <main id="main">
        <h1 className="mb-2 font-semibold">Page not found</h1>
        <p>
          No page at this address. <Link href="/">Dashboard</Link>
        </p>
      </main>
    </PageColumn>
  );
}
