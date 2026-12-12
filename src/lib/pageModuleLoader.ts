const PAGE_CHUNK_RELOAD_PREFIX = "onecab:chunk-reload-at";
export const PAGE_MODULE_RETRY_DELAY_MS = 400;

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

/** Retry a failed browser module download before forcing a full page reload. */
export async function loadPageModuleWithRetry<T>(
  loader: () => Promise<T>,
  waitForRetry: (milliseconds: number) => Promise<void> = wait,
): Promise<T> {
  try {
    return await loader();
  } catch {
    await waitForRetry(PAGE_MODULE_RETRY_DELAY_MS);
    return loader();
  }
}

/** Failures on one route must not consume another route's recovery reload. */
export function pageChunkReloadKey(pathname: string): string {
  return `${PAGE_CHUNK_RELOAD_PREFIX}:${pathname}`;
}
