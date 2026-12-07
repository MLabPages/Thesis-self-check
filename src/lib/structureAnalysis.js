const ROLE_PATTERNS = [
  { role: "intro", label: "序論・背景", regex: /(?:はじめに|序論|序章|背景|問題意識|研究の目的|研究背景|導入|introduction)/i },
  { role: "literature", label: "先行研究・理論", regex: /(?:先行研究|既存研究|既往研究|関連研究|理論|概念|定義|レビュー|文献|枠組み|literature|review|theory)/i },
  { role: "method", label: "方法・調査設計", regex: /(?:方法|手法|調査設計|調査概要|研究設計|分析方法|データ|対象|手続き|実験|アンケート|インタビュー|method|design|data)/i },
  { role: "results", label: "結果", regex: /(?:結果|分析結果|調査結果|検証結果|実態|findings|results?)/i },
  { role: "discussion", label: "考察", regex: /(?:考察|議論|総合的検討|示唆|インプリケーション|discussion)/i },
  { role: "conclusion", label: "結論・まとめ", regex: /(?:結論|まとめ|おわりに|終章|総括|今後の課題|conclusion|summary)/i },
];

export function classifySectionRole(heading) {
  const text = String(heading ?? "").trim();
  for (const entry of ROLE_PATTERNS) {
    if (entry.regex.test(text)) return entry.role;
  }
  return "other";
}

const CITATION_IN_SECTION =
  /[(\[（［][^()[\]（）［］]{0,80}(?:(?:1[89]|20)\d{2}[a-z]?|n\s*\.\s*d\s*\.)[^()[\]（）［］]{0,80}[)\]）］]|[\[［]\d+(?:\s*[,，\-–]\s*\d+)*[\]］]|先行研究|既存研究|既往研究|従来の研究/i;

export function analyzeSections(document) {
  const sections = document.sections ?? [];
  const totalChars = sections.reduce(
    (sum, section) =>
      sum + section.paragraphs.reduce((pSum, p) => pSum + (p.text?.length ?? 0), 0),
    0,
  );

  return sections.map((section, index) => {
    const text = section.paragraphs.map((p) => p.text).join("\n");
    const characters = section.paragraphs.reduce((sum, p) => sum + (p.text?.length ?? 0), 0);
    const hasCitation =
      CITATION_IN_SECTION.test(text) ||
      section.paragraphs.some((p) => (p.noteOffsets?.length ?? 0) > 0);
    return {
      id: section.id,
      index,
      heading: section.heading,
      level: section.level ?? 1,
      role: classifySectionRole(section.heading),
      characters,
      ratio: totalChars > 0 ? characters / totalChars : 0,
      paragraphCount: section.paragraphs.length,
      hasCitation,
    };
  });
}

// 序論や先行研究で定義された RQ1 / 仮説1 / H1 / 研究課題1 などが後半で回収されているか調べる
const QUESTION_LABEL =
  /(?:RQ|リサーチクエスチョン|仮説|H|研究課題|課題)\s*([0-9０-９]{1,2})(?![0-9０-９])/gi;

function normalizeQuestionLabel(raw) {
  const normalized = raw.normalize("NFKC").replace(/\s+/g, "");
  const match = normalized.match(/^(RQ|リサーチクエスチョン|仮説|H|研究課題|課題)(\d{1,2})$/i);
  if (!match) return null;
  const prefix = match[1].toUpperCase();
  const number = Number(match[2]);
  if (!Number.isFinite(number) || number <= 0) return null;
  if (prefix === "リサーチクエスチョン") return { key: `RQ${number}`, display: `RQ${number}` };
  if (prefix === "H") return { key: `H${number}`, display: `H${number}` };
  if (prefix === "仮説") return { key: `仮説${number}`, display: `仮説${number}` };
  if (prefix === "RQ") return { key: `RQ${number}`, display: `RQ${number}` };
  return { key: `課題${number}`, display: `${match[1]}${number}` };
}

