import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Also writes dist/brand.html: the same app page with a neutral title, served on licensed clients' own domains
// so browser tabs and link previews (WhatsApp, email) never say "TravoCloud". dist/index.html is unchanged.
let outDir = 'dist';
const brandPage = {
  name: 'brand-page',
  apply: 'build',
  configResolved(c) { outDir = c.build.outDir; },
  closeBundle() {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    writeFileSync(join(outDir, 'brand.html'), html.replace(/<title>[^<]*<\/title>/, '<title>Payments</title>'));
  },
};

export default defineConfig({ plugins: [react(), brandPage] });
