const DEFAULTS = {
  excludeMutual: true,
  exclusions: "",
  limit: 20,
  intervalSeconds: 3,
};

const elements = {
  pageWarning: document.querySelector("#page-warning"),
  excludeMutual: document.querySelector("#exclude-mutual"),
  exclusions: document.querySelector("#exclusions"),
  limit: document.querySelector("#limit"),
  interval: document.querySelector("#interval"),
  scan: document.querySelector("#scan"),
  export: document.querySelector("#export"),
  start: document.querySelector("#start"),
  stop: document.querySelector("#stop"),
  statusDot: document.querySelector("#status-dot"),
  statusText: document.querySelector("#status-text"),
  found: document.querySelector("#stat-found"),
  eligible: document.querySelector("#stat-eligible"),
  excluded: document.querySelector("#stat-excluded"),
  success: document.querySelector("#stat-success"),
  preview: document.querySelector("#preview"),
};

let activeTabId = null;
let latestState = null;
let lastExportedScanId = "";

document.addEventListener("DOMContentLoaded", initialize);

async function initialize() {
  const saved = await chrome.storage.local.get({ ...DEFAULTS, lastExportedScanId: "" });
  lastExportedScanId = saved.lastExportedScanId;
  elements.excludeMutual.checked = saved.excludeMutual;
  elements.exclusions.value = saved.exclusions;
  elements.limit.value = saved.limit;
  elements.interval.value = saved.intervalSeconds;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  const onDouyin = Boolean(tab?.url?.startsWith("https://www.douyin.com/"));
  elements.pageWarning.classList.toggle("hidden", onDouyin);
  elements.scan.disabled = !onDouyin;

  if (onDouyin) {
    try {
      const state = await sendToPage({ type: "DCA_GET_STATE" });
      renderState(state);
    } catch {
      setStatus("请刷新抖音页面后重试", "error");
      elements.scan.disabled = true;
    }
  }

  elements.scan.addEventListener("click", scan);
  elements.export.addEventListener("click", exportBackup);
  elements.start.addEventListener("click", start);
  elements.stop.addEventListener("click", stop);

  for (const input of [elements.excludeMutual, elements.exclusions, elements.limit, elements.interval]) {
    input.addEventListener("change", saveSettings);
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "DCA_STATE_UPDATE") renderState(message.state);
});

function readSettings() {
  return {
    excludeMutual: elements.excludeMutual.checked,
    exclusions: elements.exclusions.value.trim(),
    limit: clamp(Number(elements.limit.value) || 20, 1, 1000),
    intervalSeconds: clamp(Number(elements.interval.value) || 3, 2, 30),
  };
}

async function saveSettings() {
  const settings = readSettings();
  elements.limit.value = settings.limit;
  elements.interval.value = settings.intervalSeconds;
  await chrome.storage.local.set(settings);
}

async function scan() {
  await saveSettings();
  setStatus("正在扫描并滚动列表…", "busy");
  elements.scan.disabled = true;
  try {
    const state = await sendToPage({ type: "DCA_SCAN", settings: readSettings() });
    renderState(state);
  } catch (error) {
    setStatus(error.message || "扫描失败", "error");
    elements.scan.disabled = false;
  }
}

async function start() {
  const settings = readSettings();
  const count = Math.min(latestState?.eligible ?? 0, settings.limit);
  if (!count) return;
  const confirmed = window.confirm(
    `将按当前规则取关最多 ${count} 位用户。此操作不可由插件自动恢复，确定继续吗？`,
  );
  if (!confirmed) return;

  await saveSettings();
  try {
    const state = await sendToPage({ type: "DCA_START", settings });
    renderState(state);
  } catch (error) {
    setStatus(error.message || "启动失败", "error");
  }
}

async function exportBackup() {
  elements.export.disabled = true;
  try {
    const data = await sendToPage({ type: "DCA_EXPORT", settings: readSettings() });
    if (!data?.records?.length) throw new Error("没有可导出的扫描结果");

    const headers = ["扫描时间", "昵称", "个人主页", "关系状态", "页面按钮", "当前规则是否排除", "排除原因"];
    const rows = data.records.map((record) => [
      formatDateTime(data.scannedAt),
      record.name,
      record.url,
      record.mutual ? "互相关注" : "单向关注",
      record.status,
      record.excluded ? "是" : "否",
      record.excludedReason,
    ]);
    const csv = `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
    const blobUrl = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `douyin-following-backup-${fileTimestamp(data.scannedAt)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

    lastExportedScanId = data.scanId;
    await chrome.storage.local.set({ lastExportedScanId });
    renderState(latestState);
    setStatus(`已导出 ${data.records.length} 位用户的备份`, "ok");
  } catch (error) {
    if (latestState) renderState(latestState);
    setStatus(error.message || "导出失败", "error");
  }
}

async function stop() {
  elements.stop.disabled = true;
  try {
    const state = await sendToPage({ type: "DCA_STOP" });
    renderState(state);
  } finally {
    elements.stop.disabled = false;
  }
}

function renderState(state) {
  if (!state) return;
  latestState = state;

  elements.found.textContent = state.found ?? 0;
  elements.eligible.textContent = state.eligible ?? 0;
  elements.excluded.textContent = (state.excludedMutual ?? 0) + (state.excludedRules ?? 0);
  elements.success.textContent = state.success ?? 0;

  const busy = state.phase === "scanning" || state.phase === "running" || state.phase === "stopping";
  const canExport = Boolean(state.canExport && state.scanId);
  const backupDone = canExport && state.scanId === lastExportedScanId;
  const tone = state.phase === "error" ? "error" : busy ? "busy" : state.phase === "done" ? "ok" : "idle";
  setStatus(state.message || "等待扫描", tone);

  elements.scan.disabled = busy;
  elements.export.disabled = busy || !canExport;
  elements.export.textContent = backupDone ? "✓ 备份已导出" : "导出关注列表";
  elements.export.classList.toggle("done", backupDone);
  elements.start.disabled = busy || !(state.eligible > 0);
  elements.stop.classList.toggle("hidden", !busy);
  elements.scan.classList.toggle("hidden", busy);
  elements.export.classList.toggle("hidden", busy);
  elements.start.classList.toggle("hidden", busy);

  const names = state.preview || [];
  elements.preview.classList.toggle("hidden", names.length === 0);
  elements.preview.innerHTML = "";
  if (names.length) {
    const title = document.createElement("div");
    title.className = "preview-title";
    title.textContent = "候选预览（前 8 位）";
    const list = document.createElement("div");
    list.className = "preview-list";
    for (const name of names.slice(0, 8)) {
      const chip = document.createElement("span");
      chip.textContent = name;
      chip.title = name;
      list.append(chip);
    }
    elements.preview.append(title, list);
  }
}

function setStatus(text, tone) {
  elements.statusText.textContent = text;
  elements.statusDot.className = `dot ${tone === "idle" ? "" : tone}`.trim();
}

function sendToPage(message) {
  return new Promise((resolve, reject) => {
    if (!activeTabId) {
      reject(new Error("没有找到当前标签页"));
      return;
    }
    chrome.tabs.sendMessage(activeTabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else if (response?.error) reject(new Error(response.error));
      else resolve(response);
    });
  });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function csvCell(value) {
  let text = String(value ?? "");
  // Prevent spreadsheet programs from interpreting nicknames as formulas.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function formatDateTime(value) {
  const date = new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { hour12: false });
}

function fileTimestamp(value) {
  const date = new Date(value || Date.now());
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
