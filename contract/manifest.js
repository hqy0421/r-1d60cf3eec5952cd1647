import {
  FormatError, digest, fields, id, list, namedRows, oneOf, textValue, unique
} from "./fields.js";
import { parseInterval, parseVersion } from "./version.js";
import { parseSignature, assertValue } from "./abi.js";
import { readHandoffTemplate } from "./handoff.js";

export function readDeclaration(raw, path) {
  fields(raw, ["id", "label", "capability", "host", "version", "abi"], path);
  return {
    id: id(raw.id, path + ".id"),
    label: textValue(raw.label, path + ".label"),
    capability: id(raw.capability, path + ".capability"),
    host: parseInterval(raw.host, path + ".host"),
    version: parseVersion(raw.version, path + ".version"),
    abi: parseSignature(raw.abi, path + ".abi")
  };
}

export function readManifest(raw) {
  const path = "manifest";
  fields(raw, ["schema", "plugin", "build", "label", "exports"], path);
  oneOf(raw.schema, [1], path + ".schema");
  return {
    plugin: id(raw.plugin, path + ".plugin"),
    build: id(raw.build, path + ".build"),
    label: textValue(raw.label, path + ".label"),
    exports: namedRows(raw.exports, path + ".exports", readDeclaration)
  };
}

export function readCapability(raw, path) {
  fields(raw, ["id", "version", "label", "abi"], path);
  return {
    id: id(raw.id, path + ".id"),
    label: textValue(raw.label, path + ".label"),
    version: parseVersion(raw.version, path + ".version"),
    abi: parseSignature(raw.abi, path + ".abi")
  };
}

function readCallBinding(raw, path) {
  fields(raw, ["toMember", "fromCall", "fromMember"], path);
  return {
    toMember: id(raw.toMember, path + ".toMember"),
    fromCall: id(raw.fromCall, path + ".fromCall"),
    fromMember: id(raw.fromMember, path + ".fromMember")
  };
}

function readCall(raw, path) {
  fields(raw, ["id", "port", "capability", "accept", "abi", "sample", "bindings"], path);
  const abi = parseSignature(raw.abi, path + ".abi");
  const bindings = raw.bindings == null ? [] : list(raw.bindings, path + ".bindings", 8)
    .map((row, index) => readCallBinding(row, path + ".bindings[" + index + "]"));
  unique(bindings, binding => binding.toMember, path + ".bindings");
  return {
    id: id(raw.id, path + ".id"),
    port: id(raw.port, path + ".port"),
    capability: id(raw.capability, path + ".capability"),
    accept: parseInterval(raw.accept, path + ".accept"),
    abi,
    sample: assertValue(abi.input, raw.sample, path + ".sample"),
    bindings
  };
}

export function readTicket(raw, path) {
  fields(raw, ["id", "label", "purpose", "calls"], path);
  const calls = namedRows(raw.calls, path + ".calls", readCall, 24);
  if (!calls.length) throw new FormatError(path, "确认单必须有调用项");
  return {
    id: id(raw.id, path + ".id"),
    label: textValue(raw.label, path + ".label"),
    purpose: textValue(raw.purpose, path + ".purpose"),
    calls
  };
}

export function readHost(raw) {
  fields(raw, ["capabilities", "tickets", "handoffs"], "host");
  return {
    capabilities: namedRows(raw.capabilities, "host.capabilities", readCapability),
    tickets: namedRows(raw.tickets, "host.tickets", readTicket),
    handoffs: namedRows(raw.handoffs ?? [], "host.handoffs", readHandoffTemplate)
  };
}

export function readCatalogue(raw) {
  fields(raw, ["schema", "builds", "hostDigest"], "catalogue");
  oneOf(raw.schema, [1], "catalogue.schema");
  const builds = namedRows(raw.builds, "catalogue.builds", (row, path) => {
    fields(row, ["id", "label", "manifestDigest", "indexDigest", "witnessDigest"], path);
    return {
      id: id(row.id, path + ".id"),
      label: textValue(row.label, path + ".label"),
      manifestDigest: digest(row.manifestDigest, path + ".manifestDigest"),
      indexDigest: digest(row.indexDigest, path + ".indexDigest"),
      witnessDigest: digest(row.witnessDigest, path + ".witnessDigest")
    };
  });
  if (!builds.length) throw new FormatError("catalogue", "缺少构建");
  return { builds, hostDigest: digest(raw.hostDigest, "catalogue.hostDigest") };
}
