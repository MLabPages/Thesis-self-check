import assert from "node:assert/strict";

import { checkOrigin, clientIdentity, isRateLimited } from "./api/_lib/guard.js";
import reviewHandler from "./api/review.js";
import bibliographyHandler from "./api/bibliography.js";
import { isDocumentTitleStyle, isReferenceEndParagraph } from "./src/lib/docxParser.js";
import { runLocalChecks } from "./src/lib/localChecks.js";
import { findSensitiveText, maskSensitiveText, prepareAiPayload } from "./src/lib/privacy.js";
import { buildReviewPrompt } from "./src/lib/reviewPrompt.js";
import { parseGuidelinesText } from "./src/lib/guidelinesParser.js";
import { buildSnippetSegments, getExportableFindings, resolveTargetParagraphId } from "./src/lib/docxCommentExporter.js";
import {
  clearAllSavedGuidelines,
  loadSavedGuidelinesState,
  persistSavedGuidelinesState,
  removeSavedGuideline,
  upsertSavedGuideline,
} from "./src/lib/guidelineStorage.js";

function makeDocument(texts, overrides = {}) {
  const paragraphs = texts.map((text, index) => ({
    id: `p${index + 1}`,
    index: index + 1,
    text,
    styleId: "",
    styleName: "",
    isHeading: false,
    headingLevel: null,
  }));
  return {
    paragraphs,
    sections: [{ id: "section-0", heading: "本文", level: 0, paragraphs }],
    headings: [],
    tables: [],
    footnotes: [],
    references: [],
    stats: {
      characters: texts.join("").length,
      paragraphs: paragraphs.length,
      headings: 0,
      tables: 0,
      figures: 0,
      footnotes: 0,
      references: 0,
    },
    ...overrides,
  };
}

