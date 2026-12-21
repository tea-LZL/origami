import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { perfMark, perfMeasure } from "./perf";

// jsdom has no User Timing API; the module under test calls performance.mark
// and performance.measure, so give them spyable stubs. Kept local so the
// shared test setup stays untouched.
beforeEach(() => {
  if (typeof performance.mark !== "function") {
    Object.defineProperty(performance, "mark", {
      configurable: true,
      writable: true,
      value: () => {},
    });
  }
  if (typeof performance.measure !== "function") {
    Object.defineProperty(performance, "measure", {
      configurable: true,
      writable: true,
      value: () => {},
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  // Reset here, not in the test body: a failed assertion must not leak ?perf
  // into later tests.
  history.replaceState(null, "", "/");
});

describe("perf marks", () => {
  it("does nothing without ?perf", () => {
    const mark = vi.spyOn(performance, "mark");
    perfMark("origami:test");
    expect(mark).not.toHaveBeenCalled();
  });

  it("marks when ?perf is present", () => {
    history.replaceState(null, "", "?perf");
    const mark = vi.spyOn(performance, "mark");
    perfMark("origami:test");
    expect(mark).toHaveBeenCalledWith("origami:test");
  });
});

describe("perf measures", () => {
  it("does nothing without ?perf", () => {
    const measure = vi.spyOn(performance, "measure");
    perfMeasure("origami:test", "origami:test:start");
    expect(measure).not.toHaveBeenCalled();
  });

  it("measures when ?perf is present", () => {
    history.replaceState(null, "", "?perf");
    const measure = vi.spyOn(performance, "measure");
    perfMeasure("origami:test", "origami:test:start");
    expect(measure).toHaveBeenCalledWith("origami:test", "origami:test:start");
  });

  it("does not throw when the start mark is missing", () => {
    history.replaceState(null, "", "?perf");
    vi.spyOn(performance, "measure").mockImplementation(() => {
      // What WebKit does when the named mark does not exist.
      throw new SyntaxError("The mark 'origami:missing' does not exist");
    });
    expect(() => perfMeasure("origami:test", "origami:missing")).not.toThrow();
  });
});
