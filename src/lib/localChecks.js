import { crossCheckCitations } from "./citationMatch.js";
import { checkGuidelineCompliance } from "./guidelineCheck.js";
import { findSensitiveText } from "./privacy.js";
import { referenceDate } from "./referenceDate.js";
import {
  analyzeSections,
  classifySectionRole,
  findHeadingNumberJumps,
  findMissingDesignElements,
  findUnresolvedQuestions,
} from "./structureAnalysis.js";

function result({
  category,
  severity = "warning",
  location,
  section = null,
  paragraphId = null,
  groupKey = null,
  title,
  original,
  suggestion,
  reason,
  ranges,
}) {
  return {
    id: crypto.randomUUID(),
    category,
    severity,
    location,
    section,
    paragraphId,
    groupKey: groupKey || `${category}::${title}`,
    title,
    original,
    suggestion,
    reason,
    // original内で強調表示する文字位置 [[開始, 終了], ...]
    ranges,
  };
}

function buildSectionMap(document) {
  const map = new Map();
  for (const section of document.sections ?? []) {
    if (section.heading === "本文") continue;
    for (const paragraph of section.paragraphs) {
      map.set(paragraph.id, section.heading);
    }
  }
  return map;
}

function paragraphLocation(paragraph, sectionMap) {
  const base = `本文 ${paragraph.index}段落`;
  const heading = sectionMap?.get(paragraph.id);
  return heading ? `${heading} ＞ ${base}` : base;
}

function paragraphSection(paragraph, sectionMap) {
  return sectionMap?.get(paragraph.id) ?? null;
}

const sentenceSegmenter = typeof Intl !== "undefined" && Intl.Segmenter
  ? new Intl.Segmenter("ja", { granularity: "sentence" })
  : null;

function splitSentences(text) {
  if (sentenceSegmenter) {
    return [...sentenceSegmenter.segment(text)]
      .map(({ segment }) => segment.trim())
      .filter(Boolean);
  }
  return text.match(/[^。！？!?]+[。！？!?]?/g)?.map((sentence) => sentence.trim()).filter(Boolean) ?? [];
}

function textForLengthCheck(sentence) {
  return sentence
    .replace(/「[^」]*」/g, "")
    .replace(/『[^』]*』/g, "")
    .replace(/（[^）]*(?:19|20)\d{2}[^）]*）/g, "")
    .replace(/\([^)]*(?:19|20)\d{2}[^)]*\)/g, "")
    .replace(/\s+/g, "");
}

function isStructurallyLong(sentence) {
  const effectiveText = textForLengthCheck(sentence);
  const statisticalPattern =
    /尺度|適合度|信頼性係数|妥当性|因子負荷|相関係数|回帰係数|平均値|標準偏差|媒介分析|間接効果|信頼区間|RMSEA|CFI|TLI|SRMR|AIC|BIC|Cronbach|χ[²2]?|カイ二乗|CI|p\s*[<=>]|[bβrtrF]\s*(?:\([^)]*\))?\s*=|α\s*=/i;
  const scaleDescriptionPattern =
    /調査に用いる変数|用いる変数|採用した|尺度|下位尺度|構成概念|因子モデル|ブランド経験|ブランド態度|ロイヤルティ|適合度/i;
  const numericExpressions =
    effectiveText.match(/(?:\d+(?:\.\d+)?%?|[αβχ²]|b|r|p|CI|RMSEA|CFI|TLI|SRMR)\s*[=<>]?\s*-?\d*(?:\.\d+)?/gi) ??
    [];
  if (statisticalPattern.test(effectiveText) && numericExpressions.length >= 3) {
    return false;
  }
  const parentheticalTermCount = (sentence.match(/[（(][A-Za-z][^）)]{1,40}[）)]/g) ?? [])
    .length;
  const citationCount = (sentence.match(/(?:19|20)\d{2}/g) ?? []).length;
  if (
    scaleDescriptionPattern.test(sentence) &&
    (parentheticalTermCount >= 2 || citationCount >= 2 || numericExpressions.length >= 2)
  ) {
    return false;
  }
  const punctuationCount = (effectiveText.match(/[、，,；;]/g) ?? []).length;
  const connectiveCount = (
    effectiveText.match(/ため|ので|しかし|一方|また|さらに|および|ならびに|ことから|ことにより/g) ?? []
  ).length;

  return (
    effectiveText.length >= 180 ||
    (effectiveText.length >= 145 && punctuationCount >= 4) ||
    (effectiveText.length >= 135 && punctuationCount >= 3 && connectiveCount >= 2)
  );
}

const JAPANESE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々]/u;

// 日本語の地の文で読点として使われている半角カンマの位置を返す。
// （）や () の中は出典表記（例：(Brakus, 2008)）であることが多いため対象外とする。
function japaneseAsciiCommaRanges(text) {
  const ranges = [];
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "（" || character === "(") depth += 1;
    else if (character === "）" || character === ")") depth = Math.max(0, depth - 1);
    else if (character === "," && depth === 0) {
      const previous = text[index - 1] ?? "";
      const nextIndex = text[index + 1] === " " ? index + 2 : index + 1;
      const next = text[nextIndex] ?? "";
      if (JAPANESE_CHAR.test(previous) || JAPANESE_CHAR.test(next)) {
        ranges.push([index, index + 1]);
      }
    }
  }
  return ranges;
}

function isBulletLikeParagraph(text) {
  return /^\s*[・●■◆\-－]/.test(text);
}

function isCaptionParagraph(paragraph) {
  return /caption|キャプション|図表番号/i.test(
    `${paragraph.styleId ?? ""} ${paragraph.styleName ?? ""}`,
  );
}

const POLITE_SENTENCE = /(です|ます|でした|ました|ません|でしょう)(?:ね|よ)?[。！？!?」）)]*$/;
const PLAIN_SENTENCE =
  /(だ|である|だった|であった|ではない|する|した|される|された|となる|となった|といえる|示す|示した|認められる|考えられる)[。！？!?」）)]*$/;

function isPoliteSentence(sentence) {
  return POLITE_SENTENCE.test(sentence.trim());
}

function isPlainSentence(sentence) {
  return PLAIN_SENTENCE.test(sentence.trim());
}

