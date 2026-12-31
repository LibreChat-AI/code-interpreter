import type { RequestHandler } from 'express';

import { BRIDGE_PICTURE_HEADER } from '../../../packages/code/src/protocol';

interface Arrival {
  bytes: number;
  begin: () => void;
}

/**
 * Lets answers with pictures in only while their bodies fit `limit` bytes together, first come,
 * first served. The others wait unread, so their bytes stay on the worker's side. Every other
 * request passes: a command's answer never waits for a picture.
 *
 * An admitted body has `arrivalMs` to arrive. One that stops halfway is answered with 408, which a
 * worker sends again, and its place goes to the next. Waiting for a turn does not use up that time.
 */
export function pictureIntake(limit: number, arrivalMs: number): RequestHandler {
  const waiting: Arrival[] = [];
  let held = 0;
  const admit = (): void => {
    for (let next = waiting[0]; next !== undefined && held + next.bytes <= limit; next = waiting[0]) {
      waiting.shift();
      held += next.bytes;
      next.begin();
    }
  };
  return (req, res, next) => {
    if (req.header(BRIDGE_PICTURE_HEADER) === undefined) {
      next();
      return;
    }
    // The sender may have left while its credential was checked. Its 'close' is over then, and
    // nothing would give back a place it takes now.
    if (res.closed || res.destroyed) return;
    // Without a usable length the body may be of any size, so it counts as all there is room for.
    const length = Number(req.header('Content-Length'));
    let begun = false;
    let late: NodeJS.Timeout | undefined;
    const arrival: Arrival = {
      bytes: length > 0 && length < limit ? length : limit,
      begin: () => {
        begun = true;
        late = setTimeout(() => {
          if (res.headersSent) return;
          res.set('Connection', 'close').status(408).json({
            error: 'The picture did not arrive in time',
            code: 'PICTURE_UPLOAD_TIMED_OUT',
          });
        }, arrivalMs);
        req.once('end', () => clearTimeout(late));
        next();
      },
    };
    res.once('close', () => {
      clearTimeout(late);
      if (begun) held -= arrival.bytes;
      else waiting.splice(waiting.indexOf(arrival), 1);
      admit();
    });
    waiting.push(arrival);
    admit();
  };
}
