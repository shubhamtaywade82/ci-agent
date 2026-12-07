import { describe, it, expect, vi } from "vitest";
import { probeOllamaCloud } from "../src/index.js";

describe("probeOllamaCloud (parity row 8)", () => {
  it("explicitly skips when OLLAMA_API_KEY is absent", async () => {
    const res = await probeOllamaCloud({ apiKey: "", model: "qwen3-coder:480b" });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.gate).toBe("config");
  });

  it("fails at model-tag gate when configured model is not offered", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ models: [{ name: "other-model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await probeOllamaCloud({
      host: "https://ollama.example.invalid",
      apiKey: "secret",
      model: "missing-model",
      fetch: fakeFetch,
    });
    expect(res.ok).toBe(false);
    expect(res.gate).toBe("model-tag");
  });

  it("passes all three gates when auth, tag, and structured inference succeed", async () => {
    const fakeFetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "beam" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          model: "beam",
          created_at: "2026-12-05T00:00:00Z",
          message: { role: "assistant", content: JSON.stringify({ status: "ok", reply: "canary ok" }) },
          done: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const res = await probeOllamaCloud({
      host: "https://ollama.example.invalid",
      apiKey: "secret",
      model: "beam",
      fetch: fakeFetch,
    });
    expect(res.ok).toBe(true);
    expect(res.gate).toBe("ok");
  });

  it("sends no output cap, so a reasoning model can finish thinking before it replies", async () => {
    let sentOptions: Record<string, unknown> | undefined;
    const fakeFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "gpt-oss:120b" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      sentOptions = (JSON.parse(String(init?.body)) as { options?: Record<string, unknown> }).options;
      return new Response(
        JSON.stringify({
          model: "gpt-oss:120b",
          message: { role: "assistant", content: JSON.stringify({ status: "ok", reply: "canary ok" }) },
          done: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const res = await probeOllamaCloud({
      host: "https://ollama.example.invalid",
      apiKey: "secret",
      model: "gpt-oss:120b",
      fetch: fakeFetch,
    });
    expect(res.ok).toBe(true);
    expect(sentOptions).toEqual({ temperature: 0, seed: 42 });
  });
});
