import express, { Router } from 'express';
import { startServer, gracefulShutdown, checkFileServerStoreMismatch } from './lifecycle';
import { createHealthHandler } from './health';
import { apiKeyAuth } from './middleware/auth';
import { userFromBody } from './auth/provider';
import { signedInBody } from './middleware/body';
import { requestErrorLogger, requestNotFoundLogger } from './middleware/request-error-logger';
import { executionProfileMiddleware } from './middleware/execution-profile';
import serviceRouter from './service/router';
import programmaticRouter from './service/programmatic-router';
import bridgeRouter from './bridge';
import workspaceToolsRouter from './workspace-tools';
import { workspaceToolOutcomeLogging } from './workspace-tools/outcome';
import { connection } from './queue';
import { env } from './config';
import logger from './logger';
import hostedAppRouter from './hosted-app/router';
import { hostedAppPreviewGateway } from './hosted-app/preview-gateway';

const app = express();
app.post('/v1/workspace-tools/execute', workspaceToolOutcomeLogging);
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(executionProfileMiddleware);
app.use(hostedAppPreviewGateway);

const v1 = Router();

app.get('/v1/health', createHealthHandler({
  ping: () => connection.ping(),
  fileServerStoreMismatch: checkFileServerStoreMismatch,
  onPingError: error => logger.error('Health check failed:', error),
}));

v1.use('/bridge', bridgeRouter);
// Large scripts and tool definitions: the limit is configurable.
v1.use(signedInBody(apiKeyAuth, env.HTTP_JSON_LIMIT, !env.LOCAL_MODE && userFromBody()));

v1.use(workspaceToolsRouter);
v1.use('/hosted-apps', hostedAppRouter);
v1.use(serviceRouter);
v1.use(programmaticRouter);

app.use('/v1', v1);
app.use(requestNotFoundLogger);
app.use(requestErrorLogger);

startServer(app);

// Add SIGTERM handler
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
process.on('SIGUSR2', gracefulShutdown); // For nodemon restarts

// Improve your existing handlers
process.on('uncaughtException', async (error) => {
  logger.error('Uncaught Exception', error);
  await gracefulShutdown();
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Rejection', reason);
});
