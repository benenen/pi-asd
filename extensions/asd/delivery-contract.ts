import type { Asd } from "./cli.ts";

/** 长文本经 PTY 进入 TUI 时会逐帧回显；轮询到真正稳定以后才能送 Enter。 */
export const ECHO_POLL_MS = 100;
/** 必须连续稳定这么久；高于 Codex paste-burst 的 120ms Enter 抑制窗口。 */
export const ECHO_STABLE_MS = 250;
/** 文本始终不出现或一直不稳定时放弃，不能无限卡住工具调用。 */
export const ECHO_TIMEOUT_MS = 5_000;
/** 按下 Enter 后等屏幕出现变化的上限；一直不动就报未确认，绝不自动补第二颗。 */
export const SUBMIT_TIMEOUT_MS = 2_000;

export type DeliveryPhase = "text" | "submit";
type DeliveryFailure = { ok: false; phase: DeliveryPhase; reason: string };
export type Delivery =
  | { ok: true }
  | (DeliveryFailure & { gone: true; pendingComposer?: never })
  | (DeliveryFailure & {
      gone?: never;
      /**
       * 回车后屏幕没动，但本次唯一 proof 仍在屏幕上 —— 正文大概率还躺在输入框里。
       *
       * 这不是"已进入 composer"的结构化证据（校验降级后不再解析输入框边界），
       * 只是"proof 还看得见"，所以只能提示先 peek、由用户决定要不要补一颗 Enter。
       */
      pendingComposer?: true;
    });

export interface DeliveryDeps {
  asd: Asd;
  sleep(ms: number): Promise<void>;
}
