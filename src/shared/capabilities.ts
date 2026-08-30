/**
 * Capabilities: what a piece of work is allowed to reach for.
 *
 * The other contracts in this directory each police one kind of authority - a
 * workflow's origins, an extraction's schema, a connector's fields. This module
 * is the layer underneath all three: a vocabulary for *declaring* what a unit of
 * work needs, a policy for what a person allowed, and one function that
 * intersects them. Anything that can run - a plan step, a workflow procedure, an
 * agent turn, a subflow - can be checked the same way.
 *
 * Four rules, and all four are properties of `resolveManifest` rather than
 * instructions to a caller:
 *
 *   1. **Undeclared is unavailable.** A capability absent from a manifest is not
 *      granted, whatever the policy says. The policy can only ever narrow what
 *      was declared, so a permissive policy attached to a modest piece of work
 *      does not quietly enlarge it.
 *
 *   2. **Deny wins, and asking is not allowing.** Three decisions, not two: a
 *      capability is refused outright, gated behind a person, or open. An
 *      executor that treats `ask` as `allow` because a gate was inconvenient has
 *      to say so in its own code, because nothing here will return `allow` for
 *      it.
 *
 *   3. **A child can only ever hold less.** `restrictForChild` intersects a
 *      parent's *effective* grant with a child's declaration. There is no
 *      parameter for widening and no path that returns a capability the parent
 *      did not already hold, so a subflow cannot be the place authority appears.
 *      Nesting is depth-bounded for the same reason.
 *
 *   4. **Some capabilities can never be open.** `NEVER_UNATTENDED` are the ones
 *      whose consequences leave the machine or change who the user is to a
 *      service. A policy may deny them; it may not set them to `allow`, and the
 *      parser downgrades an attempt rather than trusting a caller not to make
 *      it.
 *
 * Pure ASCII and pure functions, so a capability decision is checkable without a
 * runtime, a provider, or a browser.
 */

import {
  requireArray,
  requireOneOf,
  requirePlainObject,
  IpcValidationError
} from "./ipc-validation.js";

/* -------------------------------------------------------------------------- */
/* The vocabulary                                                              */
/* -------------------------------------------------------------------------- */

/**
 * What a unit of work can need.
 *
 * Deliberately coarse. A vocabulary with one entry per browser tool would be a
 * second copy of `./browser-tools.js` that drifts from it, and a review card
 * listing forty capabilities is one nobody reads. These are the distinctions a
 * person actually makes when deciding whether to let something run: does it read
 * the page or change it, does anything leave the machine, does it write.
 */
