import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { listen } from "../serve/local.js";
import { EvidenceTransport } from "../evidence/transport.js";
import { Workspace } from "../evidence/workspace.js";
import { reportBuild } from "../audit/report.js";
import { readHost } from "../contract/manifest.js";
import { ApprovalLedger } from "../approval/ledger.js";
import { MemoryStorage } from "./memory.mjs";
import { ArtifactLoader } from "../runtime/operation.js";
import { classifyReceipt, ConfirmationService } from "../runtime/confirm.js";
import { ConfirmationRegister } from "../runtime/register.js";
import { HandoffJournal } from "../runtime/handoff.js";
import { ProofSampleJournal, receiptTitle } from "../runtime/proof.js";
import { host as sourceHost } from "../samples/editor.mjs";

let server;
before(async () => {
  server = await listen(fileURLToPath(new URL("../dist", import.meta.url)));
});
after(async () => { await server?.close(); });

async function context(hostOverride) {
  const transport = new EvidenceTransport(path => fetch(new URL(path, server.url)));
  const workspace = new Workspace(transport);
  await workspace.open();
  const build = await workspace.loadBuild("editor-winter");
  const host = hostOverride ? readHost(structuredClone(hostOverride)) : workspace.host;
  const report = reportBuild(build, host);
  const store = new MemoryStorage();
  const ledger = new ApprovalLedger(store);
  const register = new ConfirmationRegister(store);
  const loader = new ArtifactLoader(transport);
  const service = new ConfirmationService(ledger, loader, register);
  const ticket = id => host.tickets.find(ticket => ticket.id === id);
  const template = host.handoffs[0];
  return { transport, workspace, build, host, report, store, ledger, register, loader, service, ticket, template };
}

const titleOf = receipt => receipt.calls.find(call => call.id === "prepare-caption").output.caption;
const widthCall = receipt => receipt.calls.find(call => call.id === "measure-layout");

test("宽度按同一轮标题调用的真实返回计算，模板演示字不再参与", async () => {
  // 模拟“标题调用真实返回的字与模板演示不同”：改的是标题调用自己的示例，
  // 宽度调用里仍保留模板演示 caption “冬季目录”。
  const mutated = structuredClone(sourceHost);
  const layoutTicket = mutated.tickets.find(ticket => ticket.id === "layout-review");
  layoutTicket.calls[0].sample.title = "  冬日观察特辑  ";
  const ctx = await context(mutated);
  ctx.ledger.replace(ctx.report, ["caption", "layout"], 0, "复核人", "本次真实标题");

  const outcome = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"));
  assert.equal(outcome.status, "confirmed", outcome.reasons.join("；"));
  const receipt = outcome.receipt;
  assert.equal(titleOf(receipt), "冬日观察特辑");
  assert.equal(widthCall(receipt).input.caption, "冬日观察特辑");
  assert.notEqual(widthCall(receipt).input.caption, "冬季目录");
  assert.deepEqual(widthCall(receipt).output, { width: 18, fits: true }); // 6 字 × 3

  // 回执仍能按“模板示例 + 回执输出”复验一致，状态保持适用。
  const assessment = classifyReceipt(ctx.report, ctx.ledger.current(ctx.report), receipt, ctx.ticket("layout-review"));
  assert.equal(assessment.state, "active", assessment.reasons.join("；"));

  // 正式交接拿到的标题与宽度必须对得上。
  const handoff = new HandoffJournal(new MemoryStorage());
  const issued = handoff.save(ctx.report, ctx.ledger.current(ctx.report), receipt,
    ctx.ticket("layout-review"), ctx.template);
  assert.equal(issued.status, "issued", issued.reasons?.join("；"));
  assert.deepEqual(issued.record.values.map(value => value.value), ["冬日观察特辑", 18]);
});

test("没有显式绑定时，同名成员也按本轮上游真实返回接线，不借旧结果", async () => {
  const mutated = structuredClone(sourceHost);
  const layoutTicket = mutated.tickets.find(ticket => ticket.id === "layout-review");
  layoutTicket.calls[1].bindings = []; // 去掉显式绑定，依赖同名接线
  layoutTicket.calls[0].sample.title = "  隐式接线标题  ";
  const ctx = await context(mutated);
  ctx.ledger.replace(ctx.report, ["caption", "layout"], 0, "复核人", "接线");

  const outcome = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"));
  assert.equal(outcome.status, "confirmed", outcome.reasons.join("；"));
  assert.equal(widthCall(outcome.receipt).input.caption, "隐式接线标题");
  assert.deepEqual(widthCall(outcome.receipt).output, { width: 18, fits: true });
});

