import { TELEGRAM_LOGIN_EXPIRED, type WebAuthRenewal } from "@shared/web-auth";
import { getTelegramInitData } from "./telegram";

export function telegramLoginMessage(error: unknown): string {
  return error === "initData expired" || error === TELEGRAM_LOGIN_EXPIRED
    ? TELEGRAM_LOGIN_EXPIRED
    : "无法验证登录信息，请从 Telegram 机器人菜单重新打开工作台。";
}

type RequestRenewal = (url: string, init: RequestInit) => Promise<Response>;

function isRenewal(data: unknown): data is WebAuthRenewal {
  return !!data && typeof data === "object" &&
    "access" in data && typeof data.access === "string" && !!data.access &&
    "refresh" in data && typeof data.refresh === "string" && !!data.refresh &&
    "expiresInSec" in data && typeof data.expiresInSec === "number" &&
    Number.isSafeInteger(data.expiresInSec) && data.expiresInSec > 0 &&
    "canRenew" in data && typeof data.canRenew === "boolean";
}

// Per WebView only. Never put refresh credentials into URLs, bootstrap data or storage.
export class TelegramSession {
  private launch = "";
  private proofs?: WebAuthRenewal;
  private pending?: Promise<void>;
  private nextCheck = 0;
  notice: string | null = null;

  constructor(
    private readonly request: RequestRenewal = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  accessFor(launch: string) {
    return this.launch === launch ? this.proofs?.access : undefined;
  }

  check(launch: string): Promise<void> | undefined {
    if (this.launch !== launch) {
      this.launch = launch;
      this.pending = undefined;
      this.proofs = undefined;
      this.notice = null;
      this.nextCheck = 0;
    }
    if (!launch || this.notice || this.now() < this.nextCheck) return;
    if (this.pending) return this.pending;
    if (this.proofs?.canRenew === false) {
      this.proofs = undefined;
      this.notice = TELEGRAM_LOGIN_EXPIRED;
      return;
    }
    const operation = this.renew(launch).finally(() => {
      if (this.pending === operation) this.pending = undefined;
    });
    this.pending = operation;
    return operation;
  }

  private async renew(launch: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const headers = new Headers({ "x-telegram-init-data": launch });
      if (this.proofs) headers.set("x-telegram-refresh", this.proofs.refresh);
      const response = await this.request("/api/auth/renew", {
        method: "POST", headers, redirect: "error", cache: "no-store",
        mode: "same-origin", signal: controller.signal,
      });
      const result: unknown = await response.json();
      if (this.launch !== launch) return;
      if (response.status === 401 || response.status === 403) {
        const error = result && typeof result === "object" && "error" in result ? result.error : null;
        this.proofs = undefined;
        this.notice = response.status === 401 ? telegramLoginMessage(error) : "当前 Telegram 账号无权访问工作台。";
        return;
      }
      if (!response.ok || !isRenewal(result)) throw new Error("无法更新登录状态");
      this.proofs = result;
      const lifetimeMs = result.expiresInSec * 1000;
      this.nextCheck = this.now() + (result.canRenew ? lifetimeMs / 2 : lifetimeMs);
    } catch {
      // Keep the last usable credentials during network changes and gateway reloads.
      if (this.launch === launch) this.nextCheck = this.now() + 15_000;
    } finally {
      clearTimeout(timer);
    }
  }

  delay() {
    return Math.max(1000, this.nextCheck - this.now());
  }
}

export const telegramSession = new TelegramSession();

export function watchTelegramSession(onChange: (notice: string | null) => void) {
  let stopped = false;
  let timer: number | undefined;
  const check = async () => {
    window.clearTimeout(timer);
    if (document.hidden) return;
    const launch = getTelegramInitData();
    await telegramSession.check(launch);
    if (stopped || document.hidden) return;
    if (launch !== getTelegramInitData()) {
      void check();
      return;
    }
    onChange(telegramSession.notice);
    window.clearTimeout(timer);
    if (launch && !telegramSession.notice) {
      timer = window.setTimeout(check, telegramSession.delay());
    }
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("online", check);
  window.addEventListener("pageshow", check);
  window.addEventListener("tele-bot:activated", check);
  void check();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("online", check);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("tele-bot:activated", check);
  };
}
