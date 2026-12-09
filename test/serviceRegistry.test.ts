import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ServiceModule } from "../src/core/serviceRegistry/types.js";

// These tests exercise the in-process registry surface plus the
// agent_domain defaulting added on top of upsertService. They mock the
// queries layer so no live DB is required; the full integration is
// covered by the boot smoke test.

// Pin BASE_URL so the agent_domain defaulting assertion has a known host
// to compare against. vi.mock is hoisted, so we lock the config module's
// BASE_URL before registry.ts evaluates.
vi.mock("../src/core/config.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/config.js")>(
    "../src/core/config.js",
  );
  return {
    ...actual,
    config: { ...actual.config, BASE_URL: "https://provider.test" },
  };
});

const upsertServiceMock = vi.fn();
const upsertSkillMock = vi.fn();

vi.mock("../src/core/db/queries/services.js", () => ({
  upsertService: (args: unknown) => {
    upsertServiceMock(args);
    return Promise.resolve({ id: "svc-test", slug: "test-svc", version: "1" });
  },
}));

vi.mock("../src/core/db/queries/skills.js", () => ({
  upsertSkill: (args: unknown) => {
    upsertSkillMock(args);
    return Promise.resolve({ id: "skill-test", skill_id: "test-skill" });
  },
}));

vi.mock("../src/core/db/pool.js", () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

const {
  registerService,
  getService,
  getAllServices,
  getAdapter,
} = await import("../src/core/serviceRegistry/registry.js");
const { SCREENING_UNBOUND, serviceInvariantFailures, serviceScreeningUnbound } =
  await import("../src/core/serviceRegistry/readiness.js");
const { hasScreeningBinding } = await import("../src/core/screening/registry.js");

let slugCounter = 0;
const emptySchema = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
} as const;

function nextSlug(prefix = "test-svc"): string {
  return `${prefix}-${++slugCounter}-${Math.floor(Math.random() * 1e8)}`;
}

function makeModule(overrides: Partial<ServiceModule> = {}): ServiceModule {
  const { manifest: manifestOverride, ...rest } = overrides;
  return {
    manifest: {
      slug: nextSlug(),
      version: "1",
      name: "Test",
      categoryFamily: "other",
      serviceType: "other",
      jurisdictions: ["global"],
      description: "test",
      turnaroundEstimate: "instant",
      serviceLifecycle: "one-shot",
      dispatchMode: "one-shot",
      defaultFulfillmentMode: "automated",
      ...manifestOverride,
    },
    skills: [],
    fulfillment: {
      adapter: {
        execute: async () => ({ status: "completed" }),
        handleInput: async () => ({ status: "failed" }),
        cancel: async () => undefined,
        quote: async () => ({ ok: true, amount: 0n, currency: "USDC" }),
      },
    },
    protocol: {
      docs: { service: "# test", skills: {} },
    },
    ...rest,
  };
}

