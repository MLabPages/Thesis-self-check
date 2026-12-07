import { findSensitiveText } from "./privacy.js";
import { referenceDate } from "./referenceDate.js";

function result({ category, severity = "warning", location, title, original, suggestion, reason, ranges }) {
  return {
    id: crypto.randomUUID(),
    category,
    severity,
    location,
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

function checkStyleMixture(document, sectionMap) {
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
  if (politeHits.length < 3 || plainHits.length < 3) return [];

  const minority = politeHits.length <= plainHits.length ? politeHits : plainHits;
  const minorityLabel = minority === politeHits ? "です・ます調" : "である調";
  return minority.slice(0, 5).map(({ paragraph, sentence }) =>
    result({
      category: "誤字脱字・文章表現",
      location: paragraphLocation(paragraph, sectionMap),
      title: "文体の混在（です・ます／である）",
      original: sentence,
      suggestion: `文書内で「です・ます調」${politeHits.length}文と「である調」${plainHits.length}文が混在しています。研究室の指定に合わせてどちらかへ統一してください。`,
      reason: `少数派の${minorityLabel}の文を最大5件表示しています。どちらかに統一されている場合、この指摘は表示されません。`,
    }),
  );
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
      title: explicit ? "主観的な表現" : "「思う」の使用",
      original: sentence,
      suggestion: "筆者の判断を述べている場合は、判断の根拠となる資料や分析結果を示してください。",
      reason: "文末が筆者自身の判断として読める箇所を確認しています。",
    });
  }
  return null;
}

function checkWriting(document, sectionMap) {
  const findings = [];
  const fullText = document.paragraphs.map((paragraph) => paragraph.text).join("\n");
  let asciiCommaFindings = 0;
  let duplicateFindings = 0;
  let fullwidthFindings = 0;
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
  findings.push(...checkStyleMixture(document, sectionMap));
  findings.push(...checkVariantSpelling(fullText));
  return [...findings, ...checkRepeatedSentences(document, sectionMap)];
}

function checkFormat(document) {
  const findings = [];
  if (document.headings.length === 0 && document.stats.paragraphs >= 5) {
    findings.push(
      result({
        category: "書式・提出形式",
        severity: "important",
        location: "文書全体",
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
          title: `見出しレベルの飛び（見出し${previousLevel} → 見出し${level}）`,
          original: heading.text,
          suggestion: `直前の見出しレベル${previousLevel}から見出し${level}へ飛んでいます。間のレベルを使うか、見出しスタイルの設定を確認してください。`,
          reason: "見出しレベルが飛ぶと、目次の階層や章・節の構造が崩れて見えます。",
        }),
      );
    }
    previousLevel = level;
  }
  return findings;
}

function checkLogic(document) {
  const findings = [];
  const fullText = document.paragraphs.map((paragraph) => paragraph.text).join("\n");
  if (!/(目的|研究課題|研究の問い|リサーチクエスチョン|本稿の狙い|本研究の狙い|ねらい)/.test(fullText)) {
    findings.push(
      result({
        category: "構成・論理展開",
        severity: "important",
        location: "文書全体",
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
        title: "結論・考察の構成を要確認",
        original: "結論や考察に該当する語を検出できませんでした。",
        suggestion: "研究目的への回答を示す章・節があるか確認してください。",
        reason: "研究目的と結論の対応を学生自身が確認する必要があります。",
      }),
    );
  }
  return findings;
}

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
  const hasDesignDetails =
    /(調査対象|対象者|調査日|調査期間|選定理由|質問項目|分析方法|分析ソフト|使用ソフト|ソフト名|バージョン|サンプル|回答者|手続き|有効回答|回収|尺度|因子分析|回帰分析|相関分析|共分散|SPSS|Excel|R|Python|AMOS|KH Coder|jamovi|SmartPLS)/i.test(
      fullText,
    );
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
        title: "先行研究から調査へつながっているか確認",
        original: "調査・分析に関する語は見つかりましたが、先行研究や概念整理の語が少ない可能性があります。",
        suggestion:
          "調査に入る前に、既存研究で何が分かっていて、何が不足しているため自分の調査が必要なのかを説明してください。",
        reason:
          "教員コメントでは、レビューを踏まえて調査目的や方法を位置づける修正が多く見られました。",
      }),
    );
  }

  if (hasSurveyOrInterview && !hasDesignDetails) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "調査方法",
        title: "調査設計の具体性を確認",
        original: "調査や分析への言及があります。",
        suggestion:
          "調査対象、選定理由、調査日・期間、質問項目、分析方法、使用ソフトなどを方法の章で説明しているか確認してください。",
        reason:
          "初稿へのコメントでは、結果だけでなく調査設計を具体的に書くよう求める指摘が目立ちました。",
      }),
    );
  }

  if (bulletLikeParagraphs.length >= 3) {
    findings.push(
      result({
        category: "研究内容・妥当性",
        severity: "info",
        location: "文書全体",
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
        title: "結果を解釈・考察まで進めているか確認",
        original: "結果や分析結果への言及があります。",
        suggestion:
          "結果を示すだけで終わらず、なぜその結果になったのか、先行研究と比べて何が言えるのか、研究目的にどう答えるのかを書いてください。",
        reason:
          "教員コメントでは、結果の説明から考察・示唆へつなげる修正が複数見られました。",
      }),
    );
  }

  return findings;
}

function toHalfwidthNumber(value) {
  return Number(value.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)));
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
      title: `${kind}番号に欠番の可能性（${missing.map((number) => `${kind}${number}`).join("・")}）`,
      original: `本文中で参照されている${kind}番号：${numbers.map((number) => `${kind}${number}`).join("、")}`,
      suggestion: `${missing.map((number) => `${kind}${number}`).join("・")}が本文で参照されていません。番号の振り直し忘れ、または${kind}の削除に伴う参照の消し忘れがないか確認してください。`,
      reason: `${kind}番号は1から順に連続させるのが原則です。意図的な構成であれば無視してください。`,
    }),
  ];
}

function checkFigures(document) {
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
        title: "図表の出典・自作表記を確認",
        original: captionsWithoutSource.slice(0, 3).map((item) => item.text).join("\n"),
        suggestion:
          "表示した図表について、出典、自作・筆者作成、加工の有無をキャプション付近に示しているか確認してください。",
        reason:
          "図表番号で始まる段落と、その前後の段落だけを確認しています。図中に出典を記載している場合は無視してください。",
      }),
    );
  }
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
          title: "発行年が不足している可能性",
          original: reference.text,
          suggestion: "発行年、不明の場合は指定形式の「n.d.」が必要か確認してください。",
          reason: "文献の特定と引用形式の統一に必要です。",
        }),
      );
    }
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
      title: `${finding.type}の可能性`,
      original: finding.value,
      suggestion: "匿名化、削除、または掲載同意の有無を確認してください。",
      reason: "AIへ送信する場合、この値は自動的にマスクする対象です。",
    }),
  );
}

export function runLocalChecks(document, selectedChecks) {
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
  return selectedChecks.flatMap((id) => checks[id]?.(document, sectionMap) ?? []);
}
