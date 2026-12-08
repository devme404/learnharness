import test from "node:test";
import assert from "node:assert/strict";
import { prepareTexSource } from "../src/tex-source.ts";

const body = String.raw`\begin{document}\begin{tikzpicture}\node {$F_{\text{applied}}$};\end{tikzpicture}\end{document}`;
const amsmath = String.raw`\usepackage{amsmath}`;

test("compilation supplies amsmath after authored packages, preserving original source and package options", () => {
  for (const preamble of ["", String.raw`\usepackage{tikz}`, String.raw`\usepackage[fleqn]{amsmath}`, String.raw`\usepackage{tikz,amsmath}`, String.raw`\usepackage{mathtools}`]) {
    const source = preamble + "\n" + body;
    assert.equal(prepareTexSource(source), preamble + "\n" + amsmath + body);
    assert.equal(source, preamble + "\n" + body);
  }
});

test("redundant standalone/article class and legacy style declarations are blanked only in the compilation preamble", () => {
  for (const declaration of [String.raw`\documentclass{standalone}`, String.raw`\documentclass[12pt]{article}`, String.raw`\documentclass{article}[2020/01/01]`, String.raw`\documentstyle[tikz]{article}`,
    "\\documentclass % wrapper\n [key={]}] % options\r\n {standalone}"]) {
    const source = declaration + "\n" + body;
    assert.equal(prepareTexSource(source), declaration.replace(/[^\r\n]/g, " ") + "\n" + amsmath + body);
    assert.equal(prepareTexSource(source).split(/\r\n|[\r\n]/).length, source.split(/\r\n|[\r\n]/).length);
  }
  const source = String.raw`\documentclass{standalone}\documentstyle{article}` + body;
  assert.equal(prepareTexSource(source), " ".repeat(source.length - body.length) + amsmath + body);
});

test("comments, escaped commands, grouped macro bodies and the actual document body are not rewritten", () => {
  const preamble = String.raw`% \documentclass{article} \begin{document}
\newcommand{\sample}{\documentclass{book}\begin{document}}
\newcommand{\example}[1][\documentclass{book}\begin{document}]{#1}
\renewcommand*\documentclass[1]{#1}
\\documentclass{report}
\usepackage{tikz} % \documentstyle{article}
`;
  const document = String.raw`\begin{document}\verb|\documentclass{article}|\end{document}`;
  assert.equal(prepareTexSource(preamble + document), preamble + amsmath + document);
  const commented = "% no document\n% \\begin{document}\n";
  assert.equal(prepareTexSource(commented), commented);
  const escapedPercent = String.raw`\%` + body;
  assert.equal(prepareTexSource(escapedPercent), String.raw`\%` + amsmath + body);
});

test("malformed declarations and token-changing primitives are left for honest TeX diagnostics", () => {
  for (const source of [String.raw`\documentclass[12pt{article}` + body, String.raw`\documentclass{article` + body,
    String.raw`\catcode` + body, String.raw`\def\wrapper{\documentclass{article}}` + body,
    String.raw`\let\wrapper\documentclass{article}` + body, String.raw`\string\documentclass{article}` + body,
    String.raw`\begin{verbatim}\documentclass{article}` + body, "{" + body]) {
    assert.equal(prepareTexSource(source), source);
  }
});

function lineCount(text: string): number {
  return text.split(/\r\n|[\r\n]/).length;
}

test("prepareTexSource downgrades pgfplots compat>=1.17/newest to 1.16 while preserving line counts", () => {
  for (const compat of ["1.17", "1.18", "1.19", "1.20", "newest"]) {
    const source = [
      String.raw`\usepackage{pgfplots}`,
      `\\pgfplotsset{compat=${compat}, width=8cm}`,
      String.raw`\begin{document}`,
      String.raw`\begin{tikzpicture}\begin{axis}\addplot {x^2};\end{axis}\end{tikzpicture}`,
      String.raw`\end{document}`,
    ].join("\n");
    const prepared = prepareTexSource(source);
    assert.match(prepared, /\\pgfplotsset\{compat=1\.16, width=8cm\}/);
    assert.equal(lineCount(prepared), lineCount(source));
  }
  const commented = "% \\pgfplotsset{compat=1.19}\n\\pgfplotsset{compat=1.16}\n\\begin{document}\\end{document}";
  assert.match(prepareTexSource(commented), /% \\pgfplotsset\{compat=1\.19\}/);
});

test("prepareTexSource strips outermost display math \\[...\\] and $$...$$ around diagram without changing line numbers", () => {
  const bracketSource = [
    String.raw`\usepackage{tikz}`,
    String.raw`\begin{document}`,
    String.raw`\[`,
    String.raw`\begin{tikzpicture}`,
    String.raw`\node {$a + b$};`,
    String.raw`\end{tikzpicture}`,
    String.raw`\]`,
    String.raw`\end{document}`,
  ].join("\n");
  const bracketPrepared = prepareTexSource(bracketSource);
  assert.equal(lineCount(bracketPrepared), lineCount(bracketSource));
  assert.match(bracketPrepared, /\\node \{\$a \+ b\$\};/);
  assert.equal(/\\\[|\\\]/.test(bracketPrepared), false);

  const dollarSource = String.raw`\usepackage{tikz}\begin{document}$$\begin{tikzcd} A \arrow[r] & B \end{tikzcd}$$\end{document}`;
  const dollarPrepared = prepareTexSource(dollarSource);
  assert.equal(/\$\$/.test(dollarPrepared), false);
  assert.match(dollarPrepared, /\\usepackage\{tikz-cd\}/);
});

test("prepareTexSource injects missing circuitikz, pgfplots, and tikz-cd packages without duplicates", () => {
  const circuit = String.raw`\begin{document}\begin{circuitikz}\draw (0,0) to[R] (2,0);\end{circuitikz}\end{document}`;
  assert.equal(
    prepareTexSource(circuit),
    String.raw`\usepackage{circuitikz}\usepackage{amsmath}` + circuit,
  );

  const plot = "\\pgfplotsset{compat=1.18}\n\\begin{document}\\begin{axis}\\end{axis}\\end{document}";
  const preparedPlot = prepareTexSource(plot);
  assert.match(preparedPlot, /\\pgfplotsset\{compat=1\.16\}/);
  assert.match(preparedPlot, /\\usepackage\{pgfplots\}\\usepackage\{amsmath\}\\begin\{document\}/);

  const alreadyLoaded = "\\usepackage{tikz, circuitikz}\n" + circuit;
  assert.equal(
    prepareTexSource(alreadyLoaded),
    "\\usepackage{tikz, circuitikz}\n\\usepackage{amsmath}" + circuit,
  );
});
