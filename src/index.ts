#!/usr/bin/env node
import { parseCli, resolveEvent, type CliOptions } from "./event.js";
import { log, printSummary, runOnce } from "./run.js";
import { writeProposalLocally } from "./local/write.js";
import { configureLocalEnv, detectLocalRepo, type LocalRepo } from "./local/env.js";
import { currentBranch, findPr, openOrFindPr } from "./local/pr.js";
import { decide, startSession, watch, type Decision } from "./local/session.js";

const USAGE = `
reviewer-agent: Claude Agent SDK steward for pull requests / merge requests

CI mode (no command): handles the PR from the CI event context, or --pr <n>.

Local mode (run inside your clone; uses your gh/glab login):
  reviewer-agent open-pr [--title T] [--body B] [--base main] [--draft] [--no-watch]
        push the current branch, open (or reuse) its PR, then watch it until merged/closed
  reviewer-agent watch [--pr N]                 watch an existing PR (default: current branch's)
  reviewer-agent apply|discard P3 [P4 …] [reason]  decide on one or more proposals from the terminal
  reviewer-agent revise P3 <instructions>       send a proposal back with instructions
  reviewer-agent write P3 [--patch-only]        apply a proposal to your working copy, uncommitted
  reviewer-agent summary                        what the agent fixed on this PR, and why
Options: --interval <sec> (default 60), --no-prompt, --dry-run, --platform github|gitlab, --pr N
`.trim();

async function localPr(cli: CliOptions, repo: LocalRepo): Promise<number> {
  if (cli.pr) return cli.pr;
  const branch = await currentBranch(repo);
  const pr = await findPr(repo, branch);
  if (!pr) throw new Error(`No open PR for branch ${branch}. Use \`reviewer-agent open-pr\` or pass --pr <n>.`);
  return pr.number;
}

async function local(cli: CliOptions): Promise<number> {
  const command = cli.command!;
  const repo = await detectLocalRepo(process.cwd(), cli.platform);

  if (command === "write") {
    const id = cli.args[0] ?? cli.proposal;
    if (!id) throw new Error("Usage: reviewer-agent write P<n> [--pr <n>] [--patch-only]");
    // With --pr this needs only git; without it, the PR is looked up with your gh/glab login.
    const prNumber = cli.pr ?? (await configureLocalEnv(repo), await localPr(cli, repo));
    return writeProposalLocally({ prNumber, proposalId: id, cwd: repo.root, outDir: cli.out, patchOnly: cli.patchOnly });
  }

  await configureLocalEnv(repo);
  const watchOpts = { intervalSec: cli.intervalSec, maxIntervalSec: Math.max(cli.intervalSec, 600), prompt: cli.prompt };
  process.on("SIGINT", () => process.exit(130)); // runs exit handlers (lock release)

  switch (command) {
    case "open-pr": {
      const pr = await openOrFindPr(repo, { title: cli.title, body: cli.body, base: cli.base, draft: cli.draft });
      log(`${pr.created ? "Opened" : "Found existing"} #${pr.number}: ${pr.url}`);
      if (!cli.watch) return 0;
      return watch(await startSession(repo, pr.number, cli.dryRun), watchOpts);
    }
    case "watch":
      return watch(await startSession(repo, await localPr(cli, repo), cli.dryRun), watchOpts);
    case "apply":
    case "discard":
    case "revise": {
      const [id, ...rest] = cli.args;
      if (!id) throw new Error(`Usage: reviewer-agent ${command} P<n>${command === "revise" ? " <instructions>" : ""}`);
      if (command === "revise" && rest.length === 0) throw new Error("revise needs instructions: reviewer-agent revise P3 use a map instead");
      const result = await decide(await startSession(repo, await localPr(cli, repo), cli.dryRun), command as Decision, id, rest.join(" "));
      return result.exitCode;
    }
    case "summary":
      return printSummary(repo.platform, await localPr(cli, repo));
  }
}

async function main(): Promise<number> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const cli = parseCli();
  if (cli.command) return local(cli);

  // CI mode: one pass driven by the CI event (or --pr).
  const event = await resolveEvent(cli);
  if (event.skip || !event.prNumber) {
    log(`Nothing to do: ${event.skip ?? "no pull request"}`);
    return 0;
  }
  if (cli.write) {
    if (!cli.proposal) throw new Error("--write needs --proposal <id>");
    return writeProposalLocally({ prNumber: event.prNumber, proposalId: cli.proposal, cwd: process.cwd(), outDir: cli.out, patchOnly: cli.patchOnly });
  }
  if (cli.summary) return printSummary(event.platform, event.prNumber);

  const result = await runOnce({
    platform: event.platform,
    prNumber: event.prNumber,
    kind: event.kind,
    dryRun: cli.dryRun,
    noCheckout: cli.noCheckout,
  });
  return result.exitCode;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `[reviewer-agent] ${err.message}` : err);
    process.exit(1);
  },
);
