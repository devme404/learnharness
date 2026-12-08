/** Compilation-only compatibility for the engine's fixed standalone format.
 * Keep line breaks intact so TeX's input line numbers still identify the saved
 * source. This scans literal preamble commands, not expanded TeX/macros. */
export function prepareTexSource(source: string): string {
  const replacements: { start: number; end: number; text: string }[] = [];
  const declaredPackages = new Set<string>();
  let sawPgfplotsset = false;
  let depth = 0, brackets = 0;
  let documentStart: number | undefined;
  let documentBodyStart: number | undefined;
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "%") { i = commentEnd(source, i); continue; }
    if (char === "{") { depth++; i++; continue; }
    if (char === "}") { depth--; i++; continue; }
    if (depth === 0 && char === "[") { brackets++; i++; continue; }
    if (depth === 0 && char === "]") { brackets--; i++; continue; }
    if (char !== "\\") { i++; continue; }
    const start = i;
    const command = /^\\([a-zA-Z@]+|[^\r\n])/u.exec(source.slice(i));
    if (!command) { i++; continue; }
    i += command[0].length;
    if (depth !== 0 || brackets !== 0) continue;
    const name = command[1];
    if (["newcommand", "renewcommand", "providecommand", "DeclareRobustCommand"].includes(name!)) {
      // An unbraced command name is an argument, not a declaration to heal.
      const at = whitespace(source, source[i] === "*" ? i + 1 : i);
      const argument = /^\\[a-zA-Z@]+/.exec(source.slice(at));
      if (argument) i = at + argument[0].length;
      continue;
    }
    // These primitives can change tokenization or consume an unbraced command
    // as data. Do not guess at their expansion or rewrite what follows them.
    if (["catcode", "def", "gdef", "edef", "xdef", "let", "futurelet", "csname", "string", "verb", "begingroup", "bgroup"].includes(name!)) break;
    if (name === "usepackage" || name === "RequirePackage") {
      let at = whitespace(source, i);
      if (source[at] === "[") {
        const options = group(source, at, "[", "]");
        if (!options) break;
        at = whitespace(source, options.end);
      }
      const argument = group(source, at, "{", "}");
      if (!argument) break;
      for (const pkg of argument.value.split(",")) {
        const trimmed = pkg.trim();
        if (trimmed) declaredPackages.add(trimmed);
      }
      i = argument.end;
      continue;
    }
    if (name === "pgfplotsset") {
      sawPgfplotsset = true;
      const at = whitespace(source, i);
      const argument = group(source, at, "{", "}");
      if (!argument) break;
      collectPgfplotsCompatDowngrades(source, at, argument.end, replacements);
      i = argument.end;
      continue;
    }
    if (name === "begin") {
      const argument = group(source, whitespace(source, i), "{", "}");
      if (argument && argument.value === "document") {
        documentStart = start;
        documentBodyStart = argument.end;
        break;
      }
      // Do not inspect literal/verbatim content or other environments.
      break;
    }
    if (name !== "documentclass" && name !== "documentstyle") continue;
    let at = whitespace(source, i);
    if (source[at] === "[") {
      const options = group(source, at, "[", "]");
      if (!options) break;
      at = whitespace(source, options.end);
    }
    const argument = group(source, at, "{", "}");
    if (!argument) break;
    let end = argument.end;
    const releaseAt = whitespace(source, end);
    if (source[releaseAt] === "[") {
      const release = group(source, releaseAt, "[", "]");
      if (!release) break;
      end = release.end;
    }
    replacements.push({ start, end, text: source.slice(start, end).replace(/[^\r\n]/g, " ") });
    i = end;
  }

  let injectedPreamble = "";
  if (documentStart !== undefined && documentBodyStart !== undefined) {
    const endDocumentStart = findEndDocument(source, documentBodyStart);
    const bodyRegion = endDocumentStart !== undefined
      ? source.slice(documentBodyStart, endDocumentStart)
      : source.slice(documentBodyStart);

    // Strip outermost mistaken \[...\] or $$...$$ wrapping the diagram.
    if (endDocumentStart !== undefined) {
      collectOuterDisplayMathStrips(source, documentBodyStart, endDocumentStart, replacements);
    }

    // Supply missing common packages without introducing extra newlines.
    const missingPackages: string[] = [];
    if ((/\\begin\{circuitikz\}|\\ctikzset\b/.test(bodyRegion)) && !declaredPackages.has("circuitikz")) {
      missingPackages.push("circuitikz");
    }
    if (
      (sawPgfplotsset || /\\begin\{(?:axis|semilogxaxis|loglogaxis|semilogyaxis|polaraxis|groupplot)\}|\\pgfplotsset\b/.test(bodyRegion))
      && !declaredPackages.has("pgfplots")
    ) {
      missingPackages.push("pgfplots");
    }
    if (/\\begin\{tikzcd\}/.test(bodyRegion) && !declaredPackages.has("tikz-cd")) {
      missingPackages.push("tikz-cd");
    }
    injectedPreamble = missingPackages.map(pkg => `\\usepackage{${pkg}}`).join("") + "\\usepackage{amsmath}";
  }

  // Apply replacements from back to front so earlier offsets stay valid.
  if (documentStart !== undefined) {
    replacements.push({ start: documentStart, end: documentStart, text: injectedPreamble });
  }
  replacements.sort((a, b) => b.start - a.start || b.end - a.end);

  let prepared = source;
  for (const { start, end, text } of replacements) {
    prepared = prepared.slice(0, start) + text + prepared.slice(end);
  }
  return prepared;
}

