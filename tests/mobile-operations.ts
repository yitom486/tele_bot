import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { SAMPLE_MS, type OperationsReport, type HostSample } from "../src/shared/operations";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseOperations(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir, operations: { principals: ["telegram:123456789"] } });
  page.setDefaultTimeout(6500);
  try {
    const now = Date.now();
    const samples: HostSample[] = Array.from({ length: 120 }, (_, i) => ({
      at: now - (119 - i) * SAMPLE_MS,
      value: {
        cpu: Math.round(34 + Math.sin(i / 3) * 15 + Math.cos(i * 1.3) * 5),
        memory: Math.round(52 + Math.sin(i / 5) * 4 + i / 8),
        rssMiB: 135,
        worker: "connected",
        active: 3,
        queued: 1,
        draining: false,
      },
      issue: null,
    }));
    const report: OperationsReport = {
      nodes: [
        {
          name: "主机",
          samples,
          alerts: [{ kind: "worker", startedAt: now - 300000, recoveredAt: now - 240000 }],
        },
        {
          name: "R1",
          samples: [
            ...samples.slice(0, -2),
            { at: now - SAMPLE_MS, value: null, issue: "unreachable" },
            { at: now, value: null, issue: "unreachable" },
          ],
          alerts: [{ kind: "unreachable", startedAt: now, recoveredAt: null }],
        },
      ],
      telemetry: { executions: 12, errors: 1, meanMs: 1200 },
      thresholds: { cpu: 90, memory: 90 },
    };
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== h.baseUrl) return route.abort();
      if (url.pathname === "/api/operations") return route.fulfill({ json: report });
      return route.continue();
    });
    await page.goto(h.baseUrl + "/?initData=" + encodeURIComponent(h.signInitData()));
    await page.getByText("控制", { exact: true }).tap();
    await page.getByRole("tab", { name: /运维.*1 项告警/ }).waitFor();
    await page.getByText(/网关 RSS 135 MiB/).waitFor();
    await page.getByText(/触发 · .* 恢复/).waitFor();
    const chart = page.locator('[data-slot="line-chart"]');
    await chart.locator("svg").first().waitFor();
    assert(
      await chart.evaluate(
        (el) => el.clientWidth > 180 && el.getBoundingClientRect().right <= window.innerWidth,
      ),
    );
    await page.getByText("1.20 s", { exact: true }).waitFor();
    await page.getByRole("button", { name: /R1/ }).tap();
    await page.getByText("1.20 s", { exact: true }).waitFor({ state: "hidden" });
    await page.getByText("采样失败，当前数据不可用。").waitFor();
    await page.getByText(/触发 · 未恢复/).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.getByRole("tab", { name: "会话设置" }).tap();
    await page.getByText(/请先选择一个会话以调节/).waitFor();
  } finally {
    await h.dispose();
  }
}
