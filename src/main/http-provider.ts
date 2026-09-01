/**
 * The one place a credential goes onto the wire.
 *
 * Everything about the request except authorisation is built in
 * `../shared/provider-request.js`, which never receives a key. This module adds
 * the header immediately before sending and does nothing else with it: it is not
 * logged, not stored, not returned, and not included in any error.
 *
 * Four rules make this safe to point at a user-supplied endpoint:
 *
 *   1. **Redirects are refused, never followed.** This is the rule that matters
 *      most. A provider endpoint that answers 302 to another host would, under a
 *      following client, receive the Authorization header on the second request
 *      - handing the key to whoever controls the redirect target. `redirect:
 *      "error"` means a redirect is a failed request rather than a silent
 *      forward.
 *   2. **The request is bounded in time.** A provider that accepts a connection
 *      and never answers would otherwise hold a run open forever.
 *   3. **The response is bounded in size**, read against the bytes as they
 *      arrive rather than against a header the server chose.
 *   4. **Failures are codes.** A provider's own error text is remote content
 *      and could carry anything, including fragments of the request that was
 *      sent to it. The chrome renders wording it holds itself.
 */
import {
  buildChatTurn,
  classifyProviderError,
  dialectFor,
  errorForStatus,
  MAX_PROMPT_LENGTH,
  MAX_RESPONSE_BYTES,
  parseChatOutcome,
  REQUEST_TIMEOUT_MS,
  type ChatMessage,
  type ChatOutcome,
  type ProviderErrorCode,
  type ProviderResult
} from "../shared/provider-request.js";
import type { ProviderId } from "../shared/agents.js";
import type { McpToolDescriptor } from "../shared/mcp.js";
import { readBoundedStream } from "./favicon.js";

/** The fetch this module uses. Injected so the whole path is testable. */
export type FetchPort = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly redirect: "error";
    readonly signal: AbortSignal;
  }
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}>;

export interface ProviderCallOptions {
  readonly provider: ProviderId;
  readonly model: string;
  readonly baseUrl: string | null;
  /** Null when the provider authenticates itself, such as a local runtime. */
  readonly credential: string | null;
  readonly prompt: string;
  /** The route's configured temperature, or null to send none at all. */
  readonly temperature?: number | null;
  readonly fetch: FetchPort;
  /** Lets a cancelled run abandon a request in flight. */
  readonly signal?: AbortSignal;
}

/**
 * One turn of a conversation that may involve tools.
 *
 * The same call as `callProvider`, with the prompt replaced by a transcript and
 * a tool list. It is a separate entry point rather than a flag because the two
 * return different things: a turn can legitimately come back with no prose at
 * all, having asked for a tool instead, and a caller of `callProvider` would be
 * right to treat that as a failure.
 */
export interface ProviderTurnOptions {
  readonly provider: ProviderId;
  readonly model: string;
  readonly baseUrl: string | null;
  readonly credential: string | null;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly McpToolDescriptor[];
  readonly system?: string | null;
  readonly temperature?: number | null;
  readonly fetch: FetchPort;
  readonly signal?: AbortSignal;
}

/**
 * Bounds an error body.
 *
 * Far smaller than the reply cap, because the only thing read out of this is one
 * short token: a provider that answers a refusal with a megabyte is answering a
 * question nobody asked.
 */
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * Reads a refusal closely enough to say which refusal it was.
 *
 * This is the one place the module reads a body it will not return, and rule 4
 * at the top of the file still holds in full: what comes back is a code from
 * this application's own closed set. `classifyProviderError` compares one
 * machine-readable field against a fixed table and returns nothing that is not
 * already in that set, so no byte of the provider's text is rendered, logged,
 * stored, or returned - and a body that cannot be read at all simply leaves the
 * status code to decide, which is what happened before.
 *
 * Reading it at all is the change. Discarding it unread was safe and made every
 * refusal the same sentence: a retired model id, a request the model would not
 * accept, and a provider having an outage were one code between them.
 */
async function classifyFailure(response: {
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}): Promise<ProviderErrorCode> {
  const fallback = errorForStatus(response.status);

  let parsed: unknown;
  try {
    const bytes = await readBoundedStream(response.body, MAX_ERROR_BYTES);
    if (bytes === null || bytes.byteLength === 0) return fallback;
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    // An HTML error page from a gateway, a truncated body, a stream that failed
    // mid-read. None of them says anything the status has not already said.
    return fallback;
  }

  return classifyProviderError(response.status, parsed);
}

/**
 * Adds authorisation for one request.
 *
 * Returns a fresh object rather than mutating the shared headers, so the key
 * exists only inside this call's own map and goes out of scope with it.
 */