export const CAPABILITIES = [
  "read-page",
  "act-on-page",
  "navigate",
  "screenshot",
  "model-call",
  "page-text-to-provider",
  "knowledge-read",
  "connector-read",
  "connector-write",
  "external-message",
  "file-write",
  "subflow"
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/**
 * The capabilities that may be gated but never opened.
 *
 * Each one either leaves the browsing session behind or changes state somebody
 * else can see. `page-text-to-provider` is here because it is the moment a
 * signed-in page becomes a third party's copy, and a standing yes to that is a
 * decision made once about every page a workflow will ever read.
 */
export const NEVER_UNATTENDED: readonly Capability[] = [
  "connector-write",
  "external-message",
  "page-text-to-provider"
];

/** What a person decided about one capability. */
export const CAPABILITY_DECISIONS = ["deny", "ask", "allow"] as const;
export type CapabilityDecision = (typeof CAPABILITY_DECISIONS)[number];

/** How many levels of subflow may nest before the chain is refused. */
export const MAX_SUBFLOW_DEPTH = 3;

/* -------------------------------------------------------------------------- */
/* Manifests and policies                                                      */
/* -------------------------------------------------------------------------- */

/**
 * What a unit of work says it needs.
 *
 * A set, not a request: declaring a capability does not obtain it. The manifest
 * exists so that a review card can be written before anything runs, and so that
 * a run reaching for something undeclared is a bug with a name rather than an
 * unnoticed widening.
 */
export interface CapabilityManifest {
  readonly required: readonly Capability[];
}

/**
 * What a person allowed.
 *
 * Absent entries are `deny`. That is the whole reason this is stored as a sparse
 * record rather than a complete one: a policy written by an older build, a
 * truncated file, or a payload that lost a field all read as "refuse", and a
 * capability this build later invents is refused by every policy written before
 * it existed.
 */
export interface CapabilityPolicy {
  readonly decisions: Readonly<Partial<Record<Capability, CapabilityDecision>>>;
}

export function closedCapabilityPolicy(): CapabilityPolicy {
  return { decisions: {} };
}

export function manifestOf(required: readonly Capability[]): CapabilityManifest {
  const seen = new Set<Capability>();
  for (const capability of required) {
    if (CAPABILITIES.includes(capability)) seen.add(capability);
  }
  return { required: CAPABILITIES.filter((capability) => seen.has(capability)) };
}

/**
 * Builds a policy, downgrading anything that may not be opened.
 *
 * The downgrade is silent by design: an `allow` on a never-unattended capability
 * is not a decision a user could have meant to be honoured, and refusing the
 * whole policy would lose the decisions around it that were fine.
 */
export function capabilityPolicy(
  decisions: Readonly<Partial<Record<Capability, CapabilityDecision>>>
): CapabilityPolicy {
  const resolved: Partial<Record<Capability, CapabilityDecision>> = {};

  for (const capability of CAPABILITIES) {
    const decision = decisions[capability];
    if (decision === undefined || !CAPABILITY_DECISIONS.includes(decision)) continue;

    resolved[capability] =
      decision === "allow" && NEVER_UNATTENDED.includes(capability) ? "ask" : decision;
  }

  return { decisions: resolved };
}

export function decisionFor(policy: CapabilityPolicy, capability: Capability): CapabilityDecision {
  return policy.decisions[capability] ?? "deny";
}

/* -------------------------------------------------------------------------- */
/* Resolution                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * What a unit of work may actually do.
 *
 * `allowed` runs without stopping. `gated` runs only after a person says so.
 * `refused` does not run at all, and is kept rather than discarded so a review
 * surface can say "this workflow wants to write a file and is not permitted to"
 * instead of silently presenting a procedure that will fail halfway through.
 */
export interface EffectiveCapabilities {
  readonly allowed: readonly Capability[];
  readonly gated: readonly Capability[];
  readonly refused: readonly Capability[];
}

export function resolveManifest(
  manifest: CapabilityManifest,
  policy: CapabilityPolicy
): EffectiveCapabilities {
  const allowed: Capability[] = [];
  const gated: Capability[] = [];
  const refused: Capability[] = [];

  // Iterating the manifest, not the policy: a capability the policy allows but
  // the work never declared is not granted. See rule 1.
  for (const capability of manifest.required) {
    const decision = decisionFor(policy, capability);
    if (decision === "allow") allowed.push(capability);
    else if (decision === "ask") gated.push(capability);
    else refused.push(capability);
  }

  return { allowed, gated, refused };
}

/** Whether a unit of work can run at all under a policy. */
export function isRunnable(effective: EffectiveCapabilities): boolean {
  return effective.refused.length === 0;
}

/**
 * Whether one capability may be exercised right now without asking.
 *
 * The question an executor asks before every action. It returns false for a
 * gated capability, which is what makes forgetting the gate impossible to do by
 * accident: the permissive answer requires the caller to have handled `ask`.
 */
export function mayProceedUnattended(
  effective: EffectiveCapabilities,
  capability: Capability
): boolean {
  return effective.allowed.includes(capability);
}

export function needsApproval(
  effective: EffectiveCapabilities,
  capability: Capability
): boolean {
  return effective.gated.includes(capability);
}

/* -------------------------------------------------------------------------- */
/* Delegation                                                                  */
/* -------------------------------------------------------------------------- */

export class CapabilityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CapabilityError";
  }
}

/**
 * The grant a child receives from a parent.
 *
 * Intersection, in one direction only. A capability the parent holds as `gated`
 * stays gated for the child - a subflow is not a way to spend a parent's
 * approval once and act on it repeatedly - and a capability the parent does not
 * hold is refused however the child declared it.
 *
 * `depth` is checked here rather than by a runner keeping count, so a cycle
 * between two subflows that each call the other terminates at a refusal instead
 * of at a stack overflow.
 */
