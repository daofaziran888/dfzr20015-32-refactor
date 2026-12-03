/**
 * 设备定位共用处理
 *
 * GPS标点与现场观察两个入口共用同一份「设备定位结果判定来源」：
 * - 设备读数（geolocation 回调）统一登记进 IndexedDB 的 device_locations 库，
 *   以请求 id 为主键，重复提交是幂等的，同一设备结果永远只有一份正式采集；
 * - 人工填点不进入设备库，各自保留自己的观察身份，不能借上一个入口的设备结果补写；
 * - 休眠/离线重开后按请求 id 回查，能区分「已接收的设备位置」与「未办完的采集」；
 * - 迟到的设备读数不会静默替换已经人工填写的点位。
 *
 * 坐标精度沿用原读法：lat/lon/accuracy 原样保留，仅在展示时 toFixed(5)。
 */

export const SOURCE_DEVICE = "device";
export const SOURCE_MANUAL = "manual";

export const LOCATION_DB_NAME = "field-notebook-location-v1";
const LOCATION_STORE = "device_locations";
const LOCATION_DB_VERSION = 1;

/**
 * @typedef {Object} DeviceLocation
 * @property {string} id              定位请求 id（幂等键，代表一次设备采集）
 * @property {"device"} source        固定为 device，与人工作业区分
 * @property {number} lat             纬度，保留设备原始数值，不做截断
 * @property {number} lon             经度，保留设备原始数值，不做截断
 * @property {number} accuracy        设备给出的精度（米）
 * @property {string} requestedAt     发起定位的时间
 * @property {string} receivedAt      收到设备回调的时间
 */

function openLocationDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LOCATION_DB_NAME, LOCATION_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LOCATION_STORE)) {
        db.createObjectStore(LOCATION_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** 按请求 id 回查设备定位结果；不存在时返回 null，表示采集尚未办完（而非零坐标）。 */
export async function findDeviceLocation(id) {
  if (!id) return null;
  const db = await openLocationDB();
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction(LOCATION_STORE)
        .objectStore(LOCATION_STORE)
        .get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

/**
 * 登记一份设备定位结果。
 *
 * 以请求 id 为幂等键：同一台手机休眠恢复后把同一设备结果重新提交一次，
 * 已存在的正式采集原样返回，不会产生第二份记录，也不覆盖首次内容。
 *
 * @returns {Promise<{record: DeviceLocation, created: boolean}>}
 */
export async function saveDeviceLocation(record) {
  if (!record || !record.id) {
    throw new Error("设备定位结果缺少请求 id");
  }
  const db = await openLocationDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(LOCATION_STORE, "readwrite");
      const store = tx.objectStore(LOCATION_STORE);
      const existing = store.get(record.id);
      existing.onsuccess = () => {
        if (existing.result) {
          // 同一次采集的迟到/重复回调：保留第一份正式设备采集。
          resolve({ record: existing.result, created: false });
          return;
        }
        const normalized = {
          id: record.id,
          source: SOURCE_DEVICE,
          lat: record.lat,
          lon: record.lon,
          accuracy: record.accuracy,
          requestedAt: record.requestedAt,
          receivedAt: record.receivedAt,
        };
        const put = store.put(normalized);
        put.onsuccess = () => resolve({ record: normalized, created: true });
        put.onerror = () => reject(put.error);
      };
      existing.onerror = () => reject(existing.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** 列出全部正式设备采集（GPS标点回查页用），按回调时间倒序。 */
export async function listDeviceLocations() {
  const db = await openLocationDB();
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction(LOCATION_STORE)
        .objectStore(LOCATION_STORE)
        .getAll();
      request.onsuccess = () =>
        resolve(
          (request.result || []).sort((a, b) =>
            b.receivedAt.localeCompare(a.receivedAt),
          ),
        );
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

/**
 * 把 geolocation 回调统一转成设备点位读法。
 * 两个入口都从这里取 lat/lon/accuracy，不再各写一遍。
 */
export function readDevicePoint(position, requestId, requestedAt) {
  return {
    id: requestId,
    source: SOURCE_DEVICE,
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    accuracy: position.coords.accuracy,
    requestedAt,
    receivedAt: new Date().toISOString(),
  };
}

/**
 * 人工填写的点位使用自己的观察身份，独立于设备库。
 * entryId 由调用方（现场观察草稿 / GPS标点表单）提供，
 * 手工来源不能引用、补写任何设备请求 id。
 */
export function buildManualPoint(lat, lon, entryId) {
  return {
    id: entryId,
    source: SOURCE_MANUAL,
    lat,
    lon,
    // 手填没有设备精度，展示与导出都不再附「±N 米」。
    accuracy: null,
  };
}

/** 判断点位是否来自设备（两处入口共用同一份来源判定）。 */
export function isDevicePoint(point) {
  return !!point && point.source === SOURCE_DEVICE;
}

/** 判断点位是否为人工填写。 */
export function isManualPoint(point) {
  return !!point && point.source === SOURCE_MANUAL;
}

/**
 * 设备结果进入页面前的共用判定（GPS标点与现场观察同一份处理）：
 * - 已人工填写的点位拒绝被迟到的设备读数替换（返回 null，由调用方保留手工点）；
 * - 未定位或当前就是设备点时，返回可直接写入的设备点位读法。
 *
 * target 为页面持有的草稿对象（至少含 point 字段）。
 */
export function applyDeviceResult(target, record) {
  if (isManualPoint(target.point)) return null;
  return {
    id: record.id,
    source: SOURCE_DEVICE,
    lat: record.lat,
    lon: record.lon,
    accuracy: record.accuracy,
  };
}

/**
 * 共用坐标展示：保持原输出精度（toFixed(5) 与整米精度）。
 * 未定位返回「尚未定位」，绝不用 0,0 兜底。
 */
export function formatCoordinates(point) {
  if (!point) return "尚未定位";
  const base = `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
  if (isDevicePoint(point) && typeof point.accuracy === "number") {
    return `${base}（±${Math.round(point.accuracy)} 米）`;
  }
  return `${base}（人工填写）`;
}

/** 日志可核对的真实来源文案。 */
export function describeSource(point) {
  if (isDevicePoint(point)) return "设备定位";
  if (isManualPoint(point)) return "人工填写";
  return "未定位";
}

/**
 * 未办完的设备采集登记在 localStorage（休眠/离线重开后仍在）。
 * GPS标点回查据此区分：设备库里能查到 = 已接收；只在这里 = 采集未办完。
 */
const PENDING_KEY = "field-notebook-location-requests";

export function readPendingRequests() {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writePendingRequests(items) {
  localStorage.setItem(PENDING_KEY, JSON.stringify(items));
}

/** 登记一次进行中的设备定位请求（两个入口共用同一份待办清单）。 */
export function registerPendingRequest(request) {
  const items = readPendingRequests().filter((item) => item.id !== request.id);
  items.push(request);
  writePendingRequests(items);
}

/** 设备结果正式入库后，摘掉对应的待办采集。 */
export function clearPendingRequest(id) {
  writePendingRequests(readPendingRequests().filter((item) => item.id !== id));
}

/**
 * 回查待办采集的当前状态：
 * - received：设备库里已有正式结果；
 * - pending：请求发过但设备位置尚未接收（不是零坐标，只是没有坐标）。
 */
export async function classifyPendingRequests() {
  const pending = readPendingRequests();
  const settled = await Promise.all(
    pending.map(async (request) => {
      const record = await findDeviceLocation(request.id);
      return record
        ? { request, status: "received", record }
        : { request, status: "pending", record: null };
    }),
  );
  return {
    received: settled.filter((item) => item.status === "received"),
    pending: settled.filter((item) => item.status === "pending"),
  };
}

/**
 * 共用坐标输入校验（手填替代路径用），返回 null 表示非法。
 * 精度由输入字符串决定，解析后不再二次截断。
 */
export function parseCoordinate(value, axis) {
  const trimmed = String(value ?? "").trim();
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  const limit = axis === "lat" ? 90 : 180;
  if (!Number.isFinite(num) || Math.abs(num) > limit) return null;
  return num;
}
