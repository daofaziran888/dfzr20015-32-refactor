/**
 * 两个移动入口（现场观察 / GPS标点）的端到端流程测试。
 * 用最小 DOM 桩加载真实的 main.js 与 marker.js，覆盖：
 * 正常定位、设备拒绝、手填后迟到、休眠重开、同结果重复提交、跨入口身份隔离。
 *
 * 测试基建要点：
 * - document/window/navigator 在文件级只 stub 一次且对象身份稳定，
 *   旧入口模块残留的异步回调（notify/refresh）始终能落到有效元素；
 * - 每个用例只替换内部的元素注册表 els 与 geolocation 队列；
 * - vi.resetModules 让入口模块顶层状态（draft、indexedDB 连接 Promise）全新，模拟重开页面。
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findDeviceLocation,
  listDeviceLocations,
  saveDeviceLocation,
  readDevicePoint,
} from "../../public/desk/location.js";

const OBS_IDS = [
  "site",
  "note",
  "location",
  "locate",
  "manual-lat",
  "manual-lon",
  "apply-manual",
  "form",
  "items",
  "export",
  "status",
];
const MARKER_IDS = [
  "description",
  "location",
  "locate",
  "manual-lat",
  "manual-lon",
  "apply-manual",
  "manual-box",
  "marker-form",
  "markers",
  "received-items",
  "pending-items",
  "status",
];

function makeElement() {
  return {
    value: "",
    textContent: "",
    children: [],
    listeners: {},
    reset() {},
    setAttribute() {},
    removeAttribute() {},
    classList: { toggle() {} },
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    addEventListener(event, fn) {
      this.listeners[event] = fn;
    },
  };
}

// 当前用例的元素注册表；document 桩身份不变，只换它读取的注册表。
let registry = {};

function mount(ids) {
  registry = Object.fromEntries(ids.map((id) => [id, makeElement()]));
  return { els: registry };
}

function position(lat, lon, accuracy = 10) {
  return { coords: { latitude: lat, longitude: lon, accuracy } };
}

/**
 * geolocation 稳定持有者：navigator 替身只建一次，
 * getCurrentPosition 永远通过 geoHolder 读取当前用例的队列。
 */
const geoHolder = { queue: [], waiting: [] };
function resetGeolocation() {
  geoHolder.queue = [];
  geoHolder.waiting = [];
}
function installGeolocation(queue = []) {
  geoHolder.queue = queue;
  geoHolder.waiting = [];
  const deliver = (item, onSuccess, onError) => {
    if (item.ok) onSuccess(position(item.lat, item.lon, item.accuracy));
    else
      onError({ code: item.code ?? 1, PERMISSION_DENIED: 1, message: "denied" });
  };
  return {
    flush(item) {
      const next = geoHolder.waiting.shift();
      if (next) deliver(item, next.onSuccess, next.onError);
    },
    deliver,
  };
}

// 文件级一次性稳定全局桩。
vi.stubGlobal("document", {
  getElementById: (id) => registry[id] || (registry[id] = makeElement()),
  createElement: () => makeElement(),
});
vi.stubGlobal("window", { addEventListener: () => {} });
vi.stubGlobal("navigator", {
  serviceWorker: { register: () => Promise.resolve() },
  geolocation: {
    getCurrentPosition(onSuccess, onError) {
      const item = geoHolder.queue.shift();
      if (!item) geoHolder.waiting.push({ onSuccess, onError });
      else if (item.ok)
        onSuccess(position(item.lat, item.lon, item.accuracy));
      else
        onError({ code: item.code ?? 1, PERMISSION_DENIED: 1, message: "denied" });
    },
  },
});

function click(els, id) {
  return els[id].listeners.click({ preventDefault() {} });
}
function submit(els, formId) {
  return els[formId].listeners.submit({ preventDefault() {} });
}
function statusText(els) {
  return els.status.textContent;
}

const DATABASES = {
  "field-notebook-location-v1": ["device_locations"],
  "field-notebook-v1": ["observations"],
  "field-notebook-marker-v1": ["markers"],
};