const previousAllowedOrigin = process.env.ALLOWED_ORIGIN;
process.env.ALLOWED_ORIGIN = "https://example.com";
assert.equal(
  checkOrigin({ headers: { origin: "https://example.com.evil.test" } }),
  false,
  "許可URLに似た別オリジンを拒否する",
);
assert.equal(
  checkOrigin({ headers: { referer: "https://example.com/check" } }),
  true,
  "許可URL内のRefererを許可する",
);
assert.equal(
  checkOrigin({ headers: {} }),
  false,
  "OriginもRefererもないリクエストは許可URL設定時に拒否する",
);
if (previousAllowedOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
else process.env.ALLOWED_ORIGIN = previousAllowedOrigin;

const previousUnsetOrigin = process.env.ALLOWED_ORIGIN;
delete process.env.ALLOWED_ORIGIN;
assert.equal(
  checkOrigin({ headers: { origin: "https://example.com", host: "example.com" } }),
  false,
  "許可URL未設定ではリクエストを拒否する",
);
if (previousUnsetOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
else process.env.ALLOWED_ORIGIN = previousUnsetOrigin;

// プレビューの追加許可は、Vercel自身が設定する当該デプロイのURLに限定する。
const originEnvKeys = ["ALLOWED_ORIGIN", "VERCEL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_BRANCH_URL"];
const savedOriginEnv = Object.fromEntries(originEnvKeys.map((key) => [key, process.env[key]]));
try {
  process.env.ALLOWED_ORIGIN = "https://production.example.com";
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "preview";
  process.env.VERCEL_URL = "thesis-deployment-123.vercel.app";
  process.env.VERCEL_BRANCH_URL = "thesis-git-improvements.vercel.app";
  const originRequest = (origin) => ({ headers: { origin } });
  assert.equal(checkOrigin(originRequest("https://thesis-deployment-123.vercel.app")), true);
  assert.equal(checkOrigin(originRequest("https://thesis-git-improvements.vercel.app")), true);
  assert.equal(checkOrigin({ headers: { referer: "https://thesis-git-improvements.vercel.app/check" } }), true);
  assert.equal(checkOrigin(originRequest("https://production.example.com")), true);
  for (const origin of [
    "https://another-project.vercel.app",
    "https://thesis-git-improvements.vercel.app.evil.test",
    "http://thesis-git-improvements.vercel.app",
    "https://thesis-git-improvements.vercel.app:444",
    "null",
  ]) assert.equal(checkOrigin(originRequest(origin)), false, `別オリジンを拒否: ${origin}`);
  assert.equal(checkOrigin({ headers: { host: "thesis-git-improvements.vercel.app" } }), false);
  assert.equal(checkOrigin({ headers: { origin: "https://evil.test", host: "thesis-git-improvements.vercel.app" } }), false);

  let bibliographyStatus;
  await bibliographyHandler(
    { method: "POST", headers: { origin: "https://thesis-git-improvements.vercel.app" }, body: {}, socket: { remoteAddress: "preview-origin-test" } },
    { status(code) { bibliographyStatus = code; return this; }, json() { return this; }, setHeader() {} },
  );
  assert.equal(bibliographyStatus, 400, "プレビューからのAPI呼び出しはOrigin制限を通過し、入力検証まで到達する");

  delete process.env.ALLOWED_ORIGIN;
  assert.equal(checkOrigin(originRequest("https://thesis-git-improvements.vercel.app")), true, "プレビュー自身は本番の許可URL設定なしでも利用可能");
  process.env.VERCEL_ENV = "production";
  assert.equal(checkOrigin(originRequest("https://thesis-git-improvements.vercel.app")), false, "本番でプレビューURLを自動許可しない");
  process.env.ALLOWED_ORIGIN = "https://production.example.com";
  assert.equal(checkOrigin(originRequest("https://production.example.com")), true);
  assert.equal(checkOrigin(originRequest("https://thesis-deployment-123.vercel.app")), false);
  process.env.VERCEL_ENV = "preview";
  process.env.VERCEL = "0";
  assert.equal(checkOrigin(originRequest("https://thesis-git-improvements.vercel.app")), false, "Vercel外では自動許可しない");
  process.env.VERCEL = "1";
  process.env.VERCEL_BRANCH_URL = "evil.test";
  process.env.VERCEL_URL = "thesis.vercel.app/path";
  assert.equal(checkOrigin(originRequest("https://evil.test")), false, "不正な自動URLを拒否する");
} finally {
  for (const [key, value] of Object.entries(savedOriginEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

assert.equal(
  clientIdentity({ headers: { "x-vercel-forwarded-for": "203.0.113.9" } }),
  "203.0.113.9",
  "Vercel Edgeが付与するアドレスを利用者の識別子にする",
);

const limitRequest = { headers: { "x-vercel-forwarded-for": "198.51.100.7" } };
for (let attempt = 0; attempt < 3; attempt += 1) {
  assert.equal(isRateLimited(limitRequest, 3), false, "上限内の呼び出しは通す");
}
assert.equal(isRateLimited(limitRequest, 3), true, "上限を超えた呼び出しを止める");
assert.equal(
  isRateLimited({ headers: { "x-forwarded-for": "1.2.3.4", "x-vercel-forwarded-for": "198.51.100.7" } }, 3),
  true,
  "任意のX-Forwarded-Forを変えても同じ利用者として制限する",
);

const previousAiEnabled = process.env.AI_REVIEW_ENABLED;
const previousReviewOrigin = process.env.ALLOWED_ORIGIN;
delete process.env.AI_REVIEW_ENABLED;
process.env.ALLOWED_ORIGIN = "https://example.com";
let reviewStatus = null;
let reviewBody = null;
await reviewHandler(
  {
    method: "POST",
    headers: { origin: "https://example.com", host: "example.com" },
    body: {},
    socket: { remoteAddress: "test-review-disabled" },
  },
  {
    status(code) {
      reviewStatus = code;
      return this;
    },
    json(body) {
      reviewBody = body;
      return this;
    },
    setHeader() {},
  },
);
assert.equal(reviewStatus, 503, "AIレビューAPIは既定で無効にする");
assert.equal(reviewBody?.error, "AI review is disabled");
if (previousAiEnabled === undefined) delete process.env.AI_REVIEW_ENABLED;
else process.env.AI_REVIEW_ENABLED = previousAiEnabled;
if (previousReviewOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
else process.env.ALLOWED_ORIGIN = previousReviewOrigin;

assert.equal(isDocumentTitleStyle("ChapterTitle", "Chapter Title"), false);
assert.equal(isDocumentTitleStyle("Title", "Title"), true);
assert.equal(
  isReferenceEndParagraph({ text: "付録A 調査票", isHeading: true }),
  true,
  "名前付き付録を参考文献の終了見出しとして認識する",
);

const dateDocument = makeDocument(["調査日は 20250101 である。"]);
assert.equal(findSensitiveText(dateDocument).length, 0, "日付を学籍番号候補にしない");
assert.equal(prepareAiPayload(dateDocument, ["writing"]).sections[0].paragraphs[0].text.includes("20250101"), true);
const studentDocument = makeDocument(["学籍番号 20250101"]);
assert.equal(findSensitiveText(studentDocument)[0]?.type, "学籍番号候補");
assert.match(prepareAiPayload(studentDocument, ["writing"]).sections[0].paragraphs[0].text, /学籍番号候補/);

const orderedMasking = maskSensitiveText("連絡先 user@example.com 学籍番号 20250101");
assert.match(orderedMasking, /メールアドレス/, "メールアドレスを隠す");
assert.match(
  orderedMasking,
  /学籍番号候補/,
  "先に別のパターンを置換しても学籍番号の判定が変わらない",
);
assert.equal(
  maskSensitiveText("調査日は 20250101 である。").includes("20250101"),
  true,
  "手がかりのない数値は日付として残す",
);

const quoteDocument = makeDocument(["参加者は「重要だと思う」と回答した。"]);
assert.equal(
  runLocalChecks(quoteDocument, ["writing"]).some((finding) => finding.title === "「思う」の使用"),
  false,
  "直接引用内の「思う」を指摘しない",
);

const opinions = makeDocument([
  "選手の努力や人柄を知ることで応援したいと思うか、クラブの理念や活動に共感することで応援したいと思うかを確認する。",
  "消費者がその商品を買いたいと思う可能性がある。",
  "消費者はそのチームを応援したいと思う。",
  "この説明が結果に当てはまると思う。",
  "筆者はこの結果が重要だと感じる。",
]);
assert.deepEqual(
  runLocalChecks(opinions, ["writing"]).filter(({ title }) =>
    title === "「思う」の使用" || title === "主観的な表現",
  ).map(({ location }) => location),
  ["本文 4段落", "本文 5段落"],
);

const repeated = "回答者の基本属性と各質問に対する回答の分布を確認した。";
const repeatedDocument = makeDocument([
  repeated + repeated,
  "SNS上での情報接触と観戦意向の関連をアンケートで確認した。",
  "SNS上での情報接触と観戦意向の関連をアンケートで確認した。",
  repeated,
]);
const repeatedFindings = runLocalChecks(repeatedDocument, ["writing"])
  .filter(({ title }) => title === "同じ文が繰り返されています");
assert.equal(repeatedFindings.length, 2);
assert.match(repeatedFindings[0].suggestion, /同じ段落内/);
assert.match(repeatedFindings[1].suggestion, /本文 2段落/);

const withNote = "ブランドへの愛着は対象との心理的な結びつきと定義される。";
const sourceDocument = makeDocument([
  "ブランド経験とは、ブランドとの接点から生じる反応のことである。",
  "先行研究ではクラブへの愛着と観戦頻度に関連があると指摘されている。",
  "知覚品質は製品の全体的な優秀さに関する評価と定義される（田中，2020）。",
  "関与は対象に対する主観的な重要性と定義される［2］。",
  "そこで本研究では月に1回以上の観戦を継続的な観戦と定義する。",
  "佐藤によれば、その概念には二つの側面がある。",
  "出典：佐藤（2021）",
  withNote + "先行研究では別の関連も指摘されている。",
  "前年とは全く異なる状況である。",
]);
sourceDocument.paragraphs[7].noteOffsets = [withNote.length - 1];
const sourceFindings = runLocalChecks(sourceDocument, ["citations"])
  .filter(({ title }) => title.endsWith("の出典を確認"));
assert.deepEqual(sourceFindings.map(({ title, location }) => [title, location]), [
  ["用語の定義の出典を確認", "本文 1段落"],
  ["先行研究・議論の出典を確認", "本文 2段落"],
  ["先行研究・議論の出典を確認", "本文 8段落"],
]);

const widthDocument = makeDocument(["ブランド経験を４つに分け、4つ目を説明した。"]);
const widthFinding = runLocalChecks(widthDocument, ["writing"]).find((finding) =>
  finding.title.startsWith("全角英数字を確認"),
);
assert.deepEqual(widthFinding?.ranges, [[7, 8]], "全角文字だけを強調する");

const decorativeDocument = makeDocument(["表紙"], {
  tables: [{ id: "table1", rows: [["氏名"]], text: "氏名" }],
  stats: {
    characters: 2,
    paragraphs: 1,
    headings: 0,
    tables: 1,
    figures: 1,
    footnotes: 0,
    references: 0,
  },
});
assert.equal(runLocalChecks(decorativeDocument, ["figures"]).length, 0, "ロゴやレイアウト表だけでは警告しない");

const captionDocument = makeDocument(["先行研究を参考にした。", "図1 概念モデル"]);
assert.equal(
  runLocalChecks(captionDocument, ["figures"]).some(
    (finding) => finding.title === "図表の出典・自作表記を確認",
  ),
  true,
  "無関係な「参考」の語で図表出典確認を抑止しない",
);

const payloadDocument = makeDocument(["本文 user@example.com"], {
  references: [{ id: "ref1", text: "文献 author@example.com" }],
});
assert.equal(prepareAiPayload(payloadDocument, ["writing"]).references.length, 0);
assert.equal(prepareAiPayload(payloadDocument, ["citations"]).references.length, 1);
assert.match(prepareAiPayload(payloadDocument, ["writing"]).sections[0].paragraphs[0].text, /メールアドレス/);

// --- 新規追加ルール（形式的チェック・相互参照・構造/内容チェック）の検証 ---

// 1. Wordコメント・変更履歴・最低文字数・見出し番号の飛び
const formatDoc = makeDocument(["第1章 はじめに", "研究背景を述べる。", "第3章 方法", "調査を行う。"], {
  headings: [
    { id: "p1", index: 1, text: "第1章 はじめに", isHeading: true, headingLevel: 1 },
    { id: "p3", index: 3, text: "第3章 方法", isHeading: true, headingLevel: 1 },
  ],
  metadata: {
    comments: [{ id: "1", author: "教員", text: "ここを修正" }],
    trackedChanges: { insertions: 1, deletions: 1, count: 2, samples: ["挿入：「追記」"] },
    hasPageNumbers: false,
    fontCounts: { "MS 明朝": 5, "游ゴシック": 1 },
    fontSizeCounts: { "10.5": 5, "12": 1 },
  },
});
const formatFindings = runLocalChecks(formatDoc, ["format"], { minCharacters: 5000 });
assert.equal(formatFindings.some((f) => f.groupKey === "format::word-comments"), true, "Wordコメント残りを検出する");
assert.equal(formatFindings.some((f) => f.groupKey === "format::tracked-changes"), true, "変更履歴残りを検出する");
assert.equal(formatFindings.some((f) => f.groupKey === "format::min-characters"), true, "最低文字数不足を検出する");
assert.equal(formatFindings.some((f) => f.groupKey === "format::heading-number-jump"), true, "章番号の飛びを検出する");
assert.equal(formatFindings.some((f) => f.groupKey === "format::font-mix"), true, "本文フォント混在を検出する");

// 2. 未完成メモ・括弧不一致・口語表現・句読点指定・文体指定
const writingExtDoc = makeDocument([
  "ここはTODOとして残している（仮）。",
  "先行研究（田中, 2020) を参照した。",
  "やっぱりすごく重要な結果である。",
  "本研究では、調査を実施します。",
  "分析の結果，有意な差が見られた。",
]);
const writingExtFindings = runLocalChecks(writingExtDoc, ["writing"], {
  preferredStyle: "plain",
  preferredPunctuation: "ten-maru",
});
assert.equal(writingExtFindings.some((f) => f.groupKey === "writing::draft-placeholder"), true, "未完成メモを検出する");
assert.equal(writingExtFindings.some((f) => f.groupKey === "writing::bracket-mismatch"), true, "括弧の全角半角不一致を検出する");
assert.equal(writingExtFindings.some((f) => f.groupKey === "writing::colloquial"), true, "口語表現を検出する");
assert.equal(writingExtFindings.some((f) => f.groupKey === "writing::style-preference"), true, "指定文体違反を検出する");
assert.equal(writingExtFindings.some((f) => f.groupKey === "writing::punctuation-style"), true, "指定句読点違反を検出する");

// 3. 図表キャプションと本文参照の双方向突合
const figCrossDoc = makeDocument([
  "結果を図1と表2に示す。",
  "図1 回答者の属性（筆者作成）",
  "図2 補助グラフ（筆者作成）",
]);
const figCrossFindings = runLocalChecks(figCrossDoc, ["figures"]);
assert.equal(
  figCrossFindings.some((f) => f.groupKey === "figures::unreferenced-caption" && f.title.includes("図2")),
  true,
  "本文中で未参照の図表キャプションを検出する",
);
assert.equal(
  figCrossFindings.some((f) => f.groupKey === "figures::missing-caption" && f.title.includes("表2")),
  true,
  "キャプションがない図表参照を検出する",
);

// 4. 本文中の引用と参考文献一覧の双方向突合
const citationCrossDoc = makeDocument(
  [
    "ブランド経験の概念は重要である（Brakus et al., 2009）。",
    "また、鈴木（2022）も同様の指摘をしている。",
  ],
  {
    references: [
      { id: "ref1", text: "Brakus, J. J., Schmitt, B. H., & Zarantonello, L. (2009). Brand experience. Journal of Marketing, 73(3), 52-68." },
      { id: "ref2", text: "高橋一郎（2018）『マーケティング入門』〇〇出版。" },
    ],
  },
);
const citationCrossFindings = runLocalChecks(citationCrossDoc, ["citations"]);
assert.equal(
  citationCrossFindings.some((f) => f.groupKey === "citations::body-not-in-refs" && f.title.includes("鈴木")),
  true,
  "参考文献一覧にない本文引用を検出する",
);
assert.equal(
  citationCrossFindings.some((f) => f.groupKey === "citations::body-not-in-refs" && f.title.includes("Brakus")),
  false,
  "参考文献一覧にある引用は誤検出しない",
);
assert.equal(
  citationCrossFindings.some((f) => f.groupKey === "citations::ref-not-in-body" && f.original.includes("高橋一郎")),
  true,
  "本文で未引用の参考文献を検出する",
);

// 5. RQの未回収チェック・調査設計の不足要素・考察と先行研究の接続・過大一般化・統計主張の出典漏れ
const contentParagraphs = [
  { id: "p1", index: 1, text: "第1章 はじめに", isHeading: true, headingLevel: 1 },
  { id: "p2", index: 2, text: "本研究の目的はSNS利用の影響を明らかにすることである。RQ1は利用頻度との関連、RQ2は満足度との関連とする。近年、若年層の利用率は80%に達し増加している。", isHeading: false, headingLevel: null },
  { id: "p3", index: 3, text: "第2章 調査方法", isHeading: true, headingLevel: 1 },
  { id: "p4", index: 4, text: "大学生を対象にアンケート調査を実施した。", isHeading: false, headingLevel: null },
  { id: "p5", index: 5, text: "第3章 結果と考察", isHeading: true, headingLevel: 1 },
  { id: "p6", index: 6, text: "分析の結果、RQ1は支持された。この結果から、すべての消費者が同じ行動をとることは間違いなく明らかである。" + "考察を述べる。".repeat(35), isHeading: false, headingLevel: null },
];
const contentDoc = {
  paragraphs: contentParagraphs,
  sections: [
    { id: "section-1", heading: "第1章 はじめに", level: 1, paragraphs: [contentParagraphs[1]] },
    { id: "section-2", heading: "第2章 調査方法", level: 1, paragraphs: [contentParagraphs[3]] },
    { id: "section-3", heading: "第3章 考察", level: 1, paragraphs: [contentParagraphs[5]] },
  ],
  headings: [contentParagraphs[0], contentParagraphs[2], contentParagraphs[4]],
  tables: [],
  footnotes: [],
  references: [],
  stats: {
    characters: contentParagraphs.reduce((s, p) => s + p.text.length, 0),
    paragraphs: contentParagraphs.length,
    headings: 3,
    tables: 0,
    figures: 0,
    footnotes: 0,
    references: 0,
  },
};
const logicFindings = runLocalChecks(contentDoc, ["logic"]);
assert.equal(
  logicFindings.some((f) => f.groupKey === "logic::unresolved-questions" && f.title.includes("RQ2")),
  true,
  "未回収のRQ2を検出する",
);
assert.equal(
  logicFindings.some((f) => f.groupKey === "logic::unresolved-questions" && f.title.includes("RQ1")),
  false,
  "回収済みのRQ1は誤検出しない",
);

const completionFindings = runLocalChecks(contentDoc, ["completion"]);
const designFinding = completionFindings.find((f) => f.groupKey === "completion::design-elements");
assert.equal(Boolean(designFinding), true, "調査設計の不足要素を検出する");
assert.equal(designFinding.original.includes("対象人数・サンプル数"), true, "不足要素に人数が含まれる");
assert.equal(designFinding.original.includes("調査対象・選定理由"), false, "記述済みの対象は不足要素に含めない");
assert.equal(completionFindings.some((f) => f.groupKey === "completion::discussion-citation"), true, "考察に先行研究引用がないことを検出する");
assert.equal(completionFindings.some((f) => f.groupKey === "completion::overgeneralization"), true, "過大一般化表現を検出する");
assert.equal(completionFindings.some((f) => f.groupKey === "completion::stat-source"), true, "背景の数値主張の出典漏れ候補を検出する");

// 6. マスク済みレビュー用プロンプト生成
const promptDoc = makeDocument(["連絡先は test@example.com です。本研究の目的を述べる。"]);
const generatedPrompt = buildReviewPrompt(promptDoc, []);
assert.equal(generatedPrompt.includes("test@example.com"), false, "レビュー用プロンプトでメールアドレスをマスクする");
assert.equal(generatedPrompt.includes("[メールアドレス]"), true, "マスク記号が入る");
assert.equal(generatedPrompt.includes("確認してほしい4観点"), true, "4観点ルーブリックを含む");

// 7. 大学の提出要領パースと照合チェック
const sampleGuidelineText = `
卒業論文作成・提出要領
1. 用紙サイズ：A4判、余白は上35mm、下30mm、左右25mmとする。
2. 文字数：12,000〜20,000字程度とする。
3. フォント：本文はMS明朝、10.5ptとする。
4. 文体・表記：である調（常体）で統一し、句読点は「、」「。」を用いる。
5. 構成：表紙、要旨、目次、本文、参考文献を含め、ページ番号を付すこと。
6. 引用形式：APA第7版に準拠する。
`;
const parsedGuide = parseGuidelinesText(sampleGuidelineText, "卒論提出要領.pdf");
assert.equal(parsedGuide.minCharacters, 12000, "要領から最低文字数を抽出する");
assert.equal(parsedGuide.maxCharacters, 20000, "要領から上限文字数を抽出する");
assert.equal(parsedGuide.paperSize, "A4", "要領から用紙サイズを抽出する");
assert.deepEqual(parsedGuide.marginsMm, { top: 35, bottom: 30, left: 25, right: 25 }, "要領から余白mmを抽出する");
assert.equal(parsedGuide.preferredFont, "mincho", "要領から明朝体指定を抽出する");
assert.equal(parsedGuide.preferredFontSize, 10.5, "要領から文字サイズを抽出する");
assert.equal(parsedGuide.preferredStyle, "plain", "要領からである調指定を抽出する");
assert.equal(parsedGuide.preferredPunctuation, "ten-maru", "要領から句読点指定を抽出する");
assert.equal(parsedGuide.citationStyle, "APA第7版", "要領から引用形式を抽出する");
assert.equal(parsedGuide.requiredItems.pageNumbers, true, "要領からページ番号必須を抽出する");
assert.equal(parsedGuide.requiredItems.abstract, true, "要領から要旨必須を抽出する");

// 400字詰め原稿用紙換算の確認
const genkouGuide = parseGuidelinesText("分量は400字詰原稿用紙30枚以上とする。");
assert.equal(genkouGuide.minCharacters, 12000, "400字詰原稿用紙30枚を12000字へ換算する");

// 要領と論文の照合テスト（不一致と適合の両方を検証）
const thesisForGuide = makeDocument(["第1章 はじめに", "本研究の目的を述べる。"], {
  metadata: {
    hasPageNumbers: false,
    hasToc: false,
    pageSetup: { widthMm: 182, heightMm: 257, marginsMm: { top: 20, bottom: 30, left: 25, right: 25 } },
    defaultFont: "游ゴシック",
    defaultFontSize: 12,
    fontCounts: {},
    fontSizeCounts: {},
  },
});
const guideFindings = runLocalChecks(thesisForGuide, ["format"], { guidelines: parsedGuide });
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::min-characters"), true, "要領の文字数不足を検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::paper-size"), true, "要領の用紙サイズ不一致を検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::margins"), true, "要領の余白不一致を検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::font"), true, "要領のフォント不一致を検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::font-size"), true, "要領の文字サイズ不一致を検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::page-numbers"), true, "要領のページ番号漏れを検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::abstract"), true, "要領の要旨漏れを検出する");
assert.equal(guideFindings.some((f) => f.groupKey === "guideline::manual-items"), true, "要領の手動確認項目を提示する");
assert.equal(guideFindings.some((f) => f.groupKey === "format::min-characters"), false, "要領照合と重複する文字数指摘を出さない");

// 8. コメント付きWord出力の対象選別・段落ID解決
const exportTargets = getExportableFindings(
  [
    { id: "f1", severity: "important", title: "問題1" },
    { id: "f2", severity: "info", title: "確認済み", groupKey: "guideline::passed-summary" },
    { id: "f3", severity: "info", title: "照合済み", bibliography: { status: "source_verified" } },
    { id: "f4", severity: "warning", title: "手動確認済み" },
  ],
  new Set(["f4"]),
);
assert.deepEqual(exportTargets.map((f) => f.id), ["f1"], "未確認かつ問題のある指摘だけをWordコメント出力対象にする");
assert.equal(resolveTargetParagraphId({ location: "第1章 ＞ 本文 12段落" }, {}), "p12", "locationから本文段落IDを解決する");
assert.equal(
  resolveTargetParagraphId({ location: "参考文献 2" }, { references: [{ paragraphId: "p20" }, { paragraphId: "p21" }] }),
  "p21",
  "locationから参考文献の段落IDを解決する",
);
const snippetSegs = buildSnippetSegments("ブランド経験を３つに分け、4つ目を説明した。", [[7, 8]]);
assert.equal(snippetSegs?.some((s) => s.highlight && s.text === "３"), true, "Wordコメント用の赤字ハイライト抜粋を生成する");

// 9. 提出要領のブラウザ内保存・復元・削除
const memoryStore = new Map();
const mockStorage = {
  getItem: (k) => memoryStore.get(k) ?? null,
  setItem: (k, v) => memoryStore.set(k, v),
  removeItem: (k) => memoryStore.delete(k),
};
let savedState = loadSavedGuidelinesState(mockStorage);
assert.equal(savedState.items.length, 0);
savedState = upsertSavedGuideline(savedState, {
  name: "A大学卒論要領.pdf",
  guidelines: parsedGuide,
  requirements: { minCharacters: "12000" },
});
persistSavedGuidelinesState(savedState, mockStorage);
const reloadedState = loadSavedGuidelinesState(mockStorage);
assert.equal(reloadedState.items.length, 1, "保存した要領が復元される");
assert.equal(reloadedState.activeId, reloadedState.items[0].id, "最後に使った要領がアクティブになる");
const afterRemove = removeSavedGuideline(reloadedState, reloadedState.items[0].id);
assert.equal(afterRemove.items.length, 0, "個別削除ができる");
clearAllSavedGuidelines(mockStorage);
assert.equal(loadSavedGuidelinesState(mockStorage).items.length, 0, "全消去ができる");

console.log("Rule verification passed");
