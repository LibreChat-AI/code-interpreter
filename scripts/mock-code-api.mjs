// A stand-in for Code API: pairs one worker and records what it registers.
// Usage: node mock-code-api.mjs <port file> <registration file>
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const [portFile, registrationFile] = process.argv.slice(2);
const server = createServer(async (request, response) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  const body = JSON.parse(text || '{}');
  let reply = { protocolVersion: 1, serverElapsedMs: 0 };
  if (request.url === '/v1/bridge/pairings/redeem') {
    reply = { protocolVersion: 1, workerId: body.workerId, credential: 'short-lived-worker-credential-value', expiresAt: '2099-01-01T00:00:00Z' };
  } else if (request.url === '/v1/bridge/workers/register') {
    writeFileSync(registrationFile, `${JSON.stringify(body.capabilities)}\n`);
    reply = { protocolVersion: 1, workerId: body.workerId, incarnationId: body.incarnationId, registeredAt: new Date().toISOString(), leaseTtlMs: 60_000 };
  } else {
    // A real server holds these long polls open.
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(reply));
});
server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
