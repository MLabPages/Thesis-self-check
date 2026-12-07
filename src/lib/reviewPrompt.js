import { maskSensitiveText } from "./privacy.js";
import { analyzeSections } from "./structureAnalysis.js";

const MAX_BODY_CHARS = 18_000;

export function buildReviewPrompt(document, findings = [], guidelines = null) {
  const sectionSummaries = analyzeSections(document);
  const totalChars = document.stats?.characters ?? 0;

  const structureLines = sectionSummaries.map(
    (s) => `- ${maskSensitiveText(s.heading)}（${s.characters.toLocaleString()}文字 / ${Math.round(s.ratio * 100)}%）`,
  );

  const guidelineLines = (guidelines?.extractedNotes ?? []).map(
    (note) => `- ${note.label}：${note.value}`,
  );

  const topFindings = findings
    .filter((f) => f.severity === "important" || f.severity === "warning")
    .slice(0, 12)
    .map((f) => `- [${f.category}] ${f.title}（${f.location}）`);

  // 本文テキストをマスクし、上限を超える場合は各章から均等に抜粋する
  const sections = document.sections ?? [];
  const perSectionLimit = sections.length > 0 ? Math.max(800, Math.floor(MAX_BODY_CHARS / sections.length)) : MAX_BODY_CHARS;
  let used = 0;
  const bodyBlocks = [];
  for (const section of sections) {
    if (used >= MAX_BODY_CHARS) break;
    const heading = maskSensitiveText(section.heading);
    const rawBody = section.paragraphs.map((p) => maskSensitiveText(p.text)).join("\n");
    const clipped = rawBody.length > perSectionLimit
      ? `${rawBody.slice(0, perSectionLimit)}\n…（以降省略）`
      : rawBody;
    const block = `## ${heading}\n${clipped}`;
    bodyBlocks.push(block);
    used += block.length;
  }

  return [
    "以下は卒業論文の提出前セルフチェック用の抜粋です（メールアドレス・電話番号・学籍番号候補は自動マスク済みですが、氏名は手動で確認してください）。",
    "次の4つの観点で、具体的な根拠箇所を示しながら改善点を指摘してください。",
    "",
    "【確認してほしい4観点】",
    "1. 研究目的・RQ・仮説と、方法・結果・考察・結論の一貫性（問いに答え切れているか）",
    "2. 調査・分析方法の具体性と再現性（対象・人数・時期・手続き・分析手法の妥当性）",
    "3. 主張と根拠の接続（データの範囲を超えた因果断定・過大一般化・飛躍がないか）",
    "4. 考察の深さ（先行研究との対比、解釈の妥当性、研究の限界と今後の課題）",
    "",
    `【文書概要】本文約 ${totalChars.toLocaleString()}文字 / 見出し ${document.stats?.headings ?? 0}件 / 参考文献 ${document.stats?.references ?? 0}件`,
    guidelineLines.length > 0 ? ["【読み込んだ提出要領の条件】", ...guidelineLines].join("\n") : "",
    structureLines.length > 0 ? ["【章構成と分量】", ...structureLines].join("\n") : "",
    topFindings.length > 0 ? ["【自動チェックの主な指摘】", ...topFindings].join("\n") : "",
    "",
    "【本文（マスク済み）】",
    ...bodyBlocks,
  ]
    .filter((line) => line !== "")
    .join("\n");
}
