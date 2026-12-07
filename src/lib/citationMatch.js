import { referenceDate } from "./referenceDate.js";

const YEAR_PATTERN = /(?:1[89]|20)\d{2}[a-z]?/i;

function normalizeText(text) {
  return String(text ?? "").normalize("NFKC").trim();
}

function normalizeAuthorKey(name) {
  return normalizeText(name)
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[・．.、,，&＆]/g, "");
}

// 参考文献1件から照合用の筆頭著者候補（姓・機関名）と年を抽出する
export function parseReferenceKey(reference) {
  const raw = normalizeText(reference.text);
  const dateInfo = referenceDate(reference.text);
  const year = dateInfo.year ? String(dateInfo.year) : null;
  const isNd = dateInfo.dateState === "nd";

  // 先頭の番号表記（[1], 1., (1) など）を取り除く
  const withoutIndex = raw.replace(/^(?:\[\d+\]|\(\d+\)|\d+[.)．、])\s*/, "");
  // 年号や括弧や題名区切りの手前を著者部分として取り出す
  const beforeYear = withoutIndex
    .split(/(?:\(|（|\b(?:1[89]|20)\d{2}\b|\bn\s*\.\s*d\s*\.|[「『“"])/i)[0]
    .trim();

  const authorTokens = new Set();
  if (beforeYear) {
    // 英語著者: "Brakus, J. J., Schmitt, B. H." -> "brakus"
    const engMatch = beforeYear.match(/^([A-Za-z][A-Za-z'-]{1,30})(?:\s*,|\s+et\s+al|\s+[A-Z]\.|\s*$)/);
    if (engMatch) {
      authorTokens.add(normalizeAuthorKey(engMatch[1]));
    }
    // 日本語著者: "田中太郎" / "田中 太郎" / "田中・佐藤" / "総務省"
    const firstSegment = beforeYear
      .split(/[・、,，;；/／&＆]|および|ならびに|と(?=\S)/)[0]
      .replace(/(?:著|編|編著|監修|訳|他|ら|et\s+al\.?)$/i, "")
      .trim();
    if (firstSegment) {
      const spaceParts = firstSegment.split(/\s+/).filter(Boolean);
      const surname = spaceParts[0] ?? firstSegment;
      const normalizedSurname = normalizeAuthorKey(surname);
      if (normalizedSurname.length >= 2) {
        authorTokens.add(normalizedSurname);
        // 日本語フルネーム（スペースなし4文字など）の場合は先頭2文字も姓候補に加える
        if (/^[\p{Script=Han}]{3,5}$/u.test(surname)) {
          authorTokens.add(surname.slice(0, 2));
        }
      }
      const fullNormalized = normalizeAuthorKey(firstSegment);
      if (fullNormalized.length >= 2) authorTokens.add(fullNormalized);
    }
  }

  return {
    id: reference.id,
    index: Number(String(reference.id).replace(/\D/g, "")) || null,
    text: reference.text,
    normalizedText: raw.toLowerCase(),
    year,
    isNd,
    authorTokens: [...authorTokens].filter((token) => token.length >= 2),
  };
}

// 本文中の著者・年方式の引用を抽出する
// 例: (Brakus et al., 2009), （田中，2020）, 田中（2020）, 佐藤・鈴木(2021)
const PAREN_CITATION = /[（(]([^()（）]{2,120})[）)]/g;
const NARRATIVE_CITATION =
  /([A-Za-z][A-Za-z'-]{1,25}(?:\s*(?:&|and)\s*[A-Za-z][A-Za-z'-]{1,25}|\s+et\s+al\.?)?|[\p{Script=Han}\p{Script=Katakana}]{2,10}(?:・[\p{Script=Han}\p{Script=Katakana}]{2,8}|ら|他)?)\s*[（(]\s*((?:1[89]|20)\d{2}[a-z]?|n\s*\.\s*d\s*\.)\s*(?:[,，:：]\s*(?:pp?\.?\s*\d+(?:\s*[-–]\s*\d+)?|\d+頁))?\s*[）)]/giu;
const NUMERIC_CITATION = /[\[［]\s*(\d+(?:\s*[,，\-–]\s*\d+)*)\s*[\]］]/g;

const NON_AUTHOR_WORDS = new Set([
  "図", "表", "第", "章", "節", "平成", "令和", "昭和", "大正", "明治",
  "年度", "現在", "当時", "以降", "以前", "年", "月", "日", "約", "全",
  "計", "注", "脚注", "出典", "出所", "引用", "参考", "筆者", "著者",
  "本研究", "本稿", "調査", "分析", "結果", "対象", "回答", "有効",
  "実施", "期間", "開始", "終了", "設立", "創業", "発足", "発売",
  "開催", "公開", "発表", "改定", "改正", "施行", "導入", "策定",
]);

function isPlausibleAuthor(raw) {
  const cleaned = normalizeText(raw)
    .replace(/^(?:e\.g\.|cf\.|see|例えば|たとえば|例：|出典：|出所：|引用：)\s*/i, "")
    .replace(/(?:et\s+al\.?|ら|他|編|著|訳)$/i, "")
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 40) return false;
  if (/^\d+$/.test(cleaned)) return false;
  if (NON_AUTHOR_WORDS.has(cleaned)) return false;
  if (/(?:年度|年次|世紀|年代|月|日|現在|時点|当時|以前|以降|調査|報告書?の?結果)$/.test(cleaned)) {
    return false;
  }
  return /[A-Za-z]{2,}|[\p{Script=Han}\p{Script=Katakana}]{2,}/u.test(cleaned);
}

function extractParenItems(inner) {
  const items = [];
  for (const part of inner.split(/[;；]/)) {
    const trimmed = part.trim();
    const yearMatch = trimmed.match(/[,，、\s]+((?:1[89]|20)\d{2}[a-z]?|n\s*\.\s*d\s*\.)(?:\s*[,，:：]\s*(?:pp?\.?\s*\d+(?:\s*[-–]\s*\d+)?|\d+頁))?\s*$/i);
    if (!yearMatch) continue;
    const authorPart = trimmed.slice(0, yearMatch.index).trim();
    if (!isPlausibleAuthor(authorPart)) continue;
    const yearRaw = yearMatch[1].replace(/\s+/g, "").toLowerCase();
    items.push({
      author: authorPart
        .replace(/^(?:e\.g\.|cf\.|see|例えば|たとえば|例：|出典：|出所：|引用：)\s*/i, "")
        .trim(),
      year: YEAR_PATTERN.test(yearRaw) ? yearRaw.slice(0, 4) : null,
      isNd: yearRaw === "n.d.",
      raw: trimmed,
    });
  }
  return items;
}

export function extractBodyCitations(paragraphs, footnotes = []) {
  const authorYearCitations = [];
  const numericCitations = new Set();
  const seenAuthorYear = new Set();

  const sources = [
    ...paragraphs.filter((paragraph) => paragraph.text && !paragraph.isHeading).map((paragraph) => ({
      text: paragraph.text,
      paragraph,
    })),
    ...footnotes.map((note) => ({ text: note.text, paragraph: null })),
  ];

  for (const { text, paragraph } of sources) {
    const normalized = normalizeText(text);

    for (const match of normalized.matchAll(PAREN_CITATION)) {
      for (const item of extractParenItems(match[1])) {
        const key = `${normalizeAuthorKey(item.author)}::${item.year ?? "nd"}`;
        if (!seenAuthorYear.has(key)) {
          seenAuthorYear.add(key);
          authorYearCitations.push({ ...item, paragraph });
        }
      }
    }

    for (const match of normalized.matchAll(NARRATIVE_CITATION)) {
      const authorPart = match[1].trim();
      const yearRaw = match[2].replace(/\s+/g, "").toLowerCase();
      if (!isPlausibleAuthor(authorPart)) continue;
      const year = YEAR_PATTERN.test(yearRaw) ? yearRaw.slice(0, 4) : null;
      const key = `${normalizeAuthorKey(authorPart)}::${year ?? "nd"}`;
      if (!seenAuthorYear.has(key)) {
        seenAuthorYear.add(key);
        authorYearCitations.push({
          author: authorPart,
          year,
          isNd: yearRaw === "n.d.",
          raw: match[0],
          paragraph,
        });
      }
    }

    for (const match of normalized.matchAll(NUMERIC_CITATION)) {
      for (const part of match[1].split(/[,，]/)) {
        const range = part.trim().match(/^(\d+)\s*[-–]\s*(\d+)$/);
        if (range) {
          const start = Number(range[1]);
          const end = Number(range[2]);
          if (start <= end && end - start <= 20) {
            for (let n = start; n <= end; n += 1) numericCitations.add(n);
          }
        } else if (/^\d+$/.test(part.trim())) {
          numericCitations.add(Number(part.trim()));
        }
      }
    }
  }

  return { authorYearCitations, numericCitations };
}

function citationMatchesReference(citation, refKey) {
  if (citation.year && refKey.year && citation.year !== refKey.year) {
    return false;
  }
  if (citation.isNd && !refKey.isNd && refKey.year) {
    return false;
  }

  const citationAuthor = normalizeAuthorKey(
    citation.author
      .split(/[・、,，&＆]|\s+and\s+|\s+et\s+al/i)[0]
      .replace(/(?:ら|他)$/, ""),
  );
  if (!citationAuthor) return false;

  if (
    refKey.authorTokens.some(
      (token) => token.includes(citationAuthor) || citationAuthor.includes(token),
    )
  ) {
    return true;
  }

  // 参考文献文字列全体へのフォールバック照合（機関名や英語表記ゆれ対策）
  const normalizedRefText = normalizeAuthorKey(refKey.text);
  if (citationAuthor.length >= 2 && normalizedRefText.includes(citationAuthor)) {
    return !citation.year || !refKey.year || citation.year === refKey.year;
  }
  return false;
}

function referenceAppearsInBody(refKey, bodyTextNormalized, numericCitations) {
  if (numericCitations.size > 0 && refKey.index && numericCitations.has(refKey.index)) {
    return true;
  }
  if (refKey.authorTokens.length === 0) return true; // 著者を抽出できない文献は誤検出防止のためスキップ

  for (const token of refKey.authorTokens) {
    if (token.length < 2) continue;
    if (!bodyTextNormalized.includes(token)) continue;
    // 年号がある場合は、本文中にその年号も出現していれば一致とみなす（著者のみでも一致候補）
    if (!refKey.year || bodyTextNormalized.includes(refKey.year)) {
      return true;
    }
  }
  return false;
}

export function crossCheckCitations(document) {
  const references = document.references ?? [];
  const hasBodyText = (document.paragraphs ?? []).some((p) => p.text?.trim());
  if (references.length === 0 || !hasBodyText) {
    return { missingInReferences: [], uncitedReferences: [] };
  }

  const refKeys = references.map(parseReferenceKey);
  const { authorYearCitations, numericCitations } = extractBodyCitations(
    document.paragraphs ?? [],
    document.footnotes ?? [],
  );

  // 本文で引用されているのに参考文献一覧に見つからないもの
  const missingInReferences = authorYearCitations.filter(
    (citation) => !refKeys.some((refKey) => citationMatchesReference(citation, refKey)),
  );

  // 参考文献一覧にあるのに本文・脚注で見つからないもの
  const bodyTextNormalized = normalizeAuthorKey(
    [
      ...(document.paragraphs ?? []).map((p) => p.text),
      ...(document.footnotes ?? []).map((f) => f.text),
      ...(document.tables ?? []).map((t) => t.text),
    ].join(" "),
  );
  const uncitedReferences = refKeys.filter(
    (refKey) => !referenceAppearsInBody(refKey, bodyTextNormalized, numericCitations),
  );

  return {
    missingInReferences,
    uncitedReferences,
  };
}