// 「」内の引用文は文体判定から除外する
function withoutQuotes(text) {
  return text
    .replace(/「[^」]*」/g, "")
    .replace(/『[^』]*』/g, "")
    .replace(/[“"][^”"]*[”"]/g, "");
}

function checkStyleMixture(document, sectionMap, options = {}) {
  const politeHits = [];
  const plainHits = [];
  for (const paragraph of document.paragraphs) {
    if (
      !paragraph.text ||
      paragraph.isHeading ||
      isCaptionParagraph(paragraph) ||
      isBulletLikeParagraph(paragraph.text)
    ) {
      continue;
    }
    for (const sentence of splitSentences(withoutQuotes(paragraph.text))) {
      if (sentence.length < 8) continue;
      if (isPoliteSentence(sentence)) politeHits.push({ paragraph, sentence });
      else if (isPlainSentence(sentence)) plainHits.push({ paragraph, sentence });
    }
  }

  const preferred = options.preferredStyle;
  if (preferred === "plain" && politeHits.length > 0) {
    return politeHits.slice(0, 5).map(({ paragraph, sentence }) =>
      result({
        category: "誤字脱字・文章表現",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        paragraphId: paragraph.id,
        groupKey: "writing::style-preference",
        title: "指定文体（である調）と異なる表現",
        original: sentence,
        suggestion: `提出要件で「である調」が指定されていますが、「です・ます調」の文が${politeHits.length}件見つかりました。`,
        reason: "指定した文体と異なる文を最大5件表示しています。",
      }),
    );
  }
  if (preferred === "polite" && plainHits.length > 0) {
    return plainHits.slice(0, 5).map(({ paragraph, sentence }) =>
      result({
        category: "誤字脱字・文章表現",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        paragraphId: paragraph.id,
        groupKey: "writing::style-preference",
        title: "指定文体（です・ます調）と異なる表現",
        original: sentence,
        suggestion: `提出要件で「です・ます調」が指定されていますが、「である調」の文が${plainHits.length}件見つかりました。`,
        reason: "指定した文体と異なる文を最大5件表示しています。",
      }),
    );
  }

  if (politeHits.length < 3 || plainHits.length < 3) return [];

  const minority = politeHits.length <= plainHits.length ? politeHits : plainHits;
  const minorityLabel = minority === politeHits ? "です・ます調" : "である調";
  return minority.slice(0, 5).map(({ paragraph, sentence }) =>
    result({
      category: "誤字脱字・文章表現",
      location: paragraphLocation(paragraph, sectionMap),
      section: paragraphSection(paragraph, sectionMap),
      paragraphId: paragraph.id,
      groupKey: "writing::style-mixture",
      title: "文体の混在（です・ます／である）",
      original: sentence,
      suggestion: `文書内で「です・ます調」${politeHits.length}文と「である調」${plainHits.length}文が混在しています。研究室の指定に合わせてどちらかへ統一してください。`,
      reason: `少数派の${minorityLabel}の文を最大5件表示しています。どちらかに統一されている場合、この指摘は表示されません。`,
    }),
  );
}

// 句読点スタイル（、。 vs ，．）の混在・指定違反チェック
function checkPunctuationConsistency(document, sectionMap, options = {}) {
  const tenHits = [];
  const fullCommaHits = [];
  const maruHits = [];
  const fullPeriodHits = [];

  for (const paragraph of document.paragraphs) {
    if (!paragraph.text || paragraph.isHeading || isCaptionParagraph(paragraph)) continue;
    for (const match of paragraph.text.matchAll(/、/g)) {
      tenHits.push({ paragraph, index: match.index });
    }
    for (const match of paragraph.text.matchAll(/，/g)) {
      fullCommaHits.push({ paragraph, index: match.index });
    }
    for (const match of paragraph.text.matchAll(/。/g)) {
      maruHits.push({ paragraph, index: match.index });
    }
    // 日本語文字の直後にある全角ピリオドのみを句点として扱う
    for (const match of paragraph.text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}」』）)]．/gu)) {
      fullPeriodHits.push({ paragraph, index: match.index + 1 });
    }
  }

  const findings = [];
  const preferred = options.preferredPunctuation;

  if (preferred === "ten-maru") {
    const violations = [...fullCommaHits, ...fullPeriodHits];
    if (violations.length > 0) {
      for (const hit of violations.slice(0, 5)) {
        findings.push(
          result({
            category: "誤字脱字・文章表現",
            location: paragraphLocation(hit.paragraph, sectionMap),
            section: paragraphSection(hit.paragraph, sectionMap),
            groupKey: "writing::punctuation-style",
            title: "指定句読点（「、」「。」）と異なる表記",
            original: hit.paragraph.text,
            suggestion: `提出要件で「、」「。」が指定されていますが、「，」「．」が${violations.length}か所見つかりました。Wordの置換（Ctrl+H）で統一できます。`,
            reason: "該当箇所を最大5件表示しています。",
            ranges: [[hit.index, hit.index + 1]],
          }),
        );
      }
      return findings;
    }
  } else if (preferred === "comma-period") {
    const violations = [...tenHits, ...maruHits];
    if (violations.length > 0) {
      for (const hit of violations.slice(0, 5)) {
        findings.push(
          result({
            category: "誤字脱字・文章表現",
            location: paragraphLocation(hit.paragraph, sectionMap),
            section: paragraphSection(hit.paragraph, sectionMap),
            groupKey: "writing::punctuation-style",
            title: "指定句読点（「，」「．」）と異なる表記",
            original: hit.paragraph.text,
            suggestion: `提出要件で「，」「．」が指定されていますが、「、」「。」が${violations.length}か所見つかりました。Wordの置換（Ctrl+H）で統一できます。`,
            reason: "該当箇所を最大5件表示しています。",
            ranges: [[hit.index, hit.index + 1]],
          }),
        );
      }
      return findings;
    }
  }

  if (tenHits.length >= 3 && fullCommaHits.length >= 3) {
    const minority = tenHits.length <= fullCommaHits.length ? tenHits : fullCommaHits;
    const minorityMark = minority === tenHits ? "、" : "，";
    const seen = new Set();
    for (const hit of minority) {
      if (seen.has(hit.paragraph.id)) continue;
      seen.add(hit.paragraph.id);
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          location: paragraphLocation(hit.paragraph, sectionMap),
          section: paragraphSection(hit.paragraph, sectionMap),
          groupKey: "writing::punctuation-comma-mix",
          title: "読点の混在（「、」と「，」）",
          original: hit.paragraph.text,
          suggestion: `文書内で「、」${tenHits.length}か所と「，」${fullCommaHits.length}か所が混在しています。研究室の指定に合わせて統一してください。`,
          reason: `少数派の「${minorityMark}」を含む段落を最大5件表示しています。`,
          ranges: [[hit.index, hit.index + 1]],
        }),
      );
      if (seen.size >= 5) break;
    }
  }

  if (maruHits.length >= 3 && fullPeriodHits.length >= 3) {
    const minority = maruHits.length <= fullPeriodHits.length ? maruHits : fullPeriodHits;
    const minorityMark = minority === maruHits ? "。" : "．";
    const seen = new Set();
    for (const hit of minority) {
      if (seen.has(hit.paragraph.id)) continue;
      seen.add(hit.paragraph.id);
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          location: paragraphLocation(hit.paragraph, sectionMap),
          section: paragraphSection(hit.paragraph, sectionMap),
          groupKey: "writing::punctuation-period-mix",
          title: "句点の混在（「。」と「．」）",
          original: hit.paragraph.text,
          suggestion: `文書内で「。」${maruHits.length}か所と「．」${fullPeriodHits.length}か所が混在しています。研究室の指定に合わせて統一してください。`,
          reason: `少数派の「${minorityMark}」を含む段落を最大5件表示しています。`,
          ranges: [[hit.index, hit.index + 1]],
        }),
      );
      if (seen.size >= 5) break;
    }
  }

  return findings;
}

// 未完成メモ・仮文言の消し忘れ検出
const DRAFT_PLACEHOLDER_PATTERN =
  /(?:\b(?:TODO|FIXME|TBD|XXX)\b|〇〇|○○|[（(]仮[）)]|【\s*要確認\s*】|要確認|あとで書く|後で書く|ここに[^。]{0,12}(?:書く|入れる|追記)|？？|\?\?\?)/gi;

function checkDraftPlaceholders(document, sectionMap) {
  const findings = [];
  for (const paragraph of document.paragraphs) {
    if (!paragraph.text) continue;
    const matches = [...paragraph.text.matchAll(DRAFT_PLACEHOLDER_PATTERN)];
    if (matches.length === 0) continue;
    const ranges = matches.map((m) => [m.index, m.index + m[0].length]);
    const labels = [...new Set(matches.map((m) => m[0]))].join("・");
    findings.push(
      result({
        category: "誤字脱字・文章表現",
        severity: "important",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        groupKey: "writing::draft-placeholder",
        title: `未完成箇所・メモの消し忘れ候補（「${labels}」）`,
        original: paragraph.text,
        suggestion: "執筆途中のメモや仮の伏せ字が残っていないか確認し、本文を整えてください。",
        reason: "提出版に仮表記や作業メモが残ると大きな減点要因になります。意図的な匿名表記であれば無視してください。",
        ranges,
      }),
    );
    if (findings.length >= 10) break;
  }
  return findings;
}

