# Asterlogue

[中文](#中文)

A local AI chat and memory archive. Keep original conversations, look up earlier messages and summaries, and browse topics and tags. Text folders can be imported. Image originals are stored separately and can be reopened by the model when needed.

**v0.0.1 · Experimental.** Live inference has only been tested with **Qwen4 35B**. Long chats, repeated retrieval, and background summarization may use a lot of tokens. The model and API server are installed separately.

## Run locally

Requires Node.js 24 and an OpenAI-compatible Chat Completions endpoint.

```bash
cd host
npm ci
npm start
```

Open [http://127.0.0.1:18901/](http://127.0.0.1:18901/) and enter your API URL and model ID in **Settings** (`设置`). The browser interface is currently in Chinese. The server creates a fresh database in `host/data/`. Use `npm start -- --summarize=off` to disable background summarization. Run `npm test` for local mock-based checks.

Asterlogue's own code is licensed under the [MIT License](LICENSE). Bundled libraries and datasets retain the licenses listed in [third-party notices](THIRD_PARTY_NOTICES.md).

Web search is optional per conversation. Enabling it allows search queries to be sent to external providers. Your configured model endpoint receives the selected context, including retrieved records.

### Credit

If your product uses Asterlogue, a credit on its **About** or **Details** page is appreciated.

> Built with [Asterlogue by polarisecho](https://github.com/polarisecho/asterlogue).

## 中文

Asterlogue（星轨）是一个本地 AI 对话与记忆档案。它保留原始对话，支持查询原文、摘要和主题，浏览标签，以及导入文本文件夹。原图独立保存，模型需要时可以复看。

**v0.0.1 · 实验性功能。** 目前只用 **Qwen4 35B** 实测过推理。长对话、多轮检索和后台整理可能消耗较多 token。模型和 API 服务需自行准备。

使用 **Node.js 24**。进入 `host` 后先运行 `npm ci` 安装依赖，再运行 `npm start`，打开 [本地页面](http://127.0.0.1:18901/)，在「设置」里填入 OpenAI 兼容的 Chat Completions API 地址和模型 ID。首次运行会在 `host/data/` 创建空库。用 `npm start -- --summarize=off` 可以关闭后台整理，用 `npm test` 可以跑本地模拟测试。

Asterlogue 自有代码采用 [MIT 许可证](LICENSE)。随附的第三方库和数据集各自适用[第三方声明](THIRD_PARTY_NOTICES.md)所列的许可。

联网搜索按对话开启，开启后搜索词可能发送给外部搜索引擎。所选上下文及检索到的资料会发送给你配置的模型服务。

### 署名

如果你的产品使用了 Asterlogue，欢迎在「关于」或「详情」页注明来源。

> 本项目使用了 [polarisecho 的 Asterlogue](https://github.com/polarisecho/asterlogue)。
