import { writeSync } from 'node:fs';

// Observe the real CLI without handling its exceptions or keeping the event loop alive.
process.once('uncaughtExceptionMonitor', () => writeSync(1, 'uncaught\n'));
process.once('beforeExit', code => writeSync(1, 'beforeExit=' + code + '\n'));
