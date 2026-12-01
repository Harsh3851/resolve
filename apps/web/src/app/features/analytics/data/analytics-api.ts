import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import {
  type AnalyticsDay,
  type AnalyticsSettings,
  analyticsDaysResponseSchema,
  analyticsSettingsSchema,
  analyticsSummarySchema,
  rebuildAnalyticsResponseSchema,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { AppErrorException, toAppError } from '../../../core/api/app-error';
import { endpoint } from '../../../core/identity/endpoints';

export interface DayRange {
  readonly from: string;
  readonly to: string;
}

export type CsvExport = 'days' | 'csat';

/** Typed calls for the analytics contracts (packages/shared/src/api/integrations.ts). */
@Injectable({ providedIn: 'root' })
export class AnalyticsApi {
  private readonly api = inject(ApiClient);
  private readonly http = inject(HttpClient);

  settings(workspaceId: string) {
    return this.api.get(endpoint('getAnalyticsSettings', { workspaceId }), analyticsSettingsSchema);
  }

  updateSettings(workspaceId: string, body: Partial<AnalyticsSettings>) {
    return this.api.patch(
      endpoint('updateAnalyticsSettings', { workspaceId }),
      body,
      analyticsSettingsSchema,
    );
  }

  summary(workspaceId: string, range: DayRange) {
    return this.api.get(endpoint('getAnalyticsSummary', { workspaceId }), analyticsSummarySchema, {
      params: { from: range.from, to: range.to },
    });
  }

  /** Every daily rollup of the range (the API pages 92 days at a time; days without data are omitted). */
  async allDays(workspaceId: string, range: DayRange): Promise<AnalyticsDay[]> {
    const out: AnalyticsDay[] = [];
    let cursor: string | null = null;
    // A 366-day range is at most four pages; the bound guards against a cursor that never ends.
    for (let page = 0; page < 6; page++) {
      const res: { days: AnalyticsDay[]; nextCursor: string | null } = await firstValueFrom(
        this.api.get(endpoint('listAnalyticsDays', { workspaceId }), analyticsDaysResponseSchema, {
          params: { from: range.from, to: range.to, limit: 92, ...(cursor ? { cursor } : {}) },
        }),
      );
      out.push(...res.days);
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  rebuild(workspaceId: string, range: DayRange) {
    return this.api.post(
      endpoint('rebuildAnalytics', { workspaceId }),
      range,
      rebuildAnalyticsResponseSchema,
    );
  }

  /** Downloads a CSV export (sent with the session's bearer token, so not a plain link). */
  async download(workspaceId: string, kind: CsvExport, range: DayRange): Promise<void> {
    const name = kind === 'days' ? 'exportAnalyticsDays' : 'exportCsatResponses';
    let blob: Blob;
    try {
      blob = await firstValueFrom(
        this.http.get(endpoint(name, { workspaceId }), {
          params: { from: range.from, to: range.to },
          responseType: 'blob',
        }),
      );
    } catch (err: unknown) {
      throw new AppErrorException(toAppError(await withJsonError(err)));
    }
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = `${kind === 'days' ? 'analytics' : 'csat'}-${range.from}-${range.to}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1000);
    }
  }
}

/** A blob request's error body is a Blob: parse it so the error envelope (reason, id) is kept. */
async function withJsonError(err: unknown): Promise<unknown> {
  if (!(err instanceof HttpErrorResponse) || !(err.error instanceof Blob)) return err;
  try {
    const body: unknown = JSON.parse(await err.error.text());
    return new HttpErrorResponse({
      error: body,
      headers: err.headers,
      status: err.status,
      statusText: err.statusText,
      url: err.url ?? undefined,
    });
  } catch {
    return err;
  }
}
