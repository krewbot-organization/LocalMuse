<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../docs/brand/banner-dark.png">
    <img src="../../docs/brand/banner-light.png" width="100%" alt="KrewBot: あなた自身のものになるパーソナルインテリジェンス。">
  </picture>
</p>

<h3 align="center">Mac上で完全に動作する、オープンソースのMeta Muse代替。</h3>

<p align="center">
  <a href="../../README.md">English</a> · 日本語
</p>

<p align="center">
  KrewBotは、受信トレイ、カレンダー、ブラウザを1つのパーソナルエージェントにつなぎます。あなたの好みを覚え、
  バックグラウンドで作業し、MacやiPhoneで承認を求めます。<br>
  モデルはApple silicon上で動かすことも、ClaudeやChatGPTのプランを使うことも、自分のモデルサーバーを持ち込むこともできます。
</p>

<p align="center">
  <a href="https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg"><b>Mac版をダウンロード</b></a> ·
  <a href="https://apps.apple.com/app/id6840450461"><b>iPhoneアプリ</b></a> ·
  <a href="https://discord.gg/zyvj3G8THZ">Discord</a> ·
  <a href="https://www.krewbot.com">krewbot.com</a> ·
  <a href="../../install.md">セルフホスト</a>
</p>

<p align="center">
  <a href="https://github.com/krewbot-organization/LocalMuse/releases/latest"><img src="https://img.shields.io/github/v/release/krewbot-organization/LocalMuse?label=release" alt="最新のGitHubリリース"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MITライセンス"></a>
  <a href="../../README.md#quick-start-on-mac"><img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14以降"></a>
  <a href="https://apps.apple.com/app/id6840450461"><img src="https://img.shields.io/badge/iOS-17%2B-black?logo=apple" alt="iOS 17以降"></a>
  <a href="../../README.md#run-entirely-locally"><img src="https://img.shields.io/badge/local%20AI-Apple%20silicon-black?logo=apple" alt="Apple siliconでのローカル推論"></a>
  <a href="../../container/README.md"><img src="https://img.shields.io/badge/self--host-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Dockerでセルフホスト"></a>
</p>

<p align="center">
  <a href="https://www.krewbot.com/localmuse/local-demo.mp4"><img src="../../docs/screenshots/reddit-demo.gif" width="100%" alt="KrewBotがRedditでKrewBotへの言及を検索し、投稿を表に要約する様子"></a>
  <br>
  <sub>KrewBotがRedditを検索して結果を要約します。Qwen4 35B（Ora 3.5-bit）が24 GBのMacで動作しています。
  待ち時間は8倍速で、画面上に表示されています。</sub>
</p>

<p align="center">
  <a href="https://github.com/krewbot-organization/LocalMuse"><img src="https://img.shields.io/github/stars/krewbot-organization/LocalMuse?style=for-the-badge&amp;logo=github&amp;logoColor=white&amp;label=Star%20on%20GitHub&amp;labelColor=24292f&amp;color=ffcf40" height="39" alt="GitHubでKrewBotにスターを付ける"></a>
  <a href="https://discord.gg/zyvj3G8THZ"><img src="https://img.shields.io/badge/Join%20our%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="39" alt="Discordに参加する"></a>
  <br>
  <sub>リポジトリにスターを付けると、他の人がKrewBotを見つけやすくなります。セットアップの助けやモデルのおすすめはDiscordへどうぞ。</sub>
</p>

## KrewBotとMeta Museの比較

| | Meta Muse | KrewBot |
|---|---|---|
| エージェントが動く場所 | Metaが管理するクラウドコンピューター | あなたのMac、またはあなたが管理するサーバー |
| チャットとメモリ | Metaのクラウド | あなたのホスト上。編集できるMarkdownメモリ付き |
| モデル | Muse Spark | ローカルモデル、ClaudeやChatGPTのプラン、APIキー、または互換モデルサーバー |
| クラウドモデルなしで動くか | いいえ | はい、**Run on this Mac**で |
| チャットでの学習 | セキュアVMユーザーではデフォルト有効（オプトアウト可） | KrewBotはモデルを学習しません。外部プロバイダーには各社のポリシーがあります。 |
| 価格 | 無料枠あり。ローンチ時は月額$20と$100のプラン | MITで無料。ローカル推論にサブスクリプションは不要。プロバイダーやホスティングの料金がかかる場合があります。 |
| クライアント | iPhone、Android、Web、WhatsApp | MacとiPhone |
| ソース | クローズド | [MIT](../../LICENSE) |

<sub>Museに関する事実は[Meta](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)、
[Metaヘルプセンター](https://www.meta.com/help/artificial-intelligence/2225571704857152/)、
[TechCrunch](https://techcrunch.com/2026/09/08/meta-debuts-its-muse-ai-agent-will-consumers-trust-it/)より。詳しい比較は[KrewBot vs Meta Muse](https://www.krewbot.com/compare/krewbot-vs-meta-muse)をご覧ください。
KrewBotは独立しており、Metaとは提携していません。</sub>

## 新着情報

**v1.2.22**までのハイライト · [変更履歴の全文](../../CHANGELOG.md)

- **8 GBのMac**でも、署名付きリストに対応する候補があれば、32Kコンテキストの小型モデルを動かせます。
- **モデル選択**で、Macのメモリ予算を超えるモデルが除外されるようになりました。
- **チャットへの引き継ぎが高速に。** メッセージを送ると、KrewBotはプロンプト処理中のローカルバックグラウンド呼び出しを中断します。
- **ローカルランタイムが増加。** KrewBotはlamq経由でMLXに対応し、DwarfStarは互換ビジョンエンコーダーで画像を処理できます。
- **Dockerセットアップ**でTailscaleのサインインリンクを表示し、サーバーのアドレスをペアリングに使えない場合を説明するようになりました。

## Macでのクイックスタート

MacアプリにはmacOS 14以降が必要です。任意のiPhoneアプリにはiOS 17以降が必要です。

1. **[Mac版KrewBotをダウンロード](https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg)**し、DMGを開いて
   KrewBotを「アプリケーション」へドラッグします。署名と公証済みで、自動で最新に保たれ、サーバーも内蔵しているので、
   他に起動するものはありません。
2. **アシスタントに名前を付けます。** 提案された名前のままでも、自分で選んでも構いません。
3. **モデルの動かし方を選びます。** ClaudeやChatGPTのプラン、APIキー、キー不要の無料モデル、または**Run on this Mac**を使えます。

次に**[iPhone版KrewBot](https://apps.apple.com/app/id6840450461)**を入手し、Macの
**Devices → Add device**のコードをスキャンするか、両方で同じApple IDにサインインしてMacからiPhoneを承認してください。
外出先では、iPhoneはエンドツーエンド暗号化されたリレーを通じてMacに接続します。他にインストールするものはありません。
アプリをロックするパスコードは任意です（Settings → Privacy & Security）。

---

この先のセクションは頻繁に変わるため、[英語版README](../../README.md)をご覧ください。
