// Code selection only. The executor supplies authorized files and enforces the edit boundary.
const common = new Set("this that with from into should must only when then than have will each also more none true false null return const function async await export import default class props value state data type item list text json file path".split(" "));
// Code-looking terms in feedback and logs: calls, members, camelCase, snake_case, quoted names.
export function codeTerms(text) {
  const found = [...String(text).matchAll(/([A-Za-z_$][\w$]{2,40})(?=\()|\.([A-Za-z_$][\w$]{2,40})|\b([a-z]+[A-Z][\w$]*|[A-Za-z]+_[\w$]+)\b|[`'"「]([^`'"」\n]{2,40})[`'"」]/g)];
  return [...new Set(found.map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]))].filter((w) => !common.has(w.toLowerCase())).slice(0, 20);
}
export function focusTerms(...texts) {
  const terms = new Set();
  for (const text of texts.filter((t) => typeof t === "string")) {
    for (const w of text.match(/[A-Za-z_$][\w$]{3,40}/g) ?? []) if (!common.has(w.toLowerCase())) terms.add(w);
    for (const run of text.match(/[一-鿿]{2,}/g) ?? []) for (const t of run.length <= 8 ? [run] : run.match(/.{4}/g)) terms.add(t);
  }
  return [...terms].slice(0, 40);
}
const declaration = /^\s*(?:export\b|(?:async\s+)?function\b|class\b|interface\b|type\s+\w+\s*=|(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\(|function\b|[\w$]+\s*=>)|def\s|#{1,3}\s|module\.exports)/;
export function outline(text, limit = 900) {
  const out = [];
  text.split("\n").forEach((l, i) => (i < 3 || declaration.test(l) ? out.push(l.slice(0, 140)) : out.at(-1) !== "⋯" && out.push("⋯")));
  const s = out.join("\n");
  return s.length > limit ? s.slice(0, limit - 2).replace(/\n[^\n]*$/, "") + "\n⋯" : s;
}

// Resolve against the authorized tree. A bare filename must be unique. Strip paths before
// extracting symbols, otherwise an extension like .mjs matches almost every source file.
export function requestedSources(need, tree) {
  const paths = new Set(tree.map((f) => f.path)), names = Map.groupBy([...paths], (p) => p.split("/").at(-1));
  const files = new Set(), lines = new Map();
  const words = need.map((s) => s.replace(/([\w@./-]+)(?::(L?\d{1,7}(?:[-–]L?\d{1,7})?(?:,L?\d{1,7}(?:[-–]L?\d{1,7})?)*))?/g, (match, token, locations) => {
    const name = token.replace(/^\.\//, ""), matches = names.get(name);
    const path = name.includes("/") ? (paths.has(name) && name) : matches?.length === 1 && matches[0];
    if (!path) return name.includes("/") || /\.[\w-]+$/.test(name) ? " " : match;
    files.add(path);
    if (locations) {
      const ranges = lines.get(path) ?? [];
      for (const location of locations.split(",")) {
        const [from, to = from] = location.replaceAll("L", "").split(/[-–]/).map(Number);
        if (from && to >= from && ranges.length < 64) ranges.push([from, to]);
      }
      if (ranges.length) lines.set(path, ranges);
    }
    return " ";
  }));
  const symbols = words.flatMap((w) => w.match(/\b[A-Za-z_$][\w$]{1,39}\b/g) ?? []).filter((w) => !common.has(w.toLowerCase()));
  return { files: [...files], lines, terms: [...new Set([...codeTerms(words.join(" ")), ...symbols, ...focusTerms(...words)])].slice(0, 20) };
}
export const resolveRequestedFiles = (need, tree) => requestedSources(need, tree).files;

// Stack traces are untrusted. Resolve container paths only against the current
// authorized tree, never as host paths. Keep helper frames AND their callers.
export function failureLocations(evidence, files) {
  const allowed = new Set(files.map(f => f.path)), locations = new Map();
  for (const [, path, n] of String(evidence).matchAll(/\/work\/repo\/([\w@./-]+):(\d{1,7}):\d+\b/g)) {
    if (!allowed.has(path) || !+n) continue;
    const ranges = locations.get(path) ?? [];
    if (ranges.length < 16 && !ranges.some(([i]) => i === +n)) ranges.push([+n, +n]);
    locations.set(path, ranges);
  }
  return locations;
}

// A stateless model needs joint visibility. If any single previous packet
// already covered the requested material, a subset or reshuffle adds nothing.
export function addsContext(history, current, paths) {
  return history.every(packet => paths.some(path => {
    const now = current.get(path), then = packet.get(path);
    return now?.size && (!then || !now.isSubsetOf(then));
  }));
}

// Put concrete assertion values ahead of generic matches in the first repair packet.
// Exclude short/common values that would turn a focused excerpt into the entire file.
export function assertionRanges(text, evidence) {
  const values = [...new Set([...String(evidence).matchAll(/["'`]([^"'\n`]{3,64})["'`]/g)].map(m => m[1]))].slice(0, 16);
  if (!values.length) return [];
  const rows = text.split("\n"), hits = new Set();
  for (const value of values) {
    const matches = [];
    for (let i = 0; i < rows.length && matches.length <= 24; i++) if (rows[i].includes(value)) matches.push(i + 1);
    if (matches.length <= 24) for (const i of matches) hits.add(i);
  }
  return [...hits].map(i => [i, i]);
}
// Focus broad lookups on edited lines without losing exact requests elsewhere.
// A live follow-up also needs new material beyond the lines already shown.
export function repairRanges(ranges, diff, sent) {
  const changes = [...diff.matchAll(/^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, start, count]) => [+start, +start + Number(count ?? 1) - 1]);
  return ranges.flatMap(([a, b]) => {
    if (b - a < 40) return [[a, b]];
    const hits = changes.map(([x, y]) => [Math.max(a, x), Math.min(b, y)]).filter(([l, r]) => l <= r);
    if (!hits.length) return [[a, b]];
    if (sent) {
      let line = a;
      while (line <= b && sent.has(line - 1)) line++;
      if (line <= b) hits.push([line, line]);
    }
    return hits;
  });
}

// A single allowance covers all files. Prefer explicit locations, edit anchors and rare
// identifiers. Keep whole lines and label gaps so old/new edits can use the text verbatim.
export function selectSources(files, { terms, limit, preferred = new Set(), anchors = new Map(), lines = new Map(), urgent = new Map(), symbols = [], coverage }) {
  if (files.reduce((n, f) => n + f.text.length, 0) <= limit) {
    for (const { path, text } of files) coverage?.set(path, new Set(text.split("\n").keys()));
    return files.map(({ path, text }) => ({ path, content: text }));
  }
  const words = [...new Set(terms.map((t) => t.toLowerCase()).filter((t) => t.length >= 2))];
  const requested = new Set(symbols.map((s) => s.toLowerCase()));
  const counts = words.map(() => 0), candidates = [];
  const sources = files.map(({ path, text }) => {
    const source = { path, text, rows: text.split("\n"), keep: new Set() };
    const edits = anchors.get(path) ?? [], priority = preferred.has(path), ranges = lines.get(path) ?? [], latest = urgent.get(path) ?? [];
    source.rows.forEach((row, i) => {
      const lower = row.toLowerCase(), hits = [];
      words.forEach((w, n) => { if (lower.includes(w)) { counts[n]++; hits.push(n); } });
      const exact = latest.find(([a, b]) => a <= i + 1 && i + 1 <= b);
      const pinned = exact || ranges.find(([a, b]) => a <= i + 1 && i + 1 <= b), edited = edits.some((s) => row.includes(s));
      if (pinned || edited || hits.length || (!i && !ranges.length)) candidates.push({ source, i, hits,
        pinned, score: pinned ? (exact ? 2000 : 1000) - (i + 1 - pinned[0]) / source.rows.length : edited ? 5 : (priority ? 0.4 : 0) + (hits.length && declaration.test(row) ? 0.1 : 0) });
    });
    return source;
  });
  for (const c of candidates) if (!c.pinned) for (const n of c.hits) c.score += (requested.has(words[n]) ? 12 : 1) / Math.sqrt(counts[n]);
  candidates.sort((a, b) => b.score - a.score);
  // Take a small window at each hit before expanding the best ones.
  let remaining = limit;
  for (const [start, end] of [[0, 0], [0, 2], [3, 12], [13, 40]]) {
    for (const { source, i, pinned } of candidates) {
      if (!end && !pinned) break;
      const { rows, keep } = source;
      if (start && !keep.has(i)) continue;
      for (let radius = start; radius <= end; radius++) {
        for (const j of radius ? [i + radius, i - radius] : [i]) {
          if (rows[j] === undefined || keep.has(j)) continue;
          if (radius && !keep.has(j > i ? j - 1 : j + 1)) continue;
          const cost = rows[j].length + 1 + (!keep.has(j - 1) && !keep.has(j + 1) ? 24 : 0) + (!keep.size ? 24 : 0);
          if (cost > remaining) continue;
          keep.add(j);
          remaining -= cost;
        }
      }
      if (remaining < 30) break;
    }
  }
  return sources.filter((s) => s.keep.size).map(({ path, text, rows, keep }) => {
    coverage?.set(path, keep);
    if (keep.size === rows.length) return { path, content: text };
    const out = [], located = lines.has(path);
    let last = -1;
    for (const i of [...keep].sort((a, b) => a - b).concat(rows.length)) {
      if (located) {
        if (i < rows.length && (last < 0 || i > last + 1)) {
          let end = i;
          while (keep.has(end + 1)) end++;
          out.push("--- L" + (i + 1) + "-" + (end + 1) + " ---");
        }
      } else if (i > last + 1) out.push("⋯ 省略第 " + (last + 2) + "–" + i + " 行 ⋯");
      if (i < rows.length) out.push(rows[i]);
      last = i;
    }
    return { path, content: out.join("\n"), excerpt: true };
  });
}

export const excerptFile = (text, terms, limit) => selectSources([{ path: "", text }], { terms, limit })[0]?.content ?? "";

// In economy mode a lookup temporarily expands the shared allowance. In full mode
// only the requested files expand, and their limit still shrinks to fit the budget.
export function developerSources(files, options, { cap, economy, size, repairing, lookup, harness }) {
  if (!economy) return files.flatMap((file) => {
    const expand = lookup && options.preferred.has(file.path);
    const limit = expand ? Math.min(120000, cap * 8) : repairing ? Math.min(3000, cap) : cap;
    return selectSources([file], { ...options, limit });
  });
  let limit = repairing ? 3000 : 4600;
  if (size === "complex") limit = lookup ? 16000 : 10000;
  else if (lookup) limit = 6800;
  else if (files.length === 1) limit /= 2;
  // Size explicit ranges by the actual lines, counting overlaps once. Never allocate
  // from an untrusted end line. Broad multi-file requests also get more room.
  let pinned = 0;
  for (const { path, text } of files) {
    const ranges = options.lines?.get(path);
    if (!ranges?.length) continue;
    pinned += 48;
    const rows = text.split("\n");
    let end = 0;
    for (const [a, b] of [...ranges].sort(([a], [b]) => a - b)) {
      if (a > end + 1) pinned += 24;
      for (let i = Math.max(a, end + 1); i <= Math.min(b, rows.length); i++) pinned += rows[i - 1].length + 1;
      end = Math.max(end, b);
    }
  }
  const breadth = Math.max(0, options.preferred.size - 2);
  limit += breadth * (lookup ? 1600 : 900);
  return selectSources(files, { ...options, limit: Math.min(cap, Math.max(limit, pinned + (harness ? 9000 : 600))) });
}
