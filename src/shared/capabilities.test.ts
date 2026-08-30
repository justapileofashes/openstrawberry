import { describe, expect, it } from "vitest";
import {
  CapabilityError,
  capabilityPolicy,
  closedCapabilityPolicy,
  decisionFor,
  describeCapabilities,
  isRunnable,
  manifestOf,
  MAX_SUBFLOW_DEPTH,
  mayProceedUnattended,
  needsApproval,
  NEVER_UNATTENDED,
  parseCapabilityManifestPayload,
  parseCapabilityPolicyPayload,
  resolveManifest,
  restrictForChild,
  type Capability
} from "./capabilities.js";
import { IpcValidationError } from "./ipc-validation.js";

describe("policy defaults", () => {
  it("refuses everything a policy did not mention", () => {
    const policy = closedCapabilityPolicy();
    expect(decisionFor(policy, "read-page")).toBe("deny");
    expect(decisionFor(policy, "connector-write")).toBe("deny");
  });

  /*
   * The property a sparse record buys. A capability invented after a policy was
   * written is refused by that policy, rather than defaulting into it.
   */
  it("refuses a capability the policy was written before", () => {
    const policy = capabilityPolicy({ "read-page": "allow" });
    expect(decisionFor(policy, "subflow")).toBe("deny");
  });

  it("downgrades an attempt to open what may never be open", () => {
    const policy = capabilityPolicy({
      "connector-write": "allow",
      "external-message": "allow",
      "page-text-to-provider": "allow"
    });

    for (const capability of NEVER_UNATTENDED) {
      expect(decisionFor(policy, capability)).toBe("ask");
    }
  });

  it("still lets those capabilities be denied outright", () => {
    const policy = capabilityPolicy({ "connector-write": "deny" });
    expect(decisionFor(policy, "connector-write")).toBe("deny");
  });
});

describe("resolution", () => {
  /*
   * Rule 1. The policy narrows what was declared; it never enlarges it, so a
   * permissive policy attached to modest work leaves the work modest.
   */
  it("does not grant a capability the work never declared", () => {
    const effective = resolveManifest(
      manifestOf(["read-page"]),
      capabilityPolicy({ "read-page": "allow", "act-on-page": "allow", "file-write": "allow" })
    );

    expect(effective.allowed).toEqual(["read-page"]);
    expect(effective.gated).toEqual([]);
    expect(effective.refused).toEqual([]);
  });

  it("separates what runs, what stops, and what cannot happen", () => {
    const effective = resolveManifest(
      manifestOf(["read-page", "act-on-page", "file-write"]),
      capabilityPolicy({ "read-page": "allow", "act-on-page": "ask" })
    );

    expect(effective.allowed).toEqual(["read-page"]);
    expect(effective.gated).toEqual(["act-on-page"]);
    expect(effective.refused).toEqual(["file-write"]);
  });

  it("keeps refusals rather than discarding them", () => {
    const effective = resolveManifest(manifestOf(["file-write"]), closedCapabilityPolicy());
    expect(effective.refused).toEqual(["file-write"]);
    expect(isRunnable(effective)).toBe(false);
  });

  /*
   * Rule 2. An executor that wants to treat a gate as permission has to write
   * that down in its own code; nothing here will return it.
   */
  it("never reports a gated capability as proceedable", () => {
    const effective = resolveManifest(
      manifestOf(["connector-write"]),
      capabilityPolicy({ "connector-write": "ask" })
    );

    expect(mayProceedUnattended(effective, "connector-write")).toBe(false);
    expect(needsApproval(effective, "connector-write")).toBe(true);
    expect(isRunnable(effective)).toBe(true);
  });

  it("reports an undeclared capability as neither proceedable nor gated", () => {
    const effective = resolveManifest(manifestOf(["read-page"]), capabilityPolicy({}));
    expect(mayProceedUnattended(effective, "external-message")).toBe(false);
    expect(needsApproval(effective, "external-message")).toBe(false);
  });
});

