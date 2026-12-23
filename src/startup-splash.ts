/** Reveal the mounted app immediately; the timeout only cleans up the fade. */
export function revealMountedApp(): void {
  document.getElementById("app")?.removeAttribute("v-cloak");
  document.body.classList.add("app-ready");
  window.setTimeout(() => {
    document.getElementById("startup-splash")?.remove();
  }, 200);
}
