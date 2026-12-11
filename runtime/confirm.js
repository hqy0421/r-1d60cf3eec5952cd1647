import { appliedPortKey, matchCalls, planBindings, resolveCallInput } from "../contract/pin.js";
import { executePort, implementationFor, reproduceWitness } from "./operation.js";
import { explainPlan, planTicket } from "./preflight.js";

export class ConfirmationService {
  constructor(ledger, loader, register, clock = () => new Date().toISOString()) {
    this.ledger = ledger;
    this.loader = loader;
    this.register = register;
    this.clock = clock;
  }

  prepare(report, ticket) {
    return planTicket(report, this.ledger.current(report), ticket);
  }

  async confirm(report, ticket, options = {}) {
    const drafts = options.drafts ?? {};
    const plan = this.prepare(report, ticket);
    if (!plan.ready) {
      return { status: "blocked", reasons: explainPlan(plan), calls: [] };
    }
    const receiptCalls = [];
    const runOutputs = new Map();
    for (let index = 0; index < plan.calls.length; index += 1) {
      const entry = plan.calls[index];
      try {
        const artifact = await this.loader.get(report.build, entry.row.artifact);
        const port = implementationFor(artifact, entry.permit);
        reproduceWitness(port, entry.row.witness);
        const bindings = planBindings(entry.call, plan.calls.slice(0, index));
        const input = resolveCallInput(entry.call, { drafts, outputs: runOutputs, bindings });
        const started = performance.now();
        const output = executePort(port, input);
        runOutputs.set(entry.id, { output });
        receiptCalls.push({
          id: entry.id,
          port: entry.permit.port,
          capability: entry.permit.capability,
          version: entry.permit.version,
          digest: entry.permit.digest,
          input,
          output,
          elapsedMs: Math.round((performance.now() - started) * 100) / 100
        });
      } catch (error) {
        return {
          status: "failed",
          reasons: [entry.id + " · " + error.message],
          calls: receiptCalls
        };
      }
    }
    const latest = this.ledger.current(report);
    if (!latest || latest.revision !== plan.revision) {
      return {
        status: "blocked",
        reasons: ["确认进行期间批准范围发生改变，请重新提交"],
        calls: receiptCalls
      };
    }
    const receipt = this.register.issue({
      ticket: ticket.id,
      label: ticket.label,
      build: report.build,
      key: report.key,
      revision: plan.revision,
      at: this.clock(),
      calls: receiptCalls,
      drafts
    });
    return { status: "confirmed", receipt, reasons: [], calls: receiptCalls };
  }
}

export function classifyReceipt(report, approval, receipt, ticket = null) {
  if (receipt.build !== report.build || receipt.key !== report.key) {
    return { state: "foreign", reasons: ["确认单属于另一审计构建"] };
  }
  if (!approval) {
    return { state: "withdrawn", reasons: ["当前没有可用批准范围"] };
  }
  const reasons = [];
  for (const call of receipt.calls) {
    const permit = approval.ports.find(port => port.port === call.port);
    if (!permit) {
      reasons.push(call.port + " 已撤出批准范围");
    } else if (appliedPortKey(call) !== appliedPortKey(permit)) {
      reasons.push(call.port + " 的批准身份已改变");
    }
  }
  if (ticket) {
    const plan = planTicket(report, approval, ticket);
    if (!plan.ready) reasons.push(...explainPlan(plan));
    reasons.push(...matchCalls(receipt, plan));
  } else {
    reasons.push("原确认单模板已移除");
  }
  return { state: reasons.length ? "withdrawn" : "active", reasons };
}
