'use strict';

// Conservative identity for saved/candidate questions. Only typographic
// aliases, safe Markdown/LaTeX formatting, and exact math-symbol spellings
// are normalized; words, numbers, case, and distinct operators stay intact so
// genuinely different questions never collapse.

const SUPERSCRIPTS = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁼': '=', '⁽': '(', '⁾': ')', 'ⁿ': 'n',
};
const SUBSCRIPTS = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '₊': '+', '₋': '-', '₌': '=', '₍': '(', '₎': ')',
  'ₐ': 'a', 'ₑ': 'e', 'ₒ': 'o', 'ₓ': 'x', 'ₕ': 'h', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm', 'ₙ': 'n', 'ₚ': 'p', 'ₛ': 's', 'ₜ': 't',
};

const SUPERSCRIPT_RUN = /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ]+/g;
const SUBSCRIPT_RUN = /[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+/g;
const ACCENTED_SCRIPT = run => [...run].map(ch => SUPERSCRIPTS[ch] ?? ch).join('');
const SUBSCRIPT_SCRIPT = run => [...run].map(ch => SUBSCRIPTS[ch] ?? ch).join('');

const TEX_ALIASES = [
  [/\\leftrightarrow(?![a-zA-Z])/g, '<->'],
  [/\\Leftrightarrow(?![a-zA-Z])/g, '<=>'],
  [/\\longrightarrow(?![a-zA-Z])/g, '->'],
  [/\\longleftarrow(?![a-zA-Z])/g, '<-'],
  [/\\Rightarrow(?![a-zA-Z])/g, '=>'],
  [/\\Leftarrow(?![a-zA-Z])/g, '<='],
  [/\\rightarrow(?![a-zA-Z])/g, '->'],
  [/\\leftarrow(?![a-zA-Z])/g, '<-'],
  [/\\[dtc]?frac(?![a-zA-Z])/g, '\\frac'],
  [/\\leq(?![a-zA-Z])/g, '<='],
  [/\\le(?![a-zA-Z])/g, '<='],
  [/\\geq(?![a-zA-Z])/g, '>='],
  [/\\ge(?![a-zA-Z])/g, '>='],
  [/\\neq(?![a-zA-Z])/g, '!='],
  [/\\ne(?![a-zA-Z])/g, '!='],
  [/\\approx(?![a-zA-Z])/g, '~='],
  [/\\times(?![a-zA-Z])/g, '*'],
  [/\\cdot(?![a-zA-Z])/g, '*'],
  [/\\div(?![a-zA-Z])/g, '/'],
  [/\\pm(?![a-zA-Z])/g, '+-'],
  [/\\mp(?![a-zA-Z])/g, '-+'],
  [/\\to(?![a-zA-Z])/g, '->'],
  [/\\infty(?![a-zA-Z])/g, 'infinity'],
  [/\^?\\circ(?![a-zA-Z])/g, '°'],
  [/\\left(?![a-zA-Z])/g, ''],
  [/\\right(?![a-zA-Z])/g, ''],
  [/\\qquad(?![a-zA-Z])/g, ' '],
  [/\\quad(?![a-zA-Z])/g, ' '],
  [/\\[,;: ]/g, ' '],
  [/\\!/g, ' '],
  [/\\%/g, '%'],
];

const OPERATOR_CHARS = '?!.,;:()[]{}+-*/=<>^_|%~&\'"$#@\\';
const escapeCharClass = chars => [...chars].map(ch => /[\\\]^-]/.test(ch) ? `\\${ch}` : ch).join('');
const OPERATOR_CLASS = escapeCharClass(OPERATOR_CHARS);
const SPACE_BEFORE_OPERATOR = new RegExp(` +([${OPERATOR_CLASS}])`, 'g');
const SPACE_AFTER_OPERATOR = new RegExp(`([${OPERATOR_CLASS}]) +`, 'g');

