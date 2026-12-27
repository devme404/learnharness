/** Dtudy deterministic TeX pre-cleaning for common model omissions.
 * Keep line breaks intact so TeX's input line numbers still identify the saved
 * source. This scans literal preamble commands, not expanded TeX/macros. */
const AMSSYMB_COMMAND_RE =
  /\\(?:mathbb|mathfrak|leqslant|geqslant|varnothing|therefore|because|blacksquare|lesssim|gtrsim|nexists|triangleq|subsetneq|supsetneq|nmid|nparallel|sphericalangle|measuredangle|checkmark)\b/;
const BOLD_MATH_RE = /\\(?:boldsymbol|bm|pmb)\b|\\mathversion\s*\{\s*bold\s*\}/;
const BOLD_MATH_FONT_REMAP =
  "\\DeclareFontFamily{OML}{cmm}{\\skewchar\\font127}" +
  "\\DeclareFontShape{OML}{cmm}{b}{it}{<5>cmmib6<6><7><8><9>gen*cmmib<10><10.95><12><14.4><17.28><20.74><24.88>cmmib10}{}" +
  "\\DeclareFontFamily{OMS}{cmsy}{\\skewchar\\font48}" +
  "\\DeclareFontShape{OMS}{cmsy}{b}{n}{<5>cmbsy6<6><7><8><9>gen*cmbsy<10><10.95><12><14.4><17.28><20.74><24.88>cmbsy10}{}";
const PGFPLOTS_AXIS_ENVS = new Set([
  "axis",
  "semilogxaxis",
  "semilogyaxis",
  "loglogaxis",
  "polaraxis",
  "groupplot",
]);

export function enhanceTexSource(source: string): string {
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
    i = end;
  }

  if (documentStart !== undefined && documentBodyStart !== undefined) {
    const endDocumentStart = findEndDocument(source, documentBodyStart);
    const bodyRegion = endDocumentStart !== undefined
      ? source.slice(documentBodyStart, endDocumentStart)
      : source.slice(documentBodyStart);

    // Strip outermost mistaken \[...\] or $$...$$ wrapping the diagram.
    if (endDocumentStart !== undefined) {
      collectOuterDisplayMathStrips(source, documentBodyStart, endDocumentStart, replacements);
    }

    // Rewrite legacy circle (<r>) / ellipse (<rx> and <ry>) inside PGFPlots axis environments.
    collectAxisCircleRewrites(source, documentBodyStart, endDocumentStart ?? source.length, replacements);

    const activeBody = stripLineComments(bodyRegion);

    // Supply missing common packages without introducing extra newlines.
    const missingPackages: string[] = [];
    if ((/\\begin\{circuitikz\}|\\ctikzset\b/.test(activeBody)) && !declaredPackages.has("circuitikz")) {
      missingPackages.push("circuitikz");
    }
    if (
      (sawPgfplotsset || /\\begin\{(?:axis|semilogxaxis|loglogaxis|semilogyaxis|polaraxis|groupplot)\}|\\pgfplotsset\b/.test(activeBody))
      && !declaredPackages.has("pgfplots")
    ) {
      missingPackages.push("pgfplots");
    }
    if (/\\begin\{tikzcd\}/.test(activeBody) && !declaredPackages.has("tikz-cd")) {
      missingPackages.push("tikz-cd");
    }
    if (
      AMSSYMB_COMMAND_RE.test(activeBody)
      && !declaredPackages.has("amssymb")
      && !declaredPackages.has("amsfonts")
    ) {
      missingPackages.push("amssymb");
    }
    let injectedPreamble = missingPackages.map(pkg => `\\usepackage{${pkg}}`).join("");
    if (
      BOLD_MATH_RE.test(activeBody)
      && !source.includes("\\DeclareFontShape{OML}{cmm}{b}{it}")
    ) {
      injectedPreamble += BOLD_MATH_FONT_REMAP;
    }
    if (injectedPreamble) replacements.push({ start: documentStart, end: documentStart, text: injectedPreamble });
  } else {
    collectAxisCircleRewrites(source, 0, source.length, replacements);
  }

  // Apply replacements from back to front so earlier offsets stay valid.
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

function stripLineComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === "%") {
      i = commentEnd(text, i);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function collectAxisCircleRewrites(
  source: string,
  startOffset: number,
  endOffset: number,
  replacements: { start: number; end: number; text: string }[],
): void {
  let axisDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  const depthStack: { braceDepth: number; bracketDepth: number }[] = [];

  for (let i = startOffset; i < endOffset;) {
    const ch = source[i]!;
    if (ch === "%") { i = Math.min(endOffset, commentEnd(source, i)); continue; }
    if (ch === "\\") {
      const cmd = /^\\([a-zA-Z@]+|[^\r\n])/.exec(source.slice(i, endOffset));
      if (!cmd) { i++; continue; }
      const name = cmd[1]!;
      if (name === "verb") {
        const delim = source[i + cmd[0].length];
        if (delim && i + cmd[0].length < endOffset) {
          const close = source.indexOf(delim, i + cmd[0].length + 1);
          i = close >= 0 && close < endOffset ? close + 1 : endOffset;
          continue;
        }
      }
      if (name === "begin") {
        const arg = group(source, whitespace(source, i + cmd[0].length), "{", "}");
        if (arg && arg.end <= endOffset && PGFPLOTS_AXIS_ENVS.has(arg.value)) {
          depthStack.push({ braceDepth, bracketDepth });
          axisDepth++;
          braceDepth = 0;
          bracketDepth = 0;
          i = arg.end;
          continue;
        }
      } else if (name === "end") {
        const arg = group(source, whitespace(source, i + cmd[0].length), "{", "}");
        if (arg && arg.end <= endOffset && PGFPLOTS_AXIS_ENVS.has(arg.value) && axisDepth > 0) {
          axisDepth--;
          const prev = depthStack.pop();
          braceDepth = prev?.braceDepth ?? 0;
          bracketDepth = prev?.bracketDepth ?? 0;
          i = arg.end;
          continue;
        }
      }
      i += cmd[0].length;
      continue;
    }

    if (axisDepth > 0) {
      if (ch === "{") { braceDepth++; i++; continue; }
      if (ch === "}") { if (braceDepth > 0) braceDepth--; i++; continue; }
      if (braceDepth === 0) {
        if (ch === "[") { bracketDepth++; i++; continue; }
        if (ch === "]") { if (bracketDepth > 0) bracketDepth--; i++; continue; }
      }
      if (braceDepth === 0 && bracketDepth === 0 && (ch === "c" || ch === "e")) {
        const prev = i > 0 ? source[i - 1]! : "";
        if (!/[a-zA-Z@\\]/.test(prev)) {
          const kwMatch = /^(circle|ellipse)(?=[ \t]*\()/.exec(source.slice(i, endOffset));
          if (kwMatch) {
            const keyword = kwMatch[1]!;
            let parenStart = i + keyword.length;
            while (parenStart < endOffset && (source[parenStart] === " " || source[parenStart] === "\t")) parenStart++;
            const arg = group(source, parenStart, "(", ")");
            if (arg && arg.end <= endOffset && !/[\r\n=,]/.test(arg.value)) {
              const inner = arg.value.trim();
              if (inner.length > 0) {
                const andMatch = /^(.+?)\s+and\s+(.+)$/.exec(inner);
                if (andMatch) {
                  replacements.push({
                    start: parenStart,
                    end: arg.end,
                    text: `[x radius=${andMatch[1]!.trim()}, y radius=${andMatch[2]!.trim()}]`,
                  });
                  i = arg.end;
                  continue;
                }
                if (keyword === "circle") {
                  replacements.push({
                    start: parenStart,
                    end: arg.end,
                    text: `[radius=${inner}]`,
                  });
                  i = arg.end;
                  continue;
                }
              }
            }
          }
        }
      }
    }
    i++;
  }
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
