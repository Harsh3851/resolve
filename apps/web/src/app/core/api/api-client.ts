import { HttpClient, type HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, catchError, map, throwError } from 'rxjs';
import type * as z from 'zod';
import { NetworkStatusService } from '../network/network-status.service';
import { AppErrorException, toAppError } from './app-error';

export interface RequestOptions {
  readonly params?: HttpParams | Record<string, string | number | boolean>;
  readonly headers?: Record<string, string>;
}

/**
 * Base client for the Resolve API. Every response is parsed with a shared zod schema, and
 * every failure (network, envelope, schema) surfaces as an `AppErrorException` carrying a
 * user-safe `AppError`. Feature clients (Phase 2+) wrap this per module.
 */
@Injectable({ providedIn: 'root' })
export class ApiClient {
  private readonly http = inject(HttpClient);
  private readonly network = inject(NetworkStatusService);

  get<S extends z.ZodType>(
    url: string,
    schema: S,
    options?: RequestOptions,
  ): Observable<z.output<S>> {
    return this.handle(this.http.get<unknown>(url, options), schema);
  }

  post<S extends z.ZodType>(
    url: string,
    body: unknown,
    schema: S,
    options?: RequestOptions,
  ): Observable<z.output<S>> {
    return this.handle(this.http.post<unknown>(url, body, options), schema);
  }

  patch<S extends z.ZodType>(
    url: string,
    body: unknown,
    schema: S,
    options?: RequestOptions,
  ): Observable<z.output<S>> {
    return this.handle(this.http.patch<unknown>(url, body, options), schema);
  }

  put<S extends z.ZodType>(
    url: string,
    body: unknown,
    schema: S,
    options?: RequestOptions,
  ): Observable<z.output<S>> {
    return this.handle(this.http.put<unknown>(url, body, options), schema);
  }

  delete<S extends z.ZodType>(
    url: string,
    schema: S,
    options?: RequestOptions,
  ): Observable<z.output<S>> {
    return this.handle(this.http.delete<unknown>(url, options), schema);
  }

  /** Binary responses (attachment downloads): the body as a Blob; failures as AppErrorException. */
  blob(url: string, options?: RequestOptions): Observable<Blob> {
    return this.http
      .get(url, { ...options, responseType: 'blob' })
      .pipe(
        catchError((err: unknown) =>
          throwError(() => new AppErrorException(toAppError(err, this.network.online()))),
        ),
      );
  }

  /** For endpoints that answer 204 No Content. */
  send(
    method: 'post' | 'patch' | 'delete',
    url: string,
    body?: unknown,
    options?: RequestOptions,
  ): Observable<void> {
    return this.http.request<unknown>(method, url, { ...options, body }).pipe(
      catchError((err: unknown) =>
        throwError(() => new AppErrorException(toAppError(err, this.network.online()))),
      ),
      map(() => undefined),
    );
  }

  private handle<S extends z.ZodType>(
    source: Observable<unknown>,
    schema: S,
  ): Observable<z.output<S>> {
    return source.pipe(
      catchError((err: unknown) =>
        throwError(() => new AppErrorException(toAppError(err, this.network.online()))),
      ),
      map((body) => {
        const parsed = schema.safeParse(body);
        if (!parsed.success) throw new AppErrorException(toAppError(parsed.error));
        return parsed.data;
      }),
    );
  }
}
