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

// Old checkpoints only recorded the last outstanding lookup in the stop message.
// Keep Chinese enumeration inside a description, e.g. "create、update、delete".
export function pendingLookup(previous) {
  if (!previous.requested || previous.requested.version !== previous.codeVersion) return [];
  return previous.requested.pending ?? previous.checkpoint?.reason?.split("重复请求：")[1]?.split(/、(?=[\w@.-]+\/)/u) ?? [];
}

// Associate names with their own paths. A miss is a reason to search another
// authorized file, not a reason to promote every match for "file" or ".js".
export function lookupTargets(need, tree) {
  const lookup = requestedSources(need, tree), names = new Map(), missing = [];
  for (const part of need) {
    const { files } = requestedSources([part], tree);
    const body = part.replace(/[\w@./-]+\.[a-zA-Z0-9]+(?::L?\d+(?:[-–]L?\d+)?)?/g, "");
    if (!files.length && body !== part) missing.push(part.slice(0, 160));
    for (const term of body.match(/[A-Za-z_$][\w$-]{2,63}/g) ?? []) {
      if (common.has(term.toLowerCase()) || term.length > 64) continue;
      if (!names.has(term) && names.size >= 24) continue;
      names.set(term, [...new Set([...(names.get(term) ?? []), ...files])]);
    }
  }
  return { ...lookup, need, names, missing };
}

