import { fields, id, list, ordinal, oneOf, textValue } from "./fields.js";

export const PROOF_KIND = "caption-proof";
export const PROOF_PURPOSE = "proofreading-only";

export function readProofSample(raw, path = "proof-sample") {
  fields(raw, [
    "number", "kind", "purpose", "label", "build", "key",
    "template", "ticket", "receipt", "sourceCall", "title", "draft", "at"
  ], path);
  oneOf(raw.kind, [PROOF_KIND], path + ".kind");
  oneOf(raw.purpose, [PROOF_PURPOSE], path + ".purpose");
  return {
    number: ordinal(raw.number, path + ".number"),
    kind: raw.kind,
    purpose: raw.purpose,
    label: textValue(raw.label, path + ".label", 80),
    build: id(raw.build, path + ".build"),
    key: textValue(raw.key, path + ".key", 400000),
    template: id(raw.template, path + ".template"),
    ticket: id(raw.ticket, path + ".ticket"),
    receipt: raw.receipt === null ? null : ordinal(raw.receipt, path + ".receipt"),
    sourceCall: id(raw.sourceCall, path + ".sourceCall"),
    title: textValue(raw.title, path + ".title", 2048),
    draft: raw.draft === null ? null : textValue(raw.draft, path + ".draft", 2048),
    at: textValue(raw.at, path + ".at")
  };
}

export function readProofJournal(raw) {
  fields(raw, ["schema", "records"], "proof journal");
  oneOf(raw.schema, [1], "proof journal schema");
  const records = list(raw.records, "proof journal.records", 5000).map((row, index) => {
    const sample = readProofSample(row, "proof journal.records[" + index + "]");
    if (sample.number !== index + 1) throw new Error("校对样张编号不连续");
    return sample;
  });
  const seen = new Set();
  for (const record of records) {
    const key = record.template + "/" + record.receipt + "/" + record.sourceCall;
    if (seen.has(key)) throw new Error("同一确认单的同栏校对样张重复");
    seen.add(key);
  }
  return records;
}