test("改稿标题随本次确认进入回执，宽度逐字对应新标题", async () => {
  const ctx = await context();
  ctx.ledger.replace(ctx.report, ["caption", "layout"], 0, "复核人", "排版");
  const drafts = { "prepare-caption": { title: "  冬季新刊特辑  " } };
  const outcome = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"), { drafts });
  assert.equal(outcome.status, "confirmed", outcome.reasons.join("；"));
  const receipt = outcome.receipt;
  assert.equal(titleOf(receipt), "冬季新刊特辑");
  assert.equal(widthCall(receipt).input.caption, "冬季新刊特辑");
  assert.deepEqual(widthCall(receipt).output, { width: 18, fits: true }); // 6 字 × 3
  assert.deepEqual(receipt.drafts, drafts);
  const assessment = classifyReceipt(ctx.report, ctx.ledger.current(ctx.report), receipt, ctx.ticket("layout-review"));
  assert.equal(assessment.state, "active", assessment.reasons.join("；"));
});

test("标题已签发而宽度未完成时，可单独取走仅供校对的标题样张，正式交接继续等待", async () => {
  const ctx = await context();
  const proofStore = new MemoryStorage();
  const proofs = new ProofSampleJournal(proofStore);
  const handoffs = new HandoffJournal(new MemoryStorage());

  // 只有标题批准：标题确认成功，排版确认预检不放行且不产生回执。
  ctx.ledger.replace(ctx.report, ["caption"], 0, "复核人", "先出标题");
  const blocked = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"));
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.calls.length, 0);
  assert.equal(ctx.register.list().length, 0);

  const titleOutcome = await ctx.service.confirm(ctx.report, ctx.ticket("title-review"));
  assert.equal(titleOutcome.status, "confirmed");
  const titleReceipt = titleOutcome.receipt;
  assert.equal(titleReceipt.number, 1);
  assert.equal(titleOf(titleReceipt), "冬季目录");

  // 交接台可从标题确认单单独取走校对样张。
  const taken = proofs.take({ report: ctx.report, template: ctx.template, receipt: titleReceipt });
  assert.equal(taken.status, "issued", taken.reasons?.join("；"));
  assert.equal(taken.sample.kind, "caption-proof");
  assert.equal(taken.sample.purpose, "proofreading-only");
  assert.equal(taken.sample.title, "冬季目录");
  assert.equal(taken.sample.receipt, 1);
  assert.equal(taken.sample.ticket, "title-review");
  assert.equal(taken.sample.draft, "  冬季目录  ");
  assert.equal(proofs.list().length, 1);

  // 重复取走返回同一张不可变样张，不新增。
  const again = proofs.take({ report: ctx.report, template: ctx.template, receipt: titleReceipt });
  assert.equal(again.status, "existing");
  assert.equal(proofs.list().length, 1);

  // 样张账本与正式交接账本是两套存储键。
  assert.notEqual(proofs.storageKey, handoffs.storageKey);
  assert.equal(handoffs.list().length, 0);

  // 标题-only 确认单不能签发正式排版交接：正式通道继续等本次宽度。
  const formalWithTitleOnly = handoffs.save(
    ctx.report, ctx.ledger.current(ctx.report), titleReceipt,
    ctx.ticket("layout-review"), ctx.template);
  assert.equal(formalWithTitleOnly.status, "blocked");
  assert.match(formalWithTitleOnly.reasons.join("；"), /不符/);
  assert.equal(handoffs.list().length, 0);

  // 校对样张本身也不能被当作正式交接记录读取。
  const rawProofs = JSON.parse(proofStore.getItem(proofs.storageKey));
  assert.equal(rawProofs.schema, 1);
  assert.equal(rawProofs.records[0].values, undefined);
});

