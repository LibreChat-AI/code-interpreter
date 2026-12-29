import express, { Router } from 'express';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request, Response } from 'express';
import { httpMetricPath, httpMetricsMiddleware } from './httpMetrics';
import { httpRequestsTotal, metricsResponse } from '../metrics';

describe('HTTP metric path overrides', () => {
  test('collapses arbitrary hosted-app routes to one bounded label', () => {
    const req = { path: '/generated/assets/nonce-123.js' } as Request;
    const res = {
      locals: { codeapiMetricPath: '/hosted-app-preview/*' },
    } as unknown as Response;

    expect(httpMetricPath(req, res)).toBe('/hosted-app-preview/*');
    expect(httpMetricPath(req, { locals: {} } as unknown as Response)).toBe('unmatched');
  });
});

describe('HTTP metric path labels', () => {
  let server: Server;
  let origin: string;

  /** The order of `api-server.ts`: metrics first, then a router that refuses before any route. */
  beforeAll(async () => {
    const app = express();
    app.use(httpMetricsMiddleware);
    app.get('/metrics-label-probe', (_req, res) => res.sendStatus(204));
    const open = Router();
    open.post('/workers/:workerId/credentials/challenge', (_req, res) => res.sendStatus(401));
    app.use('/v1/bridge', open);
    const guarded = Router();
    guarded.use((req, res, next) => {
      if (req.get('authorization') == null) {
        res.sendStatus(401);
        return;
      }
      next();
    });
    guarded.get('/files/:session_id/:fileId', (_req, res) => res.sendStatus(200));
    app.use('/v1', guarded);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function scrape(): Promise<string[]> {
    const { body } = await metricsResponse();
    return body.split('\n').filter(line => line.startsWith('http_requests_total{'));
  }

  test('a path nobody registered never becomes a label value', async () => {
    const before = await scrape();
    const marker = 'made-up-label-probe';
    for (let index = 0; index < 40; index++) {
      await fetch(`${origin}/${marker}/${index}`);
      await fetch(`${origin}/v1/${marker}-${index}`);
      await fetch(`${origin}/v1/bridge/workers/${marker}-${index}/credentials/challenge`, { method: 'POST' });
      await fetch(`${origin}/V1/Files/${marker}-${index}/file`, { headers: { authorization: 'x' } });
    }
    const after = await scrape();

    expect(after.filter(line => line.toLowerCase().includes(marker))).toEqual([]);
    expect(after.length - before.length).toBeLessThanOrEqual(4);
    expect(after.some(line => line.includes('path="unmatched"') && line.includes('status="404"'))).toBe(true);
    expect(after.some(line => line.includes('path="unmatched"') && line.includes('status="401"'))).toBe(true);
    expect(after.some(line => line.includes('path="/v1/bridge/workers/#id/credentials/challenge"'))).toBe(true);
    expect(after.some(line => line.includes('path="/v1/files/#id/#id"') && line.includes('status="200"'))).toBe(true);
    expect((await metricsResponse()).body).not.toContain('route="/V1');
  });

  test('a route without parameters keeps its path', async () => {
    await fetch(`${origin}/metrics-label-probe`);

    expect((await scrape()).some(line => line.includes('path="/metrics-label-probe"'))).toBe(true);
    expect(
      (await httpRequestsTotal.get()).values.some(value => value.labels.route === '/metrics-label-probe'),
    ).toBe(true);
  });
});
