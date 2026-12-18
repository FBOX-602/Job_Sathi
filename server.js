'use strict';

/**
 * Job Sathi server entry point.
 *
 * Application wiring lives in `app.js`; route groups in `routes/`; domain logic
 * in `lib/`. This file only starts the HTTP listener (skipped on Vercel, where
 * the exported app is invoked per request).
 */

require('dotenv').config();

const { createApp } = require('./app');
const { loadConfig } = require('./lib/config');
const { createLogger } = require('./lib/logger');

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });

let app;
try {
  app = createApp({ config, logger });
} catch (err) {
  logger.error('Server configuration is invalid — refusing to start.', {
    errorMessage: err.message,
    issues: err.issues || []
  });
  process.exit(1);
}

if (require.main === module && !process.env.VERCEL) {
  const server = app.listen(config.port, config.host, () => {
    logger.info(`Job Sathi server listening on http://${config.host}:${config.port}`, {
      environment: config.nodeEnv
    });
  });

  const shutdown = (signal) => {
    logger.info(`Received ${signal}, shutting down gracefully…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
