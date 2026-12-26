import './compat.mjs';
// pdf.js also imports this entry on the main thread for its fake worker.
export * from '../vendor/pdf.worker.min.mjs';
