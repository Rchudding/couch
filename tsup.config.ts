import { defineConfig } from 'tsup';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));
const define = { __VERSION__: JSON.stringify(pkg.version) };

export default defineConfig([
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    target: 'node20',
    platform: 'node',
    splitting: false,
    sourcemap: true,
    clean: true,
    dts: false,
    external: ['@anthropic-ai/claude-agent-sdk', 'hyperswarm', 'zod'],
    banner: { js: '#!/usr/bin/env node' },
    define,
  },
  {
    entry: { 'ui/app': 'src/ui/app.ts' },
    format: ['iife'],
    target: 'es2022',
    platform: 'browser',
    splitting: false,
    sourcemap: false,
    minify: true,
    clean: false,
    dts: false,
    outExtension: () => ({ js: '.js' }),
    define,
  },
]);
