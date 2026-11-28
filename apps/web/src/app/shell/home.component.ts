import { ChangeDetectionStrategy, Component, OnInit, computed, inject } from '@angular/core';
import { MatToolbarModule } from '@angular/material/toolbar';
import { ApiStatusService } from '../core/api-status/api-status.service';

/** Phase 0 placeholder. The UI/UX team replaces this with the real app shell in Phase 1. */
@Component({
  selector: 'rs-home',
  imports: [MatToolbarModule],
  template: `
    <mat-toolbar>
      <h1 class="brand">Resolve</h1>
    </mat-toolbar>
    <main class="content">
      <p>AI support desk. Workspace dashboard arrives in Phase 1.</p>
      <p role="status" aria-live="polite" data-testid="api-status">API: {{ statusLabel() }}</p>
    </main>
  `,
  styles: `
    .brand {
      font: inherit;
      font-weight: 600;
      margin: 0;
    }
    .content {
      padding: 24px 16px;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HomeComponent implements OnInit {
  private readonly apiStatus = inject(ApiStatusService);

  readonly statusLabel = computed(() => {
    const s = this.apiStatus.status();
    switch (s.state) {
      case 'checking':
        return 'checking';
      case 'online':
        return `online (v${s.health.version})`;
      case 'offline':
        return 'unreachable';
    }
  });

  ngOnInit(): void {
    this.apiStatus.refresh();
  }
}
