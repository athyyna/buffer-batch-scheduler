/* Buffer CORS proxy — Cloudflare Worker
 *
 * Buffer's API does not send CORS headers and its docs say API calls should
 * be made from a server, not a browser. This tiny Worker is that server: the
 * scheduler page sends requests here, the Worker forwards them to Buffer and
 * adds the CORS headers the browser needs.
 *
 * SECURITY:
 * - The Buffer API key is supplied by the browser on every request and is
 *   forwarded as-is. It is never stored, logged, or hard-coded here.
 * - Only the scheduler's own origin may use this proxy.
 * - Only three Buffer endpoints are reachable through it; everything else 404s.
 *
 * Deploy: Cloudflare dashboard -> Workers & Pages -> Create -> Worker,
 * paste this file, Deploy. Then paste the worker URL (https://...workers.dev)
 * into the scheduler's Setup tab under "Proxy URL".
 */

const ALLOWED_ORIGINS = new Set([
  'https://athyyna.github.io',
]);

const ROUTES = new Map([
  ['/graphql', 'https://api.buffer.com'],
  ['/uploads/url', 'https://uploads.buffer.com/uploads/url'],
  ['/uploads', 'https://uploads.buffer.com/uploads'],
]);

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Tus-Resumable, Upload-Length, Upload-Metadata, Upload-Offset',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  // Local testing only.
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (url.pathname === '/' && request.method === 'GET') {
      return new Response('Buffer proxy is running. POST /graphql, /uploads/url or /uploads.\n', {
        headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
      });
    }

    if (!isAllowedOrigin(origin)) {
      return new Response('Origin not allowed', { status: 403 });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const upstream = ROUTES.get(url.pathname);
    if (!upstream || request.method !== 'POST') {
      return new Response('Not found', {
        status: 404,
        headers: corsHeaders(origin),
      });
    }

    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Missing Bearer API key' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }

    const headers = new Headers();
    headers.set('Authorization', auth);
    for (const name of ['Content-Type', 'Tus-Resumable', 'Upload-Length', 'Upload-Metadata', 'Upload-Offset']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(upstream, {
        method: 'POST',
        headers,
        body: request.body,
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Proxy could not reach Buffer: ' + e.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
      });
    }

    const responseHeaders = new Headers(corsHeaders(origin));
    const contentType = upstreamResponse.headers.get('Content-Type');
    if (contentType) responseHeaders.set('Content-Type', contentType);
    responseHeaders.set('Cache-Control', 'no-store');

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
  },
};
