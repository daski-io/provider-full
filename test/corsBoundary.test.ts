import { randomBytes } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ logWarn: vi.fn() }));
vi.mock("../src/core/logger.js", () => ({ logInfo: vi.fn(), logWarn: h.logWarn, logError: vi.fn(), errorExtra: vi.fn() }));

const { installCorsBoundary, loggablePath } = await import("../src/core/security/corsBoundary.js");

// A link token as a service might mint one: 32 random bytes, 43 base64url characters.
const TOKEN = randomBytes(32).toString("base64url");

/** The guard installCorsBoundary mounts first, called directly. */
function guard(): (req: Request, res: Response, next: NextFunction) => void {
  const layers: unknown[] = [];
  installCorsBoundary({ use: (layer: unknown) => layers.push(layer) } as unknown as Express);
  return layers[0] as (req: Request, res: Response, next: NextFunction) => void;
}

function reject(path: string, origin: string): number {
  let status = 0;
  const req = { method: "GET", path, get: (name: string) => (name.toLowerCase() === "origin" ? origin : undefined) };
  const res = { status: (code: number) => { status = code; return { json: () => undefined }; } };
  guard()(req as unknown as Request, res as unknown as Response, () => { status = 200; });
  return status;
}

describe("CORS boundary rejection log", () => {
  it("never logs a link token from the rejected path", () => {
    for (const origin of ["null", "https://evil.example"]) {
      h.logWarn.mockClear();
      const path = `/services/report-builder/downloads/${TOKEN}.pdf`;
      expect(reject(path, origin)).toBe(403);
      expect(h.logWarn).toHaveBeenCalledWith("origin rejected", {
        origin, method: "GET", path: "/services/report-builder/downloads/[redacted].pdf" });
      expect(JSON.stringify(h.logWarn.mock.calls)).not.toContain(TOKEN);
    }
    expect(loggablePath(`/services/report-builder/links/${TOKEN}`)).toBe("/services/report-builder/links/[redacted]");
  });

  it("keeps short identifiers readable", () => {
    expect(loggablePath("/a2a/services/report-builder")).toBe("/a2a/services/report-builder");
    expect(loggablePath("/admin/ui/transactions/0123456789abcdef0123456789abcde"))
      .toBe("/admin/ui/transactions/0123456789abcdef0123456789abcde");
  });

  it("lets a request without Origin through", () => {
    expect(reject(`/services/report-builder/downloads/${TOKEN}.pdf`, undefined as unknown as string)).toBe(200);
  });
});
