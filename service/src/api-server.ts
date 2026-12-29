/**
 * API-Only Server
 *
 * This is a stateless API server that:
 * - Handles HTTP requests
 * - Submits jobs to the global queue
 * - Waits for results via Redis pub/sub
 * - Does NOT run workers (workers run in separate pods)
 *
 * For horizontal scaling:
 * - Scale this independently based on HTTP traffic
 * - Jobs are processed by Worker pods (worker-server.ts)
 */
import express, { Router } from 'express';
import { startApiServer, gracefulShutdown, checkFileServerStoreMismatch } from './lifecycle';
import { createHealthHandler } from './health';
import { apiKeyAuth } from './middleware/auth';
import { requestErrorLogger, requestNotFoundLogger } from './middleware/request-error-logger';
import { localAuth } from './auth/local';
import { userFromBody } from './auth/provider';
import { signedInBody } from './middleware/body';
import serviceRouter from './service/router';
import programmaticRouter from './service/programmatic-router';
import bridgeRouter from './bridge';
import workspaceToolsRouter from './workspace-tools';
import { workspaceToolOutcomeLogging } from './workspace-tools/outcome';
import { connection } from './queue';
import { metricsHandler } from './metrics';
import { httpMetricsMiddleware } from './middleware/httpMetrics';
import { executionProfileMiddleware } from './middleware/execution-profile';
import { traceHttpRequest } from './telemetry';
import { env } from './config';
import logger from './logger';
import { metricsAuth } from './defaults';
import hostedAppRouter from './hosted-app/router';
import { hostedAppPreviewGateway } from './hosted-app/preview-gateway';

const { LOCAL_MODE: isLocalMode } = env;

const app = express();
app.post('/v1/workspace-tools/execute', workspaceToolOutcomeLogging);
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(traceHttpRequest('codeapi.api.request'));
app.use(httpMetricsMiddleware);
app.use(executionProfileMiddleware);
app.use(hostedAppPreviewGateway);

const v1 = Router();

app.get('/metrics', metricsAuth(), metricsHandler);

app.get('/v1/health', createHealthHandler({
  ping: () => connection.ping(),
  fileServerStoreMismatch: checkFileServerStoreMismatch,
  onPingError: error => logger.error('Health check failed:', error),
}));

v1.use('/bridge', bridgeRouter);
v1.use(signedInBody(
  isLocalMode ? localAuth : apiKeyAuth,
  env.HTTP_JSON_LIMIT,
  !isLocalMode && userFromBody(),
));

v1.use(workspaceToolsRouter);
v1.use('/hosted-apps', hostedAppRouter);
v1.use(serviceRouter);
v1.use(programmaticRouter);

app.use('/v1', v1);
app.use(requestNotFoundLogger);
app.use(requestErrorLogger);

// Start API-only server (no workers)
startApiServer(app);

// Graceful shutdown handlers
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
process.on('SIGUSR2', gracefulShutdown);

process.on('uncaughtException', async (error) => {
  logger.error('Uncaught Exception', error);
  await gracefulShutdown();
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Rejection', reason);
});
