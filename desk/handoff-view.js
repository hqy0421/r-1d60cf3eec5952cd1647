import { canonical } from "../contract/fields.js";
import { describeShape } from "../contract/abi.js";
import {
  badge, bulletList, button, codeText, details, displayTime, gridTable,
  labelledInput, message, node, optionList, panel
} from "./dom.js";

function sourceRows(template, draft) {
  return template.slots.map(slot => {
    const value = draft.values.find(value => value.id === slot.id);
    return [
      slot.label,
      node("span", {}, codeText(slot.call), slot.member ? " / " + slot.member : ""),
      describeShape(slot.shape),
      value ? codeText(canonical(value.value)) : "—"
    ];
  });
}

function receiptOptions(state) {
  return [
    { id: "", label: "请选择本次标题与排版确认单" },
    ...state.receipts().map(receipt => ({
      id: String(receipt.number),
      label: "#" + receipt.number + " · " + receipt.label + " · " + displayTime(receipt.at)
    }))
  ];
}

function lastHandoff(state) {
  const { template, receipt } = state.data();
  if (!receipt || !template) return null;
  const record = state.journal.find(template.id, receipt.number);
  return record ? message("此确认单已有交接 #" + record.number + "。") : null;
}

function handoffEditor(state) {
  const section = panel("正式排版交接", "按当前批准重新核对已签发的「标题与排版确认」单，再把同一轮的标题与宽度填入编辑部栏位；宽度未完成时这里继续等待本次宽度，不借用旧结果。");
  const template = state.template();
  if (!template) {
    section.append(message("当前宿主未设置交接模板。"));
    return section;
  }
  const draft = state.preview();
  section.append(node("div", { class: "filter-form" },
    labelledInput("select", "handoff-template", "交接模板", {},
      optionList(state.templates(), template.id)),
    labelledInput("select", "handoff-receipt", "来源确认单（必须是本次完整确认）", {},
      optionList(receiptOptions(state), String(state.selectedReceipt ?? "")))
  ));
  section.append(
    gridTable(["编辑栏位", "来源", "类型", "同轮已确认值"], sourceRows(template, draft), "交接栏位"),
    node("div", { class: "ticket-state" },
      badge(draft.ready ? "可正式交接" : "等待本次宽度", draft.ready ? "good" : "bad"),
      button("签发正式交接", "issue-handoff", {
        id: "issue-handoff", disabled: !draft.ready, primary: true
      })
    ),
    node("p", { class: "muted handoff-hint" },
      "正式交接要求所选确认单同时包含本次标题与其同轮宽度；仅标题的确认单不能在这里签发，"
      + "只能在下方取走仅供校对的标题样张。")
  );
  if (draft.reasons.length) section.append(bulletList(draft.reasons));
  const previous = lastHandoff(state);
  if (previous) section.append(previous);
  return section;
}

function proofStateBadge(assessment) {
  if (assessment.state === "active") return badge("来源仍适用", "good");
  if (assessment.state === "withdrawn") return badge("来源已失效", "bad");
  return badge("其他构建", "neutral");
}

function proofDetail(sample) {
  return node("section", {
    class: "proof-sheet", id: "proof-detail", "data-sample": String(sample.number),
    "aria-label": "标题校对样张详情"
  },
    node("div", { class: "proof-sheet-head" },
      node("h3", {}, "标题校对样张 #" + sample.number),
      badge("仅供校对 · 非正式交接", "warning")
    ),
    node("div", { class: "proof-title", id: "proof-title-text" }, sample.title),
    node("dl", { class: "definitions proof-facts" },
      node("dt", {}, "那次稿件原文"), node("dd", {}, sample.draft ?? sample.title),
      node("dt", {}, "本次返回标题"), node("dd", {}, codeText(sample.title)),
      node("dt", {}, "来源确认单"), node("dd", {}, "#" + sample.receipt + " · " + sample.ticket),
      node("dt", {}, "取走时间"), node("dd", {}, displayTime(sample.at)),
      node("dt", {}, "所属构建"), node("dd", {}, sample.build)
    ),
    message("这张样张按取走时那次标题的原文固化，改稿重做后仍打开这里的旧原文；"
      + "它只供校对，不能用来替新稿补办正式排版交接。新稿的正式交接请重新执行标题与排版确认后办理。", "warning"),
    button("关闭样张", "close-proof", { id: "close-proof-detail" })
  );
}

