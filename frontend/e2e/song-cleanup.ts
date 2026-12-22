import { expect, type Page } from '@playwright/test';

export async function deleteIdleSongFixture(page: Page, songId: number): Promise<void> {
  // Aborted native range readers unwind asynchronously. Unrelated queued work
  // must not delay cleanup, and no other deletion error is retryable.
  const deadline = Date.now() + 5000;
  for (;;) {
    const response = await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } });
    if (response.status() !== 409) {
      expect(response.status()).toBe(204);
      return;
    }
    expect(await response.json()).toEqual({ detail: 'A song file is currently in use' });
    expect(Date.now()).toBeLessThan(deadline);
    await page.waitForTimeout(50);
  }
}
