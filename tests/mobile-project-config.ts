import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseProjectConfig(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(6000);
  try {
    mkdirSync(join(h.wsA, ".agents/skills/check"), { recursive: true });
    writeFileSync(join(h.wsA, ".agents/skills/check/SKILL.md"), "private instructions");
    writeFileSync(join(h.wsA, "CLAUDE.md"), "private rule");
    mkdirSync(join(h.wsA, ".agents/agents"));
    writeFileSync(join(h.wsA, ".agents/agents/review.md"),
      "---\nname: reviewer\ndescription: private agent\n---\nprivate instructions");
    mkdirSync(join(h.wsA, ".agents/workflows"));
    writeFileSync(join(h.wsA, ".agents/workflows/check.md"), "private workflow");
    mkdirSync(join(h.wsA, ".claude/skills/review"), { recursive: true });
    writeFileSync(join(h.wsA, ".claude/skills/review/SKILL.md"), "private skill");
    writeFileSync(join(h.wsA, ".agents/mcp_config.json"), '{"mcpServers":{"owned":{"command":"native"}}}');
    writeFileSync(join(h.wsA, ".mcp.json"), '{"mcpServers":{"docs":{"command":"example","args":["private-argument"]}}}');
    await page.route("**/*", route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
    const session = h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId: 0, runtimeId: "antigravity-cli",
      workspaceRoot: h.wsA, title: "Project MCP",
    });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    await page.getByText("控制", { exact: true }).tap();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("展开指标").tap();
    await page.getByText(/暂无样本/).waitFor();
    await button("收起指标").tap();
    await button("查看配置").tap();
    await page.getByText(".agents/skills/check/SKILL.md").waitFor();
    await page.getByText("原生配置", { exact: true }).waitFor();
    assert.equal(await button("导入").count(), 1);
    await button("导入").tap();
    await page.getByRole("dialog").getByText(/stdio · example/).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /private-argument|private instructions/);
    await button("已核对并授权").tap();
    await page.getByText("下次连接启用", { exact: true }).waitFor();
    await button("撤销").tap();
    await button("确认撤销").tap();
    await page.getByText("待授权", { exact: true }).waitFor();
    for (const [kind, hint] of [["规则", /随每条普通消息/], ["技能", /按需读取/],
      ["子智能体", /按名称请求委派/], ["工作流", /工作流正文/]] as const) {
      await button("启用" + kind).tap();
      await page.getByRole("dialog").getByText(hint).waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), /private/);
      await button("已核对并授权").tap();
      if (kind === "工作流") {
        await button("停用工作流").waitFor();
        break;
      }
      await button("停用" + kind).tap();
      await button("确认撤销").tap();
      await button("启用" + kind).waitFor();
    }
    assert.equal(h.acp.spawned.length, 0);
    await page.getByText("阅读", { exact: true }).tap();
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.fill("/p-");
    const command = page.getByRole("option").filter({ hasText: "/p-flow-check" });
    await command.waitFor();
    assert.equal(await page.getByRole("option").filter({ hasText: "/p-agent-reviewer" }).count(), 0);
    await command.tap();
    assert.equal(await composer.inputValue(), "/p-flow-check ");
    assert.equal(h.acp.spawned.length, 0);
    await composer.fill("/p-flow-check mobile");
    await button("Send message").tap();
    await page.getByText("Default mock answer.", { exact: true }).first().waitFor();
    assert.match(h.acp.spawned.at(-1)?.prompts.at(-1) ?? "", /private workflow[\s\S]*mobile/);
    assert.doesNotMatch(await page.locator("body").innerText(), /private workflow/);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await h.waitForSessionIdle(session.id);
    await page.getByText("控制", { exact: true }).tap();
    await button("展开指标").tap();
    await page.getByText(/最近 1 次请求/).waitFor();
    const metrics = page.getByRole("table", { name: /最近五次请求/ });
    await metrics.getByText("完成", { exact: true }).waitFor();
    assert.equal(await metrics.locator("time[datetime]").count(), 1);
    assert(await metrics.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth));
    assert.doesNotMatch(await metrics.innerText(), /private|mock|mobile/);
    const trace = page.getByRole("region", { name: "请求链路" });
    await trace.getByText("Agent 执行", { exact: true }).waitFor();
    assert.doesNotMatch(await trace.innerText(), /private|mock|mobile/);
    assert(await trace.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth));
    console.log("PASS mobile metrics: empty state, session request, expanded breakdown");
    console.log("PASS mobile project config: consent, revocation, scoped suggestions, explicit workflow execution");
  } finally {
    await h.dispose();
  }
}
