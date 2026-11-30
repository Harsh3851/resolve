/**
 * Mail HTML arrives allowlist-sanitised by the API. The web adds two layers before it
 * reaches the DOM (no DOMParser: under Trusted Types only Angular's sanitizer may create HTML):
 *
 * 1. Angular's sanitizer (`DomSanitizer.sanitize(SecurityContext.HTML)`) strips scripts,
 *    event handlers, `style` attributes and unsafe URLs. Its output is re-serialised with
 *    every `<`, `>` and `"` inside attribute values entity-encoded.
 * 2. `blockRemoteImages` (below) replaces every `<img>` with a text marker: remote images are
 *    tracking pixels and break the CSP (`img-src 'self' data:`).
 *
 * Because of (1), a simple tag pattern is exact here: an attribute value cannot contain `>`.
 */
const IMG_TAG = /<img\b[^>]*>/gi;
const ALT = /\balt="([^"]*)"/i;

export const BLOCKED_IMAGE_CLASS = 'mail-img-blocked';

export function blockRemoteImages(sanitised: string): string {
  return sanitised.replace(IMG_TAG, (tag) => {
    const alt = ALT.exec(tag)?.[1]?.trim();
    // `alt` stays entity-encoded exactly as the sanitizer wrote it.
    const label = alt ? `Image: ${alt}` : 'Image';
    return `<span class="${BLOCKED_IMAGE_CLASS}">[${label}]</span>`;
  });
}

/** Links in customer mail open in a new tab without referrer or opener. */
export function hardenLinks(root: HTMLElement): void {
  for (const a of Array.from(root.querySelectorAll('a[href]'))) {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer nofollow');
  }
}
