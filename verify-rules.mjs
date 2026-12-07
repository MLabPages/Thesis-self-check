import assert from "node:assert/strict";

import { checkOrigin, clientIdentity, isRateLimited } from "./api/_lib/guard.js";
import reviewHandler from "./api/review.js";
import bibliographyHandler from "./api/bibliography.js";
import { isDocumentTitleStyle, isReferenceEndParagraph } from "./src/lib/docxParser.js";
import { runLocalChecks } from "./src/lib/localChecks.js";
import { findSensitiveText, maskSensitiveText, prepareAiPayload } from "./src/lib/privacy.js";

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

console.log("Rule verification passed");
