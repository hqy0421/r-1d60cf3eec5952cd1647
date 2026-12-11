import { canonical } from "./fields.js";

export function appliedPortKey(permit) {
  return canonical({
    capability: permit.capability,
    version: permit.version,
    digest: permit.digest
  });
}

function outputMembers(callLike) {
  const output = callLike?.abi?.output;
  return output?.kind === "record" ? output.members.map(member => member.id) : [];
}

function inputMembers(call) {
  return call.abi?.input?.kind === "record" ? call.abi.input.members.map(member => member.id) : [];
}

/**
 * 计算一次调用在本轮真正使用的接线：
 * 1. 显式 bindings 优先；
 * 2. 对记录输入中与更早调用输出同名的成员，自动接上同一轮的真实返回。
 * 只引用同一张确认单里排在前面的调用，不借用任何历史轮次的结果。
 */
export function planBindings(call, precedingEntries = []) {
  const bindings = (call.bindings ?? []).map(binding => ({ ...binding, implicit: false }));
  const boundMembers = new Set(bindings.map(binding => binding.toMember));
  if (call.abi?.input?.kind === "record") {
    for (const memberId of inputMembers(call)) {
      if (boundMembers.has(memberId)) continue;
      for (const upstream of precedingEntries) {
        const upstreamCall = upstream.call ?? upstream;
        if (outputMembers(upstreamCall).includes(memberId)) {
          bindings.push({
            toMember: memberId,
            fromCall: upstream.id ?? upstreamCall.id,
            fromMember: memberId,
            implicit: true
          });
          boundMembers.add(memberId);
          break;
        }
      }
    }
  }
  return bindings;
}

/**
 * 解析一次调用在本轮的真实输入：
 * 以模板示例为底，叠加本次改稿覆盖（drafts：调用 id → 输入成员），
 * 再按接线把本轮上游调用的实际输出成员填入。
 */
export function resolveCallInput(call, options = {}) {
  const { drafts = {}, outputs = new Map(), bindings = null } = options;
  const input = call.abi?.input?.kind === "record" ? { ...call.sample } : call.sample;
  const override = drafts[call.id];
  if (override && typeof override === "object" && !Array.isArray(override)) {
    for (const [member, value] of Object.entries(override)) {
      input[member] = value;
    }
  }
  for (const binding of bindings ?? call.bindings ?? []) {
    const upstream = outputs.get(binding.fromCall);
    if (!upstream) {
      throw new Error(call.id + " · 缺少本轮上游调用 " + binding.fromCall + " 的返回");
    }
    const output = upstream.output;
    if (!output || typeof output !== "object" || !Object.hasOwn(output, binding.fromMember)) {
      throw new Error(call.id + " · 上游 " + binding.fromCall + " 没有返回成员 " + binding.fromMember);
    }
    input[binding.toMember] = output[binding.fromMember];
  }
  return input;
}

/**
 * 核对已签发回执与当前确认单计划：调用身份不变，且回执记录的实际输入
 * 必须能由“当前模板示例 + 回执记载的本次改稿 + 回执内各调用的真实输出”
 * 重新解析出来。标题与宽度是否来自同一轮、是否对得上，可在不重新执行
 * 产物的情况下复验；模板示例本身被改动时仍会判为输入与模板不一致。
 */
export function matchCalls(receipt, plan) {
  const reasons = [];
  const pastCalls = new Map(receipt.calls.map(call => [call.id, call]));
  const runOutputs = new Map();
  plan.calls.forEach((entry, index) => {
    const call = entry.call;
    const previous = pastCalls.get(call.id);
    if (!previous) {
      reasons.push(call.id + " 尚未确认");
      return;
    }
    if (previous.port !== call.port) {
      reasons.push(call.id + " 现在使用 " + call.port);
      return;
    }
    const preceding = plan.calls.slice(0, index);
    const bindings = planBindings(call, preceding);
    try {
      const expected = resolveCallInput(call, {
        drafts: receipt.drafts ?? {},
        outputs: runOutputs,
        bindings
      });
      if (canonical(previous.input) !== canonical(expected)) {
        reasons.push(call.id + " 的实际输入与本次标题/模板接线不一致");
      }
    } catch (error) {
      reasons.push(call.id + " · " + error.message);
    }
    runOutputs.set(call.id, previous);
  });
  const currentIds = new Set(plan.calls.map(call => call.id));
  for (const call of receipt.calls) {
    if (!currentIds.has(call.id)) reasons.push(call.id + " 已从模板移除");
  }
  return reasons;
}
