import { $, notify, action } from "./client.js";
import {
  findDeviceLocation,
  saveDeviceLocation,
  listDeviceLocations,
  readDevicePoint,
  buildManualPoint,
  isManualPoint,
  applyDeviceResult,
  formatCoordinates,
  describeSource,
  registerPendingRequest,
  clearPendingRequest,
  classifyPendingRequests,
  parseCoordinate,
} from "./location.js";

const markerDB = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-marker-v1", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("markers", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function markerRecords() {
  const db = await markerDB;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("markers")
      .objectStore("markers")
      .getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}

async function putMarker(row) {
  const db = await markerDB;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("markers", "readwrite");
    tx.objectStore("markers").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}

const draftKey = "field-notebook-marker-draft";
let markerDraft = { id: crypto.randomUUID(), point: null, pendingRequestId: null };
try {
  Object.assign(markerDraft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次标记草稿", true);
}
$("description").value = markerDraft.description || "";

function renderLocation() {
  $("location").textContent = formatCoordinates(markerDraft.point);
}

function saveDraft() {
  markerDraft.description = $("description").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(markerDraft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}

$("marker-form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

/**
 * 恢复时检查休眠前未办完的设备采集：
 * 设备库已收到结果就回填（手工点优先，绝不被迟到设备读数覆盖）；
 * 仍未收到就保持「采集中」，不写零坐标。
 */
async function resumePendingRequest() {
  const requestId = markerDraft.pendingRequestId;
  if (!requestId) {
    renderLocation();
    return;
  }
  const record = await findDeviceLocation(requestId);
  if (record) {
    adoptDeviceRecord(record);
  } else {
    $("location").textContent = "设备定位采集中（重开后仍可等待回传）";
  }
}

/** 设备结果只在没有人工点时才进入草稿；人工填写后不得被静默替换。 */
function adoptDeviceRecord(record) {
  const next = applyDeviceResult(markerDraft, record);
  if (!next) return false;
  markerDraft.point = next;
  markerDraft.pendingRequestId = null;
  clearPendingRequest(record.id);
  renderLocation();
  saveDraft();
  return true;
}

action($("locate"), "click", async () => {
  if (!navigator.geolocation) {
    throw new Error("此设备无法定位，可以手工填写坐标");
  }
  const page = markerDraft;
  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  page.pendingRequestId = requestId;
  registerPendingRequest({
    id: requestId,
    entry: "marker",
    entryId: page.id,
    requestedAt,
  });
  saveDraft();
  // 已人工填写时保持手工点展示，采集过程不把它替换成「采集中」。
  $("location").textContent = isManualPoint(page.point)
    ? formatCoordinates(page.point)
    : "设备定位采集中…";
  let position;
  try {
    position = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        timeout: 10000,
        enableHighAccuracy: true,
      }),
    );
  } catch (err) {
    // 拒绝/超时/不可用都保留手工填写替代路径，不产生任何坐标。
    page.pendingRequestId = null;
    clearPendingRequest(requestId);
    renderLocation();
    const reason =
      err && err.code === err.PERMISSION_DENIED
        ? "定位授权被拒绝，可展开手工填写坐标"
        : "定位未完成，可重试或手工填写坐标";
    throw new Error(reason);
  }
  if (page !== markerDraft) return;
  // 统一走共用的设备结果处理：同请求 id 重复提交只有一份正式采集。
  const { record, created } = await saveDeviceLocation(
    readDevicePoint(position, requestId, requestedAt),
  );
  if (adoptDeviceRecord(record) && !created) {
    notify("该设备位置已接收，沿用原有采集");
  } else if (created) {
    notify("设备位置已接收");
  }
});

action($("apply-manual"), "click", async () => {
  const lat = parseCoordinate($("manual-lat").value, "lat");
  const lon = parseCoordinate($("manual-lon").value, "lon");
  if (lat === null || lon === null) {
    throw new Error("请输入合法坐标：纬度 -90~90，经度 -180~180");
  }
  // 手工来源使用本页自己的观察身份，不引用任何设备请求 id。
  markerDraft.point = buildManualPoint(lat, lon, markerDraft.id);
  markerDraft.pendingRequestId = null;
  renderLocation();
  saveDraft();
  notify("已采用手工填写的点位");
});

action($("marker-form"), "submit", async () => {
  saveDraft();
  if (!markerDraft.description.trim()) throw new Error("请填写标记描述");
  if (!markerDraft.point) throw new Error("请先设备定位或手工填写坐标");
  const point = markerDraft.point;
  await putMarker({
    id: crypto.randomUUID(),
    entryId: markerDraft.id,
    description: markerDraft.description.trim(),
    point,
    source: point.source,
    created: new Date().toISOString(),
  });
  markerDraft = { id: crypto.randomUUID(), point: null, pendingRequestId: null };
  $("marker-form").reset();
  renderLocation();
  saveDraft();
  await refresh();
  notify("坐标标记已保存在这台设备");
});

function renderInto(container, items, render, empty) {
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    render(article, item);
    return article;
  });
  container.replaceChildren(...(nodes.length ? nodes : [empty]));
}

function renderMarkers(rows) {
  renderInto(
    $("markers"),
    rows,
    (el, row) => {
      const title = document.createElement("strong");
      const meta = document.createElement("small");
      title.textContent = row.description;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${describeSource(
        row.point,
      )} · ${formatCoordinates(row.point)}`;
      el.append(title, meta);
    },
    "本页尚无标记记录。",
  );
}

function renderBackcheck(received, pending) {
  renderInto(
    $("received-items"),
    received.map((item) => item.record),
    (el, record) => {
      const meta = document.createElement("small");
      meta.textContent = `请求 ${record.id.slice(0, 8)} · ${new Date(
        record.receivedAt,
      ).toLocaleString()} · ${formatCoordinates(record)}`;
      el.append(meta);
    },
    "暂无已接收的设备位置。",
  );
  renderInto(
    $("pending-items"),
    pending.map((item) => item.request),
    (el, request) => {
      const meta = document.createElement("small");
      meta.textContent = `请求 ${request.id.slice(0, 8)} · ${new Date(
        request.requestedAt,
      ).toLocaleString()} · 设备位置尚未接收`;
      el.append(meta);
    },
    "没有未办完的采集。",
  );
}

async function refresh() {
  const [rows, classified, allRecords] = await Promise.all([
    markerRecords(),
    classifyPendingRequests(),
    listDeviceLocations(),
  ]);
  renderMarkers(rows);
  // 回查以待办登记为线索，同时列出设备库全部正式采集，状态可相互核对。
  renderBackcheck(
    classified.received.length
      ? classified.received
      : allRecords.map((record) => ({ record, status: "received", request: null })),
    classified.pending,
  );
}

resumePendingRequest()
  .then(refresh)
  .catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
}
