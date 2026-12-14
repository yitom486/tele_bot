import { describe, expect, test } from "bun:test";
import {
  classifyChangedPaths,
  selectTestsForChanges,
} from "../src/scripts/check-changed";
import { parseDeployTargets, planSmartDeploy } from "../src/scripts/deploy-smart";

const SAMPLE_TESTS = [
  "tests/architecture-boundaries.test.ts",
  "tests/acp-041-features.test.ts",
  "tests/compatibility.test.ts",
  "tests/session-manager.test.ts",
  "tests/rich-renderer.test.ts",
  "tests/webapp-scroll-stability.test.ts",
  "tests/webapp-viewport-height.test.ts",
  "webapp/tests/history-cache.test.ts",
  "tests/integration/blackbox.test.ts",
  "tests/ci-smart-checks.test.ts",
];

describe("Smart CI/CD change classification & test selection", () => {
  test("classifies webapp-only, backend-only, shared, and docs-only diffs accurately", () => {
    expect(classifyChangedPaths(["README.md", "docs/OPERATIONS.md"])).toMatchObject({
      backend: false,
      webapp: false,
      shared: false,
      docsOnly: true,
    });

    expect(classifyChangedPaths(["webapp/src/components/ControlsPanel.tsx"])).toMatchObject({
      backend: false,
      webapp: true,
      shared: false,
      docsOnly: false,
    });

    expect(classifyChangedPaths(["src/acp/session-manager.ts"])).toMatchObject({
      backend: true,
      webapp: false,
      shared: false,
      docsOnly: false,
    });

    expect(classifyChangedPaths(["src/shared/contracts.ts"])).toMatchObject({
      backend: true,
      webapp: true,
      shared: true,
      docsOnly: false,
    });
  });

  test("fast mode targets relevant tests + architecture boundaries; gate mode runs full backend or webapp-only tests", () => {
    // Webapp-only in fast & gate mode skips backend tests completely
    const webFast = selectTestsForChanges(
      ["webapp/src/components/ControlsPanel.tsx"],
      SAMPLE_TESTS,
      "fast",
    );
    expect(webFast.runAllTests).toBe(false);
    expect(webFast.testFiles).toEqual([
      "tests/webapp-scroll-stability.test.ts",
      "tests/webapp-viewport-height.test.ts",
      "webapp/tests/history-cache.test.ts",
    ]);

    const webGate = selectTestsForChanges(
      ["webapp/src/components/ControlsPanel.tsx"],
      SAMPLE_TESTS,
      "gate",
    );
    expect(webGate.runAllTests).toBe(false);
    expect(webGate.testFiles).toEqual([
      "tests/webapp-scroll-stability.test.ts",
      "tests/webapp-viewport-height.test.ts",
      "webapp/tests/history-cache.test.ts",
    ]);

    // Backend module edit in fast mode selects ACP tests + architecture boundaries
    const acpFast = selectTestsForChanges(["src/acp/event-normalizer.ts"], SAMPLE_TESTS, "fast");
    expect(acpFast.runAllTests).toBe(false);
    expect(acpFast.testFiles).toContain("tests/architecture-boundaries.test.ts");
    expect(acpFast.testFiles).toContain("tests/acp-041-features.test.ts");
    expect(acpFast.testFiles).toContain("tests/compatibility.test.ts");
    expect(acpFast.testFiles).not.toContain("tests/webapp-scroll-stability.test.ts");

    // Core cross-cutting layer edit promotes fast mode to full suite
    const domainFast = selectTestsForChanges(["src/domain/rules.ts"], SAMPLE_TESTS, "fast");
    expect(domainFast.runAllTests).toBe(true);

    // Backend edit in gate mode runs full suite
    const acpGate = selectTestsForChanges(["src/acp/event-normalizer.ts"], SAMPLE_TESTS, "gate");
    expect(acpGate.runAllTests).toBe(true);
  });

  test("parses deploy targets and plans minimal stages per change scope", () => {
    const targets = parseDeployTargets([
      "# comment",
      "box1:/srv/app:tele-bot.service",
      "box2:/opt/tele-bot",
      "invalid-relative:rel/path",
    ]);
    expect(targets).toEqual([
      { host: "box1", appDir: "/srv/app", service: "tele-bot.service" },
      { host: "box2", appDir: "/opt/tele-bot" },
    ]);

    const webOnlyPlan = planSmartDeploy({
      changedFiles: ["webapp/src/App.tsx"],
      reloadLocal: true,
      targets,
    });
    expect(webOnlyPlan).toMatchObject({
      runBackendCheck: false,
      runWebappCheck: true,
      buildAndPublishWebapp: true,
      syncAndReloadRemoteBackends: false,
      reloadLocalBackend: false,
    });

    const backendOnlyPlan = planSmartDeploy({
      changedFiles: ["src/acp/session-manager.ts"],
      reloadLocal: true,
      targets,
    });
    expect(backendOnlyPlan).toMatchObject({
      runBackendCheck: true,
      runWebappCheck: false,
      buildAndPublishWebapp: false,
      syncAndReloadRemoteBackends: true,
      reloadLocalBackend: true,
    });

    const docsPlan = planSmartDeploy({
      changedFiles: ["README.md"],
      reloadLocal: true,
      targets,
    });
    expect(docsPlan).toMatchObject({
      runBackendCheck: false,
      runWebappCheck: false,
      buildAndPublishWebapp: false,
      syncAndReloadRemoteBackends: false,
      reloadLocalBackend: false,
    });
  });
});
