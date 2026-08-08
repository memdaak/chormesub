(() => {
  "use strict";

  if (window.__DOUYIN_CLEANER_LOADED__) return;
  window.__DOUYIN_CLEANER_LOADED__ = true;

  const FOLLOWING_TEXT = /^(已关注|互相关注|相互关注|朋友)$/;
  const MUTUAL_TEXT = /^(互相关注|相互关注|朋友)$/;
  const STOP_WARNING = /(操作频繁|请求频繁|安全验证|验证码|请完成验证|系统繁忙|稍后再试)/;
  const MAX_SCAN_ROUNDS = 240;
  const SCAN_DELAY_MS = 650;

  const state = {
    phase: "idle",
    message: "等待扫描",
    records: new Map(),
    settings: null,
    stopRequested: false,
    scrollContainer: null,
    found: 0,
    eligible: 0,
    excludedMutual: 0,
    excludedRules: 0,
    success: 0,
    failed: 0,
    skipped: 0,
    preview: [],
    scanId: null,
    scannedAt: null,
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    Promise.resolve(handleMessage(message))
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error?.message || String(error) }));
    return true;
  });

  async function handleMessage(message) {
    switch (message?.type) {
      case "DCA_GET_STATE":
        return publicState();
      case "DCA_EXPORT":
        return exportData(message.settings);
      case "DCA_SCAN":
        if (isBusy()) throw new Error("已有任务正在运行");
        return scanAll(message.settings);
      case "DCA_START":
        if (isBusy()) throw new Error("已有任务正在运行");
        if (!state.records.size) throw new Error("请先扫描关注列表");
        void runCleanup(message.settings);
        return publicState();
      case "DCA_STOP":
        state.stopRequested = true;
        state.phase = "stopping";
        state.message = "将在当前操作完成后停止…";
        updateUi();
        return publicState();
      default:
        return publicState();
    }
  }

  async function scanAll(settings) {
    state.phase = "scanning";
    state.message = "正在定位关注列表…";
    state.settings = sanitizeSettings(settings);
    state.records.clear();
    state.scanId = null;
    state.scannedAt = null;
    state.success = 0;
    state.failed = 0;
    state.skipped = 0;
    state.stopRequested = false;
    ensureOverlay();
    updateUi();

    let visible = collectVisibleCandidates();
    if (!visible.length) {
      fail("没有识别到关注列表。请先打开自己的主页并点击“关注”，再重新扫描。");
      return publicState();
    }

    state.scrollContainer = detectScrollContainer(visible.map((item) => item.row));
    const scroller = state.scrollContainer;
    const originalTop = getScrollTop(scroller);
    let unchangedRounds = 0;
    let previousSize = -1;
    let previousTop = -1;

    for (let round = 0; round < MAX_SCAN_ROUNDS; round += 1) {
      if (state.stopRequested) break;

      visible = collectVisibleCandidates();
      for (const item of visible) state.records.set(item.key, item.record);
      recalculate(state.settings);
      state.message = `扫描中：已发现 ${state.found} 位…`;
      updateUi();

      const currentTop = getScrollTop(scroller);
      const atEnd = isAtScrollEnd(scroller);
      if (state.records.size === previousSize && Math.abs(currentTop - previousTop) < 2) unchangedRounds += 1;
      else unchangedRounds = 0;

      if ((atEnd && unchangedRounds >= 3) || unchangedRounds >= 7) break;
      previousSize = state.records.size;
      previousTop = currentTop;
      scrollForward(scroller);
      await sleep(SCAN_DELAY_MS);
    }

    setScrollTop(scroller, originalTop);
    state.stopRequested = false;
    recalculate(state.settings);
    state.scanId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    state.scannedAt = new Date().toISOString();
    state.phase = "ready";
    state.message = state.eligible
      ? `扫描完成：${state.eligible} 位符合当前规则`
      : "扫描完成：没有符合当前规则的用户";
    updateUi();
    return publicState();
  }

  async function runCleanup(settings) {
    state.settings = sanitizeSettings(settings);
    recalculate(state.settings);
    const plan = [...state.records.values()]
      .filter((record) => isEligible(record, state.settings))
      .slice(0, state.settings.limit);

    if (!plan.length) {
      fail("没有符合当前规则的用户");
      return;
    }

    state.phase = "running";
    state.message = `准备清理 ${plan.length} 位用户…`;
    state.stopRequested = false;
    state.success = 0;
    state.failed = 0;
    state.skipped = 0;
    ensureOverlay();
    updateUi();

    const targetKeys = new Set(plan.map((item) => item.key));
    const completedKeys = new Set();
    const scroller = state.scrollContainer || detectScrollContainer(collectVisibleCandidates().map((item) => item.row));
    setScrollTop(scroller, 0);
    await sleep(800);

    let idleRounds = 0;
    let consecutiveFailures = 0;
    let previousTop = -1;

    while (completedKeys.size < targetKeys.size && idleRounds < 8) {
      if (state.stopRequested) break;
      if (hasRiskWarning()) {
        state.stopRequested = true;
        state.message = "检测到验证或操作频繁提示，已停止";
        break;
      }

      const visible = collectVisibleCandidates();
      let handledThisRound = 0;

      for (const item of visible) {
        if (state.stopRequested) break;
        if (!targetKeys.has(item.key) || completedKeys.has(item.key)) continue;

        state.message = `正在处理：${item.record.name}（${completedKeys.size + 1}/${plan.length}）`;
        updateUi();

        const ok = await unfollow(item);
        completedKeys.add(item.key);
        handledThisRound += 1;

        if (ok) {
          state.success += 1;
          consecutiveFailures = 0;
        } else {
          state.failed += 1;
          consecutiveFailures += 1;
        }
        updateUi();

        if (consecutiveFailures >= 3) {
          state.stopRequested = true;
          state.message = "连续 3 次操作未成功，已停止以防页面结构变化";
          break;
        }

        if (!state.stopRequested && completedKeys.size < targetKeys.size) {
          const jitter = Math.floor(Math.random() * 900);
          await sleep(state.settings.intervalMs + jitter);
        }
      }

      if (state.stopRequested || completedKeys.size >= targetKeys.size) break;

      const currentTop = getScrollTop(scroller);
      if (handledThisRound === 0 && Math.abs(currentTop - previousTop) < 2) idleRounds += 1;
      else if (handledThisRound > 0) idleRounds = 0;
      previousTop = currentTop;

      if (isAtScrollEnd(scroller) && handledThisRound === 0) idleRounds += 2;
      scrollForward(scroller);
      await sleep(700);
    }

    state.skipped = Math.max(0, targetKeys.size - completedKeys.size);
    const wasStopped = state.stopRequested;
    state.stopRequested = false;
    state.phase = "done";
    state.message = wasStopped
      ? `已停止：成功 ${state.success}，失败 ${state.failed}，未处理 ${state.skipped}；继续前请重新扫描`
      : `任务完成：成功 ${state.success}，失败 ${state.failed}，未处理 ${state.skipped}；继续前请重新扫描`;
    // The page has changed, so never reuse a stale scan for a second destructive run.
    state.records.clear();
    state.scanId = null;
    state.scannedAt = null;
    state.eligible = 0;
    state.preview = [];
    updateUi();
  }

  async function unfollow(item) {
    const button = item.button;
    if (!button?.isConnected || !isVisible(button)) return false;

    button.scrollIntoView({ block: "center", behavior: "auto" });
    await sleep(180);
    button.click();
    await sleep(450);

    const confirmButton = findConfirmationButton(button);
    if (confirmButton) {
      confirmButton.click();
      await sleep(550);
    }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (!button.isConnected || !FOLLOWING_TEXT.test(normalize(button.textContent))) return true;
      if (hasRiskWarning()) return false;
      await sleep(300);
    }
    return false;
  }

  function collectVisibleCandidates() {
    const controls = [...document.querySelectorAll("button, [role='button']")]
      .filter((element) => isVisible(element) && FOLLOWING_TEXT.test(normalize(element.textContent)));
    const candidates = [];
    const seen = new Set();

    for (const button of controls) {
      const row = findUserRow(button);
      if (!row) continue;
      const profile = extractProfile(row);
      if (!profile) continue;

      const name = extractName(row, profile.anchor);
      const status = normalize(button.textContent);
      const key = profile.path || `${name}|${status}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const mutual = MUTUAL_TEXT.test(status) || /(互相关注|相互关注)/.test(normalize(row.textContent));
      candidates.push({
        key,
        button,
        row,
        record: { key, name, url: profile.url, path: profile.path, mutual, status },
      });
    }
    return candidates;
  }

  function findUserRow(button) {
    let node = button.parentElement;
    let fallback = null;
    for (let depth = 0; node && node !== document.body && depth < 10; depth += 1, node = node.parentElement) {
      const profileLinks = node.querySelectorAll?.("a[href*='/user/']");
      if (!profileLinks?.length) continue;
      fallback = fallback || node;
      const actionCount = [...node.querySelectorAll("button, [role='button']")]
        .filter((el) => FOLLOWING_TEXT.test(normalize(el.textContent))).length;
      if (actionCount === 1 && normalize(node.textContent).length < 900) return node;
    }
    return fallback;
  }

  function extractProfile(row) {
    const links = [...row.querySelectorAll("a[href*='/user/']")];
    if (!links.length) return null;
    const anchor = links.find((link) => normalize(link.textContent)) || links[0];
    try {
      const url = new URL(anchor.href, location.origin);
      if (url.hostname !== "www.douyin.com" || !url.pathname.startsWith("/user/")) return null;
      return { anchor, url: `${url.origin}${url.pathname}`, path: url.pathname.replace(/\/$/, "") };
    } catch {
      return null;
    }
  }

  function extractName(row, anchor) {
    const values = [
      anchor?.getAttribute("aria-label"),
      anchor?.getAttribute("title"),
      anchor?.textContent,
      row.querySelector("[data-e2e*='user-name']")?.textContent,
      row.querySelector("img[alt]")?.getAttribute("alt"),
    ];
    for (const value of values) {
      const name = normalize(value);
      if (name && name.length <= 80 && !FOLLOWING_TEXT.test(name)) return name;
    }
    return "未命名用户";
  }

  function detectScrollContainer(rows) {
    const scores = new Map();
    for (const row of rows) {
      let node = row?.parentElement;
      for (let depth = 0; node && node !== document.body && depth < 12; depth += 1, node = node.parentElement) {
        const style = getComputedStyle(node);
        const scrollable = node.scrollHeight > node.clientHeight + 80 && /(auto|scroll)/.test(style.overflowY);
        if (scrollable) scores.set(node, (scores.get(node) || 0) + 1);
      }
    }
    if (scores.size) {
      return [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].clientHeight - b[0].clientHeight)[0][0];
    }
    return document.scrollingElement || document.documentElement;
  }

  function recalculate(settings) {
    const records = [...state.records.values()];
    state.found = records.length;
    state.excludedMutual = records.filter((record) => settings.excludeMutual && record.mutual).length;
    state.excludedRules = records.filter(
      (record) => !(settings.excludeMutual && record.mutual) && matchesExclusion(record, settings.exclusionRules),
    ).length;
    const eligible = records.filter((record) => isEligible(record, settings));
    state.eligible = eligible.length;
    state.preview = eligible.slice(0, 8).map((record) => record.name);
  }

  function isEligible(record, settings) {
    return !(settings.excludeMutual && record.mutual) && !matchesExclusion(record, settings.exclusionRules);
  }

  function matchesExclusion(record, rules) {
    const name = normalize(record.name).toLocaleLowerCase("zh-CN");
    const path = (record.path || "").toLocaleLowerCase("en-US");
    return rules.some((rule) => {
      if (rule.kind === "path") return path === rule.value || path.startsWith(`${rule.value}/`);
      return name === rule.value;
    });
  }

  function exportData(settings) {
    if (isBusy()) throw new Error("请等待当前任务结束后再导出");
    if (!state.records.size || !state.scanId) throw new Error("请先扫描关注列表");
    const currentSettings = sanitizeSettings(settings || state.settings);
    return {
      scanId: state.scanId,
      scannedAt: state.scannedAt,
      records: [...state.records.values()].map((record) => {
        const mutualExcluded = currentSettings.excludeMutual && record.mutual;
        const ruleExcluded = matchesExclusion(record, currentSettings.exclusionRules);
        return {
          name: record.name,
          url: record.url,
          mutual: record.mutual,
          status: record.status,
          excluded: mutualExcluded || ruleExcluded,
          excludedReason: mutualExcluded ? "互相关注" : ruleExcluded ? "指定排除用户" : "",
        };
      }),
    };
  }

  function sanitizeSettings(settings = {}) {
    const rawRules = String(settings.exclusions || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const exclusionRules = rawRules.map((rule) => {
      try {
        const url = new URL(rule);
        if (url.pathname.startsWith("/user/")) {
          return { kind: "path", value: url.pathname.replace(/\/$/, "").toLocaleLowerCase("en-US") };
        }
      } catch {
        // It is a nickname, not a URL.
      }
      return { kind: "name", value: normalize(rule.replace(/^@/, "")).toLocaleLowerCase("zh-CN") };
    });

    return {
      excludeMutual: settings.excludeMutual !== false,
      exclusionRules,
      limit: clamp(Number(settings.limit) || 20, 1, 1000),
      intervalMs: clamp(Number(settings.intervalSeconds) || 3, 2, 30) * 1000,
    };
  }

  function findConfirmationButton(originalButton) {
    const dialogs = [...document.querySelectorAll("[role='dialog'], [aria-modal='true']")].filter(isVisible);
    for (const dialog of dialogs) {
      if (!normalize(dialog.textContent).includes("取消关注")) continue;
      const button = [...dialog.querySelectorAll("button, [role='button']")]
        .find((item) => /^(取消关注|确认|确定)$/.test(normalize(item.textContent)) && isVisible(item));
      if (button) return button;
    }

    return [...document.querySelectorAll("button, [role='button']")]
      .find((item) => item !== originalButton && normalize(item.textContent) === "取消关注" && isVisible(item));
  }

  function hasRiskWarning() {
    const warnings = [...document.querySelectorAll("[role='dialog'], [aria-modal='true'], [role='alert'], [class*='toast']")]
      .filter(isVisible);
    return warnings.some((element) => STOP_WARNING.test(normalize(element.textContent)));
  }

  function ensureOverlay() {
    let host = document.querySelector("#douyin-cleaner-host");
    if (host) return host;

    host = document.createElement("div");
    host.id = "douyin-cleaner-host";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        .panel { width: 286px; padding: 14px; border: 1px solid rgba(255,255,255,.12); border-radius: 15px;
          color: #fff; background: rgba(22,24,35,.94); box-shadow: 0 14px 42px rgba(0,0,0,.3);
          font: 13px/1.45 Inter,"PingFang SC","Microsoft YaHei",sans-serif; backdrop-filter: blur(14px); }
        .top { display:flex; align-items:center; justify-content:space-between; gap:10px; }
        .title { font-weight:750; } .phase { color:#25f4ee; font-size:11px; }
        .message { margin-top:9px; color:#e8e8eb; overflow-wrap:anywhere; }
        .numbers { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; margin-top:11px; }
        .numbers div { padding:7px; border-radius:9px; background:rgba(255,255,255,.07); text-align:center; }
        .numbers b,.numbers span { display:block; } .numbers b { font-size:15px; } .numbers span { color:#aaaab2; font-size:9px; }
        button { width:100%; height:34px; margin-top:10px; border:0; border-radius:9px; color:#fff; background:#fe2c55;
          cursor:pointer; font:700 12px inherit; } button:hover { filter:brightness(1.06); }
      </style>
      <div class="panel">
        <div class="top"><span class="title">抖音关注清理助手</span><span class="phase"></span></div>
        <div class="message"></div>
        <div class="numbers">
          <div><b data-n="found">0</b><span>发现</span></div>
          <div><b data-n="success">0</b><span>成功</span></div>
          <div><b data-n="failed">0</b><span>失败</span></div>
        </div>
        <button type="button">停止任务</button>
      </div>`;
    shadow.querySelector("button").addEventListener("click", () => {
      state.stopRequested = true;
      state.phase = "stopping";
      state.message = "将在当前操作完成后停止…";
      updateUi();
    });
    document.documentElement.append(host);
    return host;
  }

  function updateUi() {
    const host = ensureOverlay();
    const shadow = host.shadowRoot;
    shadow.querySelector(".phase").textContent = phaseLabel(state.phase);
    shadow.querySelector(".message").textContent = state.message;
    shadow.querySelector("[data-n='found']").textContent = state.found;
    shadow.querySelector("[data-n='success']").textContent = state.success;
    shadow.querySelector("[data-n='failed']").textContent = state.failed;
    shadow.querySelector("button").hidden = !isBusy();
    host.style.display = state.phase === "idle" ? "none" : "block";

    chrome.runtime.sendMessage({ type: "DCA_STATE_UPDATE", state: publicState() }).catch(() => {});
  }

  function publicState() {
    return {
      phase: state.phase,
      message: state.message,
      found: state.found,
      eligible: state.eligible,
      excludedMutual: state.excludedMutual,
      excludedRules: state.excludedRules,
      success: state.success,
      failed: state.failed,
      skipped: state.skipped,
      preview: state.preview,
      scanId: state.scanId,
      canExport: state.records.size > 0 && Boolean(state.scanId),
    };
  }

  function fail(message) {
    state.phase = "error";
    state.message = message;
    updateUi();
  }

  function phaseLabel(phase) {
    return ({ scanning: "扫描中", ready: "可执行", running: "执行中", stopping: "停止中", done: "已完成", error: "需检查" })[phase] || "等待";
  }

  function isBusy() {
    return state.phase === "scanning" || state.phase === "running" || state.phase === "stopping";
  }

  function getScrollTop(scroller) {
    return scroller === document.scrollingElement ? window.scrollY : scroller?.scrollTop || 0;
  }

  function setScrollTop(scroller, value) {
    if (!scroller) return;
    if (scroller === document.scrollingElement) window.scrollTo({ top: value, behavior: "auto" });
    else scroller.scrollTo({ top: value, behavior: "auto" });
  }

  function scrollForward(scroller) {
    if (!scroller) return;
    const amount = Math.max(360, (scroller === document.scrollingElement ? window.innerHeight : scroller.clientHeight) * 0.82);
    if (scroller === document.scrollingElement) window.scrollBy({ top: amount, behavior: "auto" });
    else scroller.scrollBy({ top: amount, behavior: "auto" });
  }

  function isAtScrollEnd(scroller) {
    if (!scroller) return true;
    const top = getScrollTop(scroller);
    const height = scroller === document.scrollingElement ? window.innerHeight : scroller.clientHeight;
    return top + height >= scroller.scrollHeight - 12;
  }

  function isVisible(element) {
    if (!(element instanceof Element)) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  }

  function normalize(value) {
    return String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