describe("serviceRegistry: in-process surface", () => {
  it("getService returns null for unknown slugs", () => {
    expect(getService("nonexistent")).toBe(null);
  });

  it("getAllServices returns an array", () => {
    expect(Array.isArray(getAllServices())).toBe(true);
  });

  it("getAdapter throws on unknown slug", () => {
    expect(() => getAdapter("nonexistent")).toThrow(/Unknown service/);
  });

  it("rejects manifests with invalid slugs", async () => {
    const bad = makeModule({
      manifest: { ...makeModule().manifest, slug: "BAD SLUG" },
    });
    await expect(registerService(bad)).rejects.toThrow(/Invalid service slug/);
  });

  it.each([
    ["lowercase ISO", ["us-wy"]],
    ["global mixed with a country", ["global", "US"]],
    ["duplicate values", ["US", "US"]],
  ])("rejects %s jurisdiction identifiers before persistence", async (_label, jurisdictions) => {
    const bad = makeModule({
      manifest: { ...makeModule().manifest, jurisdictions },
    });
    await expect(registerService(bad)).rejects.toThrow(/unique uppercase ISO values/);
    expect(upsertServiceMock).not.toHaveBeenCalled();
  });

  it("rejects unsafe ephemeral skill declarations", async () => {
    const module = makeModule({
      skills: [{
        id: "unsafe-ephemeral",
        name: "Unsafe",
        description: "Must not register.",
        examples: ["Run it"],
        pricing: { USDC: { type: "one-time", fixed_amount: "1" } },
        taskDurability: "ephemeral",
        fulfillmentMode: "human",
        requiresAssetOwnership: true,
        inputSchema: emptySchema,
        resultSchema: emptySchema,
      }],
      protocol: {
        docs: {
          service: "# Test",
          skills: { "unsafe-ephemeral": "# Unsafe" },
        },
      },
    });
    await expect(registerService(module)).rejects.toThrow(
      /must be free, open, and automated/,
    );
    expect(upsertServiceMock).not.toHaveBeenCalled();
  });

  it("refuses a fulfillment window a lost initial dispatch could not survive", async () => {
    const skill = (deadlines: { dispatchSeconds?: number; fulfillmentSeconds?: number }) => makeModule({
      skills: [{
        id: "short-window",
        name: "Short window",
        description: "Deadline validation.",
        examples: ["Run it"],
        pricing: { USDC: { type: "one-time", fixed_amount: "1000" } },
        requiresAssetOwnership: false,
        inputSchema: emptySchema,
        resultSchema: emptySchema,
        deadlines,
      }],
      protocol: { docs: { service: "# Test", skills: { "short-window": "# Short window" } } },
    });
    // The gateway replaces an unanswered envelope only after validBefore
    // (dispatchSeconds) + 60 s; the replacement then needs its answer budget.
    await expect(registerService(skill({ dispatchSeconds: 300, fulfillmentSeconds: 120 })))
      .rejects.toThrow(/fulfillmentSeconds must be at least 600/);
    await expect(registerService(skill({ dispatchSeconds: 300, fulfillmentSeconds: 599 })))
      .rejects.toThrow(/at least 600 \(dispatchSeconds \+ 60 \+ 120 \+ 120\)/);
    await expect(registerService(skill({ fulfillmentSeconds: 599 }))).rejects.toThrow(/at least 600/);
    await expect(registerService(skill({ dispatchSeconds: 29 }))).rejects.toThrow(/dispatchSeconds/);
    await expect(registerService(skill({ fulfillmentSeconds: 31_536_001 }))).rejects.toThrow(/fulfillmentSeconds/);
    expect(upsertServiceMock).not.toHaveBeenCalled();
    await expect(registerService(skill({ dispatchSeconds: 300, fulfillmentSeconds: 600 }))).resolves.toBeUndefined();
    await expect(registerService(skill({}))).resolves.toBeUndefined();
  });

  it("accepts wait supervision only from a required, health-checked worker (F-T06)", async () => {
    upsertServiceMock.mockClear();
    const supervised = (requiredWorkers: string[]) => makeModule({
      operations: {
        readiness: { requiredWorkers },
        waitSupervision: { worker: "report-poller", supervisedTasks: async () => new Set<string>() },
      },
    });
    await expect(registerService(supervised([]))).rejects.toThrow(/waitSupervision must name one of its readiness.requiredWorkers/);
    expect(upsertServiceMock).not.toHaveBeenCalled();
    await expect(registerService(supervised(["report-poller"]))).resolves.toBeUndefined();
  });

  it("refuses a retained contract it cannot execute before persisting anything (F-T05)", async () => {
    upsertServiceMock.mockClear();
    const module = makeModule({
      skills: [{
        id: "versioned",
        name: "Versioned",
        description: "Retained contract validation.",
        examples: ["Run it"],
        pricing: { USDC: { type: "one-time", fixed_amount: "1000" } },
        requiresAssetOwnership: false,
        inputSchema: emptySchema,
        resultSchema: emptySchema,
        previousContracts: [{ contract: { inputSchema: emptySchema }, adapter: makeModule().fulfillment.adapter }],
      }],
      protocol: { docs: { service: "# Test", skills: { versioned: "# Versioned" } } },
    });
    await expect(registerService(module)).rejects.toThrow(/retained contract is malformed/);
    expect(upsertServiceMock).not.toHaveBeenCalled();
  });
});

