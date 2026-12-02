#!/usr/bin/env node
/**
 * GitLab CI cannot be triggered by merge request comments. This tiny webhook receiver
 * listens for GitLab "Comments" (Note Hook) events on merge requests and starts a
 * pipeline on the MR source branch with AGENT_EVENT=review_comment and AGENT_MR_IID,
 * which runs the reviewer-agent job.
 *
 * Env:
 *   PORT                  (default 8080)
 *   GITLAB_RELAY_SECRET   must match the webhook "Secret token"
 *   GITLAB_TRIGGER_TOKEN  pipeline trigger token (Settings > CI/CD > Pipeline trigger tokens)
 *   GITLAB_API_URL        e.g. https://gitlab.com/api/v4
 */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { MARKER_PREFIX } from "../config.js";

const port = Number(process.env.PORT ?? 8080);
const secret = process.env.GITLAB_RELAY_SECRET ?? "";
const triggerToken = process.env.GITLAB_TRIGGER_TOKEN ?? "";
const api = process.env.GITLAB_API_URL ?? "https://gitlab.com/api/v4";

if (!secret || !triggerToken) {
  console.error("GITLAB_RELAY_SECRET and GITLAB_TRIGGER_TOKEN are required");
  process.exit(1);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

async function trigger(projectId: number, ref: string, mrIid: number): Promise<void> {
  const body = new URLSearchParams({
    token: triggerToken,
    ref,
    "variables[AGENT_EVENT]": "review_comment",
    "variables[AGENT_MR_IID]": String(mrIid),
  });
  const res = await fetch(`${api}/projects/${projectId}/trigger/pipeline`, { method: "POST", body });
  if (!res.ok) throw new Error(`trigger failed: ${res.status} ${await res.text()}`);
}

createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(req.url === "/healthz" ? 200 : 405).end();
    return;
  }
  if (!safeEqual(String(req.headers["x-gitlab-token"] ?? ""), secret)) {
    res.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    try {
      const ev = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const note = ev.object_attributes;
      const mr = ev.merge_request;
      const relevant =
        ev.object_kind === "note" &&
        note?.noteable_type === "MergeRequest" &&
        !note.system &&
        !String(note.note ?? "").includes(MARKER_PREFIX) &&
        mr?.state === "opened" &&
        mr.source_project_id === mr.target_project_id;
      if (relevant) {
        await trigger(ev.project.id, mr.source_branch, mr.iid);
        console.log(`triggered agent for !${mr.iid} (note ${note.id})`);
      }
      res.writeHead(202).end();
    } catch (err) {
      console.error(err);
      res.writeHead(500).end();
    }
  });
}).listen(port, () => console.log(`gitlab relay listening on :${port}`));
