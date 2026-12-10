import { describe, expect, test } from "bun:test";
import { replacementRefusal } from "./allocation";

describe("replacing the current generation", () => {
  test("a different name while the generation runs names it without blaming --force", () => {
    const refusal = replacementRefusal({ name: "guest3", phase: "running", live: true }, false);
    expect(refusal?.code).toBe("ALREADY_RUNNING");
    expect(refusal?.message).toContain('"guest3" is running');
    expect(refusal?.message).toContain("Run down and reconcile first");
    expect(refusal?.message).not.toContain("--force");
  });

  test("a live launch counts as running even when the stored phase lags", () => {
    const refusal = replacementRefusal({ name: "guest3", phase: "stopped", live: true }, false);
    expect(refusal?.code).toBe("ALREADY_RUNNING");
    expect(refusal?.message).toContain('"guest3" is running');
  });

  test("a retained or uncertain generation is described as such", () => {
    expect(replacementRefusal({ name: "guest3", phase: "retained", live: false }, false)?.message).toContain('"guest3" still holds resources from its last run');
    expect(replacementRefusal({ name: "guest3", phase: "cleanup-required", live: false }, false)?.message).toContain('"guest3" needs cleanup');
  });

  test("--force against an occupied generation explains that --force cannot disown it", () => {
    const refusal = replacementRefusal({ name: "guest3", phase: "running", live: true }, true);
    expect(refusal?.code).toBe("ALREADY_RUNNING");
    expect(refusal?.message).toBe("ALREADY_RUNNING: --force cannot disown or retarget a live, retained or uncertain generation. Run down and reconcile first; parallel stacks need separate roots and names.");
  });

  test("a stopped generation needs --force to change", () => {
    expect(replacementRefusal({ name: "guest3", phase: "stopped", live: false }, false)?.code).toBe("CONFIG_CHANGED");
    expect(replacementRefusal({ name: "guest3", phase: "stopped", live: false }, true)).toBeNull();
  });
});