// 括弧の対応崩れ・半角全角の不一致
const MIXED_BRACKET_PATTERN = /（[^（）()]{1,80}\)|\([^（）()]{1,80}）/g;

function checkBrackets(document, sectionMap) {
  const findings = [];
  for (const paragraph of document.paragraphs) {
    if (!paragraph.text || paragraph.isHeading) continue;
    const text = paragraph.text;

    const mixedMatches = [...text.matchAll(MIXED_BRACKET_PATTERN)];
    if (mixedMatches.length > 0) {
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::bracket-mismatch",
          title: "括弧の全角・半角が不一致です",
          original: text,
          suggestion: "開き括弧と閉じ括弧の全角・半角を揃えてください（例：（…）または (…)）。",
          reason: "赤く表示した箇所で、全角と半角の括弧が対になっています。",
          ranges: mixedMatches.map((m) => [m.index, m.index + m[0].length]),
        }),
      );
      if (findings.length >= 5) break;
      continue;
    }

    // 箇条書きの "1)" "a)" のような先頭番号を除いて開き・閉じの数を比較
    const withoutListMarker = text.replace(/^\s*(?:\d+|[a-zA-Z]|[ア-ン])[）)]/, "");
    const pairs = [
      ["「", "」"],
      ["『", "』"],
      ["（", "）"],
    ];
    for (const [open, close] of pairs) {
      const openCount = (withoutListMarker.match(new RegExp(escapeRegExp(open), "g")) ?? []).length;
      const closeCount = (withoutListMarker.match(new RegExp(escapeRegExp(close), "g")) ?? []).length;
      if (openCount !== closeCount) {
        findings.push(
          result({
            category: "誤字脱字・文章表現",
            location: paragraphLocation(paragraph, sectionMap),
            section: paragraphSection(paragraph, sectionMap),
            groupKey: "writing::bracket-unclosed",
            title: `括弧「${open}${close}」の閉じ忘れ・対応崩れの可能性`,
            original: text,
            suggestion: `段落内で「${open}」が${openCount}個、「${close}」が${closeCount}個あります。閉じ忘れや余分な括弧がないか確認してください。`,
            reason: "複数段落にまたがる引用などの場合は無視してください。",
          }),
        );
        break;
      }
    }
    if (findings.length >= 5) break;
  }
  return findings;
}

// 口語・話し言葉表現の検出（引用外）
const COLLOQUIAL_PATTERN =
  /(?:やっぱり|すごく|めっちゃ|めちゃめちゃ|ちゃんと|とてもすごく|〜とか|[ぁ-んァ-ヶ一-龥]ちゃう|じゃない(?:か|と|ので|です|だ)|(?:^|[。！？]\s*)(?:なので|だけど|でも)[、，])/;

function checkColloquialLanguage(document, sectionMap) {
  const findings = [];
  for (const paragraph of document.paragraphs) {
    if (!paragraph.text || paragraph.isHeading || isCaptionParagraph(paragraph)) continue;
    for (const sentence of splitSentences(paragraph.text)) {
      const prose = withoutQuotes(sentence);
      const match = prose.match(COLLOQUIAL_PATTERN);
      if (!match) continue;
      const token = match[0].replace(/^[。！？\s]+/, "");
      const indexInOriginal = sentence.indexOf(token);
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::colloquial",
          title: `話し言葉・口語表現の可能性（「${token}」）`,
          original: sentence,
          suggestion: "論文の地の文では、書き言葉（例：「したがって」「しかし」「非常に」「〜ではない」）へ言い換えられないか確認してください。",
          reason: "引用部分（「」内）を除いて検出しています。インタビュー発話の要約など意図的な場合は無視してください。",
          ranges: indexInOriginal >= 0 ? [[indexInOriginal, indexInOriginal + token.length]] : undefined,
        }),
      );
      break;
    }
    if (findings.length >= 5) break;
  }
  return findings;
}

// 同一文書内に両方の表記が現れた場合だけ指摘するペア
const VARIANT_PAIRS = [
  ["行う", "行なう"],
  ["表す", "表わす"],
  ["現れる", "現われる"],
  ["サーバー", "サーバ"],
  ["コンピューター", "コンピュータ"],
  ["ユーザー", "ユーザ"],
  ["ブラウザー", "ブラウザ"],
  ["インタビュー", "インタヴュー"],
  ["問い合わせ", "問合せ"],
  ["取り組み", "取組み"],
  ["および", "及び"],
  ["ならびに", "並びに"],
  ["さらに", "更に"],
  ["ただし", "但し"],
  ["すなわち", "即ち"],
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countVariant(text, word, sibling) {
  // 「サーバ」のように相手表記の前方部分と重なる語は、後続の文字を除外して数える
  const pattern = sibling.startsWith(word)
    ? new RegExp(`${escapeRegExp(word)}(?!${escapeRegExp(sibling.slice(word.length, word.length + 1))})`, "g")
    : new RegExp(escapeRegExp(word), "g");
  return (text.match(pattern) ?? []).length;
}

function checkVariantSpelling(fullText) {
  const findings = [];
  for (const [first, second] of VARIANT_PAIRS) {
    const firstCount = countVariant(fullText, first, second);
    const secondCount = countVariant(fullText, second, first);
    if (firstCount > 0 && secondCount > 0) {
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          severity: "info",
          location: "文書全体",
          groupKey: "writing::variant-spelling",
          title: `表記ゆれ：「${first}」と「${second}」`,
          original: `「${first}」${firstCount}回、「${second}」${secondCount}回が同じ文書内で使われています。`,
          suggestion: "どちらかの表記に統一してください。WordのCtrl+Hですべて置換できます。",
          reason: "同じ語の表記が揺れていると、推敲不足の印象を与えます。どちらが正しいかは研究室の指定に従ってください。",
        }),
      );
    }
  }
  return findings.slice(0, 5);
}

function checkRepeatedSentences(document, sectionMap) {
  const firstOccurrences = new Map();
  const findings = [];
  for (const paragraph of document.paragraphs) {
    if (paragraph.isHeading || isCaptionParagraph(paragraph)) continue;
    for (const sentence of splitSentences(paragraph.text)) {
      if (!/[。！？.!?]$/.test(sentence)) continue;
      const key = sentence.normalize("NFKC").replace(/\s+/g, "");
      if (key.length < 20) continue;
      const first = firstOccurrences.get(key);
      if (!first) {
        firstOccurrences.set(key, { paragraph, reported: false });
        continue;
      }
      if (first.reported) continue;
      first.reported = true;
      const firstLocation = paragraphLocation(first.paragraph, sectionMap);
      findings.push(result({
        category: "誤字脱字・文章表現",
        severity: "info",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        groupKey: "writing::repeated-sentence",
        title: "同じ文が繰り返されています",
        original: sentence,
        suggestion: first.paragraph === paragraph
          ? "同じ段落内に同じ文があります。意図した繰り返しか確認してください。"
          : firstLocation + "にも同じ文があります。両方に記載する必要があるか確認してください。",
        reason: "空白と全角・半角の違いをならし、20文字以上の文を比較しています。",
      }));
    }
  }
  return findings;
}

const EXPLICIT_AUTHOR_OPINION = /(?:^|[、，])\s*(?:私|自分|筆者|著者)は[^。！？!?]{0,20}(?:思う|思います|感じる)(?:[。！？!?]|$)$/;
const SENTENCE_FINAL_OPINION = /と思(?:う|います)[。！？!?]?$/;
const OTHER_PERSON_SUBJECT = /(?:回答者|参加者|対象者|協力者|消費者|利用者|購入者|顧客|ファン|学生|被験者|ユーザー?|人々?)(?:たち)?(?:は|が|も)/;

function checkAuthorOpinion(paragraph, sectionMap) {
  for (const sentence of splitSentences(paragraph.text)) {
    const prose = withoutQuotes(sentence).trim();
    const explicit = EXPLICIT_AUTHOR_OPINION.test(prose);
    if (!explicit && (!SENTENCE_FINAL_OPINION.test(prose) || OTHER_PERSON_SUBJECT.test(prose))) {
      continue;
    }
    return result({
      category: "誤字脱字・文章表現",
      location: paragraphLocation(paragraph, sectionMap),
      section: paragraphSection(paragraph, sectionMap),
      groupKey: "writing::author-opinion",
      title: explicit ? "主観的な表現" : "「思う」の使用",
      original: sentence,
      suggestion: "筆者の判断を述べている場合は、判断の根拠となる資料や分析結果を示してください。",
      reason: "文末が筆者自身の判断として読める箇所を確認しています。",
    });
  }
  return null;
}

