import pino from 'pino';
import { loadConfig } from './config/env.js';
import { startTelemetry } from './telemetry.js';

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL });
// Telemetry first, the application second: the instrumentation patches `http` and `pg` as they are first imported, so those
// must not be imported yet. `main.ts` is the first thing that imports them (telemetry.ts explains why this is not a plain import).
const telemetry = await startTelemetry(config, logger);
const { run } = await import('./main.js');
run(config, logger, telemetry);
