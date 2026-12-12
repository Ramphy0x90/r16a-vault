/// <reference lib="webworker" />
/**
 * The pdf.js parser, bundled by the app as a same origin `worker-*.js` chunk so it runs under
 * `worker-src 'self'` and the Trusted Types worker policy. Importing it is enough, it listens
 * on its own global scope.
 */
import 'pdfjs-dist/build/pdf.worker.min.mjs';