function canonicalQuestion(input) {
  if (typeof input !== 'string') return '';
  let text = input.replace(/\r\n?/g, '\n').normalize('NFC');
  text = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  text = text.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
  // Keep a literal escaped dollar out of Markdown/math delimiter handling.
  text = text.replace(/\\\$/g, '\uE000');

  // Typographic punctuation and safe math-sign aliases.
  text = text.replace(/[‘’‚‛′]/g, "'").replace(/[“”„‟″]/g, '"').replace(/[«»]/g, '"');
  text = text.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-');
  text = text.replace(/…/g, '...').replace(/。/g, '.').replace(/、/g, ',');
  text = text.replace(/[？]/g, '?').replace(/[！]/g, '!').replace(/[，]/g, ',')
    .replace(/[；]/g, ';').replace(/[：]/g, ':').replace(/[（]/g, '(').replace(/[）]/g, ')')
    .replace(/[［]/g, '[').replace(/[］]/g, ']').replace(/[｛]/g, '{').replace(/[｝]/g, '}')
    .replace(/[＋]/g, '+').replace(/[－]/g, '-').replace(/[＝]/g, '=').replace(/[＜]/g, '<')
    .replace(/[＞]/g, '>').replace(/[／]/g, '/').replace(/[＊]/g, '*').replace(/[＿]/g, '_')
    .replace(/[＾]/g, '^').replace(/[％]/g, '%').replace(/[＄]/g, '$').replace(/[＼]/g, '\\')
    .replace(/[｜]/g, '|').replace(/[～]/g, '~');
  text = text.replace(/[×✕✖⨯]/g, '*').replace(/[·⋅∙]/g, '*');
  text = text.replace(/[÷∕⁄]/g, '/');
  text = text.replace(/≤/g, '<=').replace(/≦/g, '<=').replace(/≥/g, '>=').replace(/≧/g, '>=')
    .replace(/≠/g, '!=').replace(/≈/g, '~=').replace(/→/g, '->').replace(/←/g, '<-')
    .replace(/↔/g, '<->').replace(/⇒/g, '=>').replace(/⇐/g, '<=').replace(/⇔/g, '<=>')
    .replace(/±/g, '+-').replace(/∓/g, '-+');
  text = text.replace(/\+[ \t]*\/[ \t]*-/g, '+-').replace(/-[ \t]*\/[ \t]*\+/g, '-+');
  text = text.replace(SUPERSCRIPT_RUN, run => `^${ACCENTED_SCRIPT(run)}`);
  text = text.replace(SUBSCRIPT_RUN, run => `_${SUBSCRIPT_SCRIPT(run)}`);

  // Markdown math delimiters are formatting; escaped dollars were protected.
  text = text.replace(/\\\(/g, '').replace(/\\\)/g, '');
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, '$1');
  text = text.replace(/\$([^$\n]+?)\$/g, (match, inner) => {
    // Currency spans such as "$5 and $10" are not math delimiters.
    if (/^\s*\d+(?:[.,]\d+)?\s*(?:and|or|to|plus|minus)\s*$/i.test(inner)) return match;
    return inner;
  });
  text = text.replace(/\uE000/g, '$');

  // Safe LaTeX aliases and formatting commands.
  for (const [pattern, replacement] of TEX_ALIASES) text = text.replace(pattern, replacement);
  text = text.replace(/\\\\(?=\s|$)/g, ' ');
  text = text.replace(/\^\s*\{\s*([^{}]*?)\s*\}/g, '^$1');
  text = text.replace(/_\s*\{\s*([^{}]*?)\s*\}/g, '_$1');
  text = text.replace(/\\([a-zA-Z]+)[ \t]+(?=\{)/g, '\\$1');

  // Markdown emphasis/code delimiters do not change the question itself.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]*[*+-][ \t]+/gm, '- ');
  text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1');
  text = text.replace(/__(?=\S)([\s\S]*?\S)__/g, '$1');
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
  text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2');
  text = text.replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1$2');
  text = text.replace(/``+([\s\S]*?)``+/g, '$1').replace(/`([^`\n]+)`/g, '$1');

  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(SPACE_BEFORE_OPERATOR, '$1').replace(SPACE_AFTER_OPERATOR, '$1');
  // Trailing sentence punctuation is presentational, not part of the question.
  text = text.replace(/[.!?,;:]+$/g, '').trim();
  return text;
}

module.exports = { canonicalQuestion };
