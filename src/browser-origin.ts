import type { Page } from 'playwright-core';

// Shared by deterministic login and Playwright MCP's --init-page hook.
export default async function restrictOrigin(
  { page }: { page: Page },
  origin = process.env.DEVLOOP_BROWSER_ORIGIN,
) {
  if (!origin || new URL(origin).origin !== origin) throw Error('Expected an exact browser origin.');
  const context = page.context();
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.fallback() : route.abort(),
  );
  // Playwright routes only see the first request of a redirect chain. Chromium
  // pauses every hop on this page, including redirects preserving a POST body.
  const session = await context.newCDPSession(page);
  session.on('Fetch.requestPaused', ({ requestId, request }) => {
    const allowed = URL.parse(request.url)?.origin === origin;
    const resume = allowed
      ? session.send('Fetch.continueRequest', { requestId })
      : session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    void resume.catch(() => page.close().catch(() => undefined));
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
}
