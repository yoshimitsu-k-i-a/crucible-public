# Crucible 日本語ガイド

AIの実装作業をGit Worktreeに分離し、作業指示、検証、独立レビュー、統合判断を記録するCLIとVS Code拡張です。公開版の画面は英語です。日本語の作業依頼やファイルも扱えます。

[VSIXを入手する](https://github.com/yoshimitsu-k-i-a/crucible-public/releases/latest) ・ [比較実験の読み方](benchmarks/README.ja.md) ・ [英語版](README.md)

## はじめに

GitとNode.js 24以降を推奨します。VS Codeの拡張機能画面から「VSIXからインストール」を選び、ダウンロードしたファイルを指定します。インストール後にウィンドウを再読み込みして、コマンドパレットから `Crucible: Open Chat` を実行してください。

ソースから試す場合はリポジトリ直下で `npm ci`、`npm run build`、`node dist/cli.js --help` の順で実行します。`node dist/cli.js storage --json` は作業ツリーと実行時データの容量を調べます。どちらもモデルの認証は不要です。

モデルを利用する作業には、別途プロバイダーCLIの設定と認証が必要です。外部へのデータ送信や課金が発生する場合があります。WorktreeはOSレベルの隔離を行いません。信頼できるリポジトリで使用してください。

[導入手順](docs/getting-started.md) ・ [設計資料](docs/architecture.md) ・ [報告時の注意](SECURITY.md)
