import { defineConfig } from 'vitest/config';

// Solo lógica pura de lib/: no hace falta el plugin de WXT ni un navegador.
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
  },
});
