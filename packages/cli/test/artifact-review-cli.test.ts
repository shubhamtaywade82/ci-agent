import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/run.js";
import { InMemoryAuditStore } from "@nemesis-oss/ci-agent-core";
import { FakeLlm, FakeRepoHost } from "../../core/test/fakes.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("CLI run: artifact-review mode", () => {
  it("loads unit and rubric files and creates deduplicated advisory issue", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ci-agent-art-"));
    const cfg = join(dir, "ci-agent.yml");
    const unitFile = join(dir, "unit.json");
    const rubricFile = join(dir, "rubric.md");

    await writeFile(
      cfg,
      [
        "version: 1",
        "enabled: true",
        "modes:",
        "  scan:",
        "    enabled: true",
        "    autonomy: issue",
        "dataPolicy:",
        "  classification: public",
        "  sendSourceToCloud: true",
      ].join("\n"),
    );
    await writeFile(
      unitFile,
      JSON.stringify({
        id: "rails-testing",
        kind: "skill-library",
        sourceSha: SHA,
        unitHash: "u1",
        primaryPaths: ["skills/rails-testing/SKILL.md"],
        contextPaths: [],
        reviewProfile: "ruby-rails-skills",
        rubricVersion: "v1",
      }),
    );
    await writeFile(rubricFile, "# Rubric\nCheck verification accuracy.\n");

    const host = new FakeRepoHost();
    host.files.set("skills/rails-testing/SKILL.md", "# Rails Testing\nRun bundle exec rspec.\n");
    const issues: Array<{ title: string; body: string }> = [];
    Object.assign(host, {
      getDefaultBranch: async () => ({ name: "main", headSha: SHA }),
      listIssues: async () => [],
      createIssue: async (i: { title: string; body: string }) => {
        issues.push(i);
      },
    });
    const llm = new FakeLlm();
    llm.queue.push({
      unitId: "rails-testing",
      sourceSha: SHA,
      unitHash: "u1",
      rubricVersion: "v1",
      summary: "One finding",
      findings: [
        {
          category: "verification",
          severity: "minor",
          path: "skills/rails-testing/SKILL.md",
          startLine: 2,
          endLine: 2,
          evidence: "Run bundle exec rspec.",
          problem: "Should also note Minitest when repo uses Minitest.",
          recommendation: "Mention Minitest detection before running RSpec.",
          confidence: "high",
          fixClass: "human-approved",
        },
      ],
    });

    const res = await run({
      configPath: cfg,
      env: {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: "acme/ruby-skills",
        GH_TOKEN: "tok",
        OLLAMA_API_KEY: "ok",
        OLLAMA_MODEL_REVIEW: "glm-5.3-flash",
        CI_AGENT_REVIEW_UNIT_FILE: unitFile,
        CI_AGENT_REVIEW_RUBRIC_FILE: rubricFile,
      },
      overrides: {
        host,
        llm,
        audit: new InMemoryAuditStore(),
        payload: JSON.stringify({ inputs: { mode: "artifact-review" } }),
      },
      stdout: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.mode).toBe("artifact-review");
    expect(res.outcome).toBe("issues-created");
    expect(issues).toHaveLength(1);
    expect(llm.calls[0]!.user).toContain("Check verification accuracy.");
  });
});
