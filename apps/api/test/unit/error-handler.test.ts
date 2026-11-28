import { apiErrorSchema } from '@resolve/shared';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { AppError } from '../../src/http/errors.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { requestContext } from '../../src/http/middleware/request-context.js';
import { validate, validated } from '../../src/http/middleware/validate.js';
import { silentLogger } from '../helpers/test-app.js';

function appWith(register: (app: express.Express) => void) {
  const app = express();
  app.use(requestContext(silentLogger));
  app.use(express.json());
  register(app);
  app.use(errorHandler);
  return app;
}

describe('errorHandler', () => {
  it('hides internals of unexpected errors (no message, no stack)', async () => {
    const app = appWith((a) =>
      a.get('/boom', () => {
        throw new Error('db password is hunter2 at /srv/app/secret.ts:12');
      }),
    );
    const res = await request(app).get('/boom').expect(500);
    expect(apiErrorSchema.parse(res.body).error).toMatchObject({
      code: 'INTERNAL',
      message: 'Internal server error',
    });
    expect(res.text).not.toMatch(/hunter2|secret\.ts|at \//);
  });

  it('handles rejected async handlers (Express 5)', async () => {
    const app = appWith((a) =>
      a.get('/async', async () => {
        await Promise.resolve();
        throw new AppError(409, 'CONFLICT', 'Already exists');
      }),
    );
    const res = await request(app).get('/async').expect(409);
    expect(apiErrorSchema.parse(res.body).error).toMatchObject({
      code: 'CONFLICT',
      message: 'Already exists',
    });
  });

  it('handles non-Error throwables', async () => {
    const app = appWith((a) =>
      a.get('/str', () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- exercising defensive path
        throw 'plain string';
      }),
    );
    const res = await request(app).get('/str').expect(500);
    expect(apiErrorSchema.parse(res.body).error.code).toBe('INTERNAL');
  });
});

describe('validate', () => {
  const schema = z.object({
    email: z.email(),
    limit: z.coerce.number().int().max(100).default(20),
  });
  const app = appWith((a) =>
    a.post('/v', validate({ body: schema }), (_req, res) => {
      res.json(validated<z.infer<typeof schema>>(res).body);
    }),
  );

  it('passes parsed, defaulted, stripped values to the handler', async () => {
    const res = await request(app)
      .post('/v')
      .send({ email: 'a@b.co', extra: 'dropped' })
      .expect(200);
    expect(res.body).toEqual({ email: 'a@b.co', limit: 20 });
  });

  it('returns 400 VALIDATION_FAILED with per-field details', async () => {
    const res = await request(app).post('/v').send({ email: 'nope', limit: 500 }).expect(400);
    const body = apiErrorSchema.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details?.map((d) => d.path).sort()).toEqual(['body.email', 'body.limit']);
  });
});
