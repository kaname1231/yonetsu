# 『夜熱（YONETSU）』公式ポータルサイト（`site/`）

ビルド不要の静的Webサイト構成です。そのまま **GitHub Pages** に公開できます。

## 1. こっそりボイスを増やす方法
1. 短めの音声ファイル（mp3推奨・1〜5秒程度）を `site/assets/voices/` に置く。
2. `site/data/voices.json` に1項目追加するだけ！
   ```json
   {
     "id": "v06",
     "file": "./assets/voices/v06-new.mp3",
     "text": "「ここに画面表示するセリフ」",
     "expression": "happy",
     "fallbackImage": "./assets/images/nono-smile.png",
     "temp": "37.6℃"
   }
   ```
   - `expression` は `happy` / `relaxed` / `surprised` / `sad` / `neutral` から選べます。
   - 再生すると音声に合わせてVRMの口パク（リップシンク）と表情が自動で動きます。

## 2. GitHub Pages への公開手順（完全無料）
1. GitHub で新しい公開リポジトリを作成（例：`yonetsu`）。
2. この `site/` フォルダの中身をそのままリポジトリに push（またはアップロード）。
3. リポジトリの **Settings → Pages → Build and deployment** で、Source を **Deploy from a branch**、Branch を `main` / `/ (root)` にして Save。
4. 数分で `https://<ユーザー名>.github.io/yonetsu/` として公開されます。
5. 公開された1本のURLを Instagram / TikTok / X / YouTube概要欄 に貼るだけで完了！
