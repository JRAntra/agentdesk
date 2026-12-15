export const EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);
export function isEffort(value) {
  return typeof value === "string" && EFFORTS.includes(value);
}
export function optionalEffort(value) {
  if (value === undefined || value === "") return undefined;
  if (!isEffort(value)) throw new TypeError("未知的 effort 取值");
  return value;
}
