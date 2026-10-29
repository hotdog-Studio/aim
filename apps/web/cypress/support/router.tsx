import type { ReactElement, ReactNode } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';

/**
 * A stand-in for the App Router: `refresh` is a stub aliased `@refresh`, the navigations are bare
 * stubs. Create it inside a test (it makes Cypress stubs) and keep it for every render of that test.
 */
export function stubRouter(): AppRouterInstance {
  return {
    back: cy.stub(),
    forward: cy.stub(),
    refresh: cy.stub().as('refresh'),
    push: cy.stub(),
    replace: cy.stub(),
    prefetch: cy.stub(),
    bfcacheId: '_b_0_',
  };
}

/** `children` under `router`: `useRouter` throws outside an App Router, which a component test does not have. */
export function WithRouter({ router, children }: Readonly<{ router: AppRouterInstance; children: ReactNode }>): ReactElement {
  return <AppRouterContext.Provider value={router}>{children}</AppRouterContext.Provider>;
}
