import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { listen } from "../serve/local.js";

/**
 * 任务叙事的浏览器端到端探针：
 * 1. 改稿框默认回填模板演示标题（带原始空白），默认出件仍得到“冬季目录 / 12”；
 * 2. 把本次稿件标题改成与模板演示不同的字，标题调用真实返回什么，
 *    同一轮宽度就按什么计算（冬季新刊特辑 6 字 → 18），交接栏位同轮对得上；
 * 3. 只有标题批准时，layout-review 预检不放行；title-review 出的标题确认单
 *    可在交接台单独取走“仅供校对”的标题样张，正式交接下拉里根本没有这张单；
 * 4. 补批排版后，正式 layout-review 用本次标题出件，签发正式交接，标题/宽度一致；
 * 5. 再改稿重做（春日特刊编辑部推荐 9 字 → 27），旧样张 #1 仍按那次原文打开，
 *    旧样张不进入正式交接账本，不能替新稿补办交接；
 * 6. 刷新页面后样张与正式交接都持久化，旧样张原文不变。
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const candidates = [
  process.env.CHROMIUM_PATH,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
].filter(Boolean);

async function browserPath() {
  for (const path of candidates) {
    try {
      await access(path);
      return path;
    } catch {
      continue;
    }
  }
  throw new Error("Set CHROMIUM_PATH to a local Chrome or Edge executable");
}

async function waitFor(read, label, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(60);
  } while (Date.now() < end);
  throw new Error("Timed out: " + label);
}

class Protocol {
  constructor(socket) {
    this.socket = socket;
    this.next = 0;
    this.pending = new Map();
    this.events = [];
    socket.addEventListener("message", message => {
      const data = JSON.parse(message.data);
      if (!data.id) {
        this.events.push(data);
        return;
      }
      const pending = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      if (data.error) pending.reject(new Error(data.error.message));
      else pending.resolve(data.result);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Browser connection closed"));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Timed out: " + method));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.result.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }

  async find(expression, label) {
    return waitFor(() => this.evaluate(expression), label);
  }
}

async function drive(protocol, url, version) {
  const observations = [];
  const facts = {};
  const note = text => observations.push(text);

  const get = expression => protocol.evaluate(expression);
  const click = id => get(`(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    if (!el) throw new Error("缺少元素 #" + ${JSON.stringify(id)});
    el.click();
    return true;
  })()`);
  const setValue = async (id, value) => get(`(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    if (!el) throw new Error("缺少输入 #" + ${JSON.stringify(id)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el.value;
  })()`);
  const choose = async (id, value) => get(`(() => {
    const select = document.getElementById(${JSON.stringify(id)});
    if (!select) throw new Error("缺少下拉 #" + ${JSON.stringify(id)});
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.value;
  })()`);
  const textOf = id => get(`document.getElementById(${JSON.stringify(id)})?.textContent ?? ""`);
  const noticeText = () => textOf("notices");

  const idle = () => protocol.find(`
    (() => {
      const startup = document.querySelector(".startup .message.bad");
      if (startup) throw new Error(startup.textContent);
      return document.querySelector(".work-area")?.getAttribute("aria-busy") === "false";
    })()
  `, "desk idle");

  const waitReceipt = number => protocol.find(`
    (() => {
      const box = document.querySelector("#confirmation-result");
      return Boolean(box
        && box.dataset.status === "confirmed"
        && box.textContent.includes("已签发确认单 #" + ${number}));
    })()
  `, "confirmation receipt #" + number);

  const tableMatrix = selector => get(`
    Array.from(document.querySelectorAll(${JSON.stringify(selector + " tbody tr")}))
      .map(tr => Array.from(tr.querySelectorAll("td")).map(td => td.textContent))
  `);
  const callRows = () => tableMatrix('table[aria-label="确认实际调用"]');
  const handoffValueCodes = () => get(`
    Array.from(document.querySelectorAll('table[aria-label="交接栏位"] tbody tr td:last-child code'))
      .map(code => code.textContent)
  `);
  const resources = () => get(`
    performance.getEntriesByType("resource").filter(row =>
      new URL(row.name).pathname.includes("/artifacts/")
    ).map(row => new URL(row.name).pathname.split("/").at(-1))
  `);

  async function saveScope(operator, reason) {
    await setValue("operator", operator);
    await setValue("reason", reason);
    await click("save-scope");
    await idle();
    const text = await noticeText();
    assert.match(text, /已保存/);
    return text;
  }

  await protocol.send("Runtime.enable");
  await protocol.send("Page.enable");
  await protocol.send("Network.enable");
  await protocol.send("Network.setCacheDisabled", { cacheDisabled: true });
  await protocol.send("Page.navigate", { url });
  await idle();

  // ── P0：改稿框默认回填模板演示标题（保留原始空白），基线文字不变 ──
  await click("view-confirm");
  await protocol.find('document.getElementById("draft-title")', "draft title input");
  facts.defaultDraftValue = await get('document.getElementById("draft-title").value');
  assert.equal(facts.defaultDraftValue, "  冬季目录  ");
  note("改稿框默认使用模板演示标题原文（含首尾空白）");

  // ── P1：先只批准标题出口 ──
  await click("view-audit");
  await click("approve-caption");
  facts.firstApproval = await saveScope("任务浏览器", "先出本次标题");
  assert.match(facts.firstApproval, /批准 1 项/);
  note("仅批准标题出口，保存批准版次 #1");

  // ── P2：title-review 用默认标题出确认单 #1（只有标题调用） ──
  await click("view-confirm");
  assert.equal(await choose("ticket-select", "title-review"), "title-review");
  await click("execute-confirmation");
  await waitReceipt(1);
  await idle();
  facts.receipt1Rows = await callRows();
  assert.equal(facts.receipt1Rows.length, 1);
  assert.equal(facts.receipt1Rows[0][0], "prepare-caption");
  assert.equal(facts.receipt1Rows[0][2], '{"title":"  冬季目录  "}');
  assert.equal(facts.receipt1Rows[0][3], '{"caption":"冬季目录","valid":true}');
  facts.titleOnlyResources = await resources();
  assert.deepEqual(facts.titleOnlyResources, ["caption.json"]);
  note("title-review 只读取标题产物并签发确认单 #1：冬季目录");

  // ── P3：排版确认在缺少排版批准时预检不放行，也不产生回执/产物请求 ──
  assert.equal(await choose("ticket-select", "layout-review"), "layout-review");
  await protocol.find('document.getElementById("ticket-state")', "ticket state");
  assert.equal(await get('document.querySelector("#ticket-state").dataset.ready'), "false");
  assert.equal(await get('document.getElementById("execute-confirmation").disabled'), true);
  assert.deepEqual(await resources(), ["caption.json"]);
  note("宽度所需排版出口未批准时，layout-review 继续等待，不借用任何旧结果");

  // ── P4：交接台从标题-only 确认单取走校对样张 #1；正式交接下拉不含该单 ──
  await click("view-handoff");
  await protocol.find('document.getElementById("take-proof-1")', "take proof #1 button");
  facts.formalOptionsTitleOnly = await get(`
    Array.from(document.getElementById("handoff-receipt").options).map(option => option.value)
  `);
  assert.deepEqual(facts.formalOptionsTitleOnly, [""]);
  assert.equal(await get('document.getElementById("issue-handoff").disabled'), true);
  assert.match(
    await get('document.querySelector(".view-content .ticket-state .badge").textContent'),
    /等待本次宽度/
  );

  await click("take-proof-1");
  await protocol.find(`document.querySelector('#proof-detail[data-sample="1"]')`, "proof detail #1");
  facts.proof1 = {
    sample: await get('document.querySelector("#proof-detail").dataset.sample'),
    title: await get('document.getElementById("proof-title-text").textContent'),
    draft: await get(`document.querySelectorAll("#proof-detail .definitions dd")[0].textContent`),
    source: await get(`document.querySelectorAll("#proof-detail .definitions dd")[2].textContent`)
  };
  assert.equal(facts.proof1.sample, "1");
  assert.equal(facts.proof1.title, "冬季目录");
  assert.equal(facts.proof1.draft, "  冬季目录  ");
  assert.match(facts.proof1.source, /#1 · title-review/);
  assert.ok(await get('Boolean(document.getElementById("open-proof-1"))'));
  assert.match(await noticeText(), /已取走标题校对样张 #1/);
  note("标题-only 确认单 #1 取走仅供校对样张 #1，固化原文“  冬季目录  ”");

  // ── P5：补批排版出口（批准版次 #2） ──
  await click("view-audit");
  await click("approve-layout");
  facts.secondApproval = await saveScope("任务浏览器", "补齐本次排版宽度");
  assert.match(facts.secondApproval, /批准 1 项/);
  note("补批准排版宽度出口，保存批准版次 #2");

  // ── P6：改稿为与模板演示不同的标题，执行 layout-review → 回执 #2，宽度同轮 18 ──
  await click("view-confirm");
  assert.equal(await setValue("draft-title", "  冬季新刊特辑  "), "  冬季新刊特辑  ");
  assert.equal(await choose("ticket-select", "layout-review"), "layout-review");
  assert.equal(await get('document.getElementById("draft-title").value'), "  冬季新刊特辑  ");
  assert.equal(await get('document.querySelector("#ticket-state").dataset.ready'), "true");
  await click("execute-confirmation");
  await waitReceipt(2);
  await idle();
  facts.receipt2Text = await textOf("confirmation-result");
  assert.match(facts.receipt2Text, /冬季新刊特辑/);
  assert.match(facts.receipt2Text, /"width":18/);
  assert.ok(!facts.receipt2Text.includes("冬季目录"), "新回执结果不得再出现模板演示标题");
  facts.receipt2Rows = await callRows();
  assert.equal(facts.receipt2Rows[0][2], '{"title":"  冬季新刊特辑  "}');
  assert.equal(facts.receipt2Rows[0][3], '{"caption":"冬季新刊特辑","valid":true}');
  assert.equal(facts.receipt2Rows[1][0], "measure-layout");
  assert.equal(facts.receipt2Rows[1][2], '{"caption":"冬季新刊特辑","scale":3}');
  assert.equal(facts.receipt2Rows[1][3], '{"fits":true,"width":18}');
  assert.match(
    await get('document.querySelector(".call-list").textContent'),
    /prepare-caption\.caption → caption/
  );
  facts.layoutRunResources = await resources();
  assert.deepEqual(facts.layoutRunResources, ["caption.json", "layout.json"]);
  note("改稿“冬季新刊特辑”经标题调用真实返回后，同轮宽度按 6 字 × 3 算得 18，不再用模板“冬季目录”的 12");

  // ── P7：对回执 #2 签发正式交接 #1，栏位值与本次标题/宽度一致 ──
  await click("view-handoff");
  assert.equal(await choose("handoff-receipt", "2"), "2");
  await protocol.find('document.querySelector(".ticket-state .badge.good")', "handoff ready badge");
  assert.match(await get('document.querySelector(".ticket-state .badge").textContent'), /可正式交接/);
  assert.equal(await get('document.getElementById("issue-handoff").disabled'), false);
  facts.handoff1Codes = await handoffValueCodes();
  assert.deepEqual(facts.handoff1Codes, ['"冬季新刊特辑"', "18"]);
  await click("issue-handoff");
  await idle();
  assert.match(await noticeText(), /已签发交接 #1/);
  facts.historyAfterFirst = await get('document.querySelector(' + JSON.stringify('table[aria-label="交接历史"]') + ').textContent');
  assert.match(facts.historyAfterFirst, /仍可使用/);
  assert.ok(facts.historyAfterFirst.includes("冬季新刊特辑"));
  assert.ok(facts.historyAfterFirst.includes("18"));
  note("回执 #2 签发正式交接 #1：清理后标题“冬季新刊特辑”与宽度 18 对得上");

  // ── P8：再次改稿重做（9 字 → 27），生成回执 #3，不借用 #2 的结果 ──
  await click("view-confirm");
  assert.equal(await setValue("draft-title", "  春日特刊编辑部推荐  "), "  春日特刊编辑部推荐  ");
  await click("execute-confirmation");
  await waitReceipt(3);
  await idle();
  facts.receipt3Text = await textOf("confirmation-result");
  assert.match(facts.receipt3Text, /春日特刊编辑部推荐/);
  assert.match(facts.receipt3Text, /"width":27/);
  assert.ok(!facts.receipt3Text.includes("冬季新刊特辑"));
  assert.ok(!facts.receipt3Text.includes("冬季目录"));
  facts.receipt3Rows = await callRows();
  assert.equal(facts.receipt3Rows[0][3], '{"caption":"春日特刊编辑部推荐","valid":true}');
  assert.equal(facts.receipt3Rows[1][2], '{"caption":"春日特刊编辑部推荐","scale":3}');
  assert.equal(facts.receipt3Rows[1][3], '{"fits":true,"width":27}');
  note("第二次改稿重做“春日特刊编辑部推荐”，新确认单 #3 同轮算得宽度 27，未借用上一轮 18");

  // ── P9：为新回执取样张 #2；重开旧样张 #1 仍是那次原文 ──
  await click("view-handoff");
  await protocol.find('document.getElementById("take-proof-3")', "take proof #3 button");
  await click("take-proof-3");
  await protocol.find(`document.querySelector('#proof-detail[data-sample="2"]')`, "proof detail #2");
  facts.proof2Title = await get('document.getElementById("proof-title-text").textContent');
  assert.equal(facts.proof2Title, "春日特刊编辑部推荐");
  assert.match(await noticeText(), /已取走标题校对样张 #2/);

  await click("open-proof-1");
  await protocol.find(`document.querySelector('#proof-detail[data-sample="1"]')`, "reopen proof #1");
  facts.reopenedProof1 = {
    sample: await get('document.querySelector("#proof-detail").dataset.sample'),
    title: await get('document.getElementById("proof-title-text").textContent'),
    draft: await get(`document.querySelectorAll("#proof-detail .definitions dd")[0].textContent`)
  };
  assert.deepEqual(facts.reopenedProof1, {
    sample: "1", title: "冬季目录", draft: "  冬季目录  "
  });
  assert.equal(await get(`Boolean(document.querySelector('#proof-detail [data-action="issue-handoff"]'))`), false);
  assert.equal(await get(`Boolean(document.querySelector('#proof-detail #issue-handoff'))`), false);
  facts.proofRecordTitlesUi = await tableMatrix('table[aria-label="标题校对样张记录"]')
    .then(rows => rows.map(row => row[1]));
  assert.deepEqual(facts.proofRecordTitlesUi, ["春日特刊编辑部推荐", "冬季目录"]);
  note("改稿重做后重开样张 #1，仍按取走时原文“  冬季目录  ”打开；样张详情没有任何正式交接入口");

  // ── P10：新回执 #3 办理正式交接 #2；重复办理 #2 回执只复用旧记录 ──
  assert.equal(await choose("handoff-receipt", "3"), "3");
  await protocol.find(`(() => {
    const codes = Array.from(document.querySelectorAll('table[aria-label="交接栏位"] tbody tr td:last-child code'));
    return codes.length === 2 && codes[0].textContent.includes("春日特刊编辑部推荐");
  })()`, "handoff values for receipt #3");
  facts.handoff2Codes = await handoffValueCodes();
  assert.deepEqual(facts.handoff2Codes, ['"春日特刊编辑部推荐"', "27"]);
  await click("issue-handoff");
  await idle();
  assert.match(await noticeText(), /已签发交接 #2/);

  assert.equal(await choose("handoff-receipt", "2"), "2");
  await click("issue-handoff");
  await idle();
  assert.match(await noticeText(), /已存在交接 #1/);
  note("新稿回执 #3 签发正式交接 #2（春日特刊编辑部推荐 / 27）；对回执 #2 重复签发只复用交接 #1");

  // ── P11：两套账本在 localStorage 中相互独立，样张无 values ──
  facts.storage = await get(`(() => {
    const proofRaw = localStorage.getItem("module-surface.proof-samples.v1");
    const handoffRaw = localStorage.getItem("module-surface.handoff.v1");
    const confirmRaw = localStorage.getItem("module-surface.confirmations.v1");
    const proof = JSON.parse(proofRaw);
    const handoff = JSON.parse(handoffRaw);
    const confirm = JSON.parse(confirmRaw);
    return {
      storageKeys: Object.keys(localStorage).sort(),
      receiptNumbers: confirm.receipts.map(row => row.number),
      receiptTickets: confirm.receipts.map(row => row.ticket),
      proofTitles: proof.records.map(row => row.title),
      proofDrafts: proof.records.map(row => row.draft),
      proofPurposes: proof.records.map(row => row.purpose),
      proofHasValues: proof.records.some(row => Array.isArray(row.values)),
      handoffPairs: handoff.records.map(row => row.values.map(value => value.value)),
      handoffReceipts: handoff.records.map(row => row.receipt)
    };
  })()`);
  assert.deepEqual(facts.storage.receiptNumbers, [1, 2, 3]);
  assert.deepEqual(facts.storage.receiptTickets, ["title-review", "layout-review", "layout-review"]);
  assert.deepEqual(facts.storage.proofTitles, ["冬季目录", "春日特刊编辑部推荐"]);
  assert.deepEqual(facts.storage.proofDrafts, ["  冬季目录  ", "  春日特刊编辑部推荐  "]);
  assert.ok(facts.storage.proofPurposes.every(purpose => purpose === "proofreading-only"));
  assert.equal(facts.storage.proofHasValues, false);
  assert.deepEqual(facts.storage.handoffPairs, [["冬季新刊特辑", 18], ["春日特刊编辑部推荐", 27]]);
  assert.deepEqual(facts.storage.handoffReceipts, [2, 3]);
  assert.ok(facts.storage.storageKeys.includes("module-surface.proof-samples.v1"));
  assert.ok(facts.storage.storageKeys.includes("module-surface.handoff.v1"));
  note("校对样张账本与正式交接账本是两套独立存储：样张只存标题快照，正式交接只认 layout-review 回执");

  // ── P12：网络与异常护栏 ──
  const artifactResponses = protocol.events
    .filter(event => event.method === "Network.responseReceived")
    .map(event => event.params.response)
    .filter(response => new URL(response.url).pathname.includes("/artifacts/"))
    .map(response => ({ path: new URL(response.url).pathname, status: response.status }));
  facts.artifactResponses = artifactResponses;
  assert.ok(artifactResponses.length >= 2);
  assert.ok(artifactResponses.every(response => response.status === 200));
  let exceptions = protocol.events.filter(event => event.method === "Runtime.exceptionThrown");
  assert.equal(exceptions.length, 0);

  // ── P13：刷新后持久化，旧样张原文仍在 ──
  await protocol.send("Page.reload");
  await protocol.find("document.readyState === 'complete'", "document reload");
  await idle();
  await click("view-handoff");
  await protocol.find(`document.querySelector('table[aria-label="标题校对样张记录"] tbody tr')`, "persisted proof rows");
  facts.persistedProofTitlesUi = await tableMatrix('table[aria-label="标题校对样张记录"]')
    .then(rows => rows.map(row => row[1]));
  assert.deepEqual(facts.persistedProofTitlesUi, ["春日特刊编辑部推荐", "冬季目录"]);
  facts.persistedHandoffBadges = await get(`
    Array.from(document.querySelectorAll('table[aria-label="交接历史"] .badge'))
      .map(badge => badge.textContent)
  `);
  assert.deepEqual(facts.persistedHandoffBadges.filter(text => text === "仍可使用").length, 2);
  assert.match(await get('document.querySelector(' + JSON.stringify('table[aria-label="交接历史"]') + ').textContent'),
    /春日特刊编辑部推荐/);

  await click("open-proof-1");
  await protocol.find(`document.querySelector('#proof-detail[data-sample="1"]')`, "persisted proof #1");
  facts.persistedProof1 = {
    title: await get('document.getElementById("proof-title-text").textContent'),
    draft: await get(`document.querySelectorAll("#proof-detail .definitions dd")[0].textContent`)
  };
  assert.deepEqual(facts.persistedProof1, { title: "冬季目录", draft: "  冬季目录  " });
  note("刷新页面后批准、回执、两套账本均持久化；重开样张 #1 仍是那次原文，两条正式交接仍可使用");

  exceptions = protocol.events.filter(event => event.method === "Runtime.exceptionThrown");
  assert.equal(exceptions.length, 0);
  facts.uncaughtPageExceptions = exceptions.length;

  return {
    browser: version.Browser,
    userAgent: version["User-Agent"],
    loopback: url,
    observations,
    facts
  };
}

const path = await browserPath();
const directory = await mkdtemp(join(root, ".browser-task-probe-"));
let server;
let browser;
let exited;
let protocol;
try {
  server = await listen(resolve(root, "dist"));
  browser = spawn(path, [
    "--headless=new", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--disable-default-apps", "--no-first-run", "--no-default-browser-check",
    "--disable-crash-reporter", "--user-data-dir=" + directory, "about:blank"
  ], { stdio: "ignore", windowsHide: true });
  let startError;
  browser.once("error", error => { startError = error; });
  exited = new Promise(resolve => browser.once("close", resolve));
  const port = await waitFor(async () => {
    if (startError) throw startError;
    if (browser.exitCode !== null) throw new Error("Chromium exited " + browser.exitCode);
    try {
      const address = await readFile(join(directory, "DevToolsActivePort"), "utf8");
      return Number(address.split("\n")[0]) || null;
    } catch {
      return null;
    }
  }, "local DevTools port");
  const endpoint = "http://127.0.0.1:" + port;
  const version = await (await fetch(endpoint + "/json/version")).json();
  const targets = await (await fetch(endpoint + "/json/list")).json();
  const target = targets.find(row => row.type === "page");
  assert.ok(target?.webSocketDebuggerUrl, "Chromium page target");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  protocol = new Protocol(socket);
  let result;
  try {
    result = await drive(protocol, server.url, version);
  } catch (error) {
    const exceptions = protocol.events.filter(event => event.method === "Runtime.exceptionThrown");
    if (exceptions.length) console.error(JSON.stringify(exceptions, null, 2));
    console.error("Browser task probe failed:", error.message);
    throw error;
  }
  const evidence = JSON.stringify(result, null, 2) + "\n";
  if (process.argv[2]) await writeFile(resolve(process.argv[2]), evidence);
  process.stdout.write(evidence);
} finally {
  if (protocol) {
    try {
      await protocol.send("Browser.close");
    } catch {
      // A closed transport also means Chromium accepted shutdown.
    }
    protocol.socket.close();
  } else {
    browser?.kill();
  }
  if (exited) {
    await Promise.race([exited, sleep(2000)]);
    if (browser.exitCode === null && !browser.killed) {
      browser.kill();
      await Promise.race([exited, sleep(2000)]);
    }
  }
  await server?.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
