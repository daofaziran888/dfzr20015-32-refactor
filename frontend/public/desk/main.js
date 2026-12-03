import { $, list, action, notify } from "./client.js";
import {
  findDeviceLocation,
  saveDeviceLocation,
  readDevicePoint,
  buildManualPoint,
  isManualPoint,
  applyDeviceResult,
  formatCoordinates,
  describeSource,
  registerPendingRequest,
  clearPendingRequest,
  parseCoordinate,
} from "./location.js";

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("observations", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}
async function store(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}
const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null, pendingRequestId: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
$("location").textContent = formatCoordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

/**
 * 设备定位结果统一入库：同请求 id 的迟到/重复回调只保留第一份正式采集。
 * 已改成人工填写的点位不会被设备读数静默替换。
 */
function adoptDeviceRecord(record) {
  const next = applyDeviceResult(draft, record);
  if (!next) return false;
  draft.point = next;
  draft.pendingRequestId = null;
  clearPendingRequest(record.id);
  $("location").textContent = formatCoordinates(draft.point);
  saveDraft();
  return true;
}

action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  activeDraft.pendingRequestId = requestId;
  // 登记未办完的采集：休眠后重开能回查，且不会被当成零坐标。
  registerPendingRequest({
    id: requestId,
    entry: "observation",
    entryId: activeDraft.id,
    requestedAt,
  });
  saveDraft();
  // 已人工填写时保持手工点展示，采集过程不把它替换成「采集中」。
  $("location").textContent = isManualPoint(activeDraft.point)
    ? formatCoordinates(activeDraft.point)
    : "设备定位采集中…";
  let pos;
  try {
    pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        timeout: 10000,
        enableHighAccuracy: true,
      }),
    );
  } catch (err) {
    // 拒绝定位：清掉本次待办，保留手工填写替代路径，坐标保持原样（可能为未定位）。
    activeDraft.pendingRequestId = null;
    clearPendingRequest(requestId);
    $("location").textContent = formatCoordinates(activeDraft.point);
    const reason =
      err && err.code === err.PERMISSION_DENIED
        ? "定位授权被拒绝，可展开手工填写点位"
        : "定位未完成，可重试或手工填写点位";
    throw new Error(reason);
  }
  if (activeDraft !== draft) return;
  const { record, created } = await saveDeviceLocation(
    readDevicePoint(pos, requestId, requestedAt),
  );
  if (adoptDeviceRecord(record)) {
    notify(created ? "定位已加入草稿" : "该设备位置已接收，沿用原有采集");
  }
});

action($("apply-manual"), "click", async () => {
  const lat = parseCoordinate($("manual-lat").value, "lat");
  const lon = parseCoordinate($("manual-lon").value, "lon");
  if (lat === null || lon === null) {
    throw new Error("请输入合法坐标：纬度 -90~90，经度 -180~180");
  }
  // 手工点使用现场观察自己的观察身份，不借用任何设备请求结果。
  draft.point = buildManualPoint(lat, lon, draft.id);
  draft.pendingRequestId = null;
  $("location").textContent = formatCoordinates(draft.point);
  saveDraft();
  notify("已采用手工填写的点位");
});

/**
 * 休眠恢复：休眠前发起的设备采集可能已在另一入口/后台回调入库，
 * 这里按请求 id 回查；没收到就继续显示采集中，未定位不会变成 0,0。
 */
async function resumePendingRequest() {
  const requestId = draft.pendingRequestId;
  if (!requestId) return;
  const record = await findDeviceLocation(requestId);
  if (record) {
    adoptDeviceRecord(record);
  } else {
    $("location").textContent = "设备定位采集中（重开后仍可等待回传）";
  }
}

async function refresh() {
  list(
    await records(),
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      // 关联设备定位结果：日志可核对真实来源与坐标。
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${describeSource(
        row.point,
      )} · ${formatCoordinates(row.point)}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
}
action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  if (!draft.point) throw new Error("请先设备定位或手工填写点位");
  await store({
    ...draft,
    // 正式观察与设备定位结果按请求 id 关联，来源单独留痕，便于日志核对。
    locationRequestId: isManualPoint(draft.point) ? null : draft.point.id,
    source: draft.point.source,
    created: new Date().toISOString(),
  });
  draft = { id: crypto.randomUUID(), point: null, pendingRequestId: null };
  $("form").reset();
  $("location").textContent = formatCoordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备");
});
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await records(), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
resumePendingRequest()
  .then(refresh)
  .catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
