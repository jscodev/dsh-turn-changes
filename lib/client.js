window.__ModuleLoader__.load({ id: "dsh-turn-changes", factory: (require) => { var module = { exports: {} }; var exports = module.exports;
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.tsx
var index_exports = {};
__export(index_exports, {
  BUNDLE: () => BUNDLE,
  LIST_KEYS: () => LIST_KEYS,
  MIB: () => MIB,
  NAMESPACE: () => NAMESPACE,
  SEAT: () => SEAT,
  SIZE_KEYS: () => SIZE_KEYS,
  SWITCH_KEYS: () => SWITCH_KEYS,
  apply: () => apply,
  formFor: () => formFor,
  inject: () => inject,
  linesToValue: () => linesToValue,
  listOp: () => listOp,
  listsOf: () => listsOf,
  resetOp: () => resetOp,
  sizeOp: () => sizeOp,
  sizesOf: () => sizesOf,
  switchOp: () => switchOp,
  switchesOf: () => switchesOf,
  unitToValue: () => unitToValue
});
module.exports = __toCommonJS(index_exports);
var import_react2 = require("react");

// src/client/locale.ts
var NS = "turn-changes";
var zh = {
  "card.label": "\u53D8\u66F4\u5361\u7247",
  "card.intro": "\u8FD9\u4E9B\u5F00\u5173\u53EA\u51B3\u5B9A\u53D8\u66F4\u5361\u7247\u7684\u5C55\u793A\uFF0C\u4E0D\u6539\u53D8\u6355\u83B7\uFF1A\u5173\u6389\u7684\u7C7B\u522B\u4ECD\u4F1A\u88AB\u8BB0\u5F55\uFF0C\u53EA\u662F\u4E0D\u8FDB\u8FD9\u4E00\u8F6E\u7684\u5361\u7247\u4E0E\u8BA1\u6570\u3002",
  "card.group.show": "\u663E\u793A\u54EA\u4E9B\u7C7B\u522B",
  "card.group.budget": "\u8BB0\u5F55\u4E0A\u9650",
  "card.group.paths": "\u8DEF\u5F84\u8FC7\u6EE4",
  "card.excludePaths": "\u6392\u9664\u8FD9\u4E9B\u8DEF\u5F84",
  "card.includePaths": "\u53EA\u770B\u8FD9\u4E9B\u8DEF\u5F84\uFF08\u7559\u7A7A\uFF1D\u5168\u90E8\u770B\uFF09",
  "card.pathsHint": "\u4E00\u884C\u4E00\u6761\u3002\u53EF\u5199\u6587\u4EF6\u540D\u3001\u76EE\u5F55\u3001\u7EDD\u5BF9\u8DEF\u5F84\u6216\u901A\u914D\uFF08`**/*.map`\uFF0C\u4E0D\u5E26 `/` \u7684\u901A\u914D\u6309\u6587\u4EF6\u540D\u5339\u914D\u4EFB\u610F\u6DF1\u5EA6\uFF09\u3002\u6392\u9664\u4F18\u5148\u4E8E\u5305\u542B\u3002",
  "card.pathsPlaceholder": "\u4E00\u884C\u4E00\u6761\uFF0C\u4F8B\u5982 example/public \u6216 **/*.snap",
  "card.showAdded": "\u65B0\u589E\u6587\u4EF6",
  "card.showModified": "\u4FEE\u6539\u6587\u4EF6",
  "card.showDeleted": "\u5220\u9664\u6587\u4EF6",
  "card.showOutside": "\u5DE5\u4F5C\u533A\u5916\u7684\u6587\u4EF6",
  "card.showBinary": "\u4E8C\u8FDB\u5236\u6587\u4EF6",
  "card.showOversized": "\u8D85\u51FA\u5355\u6587\u4EF6\u4E0A\u9650\u7684\u6587\u4EF6",
  "card.maxFiles": "\u5355\u8F6E\u6700\u591A\u8BB0\u5F55\u7684\u6587\u4EF6\u6570",
  "card.maxFileBytes": "\u5355\u4E2A\u6587\u4EF6\u53C2\u4E0E\u6BD4\u5BF9\u7684\u5B57\u8282\u4E0A\u9650",
  "card.budgetBytes": "\u5355\u8F6E\u5185\u5BB9\u9884\u7B97",
  "card.unit.files": "\u4E2A",
  "card.unit.mib": "MiB",
  "card.reset": "\u6062\u590D\u9ED8\u8BA4",
  "card.overridden": "\u5DF2\u81EA\u5B9A\u4E49",
  "card.loading": "\u6B63\u5728\u8BFB\u53D6\u5BBF\u4E3B\u914D\u7F6E\u2026",
  "card.unavailable": "\u5BBF\u4E3B\u6CA1\u6709\u66B4\u9732\u672C\u63D2\u4EF6\u7684\u914D\u7F6E\u9762\uFF1A\u63D2\u4EF6\u672A\u6302\u8F7D\uFF0C\u6216\u8BE5\u884C\u542F\u52A8\u5931\u8D25\u3002",
  "card.readOnly": "\u5F53\u524D\u914D\u7F6E\u53EA\u8BFB\uFF0C\u754C\u9762\u4E0A\u7684\u6539\u52A8\u4E0D\u4F1A\u88AB\u4FDD\u5B58\u3002",
  "card.saveFailed": "\u4FDD\u5B58\u5931\u8D25\uFF1A\u5BBF\u4E3B\u62D2\u7EDD\u4E86\u8FD9\u6B21\u5199\u5165\uFF0C\u7A0D\u540E\u91CD\u8BD5\u3002",
  "card.saveConflict": "\u4FDD\u5B58\u51B2\u7A81\uFF1A\u914D\u7F6E\u5728\u522B\u5904\u88AB\u6539\u8FC7\uFF0C\u5DF2\u91CD\u65B0\u8BFB\u53D6\uFF0C\u8BF7\u518D\u6539\u4E00\u6B21\u3002",
  "card.saving": "\u6B63\u5728\u4FDD\u5B58\u2026"
};
var en = {
  "card.label": "Change cards",
  "card.intro": "These switches decide what the change card shows; they do not change capture. A hidden category is still recorded, it just stays off this turn\u2019s card and totals.",
  "card.group.show": "Categories shown",
  "card.group.budget": "Recording limits",
  "card.group.paths": "Path filters",
  "card.excludePaths": "Exclude these paths",
  "card.includePaths": "Only these paths (empty means everything)",
  "card.pathsHint": "One entry per line: a file name, a directory, an absolute path, or a glob (`**/*.map`; a glob without `/` matches the file name at any depth). Exclusions win over inclusions.",
  "card.pathsPlaceholder": "One per line, e.g. example/public or **/*.snap",
  "card.showAdded": "Added files",
  "card.showModified": "Modified files",
  "card.showDeleted": "Deleted files",
  "card.showOutside": "Files outside the workspace",
  "card.showBinary": "Binary files",
  "card.showOversized": "Files above the per-file limit",
  "card.maxFiles": "Files kept per turn",
  "card.maxFileBytes": "Bytes compared per file",
  "card.budgetBytes": "Content budget per turn",
  "card.unit.files": "files",
  "card.unit.mib": "MiB",
  "card.reset": "Restore default",
  "card.overridden": "Customized",
  "card.loading": "Reading the host configuration\u2026",
  "card.unavailable": "This host exposes no configuration surface for the plugin: it is not loaded, or its row failed to start.",
  "card.readOnly": "This configuration is read-only; changes made here are not saved.",
  "card.saveFailed": "Save failed: the host rejected the write. Try again in a moment.",
  "card.saveConflict": "Save conflict: the configuration changed elsewhere, so it was re-read. Make the change again.",
  "card.saving": "Saving\u2026"
};
var dictionaries = { zh, en };

// src/client/card.tsx
var import_react = require("react");

// src/client/model.ts
var SWITCH_KEYS = [
  "showAdded",
  "showModified",
  "showDeleted",
  "showOutside",
  "showBinary",
  "showOversized"
];
var LIST_KEYS = ["excludePaths", "includePaths"];
var SIZE_KEYS = ["maxFiles", "maxFileBytes", "budgetBytes"];
var MIB = 1024 * 1024;
function names(layer, key) {
  if (layer === null || typeof layer !== "object") return false;
  return Object.prototype.hasOwnProperty.call(layer, key);
}
function switchesOf(snapshot) {
  const value = snapshot.value ?? {};
  return SWITCH_KEYS.map((key) => ({
    key,
    labelKey: `card.${key}`,
    on: value[key] !== false,
    overridden: names(snapshot.user, key)
  }));
}
function sizesOf(snapshot) {
  const value = snapshot.value ?? {};
  return SIZE_KEYS.map((key) => ({
    key,
    labelKey: `card.${key}`,
    value: bytesToUnit(key, value[key]),
    unit: key === "maxFiles" ? "files" : "mib",
    overridden: names(snapshot.user, key)
  }));
}
function bytesToUnit(key, raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return void 0;
  return key === "maxFiles" ? raw : raw / MIB;
}
function listsOf(snapshot) {
  const value = snapshot.value ?? {};
  return LIST_KEYS.map((key) => ({
    key,
    labelKey: `card.${key}`,
    lines: linesOf(value[key]),
    overridden: names(snapshot.user, key)
  }));
}
function linesOf(raw) {
  if (!Array.isArray(raw)) return "";
  return raw.filter((entry) => typeof entry === "string").join("\n");
}
function linesToValue(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") entries.push(trimmed);
  }
  return entries;
}
function listOp(field, text) {
  const entries = linesToValue(text);
  if (entries.length === 0) return { op: "unset", path: [field] };
  return { op: "set", path: [field], value: entries };
}
function unitToValue(key, text) {
  const trimmed = text.trim();
  if (trimmed === "") return void 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return void 0;
  const value = key === "maxFiles" ? Math.round(parsed) : Math.round(parsed * MIB);
  if (!Number.isFinite(value) || value <= 0) return void 0;
  return value;
}
function switchOp(field, on) {
  return { op: "set", path: [field], value: on };
}
function sizeOp(field, value) {
  return { op: "set", path: [field], value };
}
function resetOp(field) {
  return { op: "unset", path: [field] };
}

// src/client/bind.ts
var NAMESPACE = "turn-changes";
function formFor(forms, id = NAMESPACE) {
  try {
    return forms.get(id);
  } catch {
    return void 0;
  }
}

// src/client/card.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var PENDING = {
  status: "loading",
  value: void 0,
  base: void 0,
  user: void 0,
  revision: void 0,
  writable: false
};
var style = {
  card: { display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px", lineHeight: "1.5" },
  intro: { margin: "0", opacity: 0.75 },
  group: { display: "flex", flexDirection: "column", gap: "6px" },
  legend: { margin: "4px 0 0", fontWeight: 600 },
  row: { display: "flex", alignItems: "center", gap: "8px" },
  label: { flex: "1 1 auto", display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" },
  input: { width: "110px", padding: "4px 6px", fontSize: "13px" },
  unit: { opacity: 0.7, minWidth: "34px" },
  reset: { padding: "2px 8px", fontSize: "12px", cursor: "pointer" },
  hint: { opacity: 0.7, fontSize: "12px" },
  area: { width: "100%", boxSizing: "border-box", minHeight: "54px", padding: "4px 6px", fontSize: "13px", fontFamily: "inherit", resize: "vertical" },
  error: { margin: "0", color: "#d4380d" },
  notice: { margin: "0", opacity: 0.8 }
};
function SizeRow({ field, t, disabled, onCommit, onReset }) {
  const accepted = field.value === void 0 ? "" : String(field.value);
  const [draft, setDraft] = (0, import_react.useState)(void 0);
  const commit = () => {
    if (draft === void 0) return;
    const value = unitToValue(field.key, draft);
    const current = accepted === "" ? void 0 : unitToValue(field.key, accepted);
    setDraft(void 0);
    if (value !== void 0 && value !== current) onCommit(field.key, value);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.row, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("label", { htmlFor: `turn-changes-${field.key}`, style: { ...style.label, cursor: "default" }, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: t(field.labelKey) }) }),
    field.overridden ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: style.hint, children: t("card.overridden") }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "input",
      {
        id: `turn-changes-${field.key}`,
        type: "number",
        min: "1",
        step: "any",
        style: style.input,
        value: draft ?? accepted,
        placeholder: t("card.loading"),
        disabled,
        onChange: (event) => setDraft(event.target.value),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === "Enter") commit();
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: style.unit, children: t(`card.unit.${field.unit}`) }),
    field.overridden ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: style.reset, disabled, onClick: () => onReset(field.key), children: t("card.reset") }) : null
  ] });
}
function SwitchRow({ field, t, disabled, onFlip, onReset }) {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.row, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: style.label, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "input",
        {
          type: "checkbox",
          checked: field.on,
          disabled,
          onChange: (event) => onFlip(field.key, event.target.checked)
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: t(field.labelKey) })
    ] }),
    field.overridden ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: style.hint, children: t("card.overridden") }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: style.reset, disabled, onClick: () => onReset(field.key), children: t("card.reset") })
    ] }) : null
  ] });
}
function ListRow({ field, t, disabled, onCommit, onReset }) {
  const [draft, setDraft] = (0, import_react.useState)(void 0);
  const commit = () => {
    if (draft === void 0) return;
    const text = draft;
    setDraft(void 0);
    if (text !== field.lines) onCommit(field.key, text);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.group, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("label", { htmlFor: `turn-changes-${field.key}`, style: { ...style.label, cursor: "default" }, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: t(field.labelKey) }) }),
    field.overridden ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: style.hint, children: t("card.overridden") }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "textarea",
      {
        id: `turn-changes-${field.key}`,
        style: style.area,
        value: draft ?? field.lines,
        placeholder: t("card.pathsPlaceholder"),
        disabled,
        spellCheck: false,
        onChange: (event) => setDraft(event.target.value),
        onBlur: commit
      }
    ),
    field.overridden ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: style.reset, disabled, onClick: () => onReset(field.key), children: t("card.reset") }) : null
  ] });
}
function SettingsCard({ ctx, t, view }) {
  const [form, setForm] = (0, import_react.useState)(void 0);
  const [snapshot, setSnapshot] = (0, import_react.useState)(PENDING);
  const [failed, setFailed] = (0, import_react.useState)(false);
  const [busy, setBusy] = (0, import_react.useState)(false);
  (0, import_react.useEffect)(() => {
    const bound = formFor(ctx.configForms);
    if (bound === void 0) {
      setSnapshot({ ...PENDING, status: "unavailable" });
      return void 0;
    }
    setForm(bound);
    setSnapshot(bound.getSnapshot());
    return bound.subscribe(() => {
      setSnapshot(bound.getSnapshot());
    });
  }, [ctx]);
  if (view === "summary") return null;
  const write = (op) => {
    if (form === void 0) return;
    setBusy(true);
    setFailed(false);
    void form.mutate([op], snapshot.revision).then(
      (accepted) => {
        if (!accepted) setFailed(true);
      },
      () => {
        setFailed(true);
      }
    ).finally(() => {
      setBusy(false);
    });
  };
  const disabled = busy || !snapshot.writable || form === void 0;
  const switches = switchesOf(snapshot);
  const sizes = sizesOf(snapshot);
  const lists = listsOf(snapshot);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.card, "data-turn-changes-settings": true, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.intro, children: t("card.intro") }),
    snapshot.status === "loading" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.notice, children: t("card.loading") }) : null,
    snapshot.status === "unavailable" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.notice, children: t("card.unavailable") }) : null,
    snapshot.status === "ready" && !snapshot.writable ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.notice, children: t("card.readOnly") }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.group, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.legend, children: t("card.group.show") }),
      switches.map((field) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        SwitchRow,
        {
          field,
          t,
          disabled,
          onFlip: (key, on) => {
            write(switchOp(key, on));
          },
          onReset: (key) => {
            write(resetOp(key));
          }
        },
        field.key
      ))
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.group, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.legend, children: t("card.group.budget") }),
      sizes.map((field) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        SizeRow,
        {
          field,
          t,
          disabled,
          onCommit: (key, value) => {
            write(sizeOp(key, value));
          },
          onReset: (key) => {
            write(resetOp(key));
          }
        },
        field.key
      ))
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: style.group, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.legend, children: t("card.group.paths") }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.hint, children: t("card.pathsHint") }),
      lists.map((field) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        ListRow,
        {
          field,
          t,
          disabled,
          onCommit: (key, text) => {
            write(listOp(key, text));
          },
          onReset: (key) => {
            write(resetOp(key));
          }
        },
        field.key
      ))
    ] }),
    busy ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.notice, children: t("card.saving") }) : null,
    failed ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: style.error, role: "alert", children: t("card.saveFailed") }) : null
  ] });
}

// src/client/index.tsx
var BUNDLE = "dsh-turn-changes";
var SEAT = "plugins.bundle.config";
var inject = ["slots", "configForms", "locale"];
function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, dictionaries), "turn-changes: dictionaries");
  const t = ctx.locale.bind(NS);
  ctx.effect(
    () => ctx.slots.inject(SEAT, () => ctx.slots.register({
      name: SEAT,
      key: BUNDLE,
      label: () => t("card.label")
    }, (props) => (0, import_react2.createElement)(SettingsCard, { ...props, ctx, t }))),
    "turn-changes: settings card"
  );
}

return module.exports } });
