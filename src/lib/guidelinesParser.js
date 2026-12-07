function normalizeGuidelineText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n");
}

function parseNumber(raw) {
  const cleaned = String(raw ?? "").replace(/[,，\s]/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function snippetAround(text, index, length = 36) {
  const start = Math.max(0, index - 10);
  const end = Math.min(text.length, index + length);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function extractCharacterLimits(text) {
  let minCharacters = null;
  let maxCharacters = null;
  let snippet = "";

  // 例: 12,000~20,000字 / 15000文字から25000文字
  const rangeMatch = text.match(
    /(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(?:文字|字)?\s*(?:[~〜～\-－]|から)\s*(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(?:文字|字)(?:程度|以内)?/,
  );
  if (rangeMatch) {
    const low = parseNumber(rangeMatch[1]);
    const high = parseNumber(rangeMatch[2]);
    if (low && high && low >= 1000 && high >= low) {
      minCharacters = low;
      maxCharacters = high;
      snippet = snippetAround(text, rangeMatch.index, rangeMatch[0].length + 12);
    }
  }

  // 例: 20,000字以上 / 12000文字以上 / 2万字以上
  if (!minCharacters) {
    const minMatch = text.match(
      /(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(?:文字|字)\s*以上/,
    );
    if (minMatch) {
      const value = parseNumber(minMatch[1]);
      if (value && value >= 1000) {
        minCharacters = value;
        snippet = snippetAround(text, minMatch.index, minMatch[0].length + 12);
      }
    }
  }
  if (!minCharacters) {
    const manMatch = text.match(/(\d(?:\.\d)?)\s*万\s*(?:文字|字)\s*(?:以上|程度)/);
    if (manMatch) {
      const value = Math.round(Number(manMatch[1]) * 10000);
      if (Number.isFinite(value) && value >= 1000) {
        minCharacters = value;
        snippet = snippetAround(text, manMatch.index, manMatch[0].length + 12);
      }
    }
  }

  // 例: 400字詰原稿用紙30枚以上 -> 12,000字
  if (!minCharacters) {
    const genkouMatch = text.match(/400\s*字詰[め]?\s*(?:原稿用紙)?\s*(?:で)?\s*(\d{2,3})\s*枚\s*(?:以上|程度)/);
    if (genkouMatch) {
      const pages = Number(genkouMatch[1]);
      if (Number.isFinite(pages) && pages >= 5) {
        minCharacters = pages * 400;
        snippet = snippetAround(text, genkouMatch.index, genkouMatch[0].length + 12);
      }
    }
  }

  // 上限のみの例: 30,000字以内 / 20000文字以下
  if (!maxCharacters) {
    const maxMatch = text.match(
      /(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(?:文字|字)\s*(?:以内|以下|まで)/,
    );
    if (maxMatch) {
      const value = parseNumber(maxMatch[1]);
      if (value && value >= 1000 && (!minCharacters || value >= minCharacters)) {
        maxCharacters = value;
        if (!snippet) snippet = snippetAround(text, maxMatch.index, maxMatch[0].length + 12);
      }
    }
  }

  return { minCharacters, maxCharacters, snippet };
}

function extractPaperSize(text) {
  const match = text.match(/(?:用紙(?:サイズ)?|サイズ|版|判)?[^\n]{0,12}\b(A4|B5)\b/i);
  if (!match) return { paperSize: null, snippet: "" };
  return {
    paperSize: match[1].toUpperCase(),
    snippet: snippetAround(text, match.index, match[0].length + 12),
  };
}

function extractMargins(text) {
  const marginLines = text
    .split("\n")
    .filter((line) => /余白|マージン|margin/i.test(line))
    .join(" ");
  if (!marginLines) return { marginsMm: null, snippet: "" };

  const toMm = (num, unit) => {
    const value = Number(num);
    if (!Number.isFinite(value) || value <= 0) return null;
    return /cm|センチ/i.test(unit) ? Math.round(value * 10) : Math.round(value);
  };

  const result = { top: null, bottom: null, left: null, right: null };

  // 個別指定: 上35mm、下30mm、左右25mm 等
  const topBottom = marginLines.match(/上下\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/i);
  if (topBottom) {
    const mm = toMm(topBottom[1], topBottom[2]);
    result.top = mm;
    result.bottom = mm;
  }
  const leftRight = marginLines.match(/左右\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/i);
  if (leftRight) {
    const mm = toMm(leftRight[1], leftRight[2]);
    result.left = mm;
    result.right = mm;
  }
  const individual = [
    ["top", /(?:^|[^\p{Script=Han}])上(?:部|余白)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/iu],
    ["bottom", /(?:^|[^\p{Script=Han}])下(?:部|余白)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/iu],
    ["left", /(?:^|[^\p{Script=Han}])左(?:側|余白)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/iu],
    ["right", /(?:^|[^\p{Script=Han}])右(?:側|余白)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/iu],
  ];
  for (const [key, regex] of individual) {
    const match = marginLines.match(regex);
    if (match) result[key] = toMm(match[1], match[2]);
  }

  // 一律指定: 上下左右30mm / 余白30mm
  if (result.top === null && result.bottom === null && result.left === null && result.right === null) {
    const uniform = marginLines.match(/(?:上下左右|四辺|余白|マージン)[^\d]{0,12}(\d+(?:\.\d+)?)\s*(mm|cm|ミリ|センチ)/i);
    if (uniform) {
      const mm = toMm(uniform[1], uniform[2]);
      result.top = mm;
      result.bottom = mm;
      result.left = mm;
      result.right = mm;
    }
  }

  const hasAny = Object.values(result).some((v) => v !== null);
  return {
    marginsMm: hasAny ? result : null,
    snippet: hasAny ? marginLines.slice(0, 80).trim() : "",
  };
}

function extractFontRequirement(text) {
  // 具体的なフォント名または書体ファミリーを検出
  const fontCandidates = [
    { key: "mincho", label: "MS明朝", regex: /M\s*S\s*(?:P)?\s*明朝/i },
    { key: "mincho", label: "游明朝", regex: /游明朝/i },
    { key: "mincho", label: "ヒラギノ明朝", regex: /ヒラギノ明朝/i },
    { key: "mincho", label: "明朝体", regex: /明朝(?:体)?/ },
    { key: "gothic", label: "MSゴシック", regex: /M\s*S\s*(?:P)?\s*ゴシック/i },
    { key: "gothic", label: "游ゴシック", regex: /游ゴシック/i },
    { key: "gothic", label: "ゴシック体", regex: /ゴシック(?:体)?/ },
  ];

  // 「本文」「フォント」「書体」がある行を優先して探す
  const relevantLines = text
    .split("\n")
    .filter((line) => /フォント|書体|本文|文字|明朝|ゴシック/.test(line));
  const searchArea = relevantLines.join("\n") || text;

  for (const candidate of fontCandidates) {
    const match = searchArea.match(candidate.regex);
    if (match) {
      return {
        preferredFont: candidate.key,
        preferredFontLabel: candidate.label,
        snippet: snippetAround(searchArea, match.index, match[0].length + 14),
      };
    }
  }
  return { preferredFont: null, preferredFontLabel: "", snippet: "" };
}

function extractFontSizeRequirement(text) {
  // 本文の文字サイズ（8〜14pt の範囲を本文サイズとみなす）
  const relevantLines = text
    .split("\n")
    .filter((line) => /本文|文字サイズ|フォント|ポイント|pt/i.test(line));
  const searchArea = relevantLines.join("\n") || text;

  for (const match of searchArea.matchAll(/(\d{1,2}(?:\.\d)?)\s*(?:pt|ポイント|ﾎﾟｲﾝﾄ)/gi)) {
    const size = Number(match[1]);
    if (Number.isFinite(size) && size >= 8 && size <= 14) {
      return {
        preferredFontSize: size,
        snippet: snippetAround(searchArea, match.index, match[0].length + 14),
      };
    }
  }
  return { preferredFontSize: null, snippet: "" };
}

function extractStyleRequirement(text) {
  if (/である調|だ・である|常体/.test(text) && !/です・ます調|敬体/.test(text)) {
    const match = text.match(/である調|だ・である|常体/);
    return { preferredStyle: "plain", snippet: snippetAround(text, match.index, 24) };
  }
  if (/です・ます調|敬体/.test(text) && !/である調|だ・である|常体/.test(text)) {
    const match = text.match(/です・ます調|敬体/);
    return { preferredStyle: "polite", snippet: snippetAround(text, match.index, 24) };
  }
  // 「常体（である調）を原則」のように片方が指定され、もう片方が禁止されているケース
  if (/(?:である調|だ・である|常体)[^\n。]{0,16}(?:統一|原則|使用|用いる|とする)/.test(text)) {
    const match = text.match(/(?:である調|だ・である|常体)[^\n。]{0,16}(?:統一|原則|使用|用いる|とする)/);
    return { preferredStyle: "plain", snippet: snippetAround(text, match.index, match[0].length + 8) };
  }
  if (/(?:です・ます調|敬体)[^\n。]{0,16}(?:統一|原則|使用|用いる|とする)/.test(text)) {
    const match = text.match(/(?:です・ます調|敬体)[^\n。]{0,16}(?:統一|原則|使用|用いる|とする)/);
    return { preferredStyle: "polite", snippet: snippetAround(text, match.index, match[0].length + 8) };
  }
  return { preferredStyle: "auto", snippet: "" };
}

function extractPunctuationRequirement(text) {
  if (/[「『]?\s*、\s*[」』]?\s*[と・および]?\s*[「『]?\s*。\s*[」』]?/.test(text)) {
    const match = text.match(/[「『]?\s*、\s*[」』]?\s*[と・および]?\s*[「『]?\s*。\s*[」』]?/);
    return { preferredPunctuation: "ten-maru", snippet: snippetAround(text, match.index, 24) };
  }
  if (/[「『]?\s*，\s*[」』]?\s*[と・および]?\s*[「『]?\s*．\s*[」』]?|カンマ[・と]ピリオド/.test(text)) {
    const match = text.match(/[「『]?\s*，\s*[」』]?\s*[と・および]?\s*[「『]?\s*．\s*[」』]?|カンマ[・と]ピリオド/);
    return { preferredPunctuation: "comma-period", snippet: snippetAround(text, match.index, 24) };
  }
  return { preferredPunctuation: "auto", snippet: "" };
}

function extractCitationStyle(text) {
  const styles = [
    { label: "APA第7版", regex: /APA\s*(?:第?\s*7\s*版|7th)/i },
    { label: "APA形式", regex: /\bAPA\b/i },
    { label: "SIST02", regex: /SIST\s*0?2/i },
    { label: "MLA形式", regex: /\bMLA\b/i },
    { label: "Chicago形式", regex: /Chicago|シカゴ(?:スタイル|形式)/i },
    { label: "ハーバード方式", regex: /ハーバード(?:方式|スタイル|形式)|Harvard/i },
  ];
  for (const style of styles) {
    const match = text.match(style.regex);
    if (match) {
      return {
        citationStyle: style.label,
        snippet: snippetAround(text, match.index, match[0].length + 14),
      };
    }
  }
  return { citationStyle: null, snippet: "" };
}

export function parseGuidelinesText(rawText, sourceName = "") {
  const text = normalizeGuidelineText(rawText);
  const { minCharacters, maxCharacters, snippet: charSnippet } = extractCharacterLimits(text);
  const { paperSize, snippet: paperSnippet } = extractPaperSize(text);
  const { marginsMm, snippet: marginSnippet } = extractMargins(text);
  const { preferredFont, preferredFontLabel, snippet: fontSnippet } = extractFontRequirement(text);
  const { preferredFontSize, snippet: fontSizeSnippet } = extractFontSizeRequirement(text);
  const { preferredStyle, snippet: styleSnippet } = extractStyleRequirement(text);
  const { preferredPunctuation, snippet: punctSnippet } = extractPunctuationRequirement(text);
  const { citationStyle, snippet: citationSnippet } = extractCitationStyle(text);

  const requiredItems = {
    pageNumbers: /ページ番号|頁番号|ノンブル|通し番号/.test(text),
    toc: /目次/.test(text),
    abstract: /要旨|要約|アブストラクト|\babstract\b/i.test(text),
    references: /参考文献|引用文献/.test(text),
    titlePage: /表紙|タイトルページ/.test(text),
  };

  const extractedNotes = [];
  if (minCharacters || maxCharacters) {
    const value =
      minCharacters && maxCharacters
        ? `${minCharacters.toLocaleString()}〜${maxCharacters.toLocaleString()}文字`
        : minCharacters
          ? `${minCharacters.toLocaleString()}文字以上`
          : `${maxCharacters.toLocaleString()}文字以内`;
    extractedNotes.push({ key: "characters", label: "文字数", value, snippet: charSnippet });
  }
  if (paperSize) {
    extractedNotes.push({ key: "paperSize", label: "用紙サイズ", value: paperSize, snippet: paperSnippet });
  }
  if (marginsMm) {
    const parts = [
      marginsMm.top !== null ? `上${marginsMm.top}mm` : null,
      marginsMm.bottom !== null ? `下${marginsMm.bottom}mm` : null,
      marginsMm.left !== null ? `左${marginsMm.left}mm` : null,
      marginsMm.right !== null ? `右${marginsMm.right}mm` : null,
    ].filter(Boolean);
    extractedNotes.push({ key: "margins", label: "余白", value: parts.join("・"), snippet: marginSnippet });
  }
  if (preferredFont) {
    extractedNotes.push({ key: "font", label: "本文フォント", value: preferredFontLabel, snippet: fontSnippet });
  }
  if (preferredFontSize) {
    extractedNotes.push({ key: "fontSize", label: "本文文字サイズ", value: `${preferredFontSize}pt`, snippet: fontSizeSnippet });
  }
  if (preferredStyle !== "auto") {
    extractedNotes.push({
      key: "style",
      label: "文体",
      value: preferredStyle === "plain" ? "である調（常体）" : "です・ます調（敬体）",
      snippet: styleSnippet,
    });
  }
  if (preferredPunctuation !== "auto") {
    extractedNotes.push({
      key: "punctuation",
      label: "句読点",
      value: preferredPunctuation === "ten-maru" ? "「、」「。」" : "「，」「．」",
      snippet: punctSnippet,
    });
  }
  if (citationStyle) {
    extractedNotes.push({ key: "citationStyle", label: "引用形式", value: citationStyle, snippet: citationSnippet });
  }
  const reqLabels = [
    requiredItems.pageNumbers && "ページ番号",
    requiredItems.toc && "目次",
    requiredItems.abstract && "要旨",
    requiredItems.references && "参考文献",
    requiredItems.titlePage && "表紙",
  ].filter(Boolean);
  if (reqLabels.length > 0) {
    extractedNotes.push({ key: "requiredItems", label: "記載要素", value: reqLabels.join("・"), snippet: "" });
  }

  return {
    sourceName,
    rawLength: text.length,
    minCharacters,
    maxCharacters,
    paperSize,
    marginsMm,
    preferredFont,
    preferredFontLabel,
    preferredFontSize,
    preferredStyle,
    preferredPunctuation,
    citationStyle,
    requiredItems,
    extractedNotes,
  };
}
