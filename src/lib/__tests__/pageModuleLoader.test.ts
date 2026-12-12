import { describe, expect, it, vi } from 'vitest';
import {
  loadPageModuleWithRetry,
  pageChunkReloadKey,
  PAGE_MODULE_RETRY_DELAY_MS,
} from '../pageModuleLoader';

describe('loadPageModuleWithRetry', () => {
  it('loads the page when the first module download fails and the retry succeeds', async () => {
    const pageModule = { default: () => null };
    const loader = vi.fn()
      .mockRejectedValueOnce(new TypeError('Importing a module script failed.'))
      .mockResolvedValueOnce(pageModule);
    const waitForRetry = vi.fn().mockResolvedValue(undefined);

    await expect(loadPageModuleWithRetry(loader, waitForRetry)).resolves.toBe(pageModule);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(waitForRetry).toHaveBeenCalledWith(PAGE_MODULE_RETRY_DELAY_MS);
  });

  it('reports the latest error when both module downloads fail', async () => {
    const finalError = new TypeError('Importing a module script failed.');
    const loader = vi.fn()
      .mockRejectedValueOnce(new TypeError('First download failed'))
      .mockRejectedValueOnce(finalError);

    await expect(loadPageModuleWithRetry(loader, async () => {})).rejects.toBe(finalError);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe('pageChunkReloadKey', () => {
  it('tracks Service Areas recovery separately from every other admin page', () => {
    expect(pageChunkReloadKey('/services')).toBe('onecab:chunk-reload-at:/services');
    expect(pageChunkReloadKey('/regions')).not.toBe(pageChunkReloadKey('/services'));
  });
});