function checkWriting(document, sectionMap, options = {}) {
  const findings = [];
  const fullText = document.paragraphs.map((paragraph) => paragraph.text).join("\n");
  let asciiCommaFindings = 0;
  let duplicateFindings = 0;
  let fullwidthFindings = 0;

  findings.push(...checkDraftPlaceholders(document, sectionMap));

  for (const paragraph of document.paragraphs) {
    if (!paragraph.text || paragraph.isHeading) continue;
    const opinion = checkAuthorOpinion(paragraph, sectionMap);
    if (opinion) findings.push(opinion);
    const duplicateMatch = paragraph.text.match(/([のにをがへで])\1(?![ぁ-ん])|、、|。。/);
    if (duplicateFindings < 5 && duplicateMatch) {
      duplicateFindings += 1;
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::duplicate-particle",
          title: `助詞・句読点の重複の可能性（「${duplicateMatch[0]}」）`,
          original: paragraph.text,
          suggestion: `「${duplicateMatch[0]}」の前後を読み直し、書き損じであれば削除してください。`,
          reason: "編集の途中で助詞や句読点が二重に残ることがよくあります。意図的な表記であれば無視してください。",
          ranges: [[duplicateMatch.index, duplicateMatch.index + duplicateMatch[0].length]],
        }),
      );
    }
    const fullwidthRanges = [...paragraph.text.matchAll(/[０-９Ａ-Ｚａ-ｚ]/g)].map((match) => [
      match.index,
      match.index + match[0].length,
    ]);
    if (fullwidthFindings < 3 && /[0-9A-Za-z]/.test(paragraph.text) && fullwidthRanges.length) {
      fullwidthFindings += 1;
      const fullwidthCharacters = [
        ...new Set(fullwidthRanges.map(([start, end]) => paragraph.text.slice(start, end))),
      ].join("・");
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::fullwidth-alnum",
          title: `全角英数字を確認（「${fullwidthCharacters}」を赤色で表示）`,
          original: paragraph.text,
          suggestion:
            "赤く表示した全角英数字を確認してください。日本語の語句として意図的に全角数字を使っている場合は、そのままで問題ありません。",
          reason:
            "同じ段落内に半角英数字もある場合だけ表示しています。全角・半角の混在自体を誤りと断定する指摘ではありません。",
          ranges: fullwidthRanges,
        }),
      );
    }
    const commaRanges =
      asciiCommaFindings < 3 ? japaneseAsciiCommaRanges(paragraph.text) : [];
    if (commaRanges.length > 0) {
      asciiCommaFindings += 1;
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::ascii-comma",
          title: `日本語文中の半角カンマを確認（${commaRanges.length}か所・赤色で表示）`,
          original: paragraph.text,
          suggestion:
            "日本語の文章中の読点は、全角の「，」または「、」へ統一してください（どちらにするかは研究室・提出先の指定に従ってください）。（ ）内の出典表記（例：(Brakus, 2008)）やURL内の半角カンマはそのままで問題ありません。",
          reason:
            "赤く表示した箇所が該当する半角カンマです。（ ）内の出典表記は検出対象から除外しています。教員コメントでは、日本語本文中のカンマを全角に統一する指摘が複数見られました。",
          ranges: commaRanges,
        }),
      );
    }
    const longSentences = splitSentences(paragraph.text).filter(isStructurallyLong);
    for (const sentence of longSentences) {
      findings.push(
        result({
          category: "誤字脱字・文章表現",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "writing::long-sentence",
          title: "一文の構造が複雑な可能性",
          original: sentence,
          suggestion:
            "引用表記や直接引用は保ったまま、主張・根拠・補足を分けられるか確認してください。",
          reason:
            "引用部分と（筆者，年）の表記を除いた長さに加え、読点や接続表現が多い文だけを抽出しています。尺度説明や適合度指標など、数値・統計記号を伴う報告文は原則として除外します。長いこと自体が誤りではありません。",
        }),
      );
    }
  }
  findings.push(...checkPunctuationConsistency(document, sectionMap, options));
  findings.push(...checkBrackets(document, sectionMap));
  findings.push(...checkColloquialLanguage(document, sectionMap));
  findings.push(...checkStyleMixture(document, sectionMap, options));
  findings.push(...checkVariantSpelling(fullText));
  return [...findings, ...checkRepeatedSentences(document, sectionMap)];
}

function checkFormat(document, sectionMap, options = {}) {
  const findings = [];
  const meta = document.metadata;

  // Wordコメント・変更履歴の消し忘れチェック
  if (meta?.comments?.length > 0) {
    const preview = meta.comments
      .slice(0, 3)
      .map((c) => `${c.author ? `[${c.author}] ` : ""}${c.text.slice(0, 60)}`)
      .join("\n");
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "important",
        location: "文書全体（Wordコメント）",
        groupKey: "format::word-comments",
        title: `未削除のWordコメントが${meta.comments.length}件残っています`,
        original: preview,
        suggestion: "提出前にWordの「校閲」タブからコメントを確認し、不要なコメントをすべて削除してください。",
        reason: "指導教員や本人とのやり取りのコメントが残ったまま提出するミスを防ぎます。",
      }),
    );
  }

  if (meta?.trackedChanges?.count > 0) {
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "important",
        location: "文書全体（変更履歴）",
        groupKey: "format::tracked-changes",
        title: `未反映の変更履歴が${meta.trackedChanges.count}件残っています`,
        original:
          meta.trackedChanges.samples?.join("\n") ||
          `挿入 ${meta.trackedChanges.insertions}件・削除 ${meta.trackedChanges.deletions}件`,
        suggestion: "Wordの「校閲」タブで変更履歴を「すべての変更を承諾」し、変更履歴の記録をオフにしてから提出してください。",
        reason: "変更履歴が残っていると、閲覧環境によって削除したはずの文や赤字が表示されることがあります。",
      }),
    );
  }

  // 任意の提出要件（最低文字数：提出要領側で照合済みの場合は重複を避ける）
  const minChars = options.guidelines?.minCharacters ? null : Number(options.minCharacters);
  if (Number.isFinite(minChars) && minChars > 0 && (document.stats?.characters ?? 0) < minChars) {
    const diff = minChars - (document.stats?.characters ?? 0);
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "important",
        location: "文書全体",
        groupKey: "format::min-characters",
        title: `指定文字数に約${diff.toLocaleString()}文字不足しています`,
        original: `現在の本文文字数：${(document.stats?.characters ?? 0).toLocaleString()}文字（指定：${minChars.toLocaleString()}文字以上）`,
        suggestion: "参考文献や表内の文字数を含めるかどうかは提出要項を確認し、不足している場合は考察や説明を補ってください。",
        reason: "設定した提出要件（最低文字数）と本文抽出文字数を比較しています。",
      }),
    );
  }

  if (document.headings.length === 0 && document.stats.paragraphs >= 5) {
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "important",
        location: "文書全体",
        groupKey: "format::no-headings",
        title: "見出しスタイルが見つかりません",
        original: "見出し1・見出し2として認識された段落がありません。",
        suggestion: "章・節タイトルにWordの見出しスタイルを設定してください。",
        reason: "見出しスタイルは目次生成や文書構造の確認に必要です。",
      }),
    );
  }

  let levelJumpFindings = 0;
  let previousLevel = null;
  for (const heading of document.headings) {
    const level = heading.headingLevel ?? 1;
    if (previousLevel !== null && level - previousLevel >= 2 && levelJumpFindings < 3) {
      levelJumpFindings += 1;
      findings.push(
        result({
          category: "書式・提出形式",
          location: `本文 ${heading.index}段落`,
          section: heading.text,
          groupKey: "format::heading-level-jump",
          title: `見出しレベルの飛び（見出し${previousLevel} → 見出し${level}）`,
          original: heading.text,
          suggestion: `直前の見出しレベル${previousLevel}から見出し${level}へ飛んでいます。間のレベルを使うか、見出しスタイルの設定を確認してください。`,
          reason: "見出しレベルが飛ぶと、目次の階層や章・節の構造が崩れて見えます。",
        }),
      );
    }
    previousLevel = level;
  }

  // 章・節番号の飛び
  for (const jump of findHeadingNumberJumps(document.headings).slice(0, 3)) {
    findings.push(
      result({
        category: "書式・提出形式",
        location: `本文 ${jump.heading.index}段落`,
        section: jump.heading.text,
        groupKey: "format::heading-number-jump",
        title: `章・節番号の飛びの可能性（${jump.previousNumber} → ${jump.currentNumber}）`,
        original: `直前：「${jump.previousHeading.text}」\n該当：「${jump.heading.text}」`,
        suggestion: "章や節を削除・並べ替えた際の番号振り直し忘れがないか確認してください。",
        reason: "同じ階層の番号が連続していない見出しを抽出しています。",
      }),
    );
  }

  // ページ番号フィールドの有無（本格的な論文規模のみ）
  if (
    meta &&
    meta.hasPageNumbers === false &&
    document.headings.length >= 3 &&
    (document.stats?.characters ?? 0) >= 2000
  ) {
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "info",
        location: "ヘッダー・フッター",
        groupKey: "format::page-numbers",
        title: "ページ番号の設定を確認",
        original: "ヘッダー・フッター内にWordのページ番号フィールドが見つかりませんでした。",
        suggestion: "提出要項でページ番号が必要な場合は、Wordの「挿入」→「ページ番号」から設定してください。",
        reason: "XML上のPAGEフィールドの有無を確認しています。手入力や特殊な書式の場合は無視してください。",
      }),
    );
  }

  // 本文フォント・文字サイズの混在（明示指定が複数ある場合）
  if (meta?.fontCounts) {
    const entries = Object.entries(meta.fontCounts).sort((a, b) => b[1] - a[1]);
    if (entries.length >= 2 && entries[0][1] >= 3) {
      const [mainFont] = entries[0];
      const minorityFonts = entries.slice(1).filter(([, count]) => count >= 1 && count <= entries[0][1]);
      if (minorityFonts.length > 0) {
        const minorityNames = new Set(minorityFonts.map(([name]) => name));
        const affected = document.paragraphs
          .filter(
            (p) =>
              p.text &&
              !p.isHeading &&
              (p.fonts ?? []).some((font) => minorityNames.has(font)),
          )
          .slice(0, 2);
        findings.push(
          result({
            category: "書式・提出形式",
            severity: "info",
            location: affected[0] ? paragraphLocation(affected[0], sectionMap) : "文書全体",
            section: affected[0] ? paragraphSection(affected[0], sectionMap) : null,
            groupKey: "format::font-mix",
            title: "本文フォントの混在を確認",
            original:
              `主な指定フォント：${mainFont}（${entries[0][1]}段落）\n別のフォント：${minorityFonts.map(([n, c]) => `${n}（${c}段落）`).join("、")}` +
              (affected[0] ? `\n例：${affected[0].text.slice(0, 80)}` : ""),
            suggestion: "外部からのコピー＆ペーストで別フォントが混ざっていないか確認し、本文フォントを統一してください。",
            reason: "段落に直接指定されたフォント名を集計しています。英字フォントやコード表記など意図的な使い分けは無視してください。",
          }),
        );
      }
    }
  }

  if (meta?.fontSizeCounts) {
    const entries = Object.entries(meta.fontSizeCounts).sort((a, b) => b[1] - a[1]);
    if (entries.length >= 2 && entries[0][1] >= 3) {
      const [mainSize] = entries[0];
      const minoritySizes = entries.slice(1).filter(([size]) => Math.abs(Number(size) - Number(mainSize)) >= 1);
      if (minoritySizes.length > 0) {
        findings.push(
          result({
            category: "書式・提出形式",
            severity: "info",
            location: "文書全体",
            groupKey: "format::font-size-mix",
            title: "本文の文字サイズの混在を確認",
            original: `主な文字サイズ：${mainSize}pt（${entries[0][1]}段落）\n別のサイズ：${minoritySizes.map(([s, c]) => `${s}pt（${c}段落）`).join("、")}`,
            suggestion: "本文中に意図せず異なる文字サイズ（注釈やコピペ残り等）が混ざっていないか確認してください。",
            reason: "本文段落に直接指定された文字サイズを集計しています。図表注記などの意図的な変更は無視してください。",
          }),
        );
      }
    }
  }

  return findings;
}

