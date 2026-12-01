/**
 * The marker-comment ledger: one bot-authored comment per PR that records the findings already reported, the
 * heads each review kind has run on, and when the last run happened. Only bot-authored comments are read, so a
 * person's comment cannot poison the ledger.
 */

import { MARKER } from "./review-body.js";
import type { PullRequestRef, ReviewedHead, RepoHost } from "./types.js";

export interface LedgerComment {
  body: string;
  fingerprints: Set<string>;
  lastRunAt: string | null;
  heads: ReviewedHead[];
}

const MAX_RECORDED_HEADS = 50;

/** Adds this run's head and keeps the most recent records. */
export function recordHead(heads: readonly ReviewedHead[], kind: string, sha: string): ReviewedHead[] {
  const rest = heads.filter((h) => !(h.kind === kind && h.sha === sha));
  return [...rest, { kind, sha }].slice(-MAX_RECORDED_HEADS);
}

export async function loadLedger(host: RepoHost, pr: PullRequestRef): Promise<LedgerComment> {
  const marker = await host.findMarkerComment(pr.number, MARKER);
  if (!marker) return { body: "", fingerprints: new Set(), lastRunAt: null, heads: [] };
  return parseLedger(marker.body);
}

export function parseLedger(body: string): LedgerComment {
  const fingerprints = new Set<string>();
  let lastRunAt: string | null = null;
  const fpMatch = /fingerprints:\s*([0-9a-f,-]*)/.exec(body);
  const atMatch = /last-run:\s*(\S+)/.exec(body);
  const headsMatch = /^reviewed-heads:\s*(.*)$/m.exec(body);
  if (fpMatch?.[1]) {
    for (const fp of fpMatch[1].split(",")) {
      if (fp.trim().length > 0) fingerprints.add(fp.trim());
    }
  }
  if (atMatch?.[1]) lastRunAt = atMatch[1];
  const heads: ReviewedHead[] = (headsMatch?.[1] ?? "")
    .split(",")
    .map((entry) => entry.trim().split("@"))
    .filter((parts): parts is [string, string] => parts.length === 2 && parts[0] !== "" && parts[1] !== "")
    .map(([kind, sha]) => ({ kind, sha }));
  return { body, fingerprints, lastRunAt, heads };
}

export async function updateLedgerComment(
  host: RepoHost,
  pr: PullRequestRef,
  update: { lastRunAt: string; fingerprints: string[]; heads: readonly ReviewedHead[]; summary: string },
): Promise<void> {
  const existing = await host.findMarkerComment(pr.number, MARKER);
  const body = [
    update.summary,
    "",
    `last-run: ${update.lastRunAt}`,
    `fingerprints: ${update.fingerprints.join(",")}`,
    `reviewed-heads: ${update.heads.map((h) => `${h.kind}@${h.sha}`).join(",")}`,
    MARKER,
  ].join("\n");
  if (existing) {
    await host.updateComment(pr.number, existing.id, body);
  } else {
    await host.createComment(pr.number, body);
  }
}
