# もの×しべ｜大阪市港区 物々交換×わらしべ長者

大阪市港区の物々交換×わらしべ長者掲示板。会員登録なし。
GitHub Pages（画面）＋ Firebase（Firestore＋Cloud Storage＋Cloud Functions 2nd gen）構成。

- 物々交換／無料譲渡: 投稿は3ヶ月で自動終了。申込者は交換品（タイトル・詳細・写真）を出して申し込み、投稿者が複数の中から1人を選んで成立。
- わらしべ長者: 開始から1週間、最大10人、⑩で即ゴール。上書き投稿で現在の品が入れ替わり履歴が残る。最終品は最初の投稿者が受け取る。
- SNSリンクは全投稿・申込みで必須だが公開されず、成立した相手同士だけが管理コード入力画面で互いのURLを見られる。

## 構成

```
.
├── index.html              # 画面（導入画面＋本体）
├── css/style.css           # DOD風デザイン（黄色＋方眼＋極太タイポ＋赤ボタン）
├── js/
│   ├── app.js              # フロント本体（素のJS、ビルド不要）
│   └── firebase-config.js  # ★ Firebase設定の差し替え箇所
├── functions/
│   ├── index.js            # Cloud Functions（書き込み・開示判定・掃除）
│   ├── lib.js              # 共通ヘルパー（管理コード・検証など）
│   └── package.json
├── firestore.rules         # 公開読み取りのみ許可、書き込み・非公開は全拒否
├── storage.rules           # 写真は読み取りのみ許可、アップロードはFunctions経由
├── firestore.indexes.json
├── firebase.json
└── .firebaserc             # ★ プロジェクトIDの差し替え箇所
```

### SNSリンクを守る仕組み

1. SNSリンクは公開ドキュメント（`posts` / `chains` / `chain_items`）に入れない。
   `private_contacts` に分け、`firestore.rules` でブラウザからの読み書きを完全拒否する。
2. 書き込みはすべて Cloud Functions 経由。ブラウザから Firestore / Storage へ直接書けない。
3. 管理コードは16文字（約80bit）を発行し、DBには SHA-256 ハッシュだけを保存する。
4. 開示は `revealContacts` 関数だけが行い、「管理コードが合う」かつ
   「成立済みの相手（交換承認済み／わらしべの隣同士／終了時の最終⇄最初）」のときだけ相手のリンクを返す。
5. 管理コード照合と投稿には IP 単位の試行回数制限（総当たり・スパム対策）がある。
6. 期限切れの投稿・写真・連絡先は、毎日03:00（JST）のスケジュール関数が削除する。

残るリスク: 管理コードを他人に教える、成立した相手がスクショ等で広める。
画面と規約に明記済み。

## 公開までの手順

前提: Firebase Blaze（従量課金）登録済みの請求アカウントがあること。
もの×しべ用に**新しいプロジェクト**を作ると、無料枠はプロジェクトごとに別枠になる
（既存サイトと同じプロジェクトに入れると無料枠を分け合う）。

1. **Firebase プロジェクトを作成**
   - Firebase コンソールで新規プロジェクトを作成し、既存の請求アカウントに紐付けて Blaze にする。
   - Firestore Database を作成（ロケーションは `asia-northeast1` 推奨）。
   - Cloud Storage を有効化（同ロケーション）。
   - プロジェクトの設定 → マイアプリ → ウェブアプリを登録し、`firebaseConfig` を取得。
2. **設定値を差し替え**
   - `js/firebase-config.js` の `firebaseConfig` を取得した値に差し替える。
   - `.firebaserc` の `YOUR_FIREBASE_PROJECT_ID` をプロジェクトIDに差し替える。
3. **Firebase 側をデプロイ**（要 Firebase CLI: `npm install -g firebase-tools`）
   ```sh
   cd functions && npm install && cd ..
   firebase login
   firebase deploy --only firestore:rules,firestore:indexes,storage,functions
   ```
   - 初回は Cloud Functions の有効化に数分かかることがある。
   - 予算アラートの設定を推奨（Google Cloud コンソール → お支払い → 予算とアラート）。
     アラートは通知のみで自動停止はしない点に注意。
4. **GitHub Pages に公開**
   - このフォルダを GitHub リポジトリに push し、Settings → Pages で公開する
     （ビルド不要。`index.html` がそのまま入口）。
   - 公開後、投稿→申込み→承認→連絡先開示の流れを実機で確認する。

## ローカル開発

静的サーバーで画面だけ確認（Firebase 未設定でも導入画面・規約・フォーム表示は確認できる）:

```sh
python3 -m http.server 8000
# http://localhost:8000
```

Firebase エミュレータで全フローを確認する場合（要 Java / Firebase CLI）:

```sh
cd functions && npm install && cd ..
firebase emulators:start
```

※ エミュレータ接続用のコードはフロントに入れていない。
使う場合は `js/app.js` の `initFirebase` に `connectFirestoreEmulator` /
`connectFunctionsEmulator` の分岐を追加すること。

## 運用メモ

- 通報は `reports` コレクションに入る。Firebase コンソールで確認し、
  違反投稿はコンソールからドキュメントと写真を削除する。
- 管理コード紛失時の復旧手段はない（会員登録なしの代償）。規約に明記済み。
- 写真はクライアントで長辺1200px・JPEG圧縮＋EXIF除去してから送り、
  サーバー側でも形式・サイズ（約1.5MBまで）を検証する。