function withAuthorisation(
  headers: Readonly<Record<string, string>>,
  provider: ProviderId,
  credential: string | null
): Record<string, string> {
  const sent: Record<string, string> = { ...headers };
  if (credential === null || credential.length === 0) return sent;

  /*
   * Anthropic and Google each take their key in their own header; everything
   * else this app speaks to uses a bearer token.
   *
   * Google's API also accepts the key as a `?key=` query parameter, and that
   * form is deliberately not used. A credential in a URL is written to server
   * logs, proxy logs, and any intermediary that records request lines - none of
   * which is true of a header. A test asserts the key never appears in the URL
   * for any provider, so this cannot regress into the more convenient form.
   */
  if (provider === "anthropic") sent["x-api-key"] = credential;
  else if (provider === "google") sent["x-goog-api-key"] = credential;
  else sent["authorization"] = `Bearer ${credential}`;

  return sent;
}

/**
 * Calls a provider and returns its text, or a code.
 *
 * Never throws and never returns anything derived from the provider's error
 * body, so a caller can put the result straight into a run log.
 */
export async function callProvider(options: ProviderCallOptions): Promise<ProviderResult> {
  const outcome = await callProviderTurn({
    provider: options.provider,
    model: options.model,
    baseUrl: options.baseUrl,
    credential: options.credential,
    messages: [{ role: "user", text: options.prompt.slice(0, MAX_PROMPT_LENGTH) }],
    fetch: options.fetch,
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });

  if (!outcome.ok) return outcome;

  // This caller asked a question. A turn that only asked for a tool is no
  // answer to it, and reporting it as a silent success would be worse than
  // reporting that the reply could not be read.
  return outcome.reply.text.length > 0
    ? { ok: true, text: outcome.reply.text }
    : { ok: false, code: "malformed-reply" };
}

/**
 * Calls a provider for one turn, which may come back asking for tools.
 *
 * Same guarantees as `callProvider`: never throws, never returns anything
 * derived from the provider's error body, and never lets the credential out of
 * this function.
 */
export async function callProviderTurn(options: ProviderTurnOptions): Promise<ChatOutcome> {
  const dialect = dialectFor(options.provider);
  if (dialect === null) return { ok: false, code: "unsupported-provider" };

  // A provider that authenticates requests must have something to authenticate
  // with. Ollama and the CLIs are the exceptions and pass null deliberately.
  const needsCredential = options.provider !== "ollama";
  if (needsCredential && (options.credential === null || options.credential.length === 0)) {
    return { ok: false, code: "no-credential" };
  }

  const request = buildChatTurn({
    provider: options.provider,
    model: options.model,
    baseUrl: options.baseUrl,
    messages: options.messages,
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.system === undefined ? {} : { system: options.system }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature })
  });
  if (request === null) return { ok: false, code: "bad-endpoint" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  // A cancelled run abandons the request rather than waiting for the timeout.
  const onCancel = (): void => controller.abort();
  options.signal?.addEventListener("abort", onCancel, { once: true });

  try {
    let response: Awaited<ReturnType<FetchPort>>;
    try {
      response = await options.fetch(request.url, {
        method: "POST",
        headers: withAuthorisation(request.headers, options.provider, options.credential),
        body: request.body,
        // Never follow. See the note at the top of this file.
        redirect: "error",
        signal: controller.signal
      });
    } catch {
      if (options.signal?.aborted === true) return { ok: false, code: "cancelled" };
      if (controller.signal.aborted) return { ok: false, code: "timeout" };
      /*
       * A refused redirect surfaces as a fetch failure, indistinguishable here
       * from a DNS or TLS failure. Both are reported as `network`: the
       * difference does not change what the user should do, and guessing at it
       * from an error message would be reading remote text to decide.
       */
      return { ok: false, code: "network" };
    }

    if (!response.ok) return { ok: false, code: await classifyFailure(response) };

    /*
     * The body is a second place the request can fail, and it was the one place
     * this function could still throw.
     *
     * Headers arriving is not the request completing. A provider that answers
     * 200 and then drops the connection, a run cancelled while the reply is
     * still streaming, and the read timing out all reject inside
     * `readBoundedStream` rather than at the `fetch` above - so they escaped the
     * catch that was written for exactly them, and the "never throws" promise at
     * the top of this file was true only for a body that arrived whole.
     *
     * Every caller happens to wrap this, so nothing crashed; what was lost was
     * which failure it had been. A cancelled run reported the same code as a
     * provider having an outage. The same three questions the fetch catch asks
     * are asked here, in the same order and for the same reasons.
     */
    let bytes: Uint8Array | null;
    try {
      bytes = await readBoundedStream(response.body, MAX_RESPONSE_BYTES);
    } catch {
      if (options.signal?.aborted === true) return { ok: false, code: "cancelled" };
      if (controller.signal.aborted) return { ok: false, code: "timeout" };
      return { ok: false, code: "network" };
    }

    if (bytes === null) return { ok: false, code: "too-large" };
    if (bytes.byteLength === 0) return { ok: false, code: "malformed-reply" };

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      return { ok: false, code: "malformed-reply" };
    }

    return parseChatOutcome(request.dialect, parsed);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCancel);
  }
}
