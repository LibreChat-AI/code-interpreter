import { transports, createLogger } from 'winston';
import { lineFormat } from './log-format';

const logger = createLogger({
  level: process.env.LOG_LEVEL ?? 'info',
  defaultMeta: { service: process.env.SERVICE_NAME ?? 'service-api' },
  format: lineFormat,
  transports: [new transports.Console()],
});

export default logger;
