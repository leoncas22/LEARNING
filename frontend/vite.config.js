import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');

  // Fail fast instead of shipping a bundle that calls a placeholder API host
  // (render.yaml ships with REPLACE_WITH_ACTUAL_BACKEND_HOST until the real
  // backend URL is known).
  if (command === 'build' && /REPLACE_WITH/i.test(env.VITE_API_URL || '')) {
    throw new Error('VITE_API_URL still contains a placeholder. Set it to the real backend URL (…/api) before building.');
  }

  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: 'http://localhost:5000',
          changeOrigin: true,
        },
      },
    },
  };
});
