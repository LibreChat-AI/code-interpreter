import { request } from 'node:http';
import { endpoint } from './config.js';

try {
    const { host, port } = endpoint();
    const local: Record<string, string> = {
        '::': '::1',
        '0.0.0.0': '127.0.0.1',
    };
    const req = request(
        { host: local[host] ?? host, port, path: '/v1/health', timeout: 1000 },
        res => {
            res.resume();
            res.once('end', () => process.exit(res.statusCode === 200 ? 0 : 1));
        }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => process.exit(1));
    req.end();
} catch {
    process.exit(1);
}
