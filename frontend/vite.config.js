import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev the browser calls /api on the Vite server, which forwards to the API gateway.
// In Docker, nginx does the same (see nginx.conf), so the app never needs CORS.
const proxy = { '/api': { target: process.env.API_GATEWAY_URL || 'http://localhost:8080', changeOrigin: true } };

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
});