function checkLogic(document, sectionMap) {
  const findings = [];
  const fullText = document.paragraphs.map((paragraph) => paragraph.text).join("\n");
  if (!/(目的|研究課題|研究の問い|リサーチクエスチョン|本稿の狙い|本研究の狙い|ねらい)/.test(fullText)) {
    findings.push(
      result({
        category: "構成・論理展開",
        severity: "important",
        location: "文書全体",
        groupKey: "logic::no-purpose",
        title: "研究目的を確認できません",
        original: "「目的」「研究課題」などの記述が検出されませんでした。",
        suggestion: "序論で研究目的または研究上の問いを明確にしてください。",
        reason: "研究目的は分析・考察・結論を結び付ける基準になります。",
      }),
    );
  }
  if (!/(結論|まとめ|おわりに|考察|終章|総合的検討|総括)/.test(fullText)) {
    findings.push(
      result({
        category: "構成・論理展開",
        location: "文書全体",
        groupKey: "logic::no-conclusion",
        title: "結論・考察の構成を要確認",
        original: "結論や考察に該当する語を検出できませんでした。",
        suggestion: "研究目的への回答を示す章・節があるか確認してください。",
        reason: "研究目的と結論の対応を学生自身が確認する必要があります。",
      }),
    );
  }

  // RQ・仮説・研究課題の回収チェック
  const unresolved = findUnresolvedQuestions(document);
  if (unresolved.length > 0) {
    const labels = unresolved.map((item) => item.display).join("・");
    findings.push(
      result({
        category: "構成・論理展開",
        severity: "warning",
        location: paragraphLocation(unresolved[0].paragraph, sectionMap),
        section: paragraphSection(unresolved[0].paragraph, sectionMap),
        groupKey: "logic::unresolved-questions",
        title: `前半で設定した${labels}の回収を確認`,
        original: unresolved
          .slice(0, 3)
          .map((item) => `${item.display}：${item.paragraph.text.slice(0, 90)}`)
          .join("\n"),
        suggestion: `結果・考察・結論で「${labels}」に対する明確な回答や検証結果を示しているか確認してください。`,
        reason: "論文前半で番号付きのリサーチクエスチョンや仮説を立てた場合、後半で同じ番号に対応づけて結論づけると論理が明快になります。",
      }),
    );
  }

  // 章構成と文字数バランスの診断
  const sectionSummaries = analyzeSections(document);
  const totalChars = document.stats?.characters ?? 0;
  if (document.headings.length >= 3 && totalChars >= 3000) {
    const litChars = sectionSummaries
      .filter((s) => s.role === "literature")
      .reduce((sum, s) => sum + s.characters, 0);
    const analysisChars = sectionSummaries
      .filter((s) => s.role === "results" || s.role === "discussion" || s.role === "conclusion")
      .reduce((sum, s) => sum + s.characters, 0);
    if (litChars / totalChars >= 0.55 && analysisChars > 0 && analysisChars / totalChars < 0.2) {
      findings.push(
        result({
          category: "構成・論理展開",
          severity: "info",
          location: "章構成全体",
          groupKey: "logic::section-balance",
          title: "先行研究と結果・考察の分量バランスを確認",
          original: `先行研究・理論の章が全体の約${Math.round((litChars / totalChars) * 100)}%を占める一方、結果・考察・結論は約${Math.round((analysisChars / totalChars) * 100)}%です。`,
          suggestion: "先行研究の整理を研究目的に直結する内容へ絞り込み、自分の分析結果や考察の記述を厚くできないか確認してください。",
          reason: "見出し名から章の役割を推定して文字数比率を計算しています。文献研究など論文の性質によってはこの比率が自然な場合もあります。",
        }),
      );
    }

    const discussionSections = sectionSummaries.filter(
      (s) => s.role === "discussion" || s.role === "conclusion",
    );
    const discussionChars = discussionSections.reduce((sum, s) => sum + s.characters, 0);
    if (
      discussionSections.length > 0 &&
      discussionChars > 0 &&
      discussionChars < 500 &&
      discussionChars / totalChars < 0.08
    ) {
      findings.push(
        result({
          category: "構成・論理展開",
          severity: "info",
          location: discussionSections[0].heading,
          section: discussionSections[0].heading,
          groupKey: "logic::short-discussion",
          title: "考察・結論の分量が短い可能性",
          original: `考察・結論に該当する章の合計が約${discussionChars}文字（全体の約${Math.round((discussionChars / totalChars) * 100)}%）です。`,
          suggestion: "結果の解釈、先行研究との比較、研究目的への回答、学術的・実務的示唆、研究の限界が十分に書けているか確認してください。",
          reason: "卒論の説得力は考察と結論の厚みで大きく変わります。",
        }),
      );
    }
  }

  return findings;
}