describe("serviceRegistry: screened services and the screening policy", () => {
  const screening = { requiredScopes: ["quote"], extractQuoteSubjects: () => ({ subjects: [] }) } as never;

  it("registers a screened service the policy does not name, which then stays off sale on its own", async () => {
    const module = makeModule({ screening });
    await expect(registerService(module)).resolves.toBeUndefined();
    expect(getService(module.manifest.slug)).not.toBeNull();
    expect(await serviceInvariantFailures(module)).toEqual([SCREENING_UNBOUND]);
    expect(serviceScreeningUnbound(module.manifest.slug)).toBe(true);
    const unscreened = makeModule();
    await registerService(unscreened);
    expect(serviceScreeningUnbound(unscreened.manifest.slug)).toBe(false);
    expect(serviceScreeningUnbound("not-installed")).toBe(false);
  });

  it("counts neither an inherited key nor a null binding as a binding", () => {
    expect(hasScreeningBinding({ dummy: {} }, "dummy")).toBe(true);
    expect(hasScreeningBinding({ dummy: null }, "dummy")).toBe(false);
    expect(hasScreeningBinding({}, "constructor")).toBe(false);
  });

  it("declares no outage for a screened service the policy names", async () => {
    const module = makeModule({ screening, manifest: { ...makeModule().manifest, slug: "dummy" } });
    expect(await serviceInvariantFailures(module)).toEqual([]);
  });

  it("still refuses a screened service whose scopes the extension lacks", async () => {
    const module = makeModule({ screening: { ...screening as object, requiredScopes: ["unknown-scope"] } as never });
    await expect(registerService(module)).rejects.toThrow(/missing required scope/);
  });

  it("never reads an inherited key as a binding", async () => {
    const module = makeModule({ screening, manifest: { ...makeModule().manifest, slug: "constructor" } });
    expect(await serviceInvariantFailures(module)).toEqual([SCREENING_UNBOUND]);
  });
});

describe("serviceRegistry: agent_domain defaulting", () => {
  beforeEach(() => {
    upsertServiceMock.mockClear();
    upsertSkillMock.mockClear();
  });

  it("defaults agent_domain to the host of BASE_URL when manifest doesn't set it", async () => {
    await registerService(makeModule());
    expect(upsertServiceMock).toHaveBeenCalledTimes(1);
    const call = upsertServiceMock.mock.calls[0][0] as { agent_domain: string | null };
    // vi.mock above pins BASE_URL to "https://provider.test"; host = "provider.test".
    expect(call.agent_domain).toBe("provider.test");
  });

  it("preserves the manifest's agentDomain override", async () => {
    await registerService(
      makeModule({ manifest: { agentDomain: "custom.example.com" } as never }),
    );
    expect(upsertServiceMock).toHaveBeenCalledTimes(1);
    const call = upsertServiceMock.mock.calls[0][0] as { agent_domain: string | null };
    expect(call.agent_domain).toBe("custom.example.com");
  });

  it("persists service taxonomy and resolved per-skill fulfillment modes", async () => {
    const commonSkill = {
      name: "Test skill",
      description: "A test skill.",
      examples: ["Run it"],
      pricing: { USDC: { type: "one-time" as const, fixed_amount: "0" } },
      requiresAssetOwnership: false,
      requiresCapability: false,
      inputSchema: emptySchema,
      resultSchema: emptySchema,
    };
    await registerService(
      makeModule({
        manifest: {
          ...makeModule().manifest,
          slug: nextSlug("taxonomy"),
          categoryFamily: "communications",
          serviceType: "agent-mailbox",
          jurisdictions: ["global"],
          defaultFulfillmentMode: "automated",
        },
        skills: [
          { id: "inherited", ...commonSkill },
          { id: "overridden", ...commonSkill, fulfillmentMode: "human" },
        ],
        protocol: {
          docs: {
            service: "# Test",
            skills: { inherited: "# Inherited", overridden: "# Overridden" },
          },
        },
      }),
    );

    expect(upsertServiceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        category_family: "communications",
        service_type: "agent-mailbox",
        jurisdictions: ["global"],
      }),
    );
    expect(upsertSkillMock.mock.calls.map(([call]) => call)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ skill_id: "inherited", fulfillment_mode: "automated" }),
        expect.objectContaining({ skill_id: "overridden", fulfillment_mode: "human" }),
      ]),
    );
  });
});
