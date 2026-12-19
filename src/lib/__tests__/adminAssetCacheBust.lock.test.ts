/**
 * LOCK — Admin hashed assets must not reuse filenames that browsers cached as
 * GitHub Pages apex→www 301s. Fix the build output names — never soften this lock.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '../../..');
const viteConfig = readFileSync(join(root, 'vite.config.ts'), 'utf8');

describe('admin asset cache-bust lock', () => {
  it('suffixes every Vite entry, chunk, and asset filename', () => {
    expect(viteConfig).toContain('export const ADMIN_ASSET_CACHE_BUST = "20261219"');
    expect(viteConfig).toContain(
      'entryFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}.js`',
    );
    expect(viteConfig).toContain(
      'chunkFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}.js`',
    );
    expect(viteConfig).toContain(
      'assetFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}[extname]`',
    );
    expect(viteConfig).toContain('admin-asset-cache-bust');
    expect(viteConfig).toContain('GitHub Pages previously 301');
  });
});