const OVERGENERALIZATION_PATTERN =
  /(?:絶対に|確実に|間違いなく|に違いない|完全に証明|完全に解明|明らかに原因|すべての(?:人|消費者|企業|学生|社会)が)/;

const FACT_STAT_CLAIM =
  /(?:\d+(?:\.\d+)?\s*(?:%|％|割|倍|万人|億円|兆円)|(?:急増|増加|減少|拡大|縮小)して(?:いる|おり|きた))/;

function checkCompletionReadiness(document, sectionMap) {
  const findings = [];
  // 方法の一覧や図表の出典を表内に置く文書もあるため、完成度確認では表の文字も参照する
  const fullText = [
    ...document.paragraphs.map((paragraph) => paragraph.text),
    ...document.tables.map((table) => table.text),
  ].join("\n");
  const bodyParagraphs = document.paragraphs.filter(
    (paragraph) => paragraph.text && !paragraph.isHeading,
  );
  const hasResearchReview = /(先行研究|既存研究|既往研究|関連研究|レビュー|理論|概念|定義)/.test(fullText);
  const hasSurveyOrInterview = /(調査|アンケート|インタビュー|質問紙|実験|観察|フィールドワーク|内容分析|ケーススタディ)/.test(fullText);
  const hasResultSection = /(結果|分析結果|調査結果|検証結果)/.test(fullText);
  const hasDiscussionLanguage = /(考察|示唆|解釈|要因|理由|比較|明らかになった|と考えられる|総合的検討|結論|まとめ)/.test(
    fullText,
  );
  const bulletLikeParagraphs = bodyParagraphs.filter((paragraph) =>
    isBulletLikeParagraph(paragraph.text),
  );

  if (hasSurveyOrInterview && !hasResearchReview) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "調査・分析の前後",
        groupKey: "completion::review-to-survey",
        title: "先行研究から調査へつながっているか確認",
        original: "調査・分析に関する語は見つかりましたが、先行研究や概念整理の語が少ない可能性があります。",
        suggestion:
          "調査に入る前に、既存研究で何が分かっていて、何が不足しているため自分の調査が必要なのかを説明してください。",
        reason:
          "教員コメントでは、レビューを踏まえて調査目的や方法を位置づける修正が多く見られました。",
      }),
    );
  }

  // 調査設計の5要素のうち不足している項目を個別に特定
  if (hasSurveyOrInterview) {
    const missingElements = findMissingDesignElements(fullText);
    if (missingElements.length > 0) {
      findings.push(
        result({
          category: "研究内容・妥当性",
          severity: missingElements.length >= 4 ? "warning" : "info",
          location: "調査方法",
          groupKey: "completion::design-elements",
          title: `調査設計で不足している可能性がある要素（${missingElements.length}項目）`,
          original: `検出されなかった要素：${missingElements.join("・")}`,
          suggestion:
            `方法の章で「${missingElements.join("」「")}」が具体的に説明されているか確認してください。`,
          reason:
            "調査・実験を行う論文では、第三者が手続きを再現・検証できる水準で対象・人数・時期・手続き・分析手法を明記することが求められます。",
        }),
      );
    }
  }

  if (bulletLikeParagraphs.length >= 3) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "文書全体",
        groupKey: "completion::bullets",
        title: "箇条書きの使い方を確認",
        original: `箇条書きのような段落を${bulletLikeParagraphs.length}件検出しました。`,
        suggestion:
          "方法、結果、考察の本文では、必要に応じて箇条書きを文章に直し、前後の説明を補ってください。チェックリストや質問項目として必要な箇条書きは残してかまいません。",
        reason:
          "教員コメントでは、メモ的な箇条書きを論文本文の説明文へ整える指摘が繰り返し見られました。",
      }),
    );
  }

  const usesReflexiveMethod = /(オートエスノグラフィ|自己民族誌|当事者研究|ナラティブ研究|参与観察)/.test(
    fullText,
  );
  for (const paragraph of bodyParagraphs) {
    if (
      !usesReflexiveMethod &&
      /(自分の経験|私の経験|個人的な経験|体験談|私自身|自分自身)/.test(
        withoutQuotes(paragraph.text),
      )
    ) {
      findings.push(
        result({
          category: "研究内容・妥当性",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "completion::personal-experience",
          title: "個人的経験が根拠になっていないか確認",
          original: paragraph.text,
          suggestion:
            "個人的な経験は研究動機として整理し、主張の根拠には資料・データ・先行研究・調査結果を示してください。",
          reason:
            "教員コメントでは、個人的エピソードを根拠として使わず、確認できる資料へ置き換える指摘がありました。",
        }),
      );
      break;
    }
  }

  if (hasResultSection && !hasDiscussionLanguage) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "結果・考察",
        groupKey: "completion::result-to-discussion",
        title: "結果を解釈・考察まで進めているか確認",
        original: "結果や分析結果への言及があります。",
        suggestion:
          "結果を示すだけで終わらず、なぜその結果になったのか、先行研究と比べて何が言えるのか、研究目的にどう答えるのかを書いてください。",
        reason:
          "教員コメントでは、結果の説明から考察・示唆へつなげる修正が複数見られました。",
      }),
    );
  }

  // 考察セクションに先行研究との接続（引用・言及）があるか確認
  const sectionSummaries = analyzeSections(document);
  const discussionSections = sectionSummaries.filter(
    (s) => s.role === "discussion" && s.characters >= 200,
  );
  if (discussionSections.length > 0 && discussionSections.every((s) => !s.hasCitation)) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: discussionSections[0].heading,
        section: discussionSections[0].heading,
        groupKey: "completion::discussion-citation",
        title: "考察で先行研究と照合しているか確認",
        original: `「${discussionSections[0].heading}」内に先行研究への言及や引用表記が検出されませんでした。`,
        suggestion:
          "自分の分析結果が先行研究の知見と一致するのか、あるいは異なる新しい点があるのかを対比して論じると考察の説得力が高まります。",
        reason: "考察の章に引用表記や「先行研究」等の語が含まれているかを確認しています。",
      }),
    );
  }

  // 研究の限界・今後の課題の有無
  if (
    (document.stats?.characters ?? 0) >= 3000 &&
    (hasResultSection || hasDiscussionLanguage) &&
    !/(限界|制約|今後の課題|残された課題|今後の展望|課題として|limitation)/i.test(fullText)
  ) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "考察・結論",
        groupKey: "completion::limitations",
        title: "研究の限界・今後の課題への言及を確認",
        original: "「限界」「今後の課題」「制約」などに該当する記述が検出されませんでした。",
        suggestion:
          "サンプルの偏り・対象範囲・分析手法上の制約など、本研究の限界と今後の研究課題を結論付近で簡潔に述べることを検討してください。",
        reason: "研究の限界を自ら認識して明記することは、論文の客観性と学術的誠実さを高めます。",
      }),
    );
  }

  // 断定的・過大一般化表現
  let overgenCount = 0;
  for (const paragraph of bodyParagraphs) {
    if (overgenCount >= 5) break;
    for (const sentence of splitSentences(paragraph.text)) {
      const prose = withoutQuotes(sentence);
      const match = prose.match(OVERGENERALIZATION_PATTERN);
      if (!match) continue;
      overgenCount += 1;
      const idx = sentence.indexOf(match[0]);
      findings.push(
        result({
          category: "研究内容・妥当性",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: paragraphSection(paragraph, sectionMap),
          groupKey: "completion::overgeneralization",
          title: `断定的・過大一般化表現の可能性（「${match[0]}」）`,
          original: sentence,
          suggestion:
            "分析データや引用文献の範囲を超えて断定していないか確認し、「〜と考えられる」「本調査の範囲では〜が示唆された」など慎重な表現を検討してください。",
          reason: "学術論文では、根拠の範囲を超えた強い断定を避けるのが原則です。",
          ranges: idx >= 0 ? [[idx, idx + match[0].length]] : undefined,
        }),
      );
      break;
    }
  }

  // 導入・背景・先行研究での数値・統計的事実主張に対する出典・図表参照漏れ候補
  let statSourceCount = 0;
  for (const [index, paragraph] of document.paragraphs.entries()) {
    if (statSourceCount >= 5) break;
    if (!paragraph.text || paragraph.isHeading || isCaptionParagraph(paragraph)) continue;
    const secHeading = paragraphSection(paragraph, sectionMap);
    const role = classifySectionRole(secHeading);
    // 自分の調査結果・方法を述べる章は除外し、背景・先行研究・未分類の文脈を対象とする
    if (role === "method" || role === "results" || role === "discussion") continue;

    const sentences = splitSentences(paragraph.text);
    let offset = 0;
    for (const [sentenceIndex, sentence] of sentences.entries()) {
      const start = paragraph.text.indexOf(sentence, offset);
      offset = start + sentence.length;
      const prose = withoutQuotes(sentence.normalize("NFKC"));
      if (!FACT_STAT_CLAIM.test(prose)) continue;
      if (/本(?:研究|調査|稿)|アンケート|回答者|有効回答|サンプル|対象者|図\s*\d|表\s*\d/.test(prose)) {
        continue;
      }
      const next = (sentences[sentenceIndex + 1] ?? document.paragraphs[index + 1]?.text ?? "")
        .trim()
        .normalize("NFKC");
      const hasNote = paragraph.noteOffsets?.some((position) => position > start && position <= offset);
      if (hasNote || CITATION_CUE.test(prose) || (STANDALONE_CITATION.test(next) && CITATION_CUE.test(next))) {
        continue;
      }
      statSourceCount += 1;
      findings.push(
        result({
          category: "研究内容・妥当性",
          severity: "info",
          location: paragraphLocation(paragraph, sectionMap),
          section: secHeading,
          groupKey: "completion::stat-source",
          title: "数値・動向の記述に出典があるか確認",
          original: sentence,
          suggestion: "外部の統計値や市場動向に言及している場合は、出典（機関名・年など）または参照図表を明記してください。",
          reason: "背景・導入などで割合や増減に言及しつつ、文中に引用表記や脚注が見当たらない箇所を抽出しています。",
        }),
      );
      break;
    }
  }

  return findings;
}