/** 清空各库对象仓库（不删库，避免未关闭连接阻塞 deleteDatabase）。 */
async function clearDatabases() {
  const existing = (await indexedDB.databases?.()) || [];
  await Promise.all(
    existing.map(
      ({ name }) =>
        new Promise((resolve) => {
          const stores = DATABASES[name];
          if (!stores) return resolve();
          const req = indexedDB.open(name);
          req.onsuccess = () => {
            const db = req.result;
            const present = stores.filter((s) => db.objectStoreNames.contains(s));
            if (!present.length) {
              db.close();
              return resolve();
            }
            const tx = db.transaction(present, "readwrite");
            for (const storeName of present) tx.objectStore(storeName).clear();
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              resolve();
            };
          };
          req.onerror = () => resolve();
        }),
    ),
  );
}

function getAll(dbName, storeName) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onsuccess = () => {
      const db = req.result;
      const get = db.transaction(storeName).objectStore(storeName).getAll();
      get.onsuccess = () => {
        db.close();
        resolve(get.result);
      };
      get.onerror = () => {
        db.close();
        reject(get.error);
      };
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * 重新导入入口模块：resetModules 保证顶层状态全新，模拟重开页面。
 * 入口在顶层会触发异步恢复（IndexedDB 回查 + refresh 渲染），
 * 这里排空几个微任务/宏任务轮次，等待初始渲染落地再断言。
 */
async function loadEntry(file) {
  vi.resetModules();
  const mod =
    file === "main.js"
      ? await import("../../public/desk/main.js")
      : await import("../../public/desk/marker.js");
  // fake-indexeddb 的成功回调通过 setImmediate 派发，需要多轮退让。
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return mod;
}

/** 排空残留挂起回调，让在途定位 Promise 都有结局再进入下一个用例。 */
function drainGeolocation() {
  for (const waiter of geoHolder.waiting.splice(0)) {
    waiter.onError({
      code: 3,
      PERMISSION_DENIED: 1,
      TIMEOUT: 3,
      message: "用例结束",
    });
  }
}

beforeEach(async () => {
  localStorage.clear();
  resetGeolocation();
  await clearDatabases();
});

afterEach(async () => {
  drainGeolocation();
  await Promise.resolve();
  await Promise.resolve();
});

describe("现场观察 main.js", () => {
  it("正常定位：设备结果入库并按原精度展示、保存时关联请求 id", async () => {
    const { els } = mount(OBS_IDS);
    installGeolocation([
      { ok: true, lat: 30.28412, lon: 120.15239, accuracy: 12.7 },
    ]);
    await loadEntry("main.js");

    await click(els, "locate");
    expect(els.location.textContent).toBe("30.28412, 120.15239（±13 米）");

    els.site.value = "南坡二号样点";
    els.note.value = "长势正常";
    await submit(els, "form");

    const all = await listDeviceLocations();
    expect(all).toHaveLength(1);
    const requestId = all[0].id;
    const saved = await getAll("field-notebook-v1", "observations");
    expect(saved).toHaveLength(1);
    expect(saved[0].source).toBe("device");
    expect(saved[0].locationRequestId).toBe(requestId);
    expect(saved[0].point.accuracy).toBe(12.7);
    expect(statusText(els)).toContain("已保存在这台设备");
  });

  it("拒绝定位：保留手工填写替代路径，不产生坐标", async () => {
    const { els } = mount(OBS_IDS);
    installGeolocation([{ ok: false, code: 1 }]);
    await loadEntry("main.js");

    await click(els, "locate"); // action() 兜住异常并写入状态栏
    expect(statusText(els)).toContain("授权被拒绝");
    expect(els.location.textContent).toBe("尚未定位");
    expect(await listDeviceLocations()).toHaveLength(0);

    els["manual-lat"].value = "30.50000";
    els["manual-lon"].value = "120.50000";
    await click(els, "apply-manual");
    expect(els.location.textContent).toBe(
      "30.50000, 120.50000（人工填写）",
    );

    els.site.value = "手工点";
    els.note.value = "拒绝授权后补填";
    await submit(els, "form");
    expect(await listDeviceLocations()).toHaveLength(0); // 手工来源不进设备库
    const saved = await getAll("field-notebook-v1", "observations");
    expect(saved[0].source).toBe("manual");
    expect(saved[0].locationRequestId).toBeNull();
  });

  it("手填后迟到的设备读数不得替换手工点，但设备采集仍只入库一份", async () => {
    const { els } = mount(OBS_IDS);
    installGeolocation([
      { ok: true, lat: 22.2, lon: 111.1, accuracy: 5 },
    ]);
    await loadEntry("main.js");

    // 先手工填点
    els["manual-lat"].value = "30.5";
    els["manual-lon"].value = "120.5";
    await click(els, "apply-manual");
    expect(els.location.textContent).toBe(
      "30.50000, 120.50000（人工填写）",
    );

    // 设备回调随后才到（模拟休眠前发起、恢复后回调）；展示仍保持手工点
    await click(els, "locate");
    expect(els.location.textContent).toBe(
      "30.50000, 120.50000（人工填写）",
    );

    const all = await listDeviceLocations();
    expect(all).toHaveLength(1); // 设备结果仍正式留痕
    expect(all[0].lat).toBe(22.2);

    els.site.value = "手工优先";
    els.note.value = "迟到读数不覆盖";
    await submit(els, "form");
    const saved = await getAll("field-notebook-v1", "observations");
    expect(saved[0].source).toBe("manual");
    expect(saved[0].locationRequestId).toBeNull();
    expect(saved[0].point.lat).toBe(30.5);
  });

  it("休眠重开：未办完的采集不变成零坐标，回收到设备结果后自动回填", async () => {
    // 第一次打开：发起定位但回调不来（页面休眠）
    let mounted = mount(OBS_IDS);
    const geo = installGeolocation([]);
    await loadEntry("main.js");
    const locatePromise = click(mounted.els, "locate");
    expect(mounted.els.location.textContent).toBe("设备定位采集中…");

    // 草稿已落盘，pendingRequestId 与待办登记都在，point 仍为 null
    const draftBefore = JSON.parse(
      localStorage.getItem("field-notebook-draft"),
    );
    expect(draftBefore.pendingRequestId).toBeTruthy();
    expect(draftBefore.point).toBeNull();

    // 重开页面前，设备结果由后台/另一入口补入库
    const requestId = draftBefore.pendingRequestId;
    await saveDeviceLocation(
      readDevicePoint(
        position(30.9, 120.9, 7),
        requestId,
        new Date().toISOString(),
      ),
    );

    // 重开页面：恢复逻辑按请求 id 回查并回填
    mounted = mount(OBS_IDS);
    await loadEntry("main.js");
    expect(mounted.els.location.textContent).toBe(
      "30.90000, 120.90000（±7 米）",
    );
    // 待办登记已摘除
    const pendingAfter = JSON.parse(
      localStorage.getItem("field-notebook-location-requests") || "[]",
    );
    expect(pendingAfter.map((x) => x.id)).not.toContain(requestId);

    // 旧页面迟到的回调落地（读数故意不同）：幂等返回原记录，新页面显示不变
    geo.flush({ ok: true, lat: 1, lon: 2, accuracy: 1 });
    await locatePromise;
    expect(mounted.els.location.textContent).toBe(
      "30.90000, 120.90000（±7 米）",
    );
    expect(await listDeviceLocations()).toHaveLength(1);
  });

  it("离线重开后仍未定位：显示采集中而不是 0,0", async () => {
    let mounted = mount(OBS_IDS);
    installGeolocation([]);
    await loadEntry("main.js");
    click(mounted.els, "locate"); // 回调永远不来

    mounted = mount(OBS_IDS);
    await loadEntry("main.js");
    expect(mounted.els.location.textContent).toContain("采集中");
    expect(mounted.els.location.textContent).not.toContain("0.00000");
    const requestId = JSON.parse(
      localStorage.getItem("field-notebook-draft"),
    ).pendingRequestId;
    expect(await findDeviceLocation(requestId)).toBeNull();
  });
});

describe("GPS标点 marker.js 与跨入口", () => {
  it("同一设备结果重新提交只有一份正式采集；手工点保持独立观察身份", async () => {
    // 现场观察先确认设备位置
    let mounted = mount(OBS_IDS);
    installGeolocation([{ ok: true, lat: 30.1, lon: 120.2, accuracy: 9 }]);
    await loadEntry("main.js");
    await click(mounted.els, "locate");
    const deviceRequestId = (await listDeviceLocations())[0].id;
    mounted.els.site.value = "观察点";
    mounted.els.note.value = "设备定位";
    await submit(mounted.els, "form");

    // 休眠后重开 GPS标点页：回查区能看到已接收的设备位置
    mounted = mount(MARKER_IDS);
    await loadEntry("marker.js");
    expect(mounted.els["received-items"].children.length).toBeGreaterThan(0);
    const receivedText =
      mounted.els["received-items"].children[0].children[0].textContent;
    expect(receivedText).toContain(deviceRequestId.slice(0, 8));
    expect(mounted.els["pending-items"].children[0]).toBe(
      "没有未办完的采集。",
    );

    // 让同一设备结果重新提交一次（旧页面重试/重复回调，读数故意变化）
    const again = await saveDeviceLocation(
      readDevicePoint(
        position(99.9, 99.9, 1),
        deviceRequestId,
        new Date().toISOString(),
      ),
    );
    expect(again.created).toBe(false);
    const all = await listDeviceLocations();
    expect(all).toHaveLength(1);
    expect(all[0].lat).toBe(30.1);

    // GPS标点自己走一次手工点：身份独立，不能借上一个入口的设备结果
    mounted.els.description.value = "手工标记";
    mounted.els["manual-lat"].value = "40.4";
    mounted.els["manual-lon"].value = "130.3";
    await click(mounted.els, "apply-manual");
    expect(mounted.els.location.textContent).toBe(
      "40.40000, 130.30000（人工填写）",
    );
    await submit(mounted.els, "marker-form");

    const markers = await getAll("field-notebook-marker-v1", "markers");
    expect(markers).toHaveLength(1);
    expect(markers[0].source).toBe("manual");
    expect(markers[0].point.id).not.toBe(deviceRequestId);
    // 设备库仍只有那一份正式设备采集
    expect(await listDeviceLocations()).toHaveLength(1);
  });

  it("GPS标点回查能区分已接收与未办完的采集", async () => {
    const { els } = mount(MARKER_IDS);
    installGeolocation([]);
    await loadEntry("marker.js");
    click(els, "locate"); // 不回调，保持未办完
    expect(els.location.textContent).toContain("采集中");

    // 重开：回查区出现一条未办完采集，已接收区为空
    const mounted2 = mount(MARKER_IDS);
    await loadEntry("marker.js");
    // renderInto：有数据时为 article（内含 small），无数据时直接放文案字符串
    const pendingNodes = mounted2.els["pending-items"].children;
    expect(pendingNodes[0].children[0].textContent).toContain("尚未接收");
    expect(mounted2.els["received-items"].children[0]).toBe(
      "暂无已接收的设备位置。",
    );
  });

  it("GPS标点拒绝定位后手工路径可用", async () => {
    const { els } = mount(MARKER_IDS);
    installGeolocation([{ ok: false, code: 1 }]);
    await loadEntry("marker.js");
    await click(els, "locate");
    expect(statusText(els)).toContain("授权被拒绝");
    expect(await listDeviceLocations()).toHaveLength(0);

    els["manual-lat"].value = "10.1";
    els["manual-lon"].value = "20.2";
    await click(els, "apply-manual");
    els.description.value = "边界标记";
    await submit(els, "marker-form");
    expect(statusText(els)).toContain("已保存在这台设备");
    const markers = await getAll("field-notebook-marker-v1", "markers");
    expect(markers[0].source).toBe("manual");
  });
});
