import { type Identity, WidgetApi } from './api.js';
import { ChatWidget } from './ui.js';

/*
 * Embed entry point:
 *   <script src="https://<host>/widget.js" data-workspace-key="rs_pk_..." async></script>
 * Optional: data-api (API origin; default = the script's own origin), data-user-email,
 * data-user-name and data-user-signature (identity verification), and the test-only
 * data-test-open-shadow="1" (open shadow root so end-to-end tests can query it; honoured only
 * by the WIDGET_E2E=1 test build). data-user-expires: Unix seconds of an expiring signature.
 * Exposes window.Resolve = { open(), close(), identify({ email, name?, signature, expires? }),
 * reset() }. See docs/widget-embed.md (host-page security).
 */

interface ResolveGlobal {
  open(): void;
  close(): void;
  identify(identity: Identity | undefined): void;
  /** Forget the visitor session (call it when the host page signs its user out). */
  reset(): void;
  readonly loaded: true;
}

declare global {
  interface Window {
    Resolve?: ResolveGlobal;
  }
}

/** Set by the build: true only for the end-to-end test bundle (WIDGET_E2E=1). */
declare const __RESOLVE_E2E__: boolean | undefined;

const KEY_RE = /^rs_pk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{22}$/;

function findScript(doc: Document): HTMLScriptElement | null {
  const current = doc.currentScript;
  if (current instanceof HTMLScriptElement && current.dataset['workspaceKey']) return current;
  return doc.querySelector<HTMLScriptElement>('script[data-workspace-key]');
}

function apiBase(script: HTMLScriptElement): string | null {
  const raw = script.dataset['api'] ?? script.src;
  try {
    const url = new URL(raw, script.ownerDocument.baseURI);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function identityFrom(script: HTMLScriptElement): Identity | undefined {
  const email = script.dataset['userEmail'];
  const signature = script.dataset['userSignature'];
  if (!email || !signature) return undefined;
  const expires = Number(script.dataset['userExpires']);
  return {
    email,
    signature,
    name: script.dataset['userName'],
    ...(Number.isSafeInteger(expires) && expires > 0 ? { expires } : {}),
  };
}

function sessionStore(win: Window): Storage | null {
  try {
    return win.sessionStorage;
  } catch {
    return null;
  }
}

async function boot(win: Window, doc: Document, script: HTMLScriptElement): Promise<void> {
  const key = script.dataset['workspaceKey'] ?? '';
  const base = apiBase(script);
  if (!KEY_RE.test(key) || !base) return;
  const api = new WidgetApi(base, key, sessionStore(win));
  api.setIdentity(identityFrom(script));
  // An unknown key, a disabled widget or an unlisted origin renders nothing.
  let config;
  try {
    config = await api.config();
  } catch {
    return;
  }
  const widget = new ChatWidget({
    doc,
    win,
    api,
    config,
    // Test-only switch, compiled out of the production bundle (review L2).
    openShadow:
      typeof __RESOLVE_E2E__ !== 'undefined' &&
      __RESOLVE_E2E__ &&
      script.dataset['testOpenShadow'] === '1',
  });
  widget.mount();
  win.Resolve = {
    open: () => {
      widget.open();
    },
    close: () => {
      widget.close();
    },
    identify: (identity) => {
      widget.identify(identity);
    },
    reset: () => {
      widget.reset();
    },
    loaded: true,
  };
}

(() => {
  const win = window;
  if (win.Resolve?.loaded) return;
  const doc = document;
  const script = findScript(doc);
  if (!script) return;
  const start = () => {
    void boot(win, doc, script);
  };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