test("改稿重做后旧样张保留那次原文，不能替新稿补办正式交接", async () => {
  const ctx = await context();
  const proofs = new ProofSampleJournal(new MemoryStorage());
  const handoffs = new HandoffJournal(new MemoryStorage());
  ctx.ledger.replace(ctx.report, ["caption", "layout"], 0, "复核人", "全程排版");

  // 第一次完整出件：旧稿标题。
  const first = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"),
    { drafts: { "prepare-caption": { title: "  冬季目录  " } } });
  assert.equal(first.status, "confirmed");
  const firstProof = proofs.take({ report: ctx.report, template: ctx.template, receipt: first.receipt });
  assert.equal(firstProof.status, "issued");
  assert.equal(firstProof.sample.title, "冬季目录");
  const firstHandoff = handoffs.save(ctx.report, ctx.ledger.current(ctx.report), first.receipt,
    ctx.ticket("layout-review"), ctx.template);
  assert.equal(firstHandoff.status, "issued");
  assert.deepEqual(firstHandoff.record.values.map(v => v.value), ["冬季目录", 12]);

  // 改稿重做：新标题、新宽度、新确认单，不借用第一次的结果。
  const redo = await ctx.service.confirm(ctx.report, ctx.ticket("layout-review"),
    { drafts: { "prepare-caption": { title: "  春日特刊编辑部推荐  " } } });
  assert.equal(redo.status, "confirmed");
  assert.equal(redo.receipt.number, 2);
  const newTitle = titleOf(redo.receipt);
  assert.equal(newTitle, "春日特刊编辑部推荐"); // 9 字
  assert.deepEqual(widthCall(redo.receipt).output, { width: 27, fits: true });
  assert.equal(widthCall(redo.receipt).input.caption, newTitle);

  const secondProof = proofs.take({ report: ctx.report, template: ctx.template, receipt: redo.receipt });
  assert.equal(secondProof.status, "issued");
  assert.equal(secondProof.sample.number, 2);
  assert.equal(secondProof.sample.title, "春日特刊编辑部推荐");

  // 先前选中/取走的第一张样张仍按那次原文打开，内容不被新稿改写。
  const oldSample = proofs.get(1);
  assert.equal(oldSample.title, "冬季目录");
  assert.equal(oldSample.draft, "  冬季目录  ");
  assert.deepEqual(proofs.list().map(sample => sample.title), ["冬季目录", "春日特刊编辑部推荐"]);

  // 旧样张来源（第一张确认单）不能替新稿补办正式交接。
  const retro = handoffs.save(ctx.report, ctx.ledger.current(ctx.report), first.receipt,
    ctx.ticket("layout-review"), ctx.template);
  assert.equal(retro.status, "existing"); // 同一旧确认单的旧正式交接仍只是旧记录
  assert.deepEqual(retro.record.values.map(v => v.value), ["冬季目录", 12]);

  // 新稿的正式交接必须由新确认单办理，且标题宽度对得上。
  const newHandoff = handoffs.save(ctx.report, ctx.ledger.current(ctx.report), redo.receipt,
    ctx.ticket("layout-review"), ctx.template);
  assert.equal(newHandoff.status, "issued");
  assert.equal(newHandoff.record.number, 2);
  assert.deepEqual(newHandoff.record.values.map(v => v.value), ["春日特刊编辑部推荐", 27]);

  // 从存储重新加载样张账本，快照依旧。
  const reloaded = new ProofSampleJournal(proofs.storage);
  assert.deepEqual(reloaded.list().map(sample => [sample.number, sample.title]), [
    [1, "冬季目录"], [2, "春日特刊编辑部推荐"]
  ]);
});

test("样张提取在缺少标题调用或空标题时给出明确阻断", async () => {
  const ctx = await context();
  const template = ctx.template;
  assert.match(receiptTitle(template, { calls: [] }).issue, /缺少来源调用/);
  assert.match(receiptTitle(template, {
    calls: [{ id: "prepare-caption", output: { caption: "  ", valid: false } }]
  }).issue, /可用标题/);
  assert.equal(receiptTitle(template, {
    calls: [{ id: "prepare-caption", output: { caption: "校对标题", valid: true }, input: { title: "校对标题" } }]
  }).title, "校对标题");
});