function proofPanel(state) {
  const section = panel("标题校对样张",
    "本次已经得到可用标题、但排版宽度尚未完成时，编辑可从这里单独取走只供校对的标题样张。"
    + "样张是那次标题的不可变快照，独立保存，不进入正式交接账本。");
  const sources = state.sources();
  const sourceRows = sources.map(row => {
    const { receipt, extracted, assessment, sample } = row;
    const ticketLabel = receipt.ticket === state.template()?.ticket
      ? receipt.label + " · 含宽度调用" : receipt.label + " · 仅标题调用";
    const actionCell = sample
      ? button("查看样张 #" + sample.number, "open-proof", {
          id: "proof-source-open-" + receipt.number, key: sample.number
        })
      : button("取走校对样张", "take-proof", {
          id: "take-proof-" + receipt.number, key: receipt.number, primary: true
        });
    return [
      button("#" + receipt.number, "open-receipt", {
        key: receipt.number, id: "proof-source-receipt-" + receipt.number
      }),
      node("div", {}, codeText(extracted.title),
        node("div", { class: "muted" }, ticketLabel)),
      proofStateBadge(assessment),
      actionCell
    ];
  });
  section.append(gridTable(["来源确认单", "本次真正得到的标题", "来源状态", "校对样张"],
    sourceRows, "可单独取走的标题来源"));
  if (!sources.length) {
    section.append(message("当前构建还没有已签发且返回可用标题的确认单；请先在「插件确认」执行标题确认。"));
  }

  const samples = state.samples();
  section.append(node("h3", { class: "proof-list-title" }, "已取走的校对样张"));
  if (!samples.length) {
    section.append(message("还没有取走过标题校对样张。"));
  } else {
    section.append(gridTable(["样张", "固化标题", "来源", "取走时间", "用途", "操作"],
      samples.map(sample => [
        "#" + sample.number + " · " + sample.label,
        node("strong", { class: "proof-title-cell" }, sample.title),
        "#" + sample.receipt + " · " + sample.ticket,
        displayTime(sample.at),
        badge("仅供校对", "warning"),
        button("打开样张", "open-proof", {
          id: "open-proof-" + sample.number, key: sample.number
        })
      ]), "标题校对样张记录"));
  }
  const selected = state.selected();
  if (selected) section.append(proofDetail(selected));
  return section;
}

function recordedFields(record) {
  const rows = record.values.map(value => [
    value.label,
    codeText(value.port),
    codeText(canonical(value.value))
  ]);
  return details("看已签发的值", gridTable(["栏目", "确认出口", "值"], rows, "已签发的交接值"));
}

function handoffHistory(state) {
  const section = panel("已签发正式交接");
  const history = state.past();
  if (!history.length) {
    section.append(message("当前构建没有正式交接记录。"));
    return section;
  }
  section.append(gridTable(["交接", "确认单", "当前适用性", "交接值"], history.map(({ record, status }) => [
    node("div", {}, "#" + record.number + " · " + record.label,
      node("div", { class: "muted" }, displayTime(record.at))),
    button("#" + record.receipt, "open-receipt", { key: record.receipt }),
    node("div", {}, badge(status.current ? "仍可使用" : "停止使用", status.current ? "good" : "bad"),
      node("div", { class: "muted" }, status.reason)),
    recordedFields(record)
  ]), "交接历史"));
  return section;
}

export function handoffView(model) {
  return node("div", { class: "stack" },
    handoffEditor(model.handoffs),
    proofPanel(model.proofs),
    handoffHistory(model.handoffs));
}
