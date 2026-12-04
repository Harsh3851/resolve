// Cloudflare Pages turns the <link rel="preload|preconnect|modulepreload"> elements of an HTML
// file into an HTTP `Link` header (Early Hints). A browser resolves a header's targets against
// the URL it requested and ignores the document's <base href>, so a relative href
// ("chunk-X.js") that is right inside index.html points at /auth/chunk-X.js when index.html is
// served for the deep link /auth/login, and the SPA fallback answers that with HTML.
// The production build therefore emits root-absolute hrefs (apps/web/angular.json, deployUrl).

const HINT_RELS = new Set(['preload', 'preconnect', 'modulepreload']);

const attribute = (tag, name) =>
  new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')
    .exec(tag)
    ?.slice(1)
    .find((v) => v !== undefined);

/**
 * The `Link` header value Cloudflare Pages derives from an HTML document (hrefs verbatim), or
 * null when the document has no preload, preconnect or modulepreload link.
 */
export function linkHeaderFromHtml(html) {
  const parts = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = attribute(tag, 'rel')?.toLowerCase();
    const href = attribute(tag, 'href');
    if (!rel || !href || !HINT_RELS.has(rel)) continue;
    const as = attribute(tag, 'as');
    parts.push(`<${href}>; rel="${rel}"${as ? `; as=${as}` : ''}`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

/** The targets of a `Link` header value, in order. */
export function linkTargets(header) {
  return [...(header ?? '').matchAll(/<([^>]*)>/g)].map((m) => m[1]);
}

/** Targets that depend on the requested path: neither root-absolute nor a full URL. */
export function relativeLinkTargets(header) {
  return linkTargets(header).filter((t) => !/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(t));
}
