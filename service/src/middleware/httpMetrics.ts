import type { Request, Response, NextFunction } from 'express';
import { httpLatencyElapsedSeconds, httpLatencyStartMs, recordHttpRequest } from '../metrics';

/**
 * `req.baseUrl` is the text of the request that matched a mount path, in the
 * letter case the caller sent; mount paths match without regard to case.
 */
function expressRouteLabel(req: Request): string {
  if (req.route?.path != null) {
    return `${(req.baseUrl ?? '').toLowerCase()}${req.route.path}`;
  }
  return 'unmatched';
}

/** A parameter as a route pattern writes it, such as `:session_id`. */
const PARAMETER = /:[A-Za-z0-9_]+/g;

/**
 * The `path` label. The caller decides which route answers, never the text of
 * the label. The request path is not bounded (a made-up path, a worker id or
 * another letter case each start a series that lives as long as the process,
 * and a request needs no credential to be counted), so a matched route gives
 * its pattern with every parameter as `#id` and anything else gives `unmatched`.
 */
export function httpMetricPath(req: Request, res: Response): string {
  const override = res.locals?.codeapiMetricPath;
  if (typeof override === 'string' && override.length > 0) {
    return override;
  }
  return expressRouteLabel(req).replace(PARAMETER, '#id');
}

export function httpMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = httpLatencyStartMs();
  let recorded = false;

  const recordOnce = (statusCode: number): void => {
    if (recorded) {
      return;
    }
    recorded = true;

    const durationSeconds = httpLatencyElapsedSeconds(start);
    recordHttpRequest({
      method: req.method,
      route: expressRouteLabel(req),
      rawPath: httpMetricPath(req, res),
      statusCode,
      durationSeconds,
    });
  };

  res.once('finish', () => {
    recordOnce(res.statusCode);
  });

  req.once('aborted', () => {
    recordOnce(499);
  });

  res.once('close', () => {
    if (!res.writableEnded) {
      recordOnce(499);
    }
  });
  next();
}