describe("delegation", () => {
  const parent = resolveManifest(
    manifestOf(["read-page", "act-on-page", "connector-write"]),
    capabilityPolicy({ "read-page": "allow", "act-on-page": "ask", "connector-write": "ask" })
  );

  /*
   * Rule 3. A subflow is the obvious place for authority to appear from nowhere,
   * so the only operation offered is an intersection.
   */
  it("refuses a child capability the parent does not hold", () => {
    const child = restrictForChild(parent, manifestOf(["read-page", "file-write"]), 0);
    expect(child.allowed).toEqual(["read-page"]);
    expect(child.refused).toEqual(["file-write"]);
  });

  it("keeps a parent's gate gated for the child", () => {
    const child = restrictForChild(parent, manifestOf(["act-on-page"]), 0);
    expect(child.gated).toEqual(["act-on-page"]);
    expect(child.allowed).toEqual([]);
  });

  it("cannot promote a gated capability by passing it down", () => {
    const child = restrictForChild(parent, manifestOf(["connector-write"]), 0);
    const grandchild = restrictForChild(child, manifestOf(["connector-write"]), 1);
    expect(grandchild.allowed).toEqual([]);
    expect(grandchild.gated).toEqual(["connector-write"]);
  });

  it("narrows monotonically down a chain", () => {
    const child = restrictForChild(parent, manifestOf(["read-page", "act-on-page"]), 0);
    const grandchild = restrictForChild(child, manifestOf(["read-page"]), 1);
    expect(grandchild.allowed).toEqual(["read-page"]);
    expect(grandchild.refused).toEqual([]);
  });

  it("stops a subflow chain at the depth bound rather than at a stack overflow", () => {
    expect(() =>
      restrictForChild(parent, manifestOf(["read-page"]), MAX_SUBFLOW_DEPTH)
    ).toThrow(CapabilityError);
  });

  it("refuses a depth that is not a whole number", () => {
    expect(() => restrictForChild(parent, manifestOf(["read-page"]), -1)).toThrow(CapabilityError);
  });
});

describe("description", () => {
  it("says what runs, what stops, and what cannot happen", () => {
    const effective = resolveManifest(
      manifestOf(["read-page", "connector-write", "external-message"]),
      capabilityPolicy({ "read-page": "allow", "connector-write": "ask" })
    );

    const sentence = describeCapabilities(effective);
    expect(sentence).toContain("This may read the pages it was granted.");
    expect(sentence).toContain("pauses for your approval");
    expect(sentence).toContain("change records in the configured connector");
    expect(sentence).toContain("It may not send a message outside this application.");
  });

  it("says plainly when nothing runs unattended", () => {
    const effective = resolveManifest(
      manifestOf(["connector-write"]),
      capabilityPolicy({ "connector-write": "ask" })
    );
    expect(describeCapabilities(effective)).toContain("does nothing without asking you first");
  });

  it("names every capability in prose rather than as an identifier", () => {
    const all = manifestOf([...(["read-page"] as Capability[])]);
    expect(describeCapabilities(resolveManifest(all, capabilityPolicy({ "read-page": "allow" }))))
      .not.toContain("read-page");
  });
});

describe("payload validation", () => {
  it("refuses a capability that does not exist", () => {
    expect(() =>
      parseCapabilityPolicyPayload({ decisions: { "delete-everything": "allow" } })
    ).toThrow(IpcValidationError);
  });

  it("refuses a decision that is not one of the three", () => {
    expect(() =>
      parseCapabilityPolicyPayload({ decisions: { "read-page": "maybe" } })
    ).toThrow(IpcValidationError);
  });

  it("downgrades a never-unattended allow that arrived over IPC", () => {
    const policy = parseCapabilityPolicyPayload({ decisions: { "connector-write": "allow" } });
    expect(decisionFor(policy, "connector-write")).toBe("ask");
  });

  it("refuses a manifest naming a capability this build does not have", () => {
    expect(() => parseCapabilityManifestPayload({ required: ["mine-bitcoin"] })).toThrow(
      IpcValidationError
    );
  });

  it("refuses a payload carrying a prototype-polluting key", () => {
    expect(() => parseCapabilityPolicyPayload(JSON.parse('{"__proto__":{"x":1}}'))).toThrow(
      IpcValidationError
    );
  });

  it("reads an absent manifest as needing nothing", () => {
    expect(parseCapabilityManifestPayload({}).required).toEqual([]);
  });
});
