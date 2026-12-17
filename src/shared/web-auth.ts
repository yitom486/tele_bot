export const DEFAULT_INIT_DATA_MAX_AGE_SEC = 7 * 86_400;
export const TELEGRAM_LOGIN_EXPIRED = "登录已过期，请关闭工作台，再从 Telegram 机器人菜单重新打开。";

export interface WebAuthRenewal {
  access: string;
  refresh: string;
  expiresInSec: number;
  canRenew: boolean;
}