function toHalfwidthNumber(value) {
  return Number(value.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)));
}

function normalizeFigureLabel(kind, rawNum) {
  const half = rawNum
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[－.．]/g, "-");
  return `${kind}${half}`;
}

function missingNumberFindings(fullText, kind) {
  // 「図1-2」のような章別番号を使う文書では欠番判定をしない
  if (new RegExp(`${kind}\\s*[0-9０-９]+\\s*[-－.．][0-9０-９]`).test(fullText)) return [];
  const numbers = [
    ...new Set(
      [...fullText.matchAll(new RegExp(`${kind}\\s*([0-9０-９]+)`, "g"))].map((match) =>
        toHalfwidthNumber(match[1]),
      ),
    ),
  ].sort((left, right) => left - right);
  if (numbers.length < 2) return [];
  const missing = [];
  for (let expected = 1; expected <= numbers[numbers.length - 1]; expected += 1) {
    if (!numbers.includes(expected)) missing.push(expected);
  }
  if (missing.length === 0 || missing.length > 5) return [];
  return [
    result({
      category: "図表",
      location: "文書全体",
      groupKey: `figures::missing-number-${kind}`,
      title: `${kind}番号に欠番の可能性（${missing.map((number) => `${kind}${number}`).join("・")}）`,
      original: `本文中で参照されている${kind}番号：${numbers.map((number) => `${kind}${number}`).join("、")}`,
      suggestion: `${missing.map((number) => `${kind}${number}`).join("・")}が本文で参照されていません。番号の振り直し忘れ、または${kind}の削除に伴う参照の消し忘れがないか確認してください。`,
      reason: `${kind}番号は1から順に連続させるのが原則です。意図的な構成であれば無視してください。`,
    }),
  ];
}

function checkFigureCrossReferences(document, sectionMap) {
  const findings = [];
  const captionRegex = /^\s*(図|表)\s*([0-9０-９]+(?:\s*[-－.．]\s*[0-9０-９]+)?)/;
  const refRegex = /(図|表)\s*([0-9０-９]+(?:\s*[-－.．]\s*[0-9０-９]+)?)/g;

  const captions = new Map();
  const captionIds = new Set();
  for (const paragraph of document.paragraphs) {
    const match = paragraph.text.match(captionRegex);
    if (!match) continue;
    const label = normalizeFigureLabel(match[1], match[2]);
    if (!captions.has(label)) {
      captions.set(label, paragraph);
      captionIds.add(paragraph.id);
    }
  }

  if (captions.size === 0) return findings;

  const referenced = new Map();
  for (const paragraph of document.paragraphs) {
    if (captionIds.has(paragraph.id) || paragraph.isHeading) continue;
    for (const match of paragraph.text.matchAll(refRegex)) {
      const label = normalizeFigureLabel(match[1], match[2]);
      if (!referenced.has(label)) {
        referenced.set(label, paragraph);
      }
    }
  }

  // キャプションはあるのに本文で一度も参照されていない図表
  const unreferencedCaptions = [...captions.entries()].filter(([label]) => !referenced.has(label));
  for (const [label, paragraph] of unreferencedCaptions.slice(0, 5)) {
    findings.push(
      result({
        category: "図表",
        severity: "warning",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        groupKey: "figures::unreferenced-caption",
        title: `本文中で参照されていない図表の可能性（${label}）`,
        original: paragraph.text,
        suggestion: `本文中で「${label}に示すとおり」「（${label}参照）」のように言及し、その図表から何を読み取るべきか説明してください。`,
        reason: "論文に載せた図表は、必ず本文から番号で参照して説明するのが原則です。",
      }),
    );
  }

  // 本文で参照されているのにキャプション段落が見つからない図表
  const missingCaptions = [...referenced.entries()].filter(([label]) => !captions.has(label));
  for (const [label, paragraph] of missingCaptions.slice(0, 5)) {
    findings.push(
      result({
        category: "図表",
        severity: "warning",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        groupKey: "figures::missing-caption",
        title: `対応するキャプションが見つからない図表参照（${label}）`,
        original: paragraph.text,
        suggestion: `「${label}」の見出し（キャプション）が抜けていないか、番号の打ち間違いがないか確認してください。`,
        reason: "「図1」「表1」で始まる段落をキャプションとして照合しています。図画像内や表セル内にタイトルを入れている場合は無視してください。",
      }),
    );
  }

  return findings;
}

function checkFigures(document, sectionMap) {
  const findings = [];
  const fullText = [
    ...document.paragraphs.map((paragraph) => paragraph.text),
    ...document.tables.map((table) => table.text),
  ].join("\n");
  // Wordの画像・表要素には表紙ロゴやレイアウト用表も含まれるため、
  // 要素数だけを根拠に「図表番号がない」とは指摘しない。
  const sourcePattern = /(出典|出所|筆者作成|著者作成|自作)|\((?:[^()]*,\s*)?(?:19|20)\d{2}\)/;
  const captionCandidates = document.paragraphs.filter((paragraph) =>
    /^\s*(?:図|表)\s*[0-9０-９]+/.test(paragraph.text),
  );
  const captionsWithoutSource = captionCandidates.filter((paragraph) => {
    const start = document.paragraphs.findIndex((item) => item.id === paragraph.id);
    const nearbyText = document.paragraphs
      .slice(Math.max(0, start - 1), start + 3)
      .map((item) => item.text)
      .join(" ");
    return !sourcePattern.test(nearbyText);
  });
  if (captionsWithoutSource.length > 0) {
    findings.push(
      result({
        category: "図表",
        severity: "info",
        location: "図表キャプション",
        groupKey: "figures::caption-source",
        title: "図表の出典・自作表記を確認",
        original: captionsWithoutSource.slice(0, 3).map((item) => item.text).join("\n"),
        suggestion:
          "表示した図表について、出典、自作・筆者作成、加工の有無をキャプション付近に示しているか確認してください。",
        reason:
          "図表番号で始まる段落と、その前後の段落だけを確認しています。図中に出典を記載している場合は無視してください。",
      }),
    );
  }
  findings.push(...checkFigureCrossReferences(document, sectionMap));
  findings.push(...missingNumberFindings(fullText, "図"));
  findings.push(...missingNumberFindings(fullText, "表"));
  return findings;
}

