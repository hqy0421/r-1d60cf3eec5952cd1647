import { readProofJournal, readProofSample } from "../contract/proof.js";

/**
 * 交接模板中标记为 proof 的栏位是“可单独取走的标题栏”：
 * 即使同单的宽度调用尚未完成，只要对应标题调用已签发且返回可用文本，
 * 编辑就能从交接台取走只供校对的标题样张。
 */
export function proofTitleSlot(template) {
  if (!template) return null;
  return template.slots.find(slot => slot.proof === true)
    ?? template.slots.find(slot => slot.shape.kind === "text" && slot.member !== null)
    ?? null;
}

/**
 * 从一张已签发确认单中取出本次真正得到的标题。
 * 不要求确认单属于正式排版交接所用的 ticket —— 标题确认单
 * （title-review）本身没有宽度调用，也足以出具校对样张。
 */
export function receiptTitle(template, receipt) {
  const slot = proofTitleSlot(template);
  if (!slot) return { issue: "交接模板没有可单独取走的标题栏" };
  if (!receipt) return { issue: "请选择一张已签发的确认单" };
  const call = receipt.calls.find(candidate => candidate.id === slot.call);
  if (!call) return { issue: "确认单缺少来源调用 " + slot.call };
  const output = call.output;
  const title = output && typeof output === "object" && Object.hasOwn(output, slot.member)
    ? output[slot.member] : undefined;
  if (typeof title !== "string" || title.trim().length === 0) {
    return { issue: "本次确认没有得到可用标题" };
  }
  const input = call.input;
  const draft = input && typeof input === "object" && !Array.isArray(input)
    && typeof input.title === "string" ? input.title : null;
  return { slot, call, title, draft };
}

export class ProofSampleJournal {
  constructor(storage, clock = () => new Date().toISOString()) {
    this.storage = storage;
    this.clock = clock;
    this.storageKey = "module-surface.proof-samples.v1";
  }

  list() {
    const serialized = this.storage.getItem(this.storageKey);
    return serialized === null ? [] : readProofJournal(JSON.parse(serialized));
  }

  get(number) {
    return this.list().find(sample => sample.number === number) ?? null;
  }

  find(templateId, receiptNumber) {
    return this.list().find(sample =>
      sample.template === templateId && sample.receipt === receiptNumber) ?? null;
  }

  /**
   * 从确认单固化一张标题校对样张。样张只保存那一刻的标题原文与来源，
   * 之后改稿重做不会改写它；它也不进入正式交接账本。
   */
  take({ report, template, receipt }) {
    if (!report) return { status: "blocked", reasons: ["缺少当前审计报告"] };
    if (!template) return { status: "blocked", reasons: ["缺少交接模板"] };
    if (!receipt) return { status: "blocked", reasons: ["请选择一张已签发的确认单"] };
    if (receipt.build !== report.build) {
      return { status: "blocked", reasons: ["确认单属于另一审计构建"] };
    }
    const extracted = receiptTitle(template, receipt);
    if (extracted.issue) return { status: "blocked", reasons: [extracted.issue] };

    const previous = this.list();
    const existing = previous.find(sample =>
      sample.template === template.id && sample.receipt === receipt.number);
    if (existing) {
      if (existing.title !== extracted.title) {
        throw new Error("同一确认单的校对样张与本次标题不一致，快照不得改写");
      }
      return { status: "existing", sample: existing };
    }
    if (previous.length >= 5000) throw new Error("校对样张记录已满，需要归档");

    const sample = readProofSample({
      number: previous.length + 1,
      kind: "caption-proof",
      purpose: "proofreading-only",
      label: "标题校对样张",
      build: report.build,
      key: report.key,
      template: template.id,
      ticket: receipt.ticket,
      receipt: receipt.number,
      sourceCall: extracted.slot.call,
      title: extracted.title,
      draft: extracted.draft,
      at: this.clock()
    }, "newProofSample");
    this.storage.setItem(this.storageKey, JSON.stringify({
      schema: 1,
      records: [...previous, sample]
    }));
    return { status: "issued", sample };
  }
}