function collectPgfplotsCompatDowngrades(
  source: string,
  openBrace: number,
  closeBraceEnd: number,
  replacements: { start: number; end: number; text: string }[],
): void {
  const slice = source.slice(openBrace, closeBraceEnd);
  const compatPattern = /\bcompat\s*=\s*(newest|1\.(\d+)|[2-9]\.\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = compatPattern.exec(slice)) !== null) {
    const absStart = openBrace + match.index;
    const lineStart = Math.max(source.lastIndexOf("\n", absStart), source.lastIndexOf("\r", absStart)) + 1;
    if (hasUnescapedCommentBefore(source.slice(lineStart, absStart))) continue;
    const version = match[1]!;
    if (version !== "newest" && match[2] !== undefined && Number(match[2]) <= 16) continue;
    const valueOffset = match[0].indexOf(version);
    const valStart = absStart + valueOffset;
    replacements.push({ start: valStart, end: valStart + version.length, text: "1.16" });
  }
}

function hasUnescapedCommentBefore(prefix: string): boolean {
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === "\\") { i++; continue; }
    if (prefix[i] === "%") return true;
  }
  return false;
}

function findEndDocument(source: string, from: number): number | undefined {
  for (let i = from; i < source.length;) {
    const char = source[i];
    if (char === "%") { i = commentEnd(source, i); continue; }
    if (char !== "\\") { i++; continue; }
    const cmd = /^\\([a-zA-Z@]+|[^\r\n])/.exec(source.slice(i));
    if (!cmd) { i++; continue; }
    if (cmd[1] === "verb") {
      const delim = source[i + cmd[0].length];
      if (delim) {
        const close = source.indexOf(delim, i + cmd[0].length + 1);
        i = close >= 0 ? close + 1 : source.length;
        continue;
      }
    }
    if (cmd[1] === "end") {
      const arg = group(source, whitespace(source, i + cmd[0].length), "{", "}");
      if (arg && arg.value === "document") return i;
    }
    i += cmd[0].length;
  }
  return undefined;
}

function collectOuterDisplayMathStrips(
  source: string,
  bodyStart: number,
  endDocumentStart: number,
  replacements: { start: number; end: number; text: string }[],
): void {
  const firstTokenAt = whitespace(source, bodyStart);
  let openDelim: "\\[" | "$$" | undefined;
  let closeDelim: "\\]" | "$$" | undefined;
  if (source.startsWith("\\[", firstTokenAt)) {
    openDelim = "\\[";
    closeDelim = "\\]";
  } else if (source.startsWith("$$", firstTokenAt)) {
    openDelim = "$$";
    closeDelim = "$$";
  }
  if (!openDelim || !closeDelim) return;

  const afterOpen = whitespace(source, firstTokenAt + openDelim.length);
  const envMatch = /^\\begin\{(tikzpicture|circuitikz|tikzcd)\}/.exec(source.slice(afterOpen));
  if (!envMatch) return;
  const envName = envMatch[1]!;

  // Walk matching \begin{envName} ... \end{envName} to find the outer diagram end.
  let envDepth = 0;
  let envEnd: number | undefined;
  for (let i = afterOpen; i < endDocumentStart;) {
    const ch = source[i];
    if (ch === "%") { i = commentEnd(source, i); continue; }
    if (ch !== "\\") { i++; continue; }
    const cmd = /^\\([a-zA-Z@]+|[^\r\n])/.exec(source.slice(i));
    if (!cmd) { i++; continue; }
    if (cmd[1] === "begin") {
      const arg = group(source, whitespace(source, i + cmd[0].length), "{", "}");
      if (arg && arg.value === envName) { envDepth++; i = arg.end; continue; }
    } else if (cmd[1] === "end") {
      const arg = group(source, whitespace(source, i + cmd[0].length), "{", "}");
      if (arg && arg.value === envName) {
        envDepth--;
        i = arg.end;
        if (envDepth === 0) { envEnd = i; break; }
        continue;
      }
    }
    i += cmd[0].length;
  }
  if (envEnd === undefined) return;

  const closeAt = whitespace(source, envEnd);
  if (!source.startsWith(closeDelim, closeAt)) return;
  const tailAt = whitespace(source, closeAt + closeDelim.length);
  if (tailAt !== endDocumentStart) return;

  replacements.push({ start: firstTokenAt, end: firstTokenAt + openDelim.length, text: "  " });
  replacements.push({ start: closeAt, end: closeAt + closeDelim.length, text: "  " });
}

function commentEnd(source: string, at: number): number {
  while (at < source.length && source[at] !== "\n" && source[at] !== "\r") at++;
  return at;
}
function whitespace(source: string, at: number): number {
  while (at < source.length) {
    if (/\s/.test(source[at]!)) at++;
    else if (source[at] === "%") at = commentEnd(source, at);
    else break;
  }
  return at;
}
function group(source: string, start: number, open: string, close: string): { value: string; end: number } | undefined {
  if (source[start] !== open) return;
  let depth = 1, braces = 0, value = "";
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i]!;
    if (char === "%") { i = commentEnd(source, i) - 1; continue; }
    if (char === "\\") { value += char + (source[++i] ?? ""); continue; }
    // Braced option values may contain a literal closing square bracket.
    if (open === "[") {
      if (char === "{") braces++;
      if (char === "}") braces--;
    }
    if (braces === 0 && char === open) depth++;
    if (braces === 0 && char === close && --depth === 0) return { value, end: i + 1 };
    value += char;
  }
}
