/**
 * Runs the bundled UI render checks (tools/verify-ui.tsx) outside After Effects.
 *
 * The panel modules read `window.cep`, `window.localStorage` and timers while
 * they are imported, so a minimal browser-ish global is installed before the
 * bundle is required. React renders to a string, so no DOM is needed.
 */
globalThis.window = {
  cep: undefined,
  // A real in-memory store, so settings persistence can be exercised instead of
  // only its defaults: getItem/setItem round trips must survive a reload.
  localStorage: (() => {
    const store = Object.create(null);
    return {
      getItem: (key) => (key in store ? store[key] : null),
      setItem: (key, value) => {
        store[key] = String(value);
      },
      removeItem: (key) => {
        delete store[key];
      },
    };
  })(),
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
};

require("../.tmp/ui-verify.cjs");
