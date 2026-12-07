/**
 * Ollama Cloud connectivity canary (parity matrix row 8).
 *
 * Three sequential gates:
 *   1. Auth/transport: GET /api/tags lists at least one model tag.
 *   2. Configured model tag is offered by the subscription.
 *   3. Minimal structured inference succeeds and validates against JSON Schema.
 */

import { OllamaClient } from "@nemesis-oss/ollama-sdk";
import { Ajv } from "ajv";

const ajv = new Ajv({ allErrors: true });

const PROBE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "reply"],
  properties: {
    status: { type: "string", const: "ok" },
    reply: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const validateProbe = ajv.compile(PROBE_SCHEMA);

export interface ProbeOptions {
  host?: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface ProbeResult {
  ok: boolean;
  skipped?: boolean;
  gate: "config" | "auth" | "model-tag" | "inference" | "ok";
  detail: string;
  latencyMs?: number;
}

export async function probeOllamaCloud(opts: ProbeOptions): Promise<ProbeResult> {
  const apiKey = opts.apiKey ?? process.env.OLLAMA_API_KEY ?? "";
  if (!apiKey) {
    return { ok: true, skipped: true, gate: "config", detail: "OLLAMA_API_KEY missing — connectivity canary skipped" };
  }
  if (!opts.model) {
    return { ok: false, gate: "config", detail: "OLLAMA_MODEL is required for canary probe" };
  }

  let host = opts.host ?? process.env.OLLAMA_HOST ?? "https://ollama.com";
  while (host.endsWith("/")) host = host.slice(0, -1);
  const client = new OllamaClient({
    baseUrl: host,
    apiKey,
    timeoutMs: opts.timeoutMs ?? 60_000,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  let tags: string[];
  try {
    const models = await client.listModels();
    tags = models.map((m) => m.name).filter((n): n is string => Boolean(n));
  } catch (err) {
    return { ok: false, gate: "auth", detail: `auth/transport failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!tags.includes(opts.model)) {
    return {
      ok: false,
      gate: "model-tag",
      detail: `model "${opts.model}" not offered (available: ${tags.slice(0, 10).join(", ") || "none"})`,
    };
  }

  const started = Date.now();
  try {
    const res = await client.chat({
      model: opts.model,
      stream: false,
      messages: [
        {
          role: "system",
          content: `Reply with ONLY JSON matching schema: ${JSON.stringify(PROBE_SCHEMA)}`,
        },
        {
          role: "user",
          content: 'Reply with {"status":"ok","reply":"canary ok"}.',
        },
      ],
      // No num_predict: a reasoning model spends a small cap on thinking and returns empty content.
      options: { temperature: 0, seed: 42 },
    });
    const text = res?.message?.content ?? "";
    const parsed: unknown = JSON.parse(text.trim());
    if (!validateProbe(parsed)) {
      return { ok: false, gate: "inference", detail: `invalid probe payload: ${ajv.errorsText(validateProbe.errors)}` };
    }
    const latencyMs = Date.now() - started;
    return { ok: true, gate: "ok", detail: `canary ok (${latencyMs}ms): ${(parsed as { reply: string }).reply}`, latencyMs };
  } catch (err) {
    return { ok: false, gate: "inference", detail: `inference failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
