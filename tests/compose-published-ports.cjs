const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const files = {
  'docker-compose.yaml': 'api',
  'docker-compose.scalable.yml': 'api',
  'docker-compose.local-dev.yml': 'service',
};
const logins = ['CODEAPI_REDIS_PASSWORD', 'CODEAPI_MINIO_ROOT_USER', 'CODEAPI_MINIO_ROOT_PASSWORD'];

function render(file, overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const name of logins) if (!(name in overrides)) delete env[name];
  return JSON.parse(execFileSync('docker', [
    'compose', '--env-file', '/dev/null', '-f', file, 'config', '--format', 'json',
  ], { encoding: 'utf8', env })).services;
}

function assertLogins(services, redis, user, password) {
  assert.ok(services.redis.command.includes(redis));
  if (services.redis.healthcheck) assert.ok(services.redis.healthcheck.test.includes(redis));
  for (const [name, { environment = {} }] of Object.entries(services)) {
    if (environment.REDIS_HOST) assert.equal(environment.REDIS_PASSWORD, redis, name);
  }
  assert.equal(services.minio.environment.MINIO_ROOT_USER, user);
  assert.equal(services.minio.environment.MINIO_ROOT_PASSWORD, password);
  assert.equal(services.file_server.environment.MINIO_ACCESS_KEY, user);
  assert.equal(services.file_server.environment.MINIO_SECRET_KEY, password);
}

for (const [file, publicService] of Object.entries(files)) {
  const services = render(file);
  assert.ok(services[publicService].ports.length > 0, `${file}: the API port is published`);
  for (const [name, { ports = [] }] of Object.entries(services)) {
    for (const port of ports) {
      assert.equal(port.host_ip, '127.0.0.1', `${file}: ${name} port ${port.target}`);
    }
  }
  /** The API starts without sign-in, so only the operator opens it to other machines. */
  for (const [name, { ports = [] }] of Object.entries(render(file, { CODEAPI_API_BIND: '0.0.0.0' }))) {
    for (const port of ports) {
      const expected = name === publicService ? '0.0.0.0' : '127.0.0.1';
      assert.equal(port.host_ip, expected, `${file}: ${name} port ${port.target} with CODEAPI_API_BIND`);
    }
  }
  assertLogins(services, 'localdev', 'minioadmin', 'minioadmin');
  assertLogins(render(file, {
    CODEAPI_REDIS_PASSWORD: 'own redis-password',
    CODEAPI_MINIO_ROOT_USER: 'own-user',
    CODEAPI_MINIO_ROOT_PASSWORD: 'own-password',
  }), 'own redis-password', 'own-user', 'own-password');
}
console.log('Compose ports and logins passed (loopback by default, configurable API address and logins).');