// Select definitions and call sites *before* old line ranges can consume
// the packet. Keep a small window even for a path without a literal match.
export function locateLookup(lookup, files, hints = [], radius = 7) {
  const targets = new Map(), found = new Map(), related = new Set();
  const wanted = new Set(lookup.files);
  const names = [...lookup.names.keys()];
  const matches = new Map();
  for (const { path, text } of files) {
    const rows = text.split("\n"), ranges = [];
    const hits = (term) => {
      const out = [];
      if (!text.includes(term)) return out;
      const re = /^[\w$-]+$/.test(term) ? new RegExp("(?<![\\w$])" + term.replaceAll("$", "\\$") + "(?![\\w$])") : null;
      for (const [i, row] of rows.entries()) if (re ? re.test(row) : row.includes(term)) {
        const head = row.slice(0, row.indexOf(term)), tail = row.slice(head.length + term.length);
        const def = /(?:function\s*\*?|class|def|const|let|var|interface|type)\s*$/.test(head) ||
          (/^\s*(?:export\s+)?(?:async\s+)?$/.test(head) && /^\s*(?:[:=]|\(.*\)\s*\{)/.test(tail));
        const source = row.match(/^\s*import\b.*\bfrom\s*["']([^"']+)["']/)?.[1];
        let end = i;
        if (def && /\{\s*$/.test(row)) {
          const indent = row.match(/^\s*/)[0];
          while (end + 1 < rows.length && end < i + 100) {
            end++;
            if (rows[end].startsWith(indent + "}")) break;
          }
        }
        out.push({ path, i, end, def, source });
      }
      return out;
    };
    for (const term of names) {
      const list = hits(term);
      if (list.length) matches.set(term, [...(matches.get(term) ?? []), ...list]);
    }
    if (wanted.has(path) && !lookup.lines.has(path)) {
      // Natural language requests often describe an operation rather than name
      // its handler. Prefer local UI literals and names from the locked design.
      for (const hint of [...new Set([...lookup.terms, ...hints])]) {
        if (names.includes(hint) || hint.length < 2) continue;
        const list = hits(hint);
        if (list.length && list.length <= 12) for (const { i } of list.slice(0, 3))
          ranges.push([Math.max(1, i - 3), i + 6]);
        if (ranges.length >= 10) break;
      }
      if (!ranges.length) ranges.push([1, Math.min(rows.length, 12)]);
    }
    targets.set(path, ranges);
  }
  for (const [name, paths] of lookup.names) {
    const list = matches.get(name) ?? [], local = list.filter(m => paths.includes(m.path));
    const picks = [...local.filter(m => m.def), ...list.filter(m => m.def && !paths.includes(m.path)).slice(0, 2),
      ...local, ...(!local.length ? list : [])];
    for (const hit of [...new Set(picks)].slice(0, 6)) {
      const { path, i } = hit;
      targets.get(path).push([Math.max(1, i + 1 - radius), Math.max(hit.end + 1, i + 1 + radius * 2)]);
      if (!wanted.has(path)) related.add(path);
      if (!found.has(name)) found.set(name, []);
      found.get(name).push(hit);
    }
  }
  return { targets, found, related: [...related] };
}

// A long series of overlapping ranges creates dozens of equally ranked
// starts and chops functions into small fragments. Merge before scoring.
export function mergeRanges(ranges) {
  const result = [];
  for (const [a, b] of [...ranges].sort(([a], [b]) => a - b)) {
    const last = result.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else result.push([a, b]);
  }
  return result;
}

export function deliveredRanges(indices) {
  const ranges = [];
  for (const i of [...indices].sort((a, b) => a - b)) {
    if (ranges.at(-1)?.[1] === i) ranges.at(-1)[1]++;
    else ranges.push([i + 1, i + 1]);
  }
  return ranges;
}

// Always derive receipts from the final fitted packet. Files in the cache
// or directory listing do not count. Never persist source in receipts.
export function lookupReceipt(lookup, coverage, files) {
  const delivered = [], gaps = [...lookup.missing], redirects = [];
  for (const path of lookup.files) {
    const indices = coverage.get(path);
    if (!indices?.size) {
      gaps.push(path + "（" + (lookup.skipped?.get(path) || "未进入本次片段") + "）");
      continue;
    }
    delivered.push({ path, ranges: deliveredRanges(indices) });
    const lines = lookup.lines.get(path);
    if (!lines) continue;
    const text = files.find(f => f.path === path).text;
    const end = text.split("\n").length - Number(text.endsWith("\n"));
    for (const [a, b] of lines) {
      if (a > end) gaps.push(path + ":" + a + "（末行 " + end + "）");
      else for (let i = a; i <= Math.min(end, b); i++) if (!indices.has(i - 1)) {
        gaps.push(path + ":" + a + "-" + b + "（片段不完整）");
        break;
      }
    }
  }
  for (const [name, paths] of lookup.names) {
    const hits = lookup.found.get(name) ?? [];
    const hit = hits.find(m => coverage.get(m.path)?.has(m.i));
    const imported = hits.find(m => m.source);
    if (!hit) gaps.push(name + (hits.length ? "（未进入本次片段）" : "（可读源码未匹配）"));
    else if (!hit.def && imported) gaps.push(name + "（仅见引用，定义来自 " + imported.source + "）");
    else if (!paths.includes(hit.path)) redirects.push(name + " → " + hit.path + ":" + (hit.i + 1));
  }
  return { delivered, gaps, redirects };
}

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
function sourceLines(text) {
  const rows = text.split("\n");
  if (!rows.at(-1)) rows.pop();
  return rows;
}
export function selectSources(files, { terms, limit, preferred = new Set(), anchors = new Map(), lines = new Map(), urgent = new Map(), targets = new Map(), symbols = [], coverage }) {
  if (files.reduce((n, f) => n + f.text.length, 0) <= limit) {
    for (const { path, text } of files) coverage?.set(path, new Set(sourceLines(text).keys()));
    return files.map(({ path, text }) => ({ path, content: text }));
  }
  const words = [...new Set(terms.map((t) => t.toLowerCase()).filter((t) => t.length >= 2))];
  const requested = new Set(symbols.map((s) => s.toLowerCase()));
  const counts = words.map(() => 0), candidates = [];
  const sources = files.map(({ path, text }) => {
    const source = { path, text, rows: sourceLines(text), keep: new Set() };
    const edits = anchors.get(path) ?? [], priority = preferred.has(path), ranges = lines.get(path) ?? [], latest = urgent.get(path) ?? [], current = targets.get(path) ?? [];
    source.rows.forEach((row, i) => {
      const lower = row.toLowerCase(), hits = [];
      words.forEach((w, n) => { if (lower.includes(w)) { counts[n]++; hits.push(n); } });
      const exact = latest.find(([a, b]) => a <= i + 1 && i + 1 <= b);
      const target = current.find(([a, b]) => a <= i + 1 && i + 1 <= b);
      const pinned = exact || target || ranges.find(([a, b]) => a <= i + 1 && i + 1 <= b), edited = edits.some((s) => row.includes(s));
      if (pinned || edited || hits.length || (!i && !ranges.length)) candidates.push({ source, i, hits,
        pinned, score: pinned ? (exact ? 2000 : target ? 1500 : 1000) - (i + 1 - pinned[0]) / source.rows.length : edited ? 5 : (priority ? 0.4 : 0) + (hits.length && declaration.test(row) ? 0.1 : 0) });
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
