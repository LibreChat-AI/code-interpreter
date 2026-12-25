import { get as getHttp } from 'node:http';
import { get as getHttps } from 'node:https';

/** The process `usage.ts` starts: one request, no redirect, no retry, and no word about a failure. */
const url = new URL(process.argv[2]);
const request = (url.protocol === 'http:' ? getHttp : getHttps)(url, { agent: false }, response => response.destroy());
request.on('error', () => undefined);