const DEFINITION_CUE = /と(?:定義|位置づけ|位置付け)(?:する|した|している|され(?:る|た|ている))|とは[^。]{1,120}(?:を(?:指す|意味する)|のことである)\s*。?$|とは[、,][^。]{1,120}である\s*。?$/;
const EXTERNAL_DISCUSSION_CUE = /によると|によれば|(?:先行研究|既存研究|従来の研究|既往研究)[^。]{0,100}(?:指摘|主張|報告|論じ|議論|示され|明らかに)|(?:と|が)(?:指摘|報告|主張)され(?:てい)?る|と(?:述べ|論じ)ている/;
const OWN_DEFINITION_CUE = /本(?:研究|稿|論文|調査)では|^筆者は/;
const CITATION_CUE = /[(\[][^()[\]]{0,100}(?:\b(?:1[5-9]|20)\d{2}[a-z]?\b|\bn\s*\.\s*d\s*\.|年不詳|出版年不明)[^()[\]]{0,100}[)\]]|\[\d+(?:\s*[,–-]\s*\d+)*\]|\((?:注|脚注)\s*\d+\)|https?:\/\/|(?:出典|引用元|出所)\s*:/i;
const STANDALONE_CITATION = /^(?:\([^()]+\)|\[[^[\]]+\]|(?:出典|引用元|出所)\s*:.*|https?:\/\/\S+)[。.]?$/i;

function checkMissingSources(document, sectionMap) {
  const findings = [];
  for (const [index, paragraph] of document.paragraphs.entries()) {
    if (paragraph.isHeading || isCaptionParagraph(paragraph)) continue;
    const sentences = splitSentences(paragraph.text);
    let offset = 0;
    for (const [sentenceIndex, sentence] of sentences.entries()) {
      const start = paragraph.text.indexOf(sentence, offset);
      offset = start + sentence.length;
      const prose = withoutQuotes(sentence.normalize("NFKC"));
      const externalDiscussion = EXTERNAL_DISCUSSION_CUE.test(prose);
      const definition = DEFINITION_CUE.test(prose) && !OWN_DEFINITION_CUE.test(prose);
      if (!externalDiscussion && !definition) continue;

      const next = (sentences[sentenceIndex + 1] ?? document.paragraphs[index + 1]?.text ?? "")
        .trim().normalize("NFKC");
      const hasNote = paragraph.noteOffsets?.some((position) => position > start && position <= offset);
      if (hasNote || CITATION_CUE.test(prose) ||
          (STANDALONE_CITATION.test(next) && CITATION_CUE.test(next))) continue;

      findings.push(result({
        category: "引用・参考文献",
        severity: "info",
        location: paragraphLocation(paragraph, sectionMap),
        section: paragraphSection(paragraph, sectionMap),
        groupKey: definition ? "citations::missing-definition-source" : "citations::missing-discussion-source",
        title: definition ? "用語の定義の出典を確認" : "先行研究・議論の出典を確認",
        original: sentence,
        suggestion: "既存の定義や議論を紹介している場合は、読者が参照先を特定できるよう出典を示してください。",
        reason: "この文と直後の出典表記を確認しています。前の文などですでに出典を示している場合は、どの記述に対応するか確認してください。",
      }));
    }
  }
  return findings;
}

function checkCitations(document, sectionMap) {
  const findings = checkMissingSources(document, sectionMap);
  if (document.references.length === 0) {
    findings.push(
      result({
        category: "引用・参考文献",
        severity: "important",
        location: "文書末尾",
        groupKey: "citations::no-references",
        title: "参考文献一覧を認識できません",
        original: "「参考文献」などの見出し以降に文献情報が見つかりませんでした。",
        suggestion: "参考文献一覧の見出しと記載位置を確認してください。",
        reason: "本文中の引用と参考文献一覧を照合するために必要です。",
      }),
    );
    return findings;
  }

  for (const reference of document.references) {
    const prefix = reference.text.normalize("NFKC").split(/[「『“"]|https?:\/\//i)[0];
    const hasYear = referenceDate(reference.text).dateState !== "missing" ||
      /(?:明治|大正|昭和|平成|令和)\s*\d+年?|in press|forthcoming|印刷中|刊行予定/i.test(prefix);
    if (!hasYear) {
      findings.push(
        result({
          category: "引用・参考文献",
          location: `参考文献 ${reference.id.replace("ref", "")}`,
          groupKey: "citations::missing-year",
          title: "発行年が不足している可能性",
          original: reference.text,
          suggestion: "発行年、不明の場合は指定形式の「n.d.」が必要か確認してください。",
          reason: "文献の特定と引用形式の統一に必要です。",
        }),
      );
    }
  }

  // 本文中の引用 ↔ 参考文献一覧の双方向突合
  const { missingInReferences, uncitedReferences } = crossCheckCitations(document);
  for (const citation of missingInReferences.slice(0, 8)) {
    findings.push(
      result({
        category: "引用・参考文献",
        severity: "warning",
        location: citation.paragraph ? paragraphLocation(citation.paragraph, sectionMap) : "脚注",
        section: citation.paragraph ? paragraphSection(citation.paragraph, sectionMap) : null,
        groupKey: "citations::body-not-in-refs",
        title: `参考文献一覧に見つからない引用候補（${citation.author}, ${citation.year ?? "n.d."}）`,
        original: citation.paragraph ? citation.paragraph.text : citation.raw,
        suggestion: "本文で引用した文献が参考文献一覧に記載されているか、著者名・発行年の表記が一致しているか確認してください。",
        reason: "本文中の（著者, 年）表記と参考文献一覧を自動照合しています。訳書や略称（例：省庁名）など表記が異なる場合は手動で確認してください。",
      }),
    );
  }

  for (const refKey of uncitedReferences.slice(0, 8)) {
    findings.push(
      result({
        category: "引用・参考文献",
        severity: "info",
        location: `参考文献 ${refKey.id.replace("ref", "")}`,
        groupKey: "citations::ref-not-in-body",
        title: "本文中で引用が見つからない参考文献の候補",
        original: refKey.text,
        suggestion: "本文または脚注で実際に参照している文献か確認してください。参照していない文献は一覧から外すのが原則です。",
        reason: "参考文献の筆頭著者・発行年が本文・脚注・表に現れるかを確認しています。孫引きや略称表記の場合は手動で確認してください。",
      }),
    );
  }

  return findings;
}

function checkEthics(document, sectionMap) {
  return findSensitiveText(document).map((finding) =>
    result({
      category: "研究倫理・個人情報",
      severity: "important",
      location:
        (sectionMap?.get(finding.paragraphId) ? `${sectionMap.get(finding.paragraphId)} ＞ ` : "") +
        finding.paragraphId.replace("p", "本文 ") +
        "段落",
      section: sectionMap?.get(finding.paragraphId) ?? null,
      groupKey: `ethics::${finding.type}`,
      title: `${finding.type}の可能性`,
      original: finding.value,
      suggestion: "匿名化、削除、または掲載同意の有無を確認してください。",
      reason: "AIへ送信する場合、この値は自動的にマスクする対象です。",
    }),
  );
}

export function runLocalChecks(document, selectedChecks, options = {}) {
  const sectionMap = buildSectionMap(document);
  const checks = {
    format: checkFormat,
    writing: checkWriting,
    logic: checkLogic,
    completion: checkCompletionReadiness,
    figures: checkFigures,
    citations: checkCitations,
    ethics: checkEthics,
  };
  const baseFindings = selectedChecks.flatMap((id) => checks[id]?.(document, sectionMap, options) ?? []);
  const guidelineFindings = options.guidelines
    ? checkGuidelineCompliance(document, options.guidelines)
    : [];
  return [...guidelineFindings, ...baseFindings];
}
