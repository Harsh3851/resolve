// Dev-server proxy: the browser talks to one origin, like production (ADR-0016).
// E2E runs point it at its own API instance with API_PROXY_TARGET.
const target = process.env['API_PROXY_TARGET'] ?? 'http://127.0.0.1:3000';

export default {
  '/api': { target, secure: false },
  '/health': { target, secure: false },
};
