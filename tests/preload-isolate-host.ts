import { delimiter, join } from "node:path";

// Do not trust an inherited AGY_PATH, including one loaded from a developer's .env.
// Test-specific overrides can still supply their own executable in a child env.
const guardDir = join(import.meta.dir, "fixtures", "host-guard");
process.env.AGY_PATH = join(guardDir, "disabled-agy");
process.env.PATH = [guardDir, process.env.PATH].filter(Boolean).join(delimiter);
delete process.env.DISPLAY;
delete process.env.WAYLAND_DISPLAY;
delete process.env.BROWSER;
