/**
 * 往 agent TUI 投递文本。
 *
 * 不判断 session 能不能接活，也不碰台账；调用方先做所有权和复用决策。这里只承担
 * 「送正文 → 在屏幕上看到本次 proof → Enter → 看屏幕动没动」这条链。
 *
 * ## 为什么不再判断 composer 是不是空的
 *
 * 这里曾经有一整套结构化解析：认出每种 agent 的输入框边界，**发送前必须证明它是
 * 空的**，回显要求整段 payload 在框内逐字符相等，提交要求 proof 恰好离开框。
 * 那套东西的失败方向是「拒绝发送」，而它认不出屏幕的情况远比预想的多。
 *
 * 实测把 pi 这条路打死了：pi 用 `DynamicBorder` 画**终端整宽**的 `─`，而
 * changelog 块、"Update Available" 提示框等**七处**成对使用它，于是屏幕上经常
 * 不止两条整宽横线，输入框边界就被判成歧义。后果是死锁 —— 投不进去，session
 * 因此进不了台账，steer/nav 跟着一起拒绝，只能人工 `asd attach` 按键才解得开。
 *
 * 取舍（用户 2026-08-19 决定）：**送不达是 asd 那一层的问题，去查 asd，不在这里
 * 堆防御。** 于是只留两道闸：
 *
 * 1. **发送前的模态框判定** —— 这条不能省。回车会替用户回答那个框，claude 的
 *    工作目录信任框默认项是 "2. No, exit"。
 * 2. **没在屏幕上看到本次 proof 就不按回车** —— 此刻输入框里可能是别的东西。
 *
 * 被接受的代价，改这里之前先认清楚：
 *
 * - composer 里原本有草稿时，新任务会**追加在它后面一起提交**，不再拦。
 * - 提交确认退化成「按下回车之后屏幕动了」。这比原来的 proof 位移证据弱：TUI
 *   因为别的原因重绘也算数。分不出来就是分不出来，别再往上加启发式。
 *
 * 换来的好处也是实打实的：长正文不再必然超时（只要求尾部那一行 proof 可见，
 * 不再要求整段 payload 都在可视区内逐字符相等），以及再也不会因为读不懂屏幕
 * 而把一个 session 卡死。
 *
 * 仍然守住的老规矩：正文和 Enter **分两次发**（见 `Asd.send`）；任何失败都
 * **绝不重发正文**；`sendText` 一旦拿到 ACK，之后的失败一律算 `phase: "submit"`
 * 未知态，调用方必须保留台账和控制权（见 AGENTS.md 不变量 6）。
 */

import type { ScreenSnapshot } from "./cli.ts";
import { detectDialog } from "./dialog.ts";
import {
  ECHO_POLL_MS,
  ECHO_STABLE_MS,
  ECHO_TIMEOUT_MS,
  SUBMIT_TIMEOUT_MS,
} from "./delivery-contract.ts";
import type { Delivery, DeliveryDeps } from "./delivery-contract.ts";
import { deliveryMarker, screenHasProof } from "./delivery-screen.ts";

/**
 * 送出正文之后等本次唯一 proof 出现在屏幕上，并等屏幕稳定下来。
 *
 * 稳定这一步不能省：长文本经 PTY 进入 TUI 会逐帧回显，回车落在重绘中途容易被
 * 吞（Codex 的 paste-burst 抑制窗口是 120ms，`ECHO_STABLE_MS` 取 250ms 盖住它）。
 */
async function waitForProof(
  deps: DeliveryDeps,
  session: string,
  proof: string,
): Promise<{ ok: true; screen: string } | Extract<Delivery, { ok: false }>> {
  const { asd, sleep } = deps;
  let previousScreen: string | undefined;
  let stableForMs = 0;
  let sawProof = false;

  for (let waitedMs = 0; waitedMs < ECHO_TIMEOUT_MS; waitedMs += ECHO_POLL_MS) {
    await sleep(ECHO_POLL_MS);
    const snapshot: ScreenSnapshot | null = await asd.peekSnapshot(session);
    if (snapshot === null) {
      return {
        ok: false,
        phase: "submit",
        reason: `"${session}" 的 session 已经不在了`,
        gone: true,
      };
    }
    const { screen } = snapshot;
    // 正文送进去之后才弹出来的框：回车会去答它，不能按。
    const dialog = detectDialog(screen);
    if (dialog !== undefined) {
      return {
        ok: false,
        phase: "submit",
        reason: `任务文本送出后 "${session}" 出现了对话框（${dialog.summary}），没有按回车。`,
      };
    }

    if (screenHasProof(screen, proof)) {
      sawProof = true;
      stableForMs = screen === previousScreen ? stableForMs + ECHO_POLL_MS : 0;
      previousScreen = screen;
      if (stableForMs >= ECHO_STABLE_MS) return { ok: true, screen };
    } else {
      previousScreen = undefined;
      stableForMs = 0;
    }
  }

  // sawProof 只影响措辞：两种都属于 submit 未知态，调用方一律保留控制权。
  return {
    ok: false,
    phase: "submit",
    reason:
      (sawProof
        ? `任务文本出现在 "${session}" 的屏幕上，但 ${ECHO_TIMEOUT_MS / 1000}s 内一直没有稳定。`
        : `asd 已接收任务文本，但它在 ${ECHO_TIMEOUT_MS / 1000}s 内没有出现在 "${session}" 的屏幕上，无法确认最终写入。`) +
      `没有按回车（此刻输入框里可能是别的东西，回车会误触它）。` +
      `先用 asd_peek("${session}") 看它卡在什么界面上；反复出现就去查 asd 这一层有没有丢字节。`,
  };
}

