# MR schedule（面会ルール帳）

得意先ごとの面会ルール（会える曜日・時間）と、iPhone（iCloud）またはGoogleのカレンダー・Appleリマインダーの予定から、週の訪問予定を自動で組むアプリ。会社のPCとスマホの両方で使う。

- **現実用**：移動時間（営業所から車）と面会できる時間から、無理なく回れる件数で組む。1日の上限は設定で変えられる
- **提出用**：週の初めに会社へ出す計画表。現実用の訪問をそのまま含めて、1日の件数（標準8件）まで足す。Excelで書き出せる
- 今日の途中で予定が変わったら「今日の残りを組み直す」（済にした訪問とそれより前は残す）
- 得意先は、Excelを取り込む（AIが列の意味と面会ルールの書き方を読み取る）・画面で直す・文章で頼む、のどれでも更新できる

## 予定の組み方

- 勤務時間 9:00〜19:00、月〜金。祝日（Googleの「日本の祝日」）は組まない
- カレンダー（iPhone＝iCloudのもの、Googleのもの）の予定の時間は空ける。「プライベートG」は提出用では見ない。終日の予定がある日は組まない（プライベートGの終日予定は除く）
- リマインダーは「リマインダー」「定期」のリストの、勤務時間中の時刻つきのものだけ15分空ける
- 移動時間は、2点間の距離（直線×1.35）÷ 平均22km/時 ＋ 駐車5分。住所の位置は国土地理院の住所検索（無料）
- 得意先は「月に何回行きたいか」と前回の訪問日から、行く必要の高い順に選ぶ（優先度で重みづけ）
- クリニックは同じ週に同じ施設へ1回まで（先生が違っても）。病院は同じ週に何回でも。種別は得意先ごとに選べて、選んでいなければ施設名に「病院」「医療センター」があれば病院、なければクリニック

## しくみ

- 画面：`index.html`（GitHub Pages）
- Edge Function：`supabase/functions/menkai`（quruquruyuki's Project。関数名は旧名の menkai のまま）
  - Secrets：ALLOWED_EMAIL / ANTHROPIC_API_KEY（ほかのアプリと共用）、MENKAI_GCAL_ICS_URL（GoogleカレンダーのiCal非公開URL、カンマ区切り）、MENKAI_SHORTCUT_TOKEN（iPhoneショートカットの合言葉）
  - iPhoneのカレンダー（iCloud）：ICLOUD_USERNAME（Apple ID）と ICLOUD_APP_PASSWORD（App用パスワード）を入れると、CalDAVで読む。読むカレンダーはアプリの設定画面でチェックを外すと読まない（calendars.icloud_off）。シークレット ICLOUD_CALENDARS（カレンダー名をカンマ区切り）で絞ることもできる。両方入れれば、iCloudとGoogleの両方を見る
  - AIモデル：共通設定 `menkai/parse_model`（Excel・文章の読み取り）
- 表：mk_accounts（得意先）/ mk_rules（面会ルール）/ mk_settings（設定）/ mk_plans（週ごとの予定表）/ mk_reminders（リマインダー）。関数からだけ読み書きする
- リマインダー：iPhoneのショートカット「リマインダー送信」が毎朝7時に `POST /functions/v1/menkai?action=reminders` へ送る（1行1件「タイトル||期限(ISO 8601)||リスト」、ヘッダ x-menkai-token）
- ログイン：Supabase のメール＋パスワード（ALLOWED_EMAIL のアカウントだけ使える）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
