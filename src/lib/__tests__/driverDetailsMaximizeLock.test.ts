/**
 * Lock: the Driver Details sheet can be maximised and restored,
 * and always opens at its normal size.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DETAILS = readFileSync('src/components/drivers/DriverDetailsDialog.tsx', 'utf8');

describe('Driver Details sheet maximise control', () => {
  it('keeps a maximise/restore toggle next to the close button', () => {
    expect(DETAILS).toMatch(/const \[maximized, setMaximized\] = useState\(false\)/);
    expect(DETAILS).toMatch(/onClick=\{\(\) => setMaximized\(\(v\) => !v\)\}/);
    expect(DETAILS).toMatch(/aria-label=\{maximized \? 'Restore Driver Details to normal size' : 'Maximise Driver Details'\}/);
    expect(DETAILS).toMatch(/maximized \? <Minimize2 className="h-4 w-4" \/> : <Maximize2 className="h-4 w-4" \/>/);
  });

  it('grows to nearly the whole screen when maximised and keeps the normal size otherwise', () => {
    expect(DETAILS).toMatch(
      /maximized\s*\?\s*'flex h-\[calc\(100vh-2rem\)\] max-h-\[calc\(100vh-2rem\)\] w-\[calc\(100vw-2rem\)\] max-w-\[calc\(100vw-2rem\)\] flex-col overflow-hidden'/,
    );
    expect(DETAILS).toMatch(/: 'max-w-3xl max-h-\[90vh\] overflow-y-auto'/);
  });

  it('scrolls only the body when maximised so the header and controls stay put', () => {
    expect(DETAILS).toMatch(/cn\('space-y-6', maximized && 'min-h-0 flex-1 overflow-y-auto pr-1'\)/);
  });

  it('resets to normal size whenever the sheet closes', () => {
    expect(DETAILS).toMatch(/if \(!open\) setMaximized\(false\);/);
  });
});