type SubmitOutcome =
  | { kind: "changed" }
  | { kind: "unchanged"; proofVisible: boolean }
  | { kind: "gone" }
  | { kind: "dialog"; summary: string };

/**
 * 按下 Enter 之后看屏幕动没动。
 *
 * 这是降级后能拿到的全部证据 —— 不再解析输入框，也就无从判断 proof 是"移到了
 * 历史区"还是"被 Ctrl-U 清空了"。屏幕一动就认提交，动不了就如实报未确认。
 */
async function waitForSubmit(
  deps: DeliveryDeps,
  session: string,
  beforeScreen: string,
  proof: string,
): Promise<SubmitOutcome> {
  const { asd, sleep } = deps;
  let lastScreen = beforeScreen;
  for (let waitedMs = 0; waitedMs < SUBMIT_TIMEOUT_MS; waitedMs += ECHO_POLL_MS) {
    await sleep(ECHO_POLL_MS);
    const snapshot = await asd.peekSnapshot(session);
    if (snapshot === null) return { kind: "gone" };
    lastScreen = snapshot.screen;
    // 对话框先判：它本身也是一次屏幕变化，但调用方必须知道有个框等着人处理，
    // 不能混进"提交成功"里悄悄过去。
    const dialog = detectDialog(lastScreen);
    if (dialog !== undefined) return { kind: "dialog", summary: dialog.summary };
    if (lastScreen !== beforeScreen) return { kind: "changed" };
  }
  return { kind: "unchanged", proofVisible: screenHasProof(lastScreen, proof) };
}

async function deliver(deps: DeliveryDeps, session: string, text: string): Promise<Delivery> {
  const { asd } = deps;
  const before = await asd.peekSnapshot(session);
  if (before === null) {
    return {
      ok: false,
      phase: "text",
      reason: `"${session}" 的 session 已经不在了`,
      gone: true,
    };
  }
  // 唯一保留的发送前闸门。见文件顶部：回车会替用户回答这个框。
  const initialDialog = detectDialog(before.screen);
  if (initialDialog !== undefined) {
    return {
      ok: false,
      phase: "text",
      reason: `"${session}" 正停在对话框上（${initialDialog.summary}），没有发送任务，也没有按回车。`,
    };
  }

  // proof 拼在正文尾部，和正文一起只走一次 sendText —— 不是第二次投递。
  const proof = deliveryMarker();
  const payload = `${text}\n${proof}`;
  if (!(await asd.sendText(session, payload))) {
    return {
      ok: false,
      phase: "text",
      reason: `"${session}" 的 session 已经不在了`,
      gone: true,
    };
  }

  const echoed = await waitForProof(deps, session, proof);
  if (!echoed.ok) return echoed;

  if (!(await asd.key(session, "Enter"))) {
    return {
      ok: false,
      phase: "submit",
      reason: `"${session}" 在按回车之前消失了；任务未提交`,
      gone: true,
    };
  }

  const submitted = await waitForSubmit(deps, session, echoed.screen, proof);
  if (submitted.kind === "changed") return { ok: true };
  if (submitted.kind === "gone") {
    return {
      ok: false,
      phase: "submit",
      reason: `"${session}" 在确认任务提交时消失了`,
      gone: true,
    };
  }
  if (submitted.kind === "dialog") {
    return {
      ok: false,
      phase: "submit",
      reason: `回车后 "${session}" 出现了对话框（${submitted.summary}）；任务可能已经提交，但要先把这个框处理掉。`,
    };
  }
  // 屏幕完全没动：Enter 可能被 TUI 吞了，也可能只是还排在队列里没被消费。
  // daemon 的 ACK 证明不了 TUI 已经消费掉它，自动补第二颗会让两颗 Enter 稍后
  // 连续落下，第二颗可能误确认任务启动后弹出来的权限框。保留控制权交给人。
  return {
    ok: false,
    phase: "submit",
    reason: `文本已输入 "${session}"，但回车后 ${SUBMIT_TIMEOUT_MS / 1000}s 内屏幕完全没有变化；它可能被吞掉，也可能仍在等待 TUI 处理。`,
    ...(submitted.proofVisible ? { pendingComposer: true as const } : {}),
  };
}

/** 创建一个共享同一 asd/sleep 依赖的投递器。 */
export function createDeliver(
  deps: DeliveryDeps,
): (session: string, text: string) => Promise<Delivery> {
  return async (session, text) => await deliver(deps, session, text);
}
