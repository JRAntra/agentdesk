import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const execute = promisify(execFile);
const commit = /^[a-f0-9]{40}$/;
const production = /prod|(?:^|[./_-])prd(?:[./_-]|$)/i;
const enable = `mutation($id: ID!, $sha: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: SQUASH}) {
    pullRequest { id }
  }
}`;

function check(ok, message = "交付校验失败") {
  if (!ok) throw new Error(message);
}

export async function deliver(
  { cwd, branch, policy, signal, guard, progress, sha },
  { run = execute, request = fetch, wait = sleep } = {}
) {
  const { level, repo, base, workflow, verifyUrl } = policy;
  check([4, 5].includes(level) && commit.test(sha));
  check(
    /^agentdesk\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(branch)
  );
  check(/^[\w-]+\/[\w-][\w.-]*$/.test(repo) && !production.test(repo));
  check(/^[\w-][\w./-]*$/.test(base) && !production.test(base));
  if (level === 5) {
    check(
      base === "main" &&
        /^[\w-]+[\w.-]*\.ya?ml$/.test(workflow) &&
        !production.test(workflow)
    );
    const url = URL.parse(verifyUrl);
    check(
      url?.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !production.test(url.href)
    );
  }

  const timeout = AbortSignal.timeout(30 * 60_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  function authorized() {
    check(!stop.aborted, "交付超时或已取消");
    guard();
  }
  async function cli(tool, ...args) {
    authorized();
    try {
      const { stdout } = await run(tool, args, {
        cwd,
        signal: stop,
        timeout: 60_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
        },
      });
      return tool === "gh" ? JSON.parse(stdout) : stdout.trim();
    } catch {
      throw new Error(`${tool} 交付操作失败或超时`);
    }
  }
  const api = (path, ...args) =>
    cli(
      "gh",
      "api",
      "--hostname",
      "github.com",
      `repos/${repo}/${path}`,
      ...args
    );
  async function poll(read) {
    for (;;) {
      const result = await read();
      if (result) return result;
      try {
        await wait(10_000, undefined, { signal: stop });
      } catch {
        throw new Error("交付超时或已取消");
      }
    }
  }
  async function protectedBase() {
    const info = await api(`branches/${base}/protection`);
    const checks = info.required_status_checks;
    check(
      info.enforce_admins?.enabled &&
        (checks?.contexts?.length || checks?.checks?.length),
      "主分支须对管理员在内的所有人强制执行必需检查"
    );
  }

  for (const flags of [[], ["--push"]]) {
    const origin = await cli(
      "git",
      "remote",
      "get-url",
      ...flags,
      "--all",
      "origin"
    );
    check(
      [`https://github.com/${repo}`, `git@github.com:${repo}`].includes(
        origin.replace(/\.git$/, "")
      ),
      "远程仓库与授权目标不符"
    );
  }
  check((await cli("git", "rev-parse", "HEAD")) === sha);
  if (level === 5) await protectedBase();
  progress("正在推送交付分支");
  await cli(
    "git",
    "-c",
    "core.hooksPath=/dev/null",
    "push",
    "--no-follow-tags",
    "origin",
    `${sha}:refs/heads/${branch}`
  );
  const pr = await api(
    "pulls",
    "-f",
    "title=AgentDesk delivery",
    "-f",
    `head=${branch}`,
    "-f",
    `base=${base}`
  );
  function matches(item) {
    return (
      item.head?.sha === sha &&
      item.head.ref === branch &&
      item.head.repo?.full_name === repo &&
      item.base?.ref === base &&
      item.base.repo?.full_name === repo
    );
  }
  check(Number.isSafeInteger(pr.number) && pr.number > 0 && matches(pr));
  const link = `https://github.com/${repo}/pull/${pr.number}`;
  if (level === 4) return `已创建 PR ${link}`;

  progress(`已创建 PR ${link}，正在核验合并条件`);
  await protectedBase();
  check(pr.node_id);
  const enabled = await cli(
    "gh",
    "api",
    "--hostname",
    "github.com",
    "graphql",
    "-f",
    `query=${enable}`,
    "-f",
    `id=${pr.node_id}`,
    "-f",
    `sha=${sha}`
  );
  check(
    enabled.data?.enablePullRequestAutoMerge?.pullRequest?.id === pr.node_id
  );
  progress("已请求 GitHub 自动合并，停止等待不会撤销远端请求");
  const merged = await poll(async () => {
    const item = await api(`pulls/${pr.number}`);
    check(matches(item), "PR 来源或目标发生变化");
    if (!item.merged) {
      check(
        item.state === "open" && item.auto_merge,
        "PR 已关闭或自动合并已停用"
      );
      return;
    }
    check(commit.test(item.merge_commit_sha));
    return item.merge_commit_sha;
  });
  progress("已合并，等待对应提交的预发布部署");
  const runId = await poll(async () => {
    const runs = await api(
      `actions/workflows/${workflow}/runs?branch=main&event=push&head_sha=${merged}`
    );
    const deployment = runs.workflow_runs.find(
      r =>
        r.head_sha === merged &&
        r.head_branch === base &&
        r.event === "push" &&
        r.path === `.github/workflows/${workflow}`
    );
    if (deployment?.status !== "completed") return;
    check(
      deployment.conclusion === "success" &&
        Number.isSafeInteger(deployment.id) &&
        deployment.id > 0,
      "预发布工作流未成功"
    );
    return deployment.id;
  });
  const { jobs } = await api(
    `actions/runs/${runId}/jobs?filter=latest&per_page=100`
  );
  check(
    jobs.some(j => /^deploy$/i.test(j.name) && j.conclusion === "success"),
    "未确认部署任务成功执行"
  );
  authorized();
  try {
    const response = await request(verifyUrl, {
      redirect: "error",
      signal: AbortSignal.any([stop, AbortSignal.timeout(15_000)]),
    });
    await response.body?.cancel();
    check(response.ok);
  } catch {
    throw new Error("预发布 HTTPS 验证失败");
  }
  authorized();
  return `已合并 ${link}，预发布部署及 HTTPS 验证通过 https://github.com/${repo}/actions/runs/${runId}`;
}
