// Dev-only interaction timing marks. Enabled by `?perf` in the URL, so a
// normal run pays one location check per call and nothing else.
//
// Trace with a browser performance profile or a Playwright trace: the mark
// names are stable and grep-able (`origami:*`).

/**
 * True when the page was opened with `?perf`. Checked on every call (never
 * cached at module load) so a devtools session can toggle it at runtime.
 */
export function perfEnabled(): boolean {
  const search = globalThis.location?.search;
  return search ? new URLSearchParams(search).has("perf") : false;
}

/** User Timing mark; no-op unless `?perf` is present. */
export function perfMark(name: string): void {
  if (!perfEnabled() || typeof globalThis.performance?.mark !== "function") return;
  globalThis.performance.mark(name);
}

/** Measure from `startMark` to now; no-op unless `?perf` is present. */
export function perfMeasure(name: string, startMark: string): void {
  if (!perfEnabled() || typeof globalThis.performance?.measure !== "function") return;
  try {
    globalThis.performance.measure(name, startMark);
  } catch {
    // A missing start mark (marks cleared in devtools, ?perf toggled mid-flight)
    // must never break the interaction being measured.
  }
}
