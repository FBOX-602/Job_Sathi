'use strict';

/**
 * Minimal structured logger with no external dependencies.
 * - Production: one JSON object per line (machine parseable).
 * - Development: readable single-line output.
 *
 * Never log secrets: tokens, keys, PINs, passwords, document contents.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const SENSITIVE_KEY_PATTERN = /(authorization|token|password|pin|secret|key|cookie|apikey|refresh)/i;

function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_PATTERN.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

function createLogger(options = {}) {
  const level = options.level || process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');
  const json = options.json !== undefined ? options.json : process.env.NODE_ENV === 'production';
  const sink = options.sink || console;

  function emit(levelName, message, meta) {
    if (LEVELS[levelName] < (LEVELS[level] ?? LEVELS.info)) return;
    const entry = {
      level: levelName,
      time: new Date().toISOString(),
      message: String(message ?? ''),
      ...(meta && typeof meta === 'object' ? redact(meta) : {})
    };
    if (json) {
      sink[levelName === 'debug' ? 'log' : levelName]?.(JSON.stringify(entry));
    } else {
      const suffix = meta && Object.keys(meta).length ? ` ${JSON.stringify(redact(meta))}` : '';
      sink[levelName === 'debug' ? 'log' : levelName]?.(`[${entry.time}] ${levelName.toUpperCase()} ${entry.message}${suffix}`);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
    child(bindings) {
      const suffix = bindings && Object.keys(bindings).length ? ` ${JSON.stringify(bindings)}` : '';
      return createLogger({
        level,
        json,
        sink: {
          log: (m) => sink.log?.(suffix ? `${m}${suffix}` : m),
          info: (m) => sink.info?.(suffix ? `${m}${suffix}` : m),
          warn: (m) => sink.warn?.(suffix ? `${m}${suffix}` : m),
          error: (m) => sink.error?.(suffix ? `${m}${suffix}` : m)
        }
      });
    }
  };
}

const logger = createLogger();

module.exports = { createLogger, logger, redact, LEVELS };
