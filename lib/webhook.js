/**
 * Generic HTTP webhook sender for dsh-plugin-task-radar.
 *
 * Bounded by an `.unref()`ed abort timeout, cancels/drains response bodies in
 * `finally` to avoid leaking sockets, and respects an optional lifecycle signal
 * so plugin unload aborts in-flight requests cleanly.
 *
 * ASCII only.
 */

export const WEBHOOK_TIMEOUT_MS = 8000;
export const MAX_CONCURRENT_WEBHOOKS = 4;

function isAllowedWebhookUrl(url) {
  if (typeof url !== 'string' || url === '') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host.startsWith('169.254.') || host.startsWith('::ffff:169.254.') || host.startsWith('::ffff:a9fe:') || /^fe[89ab][0-9a-f]:/.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * POST a JSON notification to a user-supplied URL.
 *
 * `fetchImpl` is injectable so tests never touch the network.
 */
export function createWebhookSender({
  fetchImpl,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_WEBHOOKS,
  signal,
} = {}) {
  const doFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof fetch === 'function' ? fetch : undefined);
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : WEBHOOK_TIMEOUT_MS;
  const cap = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : MAX_CONCURRENT_WEBHOOKS;
  let inFlight = 0;

  return function sendWebhook(ctx, cfg, payload) {
    if (signal && signal.aborted) return false;
    const warn = (message) => {
      try { ctx.logger?.warn?.(message); } catch { /* diagnostics are best effort */ }
    };
    const url = cfg && cfg.webhook ? cfg.webhook.url : '';
    if (!isAllowedWebhookUrl(url)) return false;
    if (doFetch === undefined) {
      warn('task-radar: webhook skipped (no fetch available)');
      return false;
    }
    if (inFlight >= cap) {
      warn('task-radar: webhook skipped (too many concurrent webhook requests)');
      return false;
    }

    const controller = new AbortController();
    const onLifecycleAbort = () => controller.abort();
    if (signal) {
      signal.addEventListener('abort', onLifecycleAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();

    inFlight += 1;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      inFlight = Math.max(0, inFlight - 1);
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onLifecycleAbort);
    };

    try {
      Promise.resolve(doFetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: payload.title,
          body: payload.body,
          location: payload.location || '',
          kind: payload.kind,
          session: payload.session,
          at: payload.at,
        }),
        signal: controller.signal,
      }))
        .then(
          (response) => {
            if (response && typeof response.ok === 'boolean' && response.ok === false) {
              warn('task-radar: webhook responded ' + String(response.status));
            }
            if (response && response.body && typeof response.body.cancel === 'function') {
              return Promise.resolve(response.body.cancel()).catch(() => {});
            }
            return undefined;
          },
          () => {
            if (!signal || !signal.aborted) {
              warn('task-radar: webhook failed');
            }
          },
        )
        .catch(() => { if (!signal?.aborted) warn('task-radar: webhook failed'); })
        .finally(cleanup);
      return true;
    } catch {
      cleanup();
      warn('task-radar: webhook failed');
      return false;
    }
  };
}

const defaultWebhookSender = createWebhookSender();
export function fireWebhook(ctx, cfg, payload) {
  return defaultWebhookSender(ctx, cfg, payload);
}
