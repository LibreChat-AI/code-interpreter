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
 */
export function pictureIntake(limit: number): RequestHandler {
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
    // Without a usable length the body may be of any size, so it counts as all there is room for.
    const length = Number(req.header('Content-Length'));
    let begun = false;
    const arrival: Arrival = {
      bytes: length > 0 && length < limit ? length : limit,
      begin: () => {
        begun = true;
        next();
      },
    };
    res.once('close', () => {
      if (begun) held -= arrival.bytes;
      else waiting.splice(waiting.indexOf(arrival), 1);
      admit();
    });
    waiting.push(arrival);
    admit();
  };
}
