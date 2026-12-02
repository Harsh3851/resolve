import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api.js';
import { captionTooLong, fileErrorMessage } from '../src/file-errors.js';
import { strings } from '../src/i18n.js';

const t = strings('en');
const err = (status: number, code: string, reason?: string) =>
  new ApiError(status, code, reason, 'x');

describe('file upload errors', () => {
  it('counts the caption like the server, so 1 000 Hindi characters are allowed', () => {
    expect(captionTooLong('क'.repeat(1_000))).toBe(false);
    expect(captionTooLong('क'.repeat(1_001))).toBe(true);
    expect(captionTooLong('😀'.repeat(500))).toBe(false);
    expect(captionTooLong('😀'.repeat(501))).toBe(true);
  });

  it('tells the visitor what happened and that text still works', () => {
    expect(fileErrorMessage(err(415, 'UNSUPPORTED_MEDIA_TYPE'), t)).toBe(t.fileType);
    expect(fileErrorMessage(err(413, 'PAYLOAD_TOO_LARGE', 'ATTACHMENT_TOO_LARGE'), t)).toBe(
      t.fileTooLarge,
    );
    expect(fileErrorMessage(err(413, 'QUOTA_EXCEEDED', 'ATTACHMENT_STORAGE_FULL'), t)).toBe(
      t.fileNotAccepted,
    );
    expect(fileErrorMessage(err(413, 'QUOTA_EXCEEDED', 'STORAGE_QUOTA_EXCEEDED'), t)).toBe(
      t.fileNotAccepted,
    );
    expect(fileErrorMessage(err(400, 'VALIDATION_FAILED'), t)).toBe(t.captionTooLong);
    expect(fileErrorMessage(err(400, 'BAD_REQUEST'), t)).toBe(t.fileFailed);
    expect(fileErrorMessage(err(408, 'BAD_REQUEST', 'UPLOAD_TIMEOUT'), t)).toBe(t.fileFailed);
    expect(fileErrorMessage(err(503, 'SERVICE_UNAVAILABLE'), t)).toBe(t.uploadsBusy);
    expect(fileErrorMessage(err(429, 'RATE_LIMITED'), t)).toBe(t.rateLimited);
    expect(fileErrorMessage(err(403, 'FORBIDDEN', 'DEMO_RESTRICTED'), t)).toBe(t.fileNotAccepted);
    expect(fileErrorMessage(err(500, 'INTERNAL'), t)).toBe(t.failed);
    expect(fileErrorMessage(new TypeError('network'), t)).toBe(t.offline);
  });
});
