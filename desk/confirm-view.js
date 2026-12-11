import { describeSignature } from "../contract/abi.js";
import { printInterval } from "../contract/version.js";
import { canonical } from "../contract/fields.js";
import { planBindings } from "../contract/pin.js";
import {
  badge, bulletList, button, codeText, definitions, details, gridTable,
  labelledInput, message, node, optionList, panel
} from "./dom.js";

function ticketMatrix(model) {
  const rows = model.tickets();
  return gridTable(["确认单", "预检", "条件"], rows.map(row => [
    node("div", {}, node("strong", {}, row.label), node("div", { class: "muted" }, row.purpose)),
    badge(row.ready ? "可确认" : "待满足", row.ready ? "good" : "bad"),
    row.ready ? row.callCount + " 项条件满足"
      : details(row.readyCount + " / " + row.callCount + " 项满足", bulletList(row.reasons))
  ]), "确认单预检概览");
}

function bindingDescription(bindings) {
  if (!bindings.length) return null;
  return bindings.map(binding =>
    codeText(binding.fromCall + "." + binding.fromMember + " → " + binding.toMember)
  );
}

function callRequirements(entry, preceding = []) {
  const { call, permit, row, ready } = entry;
  const bindings = planBindings(call, preceding);
  const chain = bindingDescription(bindings);
  const conditions = definitions([
    ["公开出口", codeText(call.port)],
    ["所需能力", call.capability],
    ["接受版本", printInterval(call.accept)],
    ["调用 ABI", describeSignature(call.abi)],
    ["模板演示输入", codeText(canonical(call.sample))],
    ["本轮输入接线", chain ? node("span", {}, ...chain.flatMap((item, index) =>
      index ? [node("span", {}, "，"), item] : [item])) : "直接使用演示输入"],
    ["当前出口", row?.declaration?.version.text ?? "缺少"],
    ["批准产物", permit?.artifact ?? "无"]
  ]);
  return node("article", { class: "call-card" },
    node("div", { class: "port-heading" },
      node("h3", {}, entry.id),
      badge(ready ? "就绪" : "待满足", ready ? "good" : "bad")
    ),
    conditions,
    bindings.length
      ? node("p", { class: "muted binding-note" }, "执行时该调用的接线成员以同一轮上游调用的真实返回为准，不沿用模板演示字或历史结果。")
      : null,
    entry.issues.length ? bulletList(entry.issues) : null
  );
}

export function callsTable(calls) {
  return gridTable(["调用", "实际出口", "本次实际输入", "返回", "执行时间"], calls.map(call => [
    call.id,
    codeText(call.port + "@" + call.version),
    codeText(canonical(call.input)),
    codeText(canonical(call.output)),
    call.elapsedMs.toFixed(2) + " ms"
  ]), "确认实际调用");
}

function lastResult(result) {
  const container = node("section", {
    class: "outcome", id: "confirmation-result", "data-status": result.status, "aria-live": "polite"
  });
  if (result.status === "confirmed") {
    container.append(
      message("已签发确认单 #" + result.receipt.number + "，标题与宽度均取自本次执行。", "good"),
      button("查看确认凭据", "open-receipt", {
        id: "open-receipt", key: result.receipt.number
      })
    );
  } else {
    const blocked = result.status === "blocked";
    container.append(message(blocked ? "本次确认未放行。" : "演示执行失败，未签发确认单。", "bad"));
    container.append(bulletList(result.reasons));
    if (result.calls.length) {
      container.append(node("p", { class: "muted" }, "以下结果来自未完成的尝试，不会写入确认登记，也不会被后续步骤借用。"));
    }
  }
  if (result.calls.length) container.append(callsTable(result.calls));
  return container;
}

function draftEditor(model) {
  return node("div", { class: "draft-editor" },
    labelledInput("input", "draft-title", "本次稿件标题（改稿后执行即按此真实标题出件）", {
      value: model.draftTitle,
      maxlength: 2048,
      autocomplete: "off",
      placeholder: "留空则使用确认单模板演示标题"
    }),
    node("p", { class: "muted" },
      "标题调用返回什么字，排版宽度就按同一轮的这个标题计算；模板里的演示标题不再参与宽度。"
      + "改稿重做会生成新的确认单，先前取走的校对样张仍保留那次原文。")
  );
}

export function confirmationView(model) {
  const section = panel("插件确认", "确认会核对批准范围，读取对应产物，复现见证并执行确认单；有接线的调用按本轮真实返回串联。");
  const ticket = model.activeTicket();
  if (!ticket) {
    section.append(message("当前宿主没有确认单。"));
    return section;
  }
  section.append(ticketMatrix(model));
  const plan = model.inspectTicket();
  section.append(draftEditor(model));
  section.append(
    node("div", { class: "filter-form" },
      labelledInput("select", "ticket-select", "选择确认单", {},
        optionList(model.workspace.host.tickets, ticket.id)),
      button("执行并确认", "confirm", {
        id: "execute-confirmation", primary: true, disabled: !plan.ready
      })
    ),
    node("div", { id: "ticket-state", "data-ready": String(plan.ready), class: "ticket-state" },
      badge(plan.ready ? "预检通过" : "预检未通过", plan.ready ? "good" : "bad"),
      node("span", {}, plan.revision ? "批准 #" + plan.revision : "无批准")
    )
  );
  if (plan.problems.length) section.append(bulletList(plan.problems));
  section.append(node("div", { class: "call-list" },
    plan.calls.map((entry, index) => callRequirements(entry, plan.calls.slice(0, index)))));
  if (model.result) section.append(lastResult(model.result));
  return section;
}
