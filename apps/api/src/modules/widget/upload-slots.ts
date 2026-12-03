/**
 * In-flight widget uploads (review M1). A visitor file is buffered in memory while it arrives
 * (at most 2 MiB), so the number of uploads running at once is bounded per process, per workspace
 * and per client (IPv4 address or IPv6 /64). The pool is separate from the process-wide pool of
 * KB uploads: visitors, who need no account, can never hold the slots members' uploads use, and a
 * slow sender only ever blocks their own site, briefly (the upload route also times out a body
 * that stalls).
 */
export interface UploadSlotLimits {
  /** Widget uploads per process. */
  total: number;
  /** Per workspace (one site cannot take the whole pool). */
  perWorkspace: number;
  /** Per client prefix (one sender, however many visitor tokens it holds). */
  perClient: number;
}

export const DEFAULT_UPLOAD_SLOT_LIMITS: UploadSlotLimits = {
  total: 6,
  perWorkspace: 2,
  perClient: 1,
};

export class UploadSlots {
  private total = 0;
  private readonly byWorkspace = new Map<string, number>();
  private readonly byClient = new Map<string, number>();

  constructor(private readonly limits: UploadSlotLimits = DEFAULT_UPLOAD_SLOT_LIMITS) {}

  /** Takes a slot; returns its release (idempotent), or null when a limit is reached. */
  acquire(workspaceId: string, client: string): (() => void) | null {
    const ws = this.byWorkspace.get(workspaceId) ?? 0;
    const cl = this.byClient.get(client) ?? 0;
    if (
      this.total >= this.limits.total ||
      ws >= this.limits.perWorkspace ||
      cl >= this.limits.perClient
    ) {
      return null;
    }
    this.total++;
    this.byWorkspace.set(workspaceId, ws + 1);
    this.byClient.set(client, cl + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      this.drop(this.byWorkspace, workspaceId);
      this.drop(this.byClient, client);
    };
  }

  /** Slots held now (diagnostics and tests). */
  get inFlight(): number {
    return this.total;
  }

  /** Slots held now per workspace and per client (diagnostics and tests). */
  held(): { total: number; workspaces: number; clients: number } {
    const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    return { total: this.total, workspaces: sum(this.byWorkspace), clients: sum(this.byClient) };
  }

  private drop(map: Map<string, number>, key: string): void {
    const n = (map.get(key) ?? 1) - 1;
    if (n <= 0) map.delete(key);
    else map.set(key, n);
  }
}
