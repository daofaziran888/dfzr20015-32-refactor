/**
 * 设备定位共用处理集成测试（desk 移动入口）
 * 覆盖：正常定位、设备拒绝、手填后迟到、休眠恢复、重复提交幂等、回查区分。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  SOURCE_DEVICE,
  SOURCE_MANUAL,
  LOCATION_DB_NAME,
  findDeviceLocation,
  saveDeviceLocation,
  listDeviceLocations,
  readDevicePoint,
  buildManualPoint,
  isDevicePoint,
  isManualPoint,
  applyDeviceResult,
  formatCoordinates,
  describeSource,
  registerPendingRequest,
  clearPendingRequest,
  readPendingRequests,
  classifyPendingRequests,
  parseCoordinate,
} from "../../public/desk/location.js";

function fakePosition(lat, lon, accuracy) {
  return { coords: { latitude: lat, longitude: lon, accuracy } };
}

beforeEach(async () => {
  localStorage.clear();
  // 每个用例重建全新的设备定位库，避免跨用例污染。
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(LOCATION_DB_NAME);
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
    req.onblocked = resolve;
  });
});

describe("readDevicePoint / 坐标精度", () => {
  it("保留设备原始经纬度与精度，仅展示时 toFixed(5)", () => {
    const point = readDevicePoint(
      fakePosition(30.284123456, 120.152398765, 12.7),
      "req-1",
      "2026-12-03T01:00:00.000Z",
    );
    expect(point.lat).toBe(30.284123456);
    expect(point.lon).toBe(120.152398765);
    expect(point.accuracy).toBe(12.7);
    expect(point.source).toBe(SOURCE_DEVICE);
    expect(formatCoordinates(point)).toBe(
      "30.28412, 120.15240（±13 米）",
    );
  });
});

describe("saveDeviceLocation / 正式设备采集幂等", () => {
  it("同一请求 id 重新提交只有一份正式采集，且不覆盖首次内容", async () => {
    const first = readDevicePoint(
      fakePosition(30.1, 120.2, 10),
      "req-same",
      "2026-12-03T01:00:00.000Z",
    );
    const r1 = await saveDeviceLocation(first);
    expect(r1.created).toBe(true);

    // 休眠恢复后同一设备结果重新提交，甚至带了更晚的不同读数。
    const second = readDevicePoint(
      fakePosition(31.9, 121.8, 99),
      "req-same",
      "2026-12-03T01:00:00.000Z",
    );
    const r2 = await saveDeviceLocation(second);
    expect(r2.created).toBe(false);
    expect(r2.record).toEqual(r1.record);

    const all = await listDeviceLocations();
    expect(all).toHaveLength(1);
    expect(all[0].lat).toBe(30.1);
    expect(all[0].lon).toBe(120.2);
  });

  it("缺少请求 id 时拒绝入库", async () => {
    await expect(
      saveDeviceLocation({ lat: 1, lon: 2, accuracy: 3 }),
    ).rejects.toThrow();
  });
});

describe("人工填点与设备读数的来源判定", () => {
  it("手工点使用自己的观察身份，不引用设备请求", () => {
    const manual = buildManualPoint(30.5, 120.5, "observation-entry-1");
    expect(manual.source).toBe(SOURCE_MANUAL);
    expect(manual.id).toBe("observation-entry-1");
    expect(manual.accuracy).toBeNull();
    expect(isManualPoint(manual)).toBe(true);
    expect(isDevicePoint(manual)).toBe(false);
    expect(formatCoordinates(manual)).toBe("30.50000, 120.50000（人工填写）");
    expect(describeSource(manual)).toBe("人工填写");
  });

  it("人工填写后迟到的设备读数不得静默替换", async () => {
    const target = { point: buildManualPoint(30.5, 120.5, "entry-1") };
    const record = (
      await saveDeviceLocation(
        readDevicePoint(
          fakePosition(22.2, 111.1, 5),
          "req-late",
          "2026-12-03T01:00:00.000Z",
        ),
      )
    ).record;

    // 共用判定：设备读数仍然正式入库，但页面保留手工点。
    expect(applyDeviceResult(target, record)).toBeNull();
    expect(target.point.source).toBe(SOURCE_MANUAL);
    expect(target.point.lat).toBe(30.5);
    expect(await listDeviceLocations()).toHaveLength(1);
  });

  it("未定位草稿可以接收设备结果，未定位不变成零坐标", async () => {
    const target = { point: null };
    expect(formatCoordinates(target.point)).toBe("尚未定位");
    const record = (
      await saveDeviceLocation(
        readDevicePoint(
          fakePosition(30.1, 120.2, 8),
          "req-normal",
          "2026-12-03T01:00:00.000Z",
        ),
      )
    ).record;
    const next = applyDeviceResult(target, record);
    expect(next).not.toBeNull();
    expect(next.source).toBe(SOURCE_DEVICE);
    target.point = next;
    expect(formatCoordinates(target.point)).toContain("30.10000");
  });

  it("设备点可被更新的设备读数替换（正常定位行为不变）", async () => {
    const first = (
      await saveDeviceLocation(
        readDevicePoint(
          fakePosition(30.1, 120.2, 8),
          "req-a",
          "2026-12-03T01:00:00.000Z",
        ),
      )
    ).record;
    const target = { point: applyDeviceResult({ point: null }, first) };
    const second = (
      await saveDeviceLocation(
        readDevicePoint(
          fakePosition(30.3, 120.4, 6),
          "req-b",
          "2026-12-03T02:00:00.000Z",
        ),
      )
    ).record;
    const next = applyDeviceResult(target, second);
    expect(next.id).toBe("req-b");
    expect(next.lat).toBe(30.3);
  });
});

describe("待办采集登记与回查", () => {
  it("区分已接收的设备位置与未办完的采集", async () => {
    registerPendingRequest({
      id: "req-done",
      entry: "marker",
      entryId: "m1",
      requestedAt: "2026-12-03T01:00:00.000Z",
    });
    registerPendingRequest({
      id: "req-open",
      entry: "observation",
      entryId: "o1",
      requestedAt: "2026-12-03T01:05:00.000Z",
    });
    await saveDeviceLocation(
      readDevicePoint(
        fakePosition(30.1, 120.2, 8),
        "req-done",
        "2026-12-03T01:00:00.000Z",
      ),
    );

    const classified = await classifyPendingRequests();
    expect(classified.received.map((x) => x.request.id)).toEqual(["req-done"]);
    expect(classified.pending.map((x) => x.request.id)).toEqual(["req-open"]);
    // 未办完的采集没有任何坐标，绝不是 0,0。
    expect(classified.pending[0].record).toBeNull();

    clearPendingRequest("req-done");
    expect(readPendingRequests().map((x) => x.id)).toEqual(["req-open"]);
  });

  it("离线重开后未定位请求按 id 回查为 null 而不是零坐标", async () => {
    registerPendingRequest({
      id: "req-lost",
      entry: "observation",
      entryId: "o9",
      requestedAt: "2026-12-03T01:00:00.000Z",
    });
    expect(await findDeviceLocation("req-lost")).toBeNull();
    const classified = await classifyPendingRequests();
    expect(classified.pending).toHaveLength(1);
  });
});

describe("parseCoordinate / 拒绝定位后的手工替代路径", () => {
  it("接受合法经纬度并保留输入精度", () => {
    expect(parseCoordinate("30.2841", "lat")).toBe(30.2841);
    expect(parseCoordinate("-120.152300", "lon")).toBe(-120.1523);
    expect(parseCoordinate("90", "lat")).toBe(90);
    expect(parseCoordinate("-180", "lon")).toBe(-180);
  });

  it("拒绝越界与非法输入", () => {
    expect(parseCoordinate("91", "lat")).toBeNull();
    expect(parseCoordinate("181", "lon")).toBeNull();
    expect(parseCoordinate("abc", "lat")).toBeNull();
    expect(parseCoordinate("", "lat")).toBeNull();
    expect(parseCoordinate("0,0", "lat")).toBeNull();
  });
});
