import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const typesSource = fileURLToPath(new URL('../types/src/index.ts', import.meta.url));

export default defineConfig(({ command }) => ({
  plugins: [tailwindcss(), vue()],
  // Dev serves workspace source before any package has been built.
  resolve: command === 'serve' ? { alias: { '@legion-collective/types': typesSource } } : undefined,
  build: { outDir: 'dist' },
}));