export function restrictForChild(
  parent: EffectiveCapabilities,
  child: CapabilityManifest,
  depth: number
): EffectiveCapabilities {
  if (!Number.isInteger(depth) || depth < 0) {
    throw new CapabilityError("A subflow depth must be a whole number.");
  }
  if (depth >= MAX_SUBFLOW_DEPTH) {
    throw new CapabilityError(`Subflows may nest at most ${MAX_SUBFLOW_DEPTH} deep.`);
  }

  const inherited = capabilityPolicy(
    Object.fromEntries([
      ...parent.allowed.map((capability) => [capability, "allow"] as const),
      ...parent.gated.map((capability) => [capability, "ask"] as const)
    ]) as Partial<Record<Capability, CapabilityDecision>>
  );

  return resolveManifest(child, inherited);
}

/* -------------------------------------------------------------------------- */
/* Description                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * How each capability reads in a sentence a person checks.
 *
 * Written as verb phrases rather than as the identifiers, because a review card
 * listing `page-text-to-provider` is one that gets skimmed, and this is the
 * exact line where skimming is the failure.
 */
const CAPABILITY_PHRASES: Readonly<Record<Capability, string>> = {
  "read-page": "read the pages it was granted",
  "act-on-page": "click and type on those pages",
  navigate: "open addresses on those sites",
  screenshot: "take screenshots",
  "model-call": "ask the configured model",
  "page-text-to-provider": "send page text to the model provider",
  "knowledge-read": "search the local sources you selected",
  "connector-read": "read from the configured connector",
  "connector-write": "change records in the configured connector",
  "external-message": "send a message outside this application",
  "file-write": "write a local file",
  subflow: "call another reviewed workflow"
};

function joinPhrases(parts: readonly string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] as string;
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) as string}`;
}

/**
 * The authority in plain language, for the card shown before anything is armed.
 *
 * Always three sentences in the same order - what runs freely, what stops, what
 * cannot happen at all - so the shape is familiar and the absent third sentence
 * is noticeable. The refusals are stated because "it may not send messages" is
 * the reassurance a person is actually looking for, and it cannot be inferred
 * from a list of what is permitted.
 */
export function describeCapabilities(effective: EffectiveCapabilities): string {
  const sentences: string[] = [];

  sentences.push(
    effective.allowed.length === 0
      ? "This does nothing without asking you first."
      : `This may ${joinPhrases(effective.allowed.map((c) => CAPABILITY_PHRASES[c]))}.`
  );

  if (effective.gated.length > 0) {
    sentences.push(
      `It pauses for your approval before it can ${joinPhrases(
        effective.gated.map((c) => CAPABILITY_PHRASES[c])
      )}.`
    );
  }

  if (effective.refused.length > 0) {
    sentences.push(
      `It may not ${joinPhrases(effective.refused.map((c) => CAPABILITY_PHRASES[c]))}.`
    );
  }

  return sentences.join(" ");
}

/* -------------------------------------------------------------------------- */
/* Payload validation                                                          */
/* -------------------------------------------------------------------------- */

export function parseCapabilityManifestPayload(raw: unknown): CapabilityManifest {
  const root = requirePlainObject(raw, "Capability manifest");
  const required = requireArray(root["required"] ?? [], "Capabilities", CAPABILITIES.length).map(
    (entry) => requireOneOf(entry, CAPABILITIES, "Capability")
  );

  return manifestOf(required);
}

/**
 * Reads a policy the renderer proposed.
 *
 * Unknown capability names are refused rather than dropped. A dropped one reads
 * as `deny` and would be harmless, but a payload naming a capability this build
 * does not have is a renderer and a main process that disagree about what the
 * product does, and that is worth failing on rather than absorbing.
 */
export function parseCapabilityPolicyPayload(raw: unknown): CapabilityPolicy {
  const root = requirePlainObject(raw, "Capability policy");
  const decisions = requirePlainObject(root["decisions"] ?? {}, "Capability decisions");

  const resolved: Partial<Record<Capability, CapabilityDecision>> = {};

  for (const [key, value] of Object.entries(decisions)) {
    if (!CAPABILITIES.includes(key as Capability)) {
      throw new IpcValidationError("Capability policy names a capability that does not exist.");
    }
    resolved[key as Capability] = requireOneOf(value, CAPABILITY_DECISIONS, "Capability decision");
  }

  return capabilityPolicy(resolved);
}
