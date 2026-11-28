import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';

/**
 * Per-browser UI preferences (theme, sidebar state). Reads and writes never throw: private
 * windows and blocked storage simply fall back to defaults. Never store tokens or PII here.
 */
@Injectable({ providedIn: 'root' })
export class PreferenceStore {
  private readonly storage: Storage | null = resolveStorage(inject(DOCUMENT));

  get(key: string): string | null {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  set(key: string, value: string): void {
    try {
      this.storage?.setItem(key, value);
    } catch {
      // Storage full or blocked: the preference lasts for this session only.
    }
  }

  remove(key: string): void {
    try {
      this.storage?.removeItem(key);
    } catch {
      // Ignore, as above.
    }
  }
}

function resolveStorage(doc: Document): Storage | null {
  try {
    return doc.defaultView?.localStorage ?? null;
  } catch {
    return null;
  }
}
