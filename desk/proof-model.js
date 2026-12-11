import { classifyReceipt } from "../runtime/confirm.js";
import { receiptTitle } from "../runtime/proof.js";

/**
 * 交接台上的“标题校对样张”侧通道。
 * 样张账本与正式交接账本彼此独立：这里只能固化/打开标题快照，
 * 不能签发或补办正式排版交接。
 */
export class ProofModel {
  constructor(desk, journal) {
    this.desk = desk;
    this.journal = journal;
    this.openNumber = null;
  }

  reset() {
    this.openNumber = null;
  }

  template() {
    return this.desk.handoffs.template();
  }

  samples() {
    return this.journal.list()
      .filter(sample => sample.build === this.desk.report.build)
      .reverse();
  }

  selected() {
    return this.openNumber == null ? null : this.journal.get(this.openNumber);
  }

  /** 当前构建里所有已签发且带可用标题的确认单（含仅标题的 title-review）。 */
  sources() {
    const template = this.template();
    if (!template) return [];
    const approval = this.desk.scope();
    const tickets = new Map(this.desk.workspace.host.tickets.map(ticket => [ticket.id, ticket]));
    return this.desk.register.forBuild(this.desk.report.build).reverse().map(receipt => {
      const extracted = receiptTitle(template, receipt);
      const assessment = classifyReceipt(
        this.desk.report, approval, receipt, tickets.get(receipt.ticket) ?? null
      );
      return {
        receipt,
        extracted,
        assessment,
        sample: this.journal.find(template.id, receipt.number)
      };
    }).filter(row => !row.extracted.issue);
  }

  take(receiptNumber) {
    const template = this.template();
    const receipt = this.desk.register.get(Number(receiptNumber));
    const result = this.journal.take({ report: this.desk.report, template, receipt });
    if (result.status === "blocked") {
      this.desk.tell(result.reasons.join("；"), "bad");
      return;
    }
    this.openNumber = result.sample.number;
    if (result.status === "existing") {
      this.desk.tell("该确认单已取走过校对样张 #" + result.sample.number + "，内容按那次原文保留", "neutral");
    } else {
      this.desk.tell("已取走标题校对样张 #" + result.sample.number + "：" + result.sample.title + "（仅供校对）", "good");
    }
  }

  open(number) {
    this.openNumber = Number(number);
  }

  close() {
    this.openNumber = null;
  }
}
