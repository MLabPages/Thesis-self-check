# Prototype Instructions

Run the local server yourself and open the preview in the in-app browser. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

## Product decisions (2026-09-30)

- 公開版では、AIの案内はAI機能を公開するときに表示する。未公開のAI機能の説明を常時表示しない。
- 参考文献の外部照合では、参考文献の記載をサーバーへ送信し、論文・書籍をCrossref・CiNii Researchへ照会すること、Web資料・PDFは記載URLへ接続することを開始前に明記する。説明はスマートフォンでも表示する。
- 基本チェックの説明は実装した検出範囲に合わせる。指摘ゼロを論文全体の品質評価にしない。
- 基本結果を先に表示し、書誌照合の結果を順次追加する。結果は優先度順で表示する。
- 今回の改善は別ブランチで管理し、変更前の状態へ戻せるようにする。
- URL付きWeb資料とPDF報告書は原典から題名・発行元・公開／発行年を取得して比較する。取得できない情報は一致としない。
- ホームページに公開年がない場合は `n.d.` を扱う。閲覧年・著作権年・更新年を公開年として推測しない。
- 参考文献の元の記載と照合先の比較を残し、書誌情報を十分に確認できた文献にはAPA第7版の記載例も表示する。

## Product decisions (2026-12-07)

- 「思う」の文章表現チェックは筆者の主観的な判断の候補を対象とする。回答者や消費者がどう思うかを尋ねる記述は修正候補から外す。
- 定義や先行研究・議論の出典不足と文章の重複は、基本チェックで見直し候補として示す。
