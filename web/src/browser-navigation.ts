/**
 * Leaves the page for another address, as a full page load. The one place the app does this, so a test can watch it: Google
 * Photos is connected on Google's own page (#699 S3b), and jsdom cannot navigate. Only a same-site path is ever passed.
 */
export function navigateTo(url: string): void {
  window.location.assign(url);
}
