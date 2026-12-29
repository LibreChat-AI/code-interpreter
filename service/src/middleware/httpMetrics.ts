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
 * The label is the pattern of the route that answered, with every parameter as
 * `#id`, or `unmatched`. The mount path in front of it is request text
 * (`req.baseUrl`): a router mounted on a path with a parameter would put that
 * parameter's text into the label, so mount paths carry none.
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
