import { describe, it, expect } from "vitest";
import { assertSeparateTestDatabase } from "./env-guard.js";

describe("Part A4: tests refuse to run without a separate TEST_DATABASE_URL", () => {
  it("throws when TEST_DATABASE_URL is unset", () => {
    expect(() => assertSeparateTestDatabase({ DATABASE_URL: "postgresql://x/erp_dev" })).toThrow(/TEST_DATABASE_URL must be set/);
  });

  it("throws when TEST_DATABASE_URL equals DATABASE_URL", () => {
    expect(() =>
      assertSeparateTestDatabase({ TEST_DATABASE_URL: "postgresql://x/erp_dev", DATABASE_URL: "postgresql://x/erp_dev" }),
    ).toThrow(/must not be the same value/);
  });

  it("returns TEST_DATABASE_URL when it is set and different from DATABASE_URL", () => {
    expect(
      assertSeparateTestDatabase({ TEST_DATABASE_URL: "postgresql://x/erp_test", DATABASE_URL: "postgresql://x/erp_dev" }),
    ).toBe("postgresql://x/erp_test");
  });
});