export function findUnresolvedQuestions(document) {
  const paragraphs = (document.paragraphs ?? []).filter((p) => p.text);
  if (paragraphs.length < 4) return [];

  const sectionSummaries = analyzeSections(document);
  const laterHeadings = new Set(
    sectionSummaries
      .filter((s) => s.role === "results" || s.role === "discussion" || s.role === "conclusion")
      .map((s) => s.heading),
  );

  // 後半テキスト（結果・考察・結論セクション、なければ後半40%の段落）
  let laterText = "";
  if (laterHeadings.size > 0) {
    laterText = (document.sections ?? [])
      .filter((s) => laterHeadings.has(s.heading))
      .flatMap((s) => [s.heading, ...s.paragraphs.map((p) => p.text)])
      .join("\n");
  } else {
    const splitAt = Math.floor(paragraphs.length * 0.6);
    laterText = paragraphs.slice(splitAt).map((p) => p.text).join("\n");
  }
  const normalizedLater = laterText.normalize("NFKC");

  // 前半で登場した番号付きRQ・仮説を収集
  const splitEarly = Math.ceil(paragraphs.length * 0.6);
  const earlyParagraphs = paragraphs.slice(0, splitEarly);
  const found = new Map();
  for (const paragraph of earlyParagraphs) {
    const normalized = paragraph.text.normalize("NFKC");
    for (const match of normalized.matchAll(QUESTION_LABEL)) {
      const parsed = normalizeQuestionLabel(match[0]);
      if (!parsed || found.has(parsed.key)) continue;
      // "H2O" や "H1" の単発ノイズを避けるため、H1は仮説文脈があるか複数番号がある場合に限定
      if (parsed.key.startsWith("H") && !/仮説|検証|支持|棄却|H\s*2/i.test(normalized)) {
        continue;
      }
      found.set(parsed.key, { ...parsed, paragraph });
    }
  }

  if (found.size === 0) return [];

  const laterKeys = new Set();
  for (const match of normalizedLater.matchAll(QUESTION_LABEL)) {
    const parsed = normalizeQuestionLabel(match[0]);
    if (parsed) laterKeys.add(parsed.key);
  }

  return [...found.values()].filter((item) => {
    if (laterKeys.has(item.key)) return false;
    // 仮説1 と H1 の相互言及も許容する
    const num = item.key.replace(/\D/g, "");
    if (item.key.startsWith("仮説") && laterKeys.has(`H${num}`)) return false;
    if (item.key.startsWith("H") && laterKeys.has(`仮説${num}`)) return false;
    return true;
  });
}

// 調査・実験論文における調査設計の5要素チェック
const DESIGN_ELEMENTS = [
  {
    id: "target",
    label: "調査対象・選定理由",
    regex: /(?:調査対象|対象者|を対象(?:に|として)|サンプル|回答者|被験者|協力者|選定理由|抽出|母集団|リクルート)/,
  },
  {
    id: "sampleSize",
    label: "対象人数・サンプル数",
    regex: /(?:(?:n|N)\s*=\s*\d+|\d+\s*(?:名|人|件|社|サンプル)|有効回答(?:数)?|回収(?:数|率))/,
  },
  {
    id: "period",
    label: "実施時期・調査期間",
    regex: /(?:調査期間|実施期間|調査日|実施日|(?:19|20)\d{2}年\s*\d{1,2}月|\d{1,2}月\s*\d{1,2}日|\d+日間|\d+週間)/,
  },
  {
    id: "procedure",
    label: "質問項目・手続き",
    regex: /(?:質問項目|設問|尺度|リッカート|\d+件法|インタビューガイド|半構造化|手続き|調査票|質問紙|プロトコル)/,
  },
  {
    id: "analysis",
    label: "分析方法・使用ツール",
    regex: /(?:分析方法|分析手法|統計解析|因子分析|回帰分析|相関分析|分散分析|t検定|カイ二乗|共分散構造|媒介分析|テキストマイニング|KJ法|質的分析|コード化|SPSS|Excel|R\b|Python|AMOS|KH\s*Coder|jamovi|SmartPLS|HAD|JASP|NVivo|MAXQDA)/i,
  },
];

export function findMissingDesignElements(fullText) {
  return DESIGN_ELEMENTS.filter((element) => !element.regex.test(fullText)).map(
    (element) => element.label,
  );
}

// 見出し番号の連続性（第1章 → 第3章、2.1 → 2.3 など）をチェックする
function parseHeadingNumber(text) {
  const normalized = String(text ?? "").normalize("NFKC").trim();
  const chapterMatch = normalized.match(/^第\s*(\d{1,2})\s*章/);
  if (chapterMatch) {
    return { kind: "chapter", prefix: "chapter", number: Number(chapterMatch[1]) };
  }
  const dottedMatch = normalized.match(/^(\d{1,2})\s*[.．]\s*(\d{1,2})(?![.．\d])/);
  if (dottedMatch) {
    return {
      kind: "subsection",
      prefix: `sec-${dottedMatch[1]}`,
      chapter: Number(dottedMatch[1]),
      number: Number(dottedMatch[2]),
    };
  }
  const topNumberMatch = normalized.match(/^(\d{1,2})\s*[.．、:：\s]\s*\S/);
  if (topNumberMatch) {
    return { kind: "top", prefix: "top", number: Number(topNumberMatch[1]) };
  }
  return null;
}

export function findHeadingNumberJumps(headings) {
  const jumps = [];
  const lastByPrefix = new Map();
  for (const heading of headings ?? []) {
    const parsed = parseHeadingNumber(heading.text);
    if (!parsed) continue;
    const prev = lastByPrefix.get(parsed.prefix);
    if (prev && parsed.number > prev.number + 1) {
      jumps.push({
        heading,
        previousHeading: prev.heading,
        previousNumber: prev.number,
        currentNumber: parsed.number,
      });
    }
    lastByPrefix.set(parsed.prefix, { number: parsed.number, heading });
  }
  return jumps;
}
