/**
 * Mail HTML arrives allowlist-sanitised by the API. The web adds two layers before it
 * reaches the DOM (no DOMParser: under Trusted Types only Angular's sanitizer may create HTML):
 *
 * 1. Angular's sanitizer (`DomSanitizer.sanitize(SecurityContext.HTML)`) strips scripts,
 *    event handlers, `style` attributes and unsafe URLs. Its output is re-serialised with
 *    every `<`, `>` and `"` inside attribute values entity-encoded.
 * 2. `blockRemoteImages` (below) replaces every `<img>` with a text marker: remote images are
 *    tracking pixels and break the CSP (`img-src 'self' data: blob:`; `blob:` is only for the
 *    attachment previews the app itself creates).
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

export const LINK_HOST_CLASS = 'mail-link-host';
export const LINK_MISMATCH_CLASS = 'mail-link-mismatch';

const URL_LIKE = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$/i;

const bareHost = (host: string): string => host.toLowerCase().replace(/^www\./, '');

/**
 * Links in customer mail open in a new tab without referrer or opener, and show where they
 * really go (review M3): the destination host is appended as text, and a link whose visible
 * text is a URL for a different host is flagged ("text says bank.com, goes to evil.example").
 * DOM methods only (textContent), never HTML strings. Safe to run more than once.
 */
export function hardenLinks(root: HTMLElement): void {
  for (const a of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer nofollow');
    if (a.dataset['hardened']) continue;
    a.dataset['hardened'] = '1';
    let url: URL;
    try {
      url = new URL(a.getAttribute('href') ?? '', 'https://invalid.example');
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      if (url.protocol === 'mailto:') a.title = `Email ${url.pathname}`;
      continue;
    }
    const host = bareHost(url.hostname);
    a.title = `Opens ${host}`;
    const text = (a.textContent ?? '').trim();
    const shown = URL_LIKE.exec(text)?.[1];
    const label = a.ownerDocument.createElement('span');
    label.className = LINK_HOST_CLASS;
    if (shown && bareHost(shown) !== host) {
      a.classList.add(LINK_MISMATCH_CLASS);
      label.classList.add(LINK_MISMATCH_CLASS);
      label.textContent = ` (warning: goes to ${host})`;
    } else if (shown) {
      continue;
    } else {
      label.textContent = ` (${host})`;
    }
    a.after(label);
  }
}
