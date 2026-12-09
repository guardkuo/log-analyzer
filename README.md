# pi-storage-log-analyzer

Pi 延伸工具：Storage 陣列 Media Error 日誌分析（源自 PowerShell 腳本 `Analyze-SupportLog.ps1` / `LogParse.ps1` 的 TypeScript 移植）。

## 功能

- `searchEvtFiles`：在目標資料夾搜尋最近 N 天內修改的 `.evt` 日誌檔，產生檔案清單（`Search_Report_<日期>.txt`）
- `parseLogs`：逐檔解析 Media Error / Drive Failure 事件，產出 QMS 統計報表（CSV / XLSX / TXT）

## 安裝

```bash
npm install --allow-remote=all
```

**注意**：本套件依賴 `xlsx@0.20.3`，取自 SheetJS 官方 CDN
（`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`）而非 npm registry——
registry 上的 `xlsx@0.18.5` 含 ReDoS 與 prototype pollution 弱點
（GHSA-5pg2-7h6f-gM8G、GHSA-4r6h-8v6p-xvw6），修正版只在 CDN 發布。

本機 npm 若設定 `allow-remote = "none"`（部分企業政策），安裝远程 tarball 會報
`EALLOWREMOTE`，需如上指令加 `--allow-remote=all`，或在 `.npmrc` 放寬：

```ini
; 方案一：单次安装
npm install --allow-remote=all

; 方案二：仅针对 cdn.sheetjs.com 放行（写入 userconfig）
@sheetjs:registry=https://cdn.sheetjs.com/
; 若 npm 版本不支援 per-registry 設定，改用方案一
```

安裝後確認 `node_modules/xlsx/package.json` 的 `version` 為 `0.20.3`。
`node_modules` 内**不應**出現 `@earendil-works/pi-*` 或 `typebox` 實體套件——
這些由 Pi host 提供映射，安裝實體複本會繞過映射產生重複類別。

## 設定

見 `config.ts`（`CONFIG.outputFolder`、`CONFIG.targetFolder`、`CONFIG.searchFolders` 等）。

## 主要輸出檔案（於 `outputFolder`）

| 檔案 | 內容 |
|---|---|
| `Summary.txt` / `Summary.csv` | 失效 ticket 統計（失敗硬碟數、時序分類） |
| `Summary1.txt` | ticket 明細 + 失效硬碟型號統計（Vendor/Model/Count） |
| `Summary_unfailure.csv/.xlsx` | 僅分析但未失效的 ticket |
| `summary<日期>.xlsx` | 逐顆硬碟明細（含 LogLocation 超連結） |
| `LogParse.log` / `error.log` | 解析過程日誌／例外記錄 |
| `processedfile.txt` / `unprocessedfile.txt` / `processmorefile.txt` | 檔案處理對帳清單 |

## 開發

- TypeScript（ESM），入口 `index.ts` 註冊 Pi 工具；型別檢查需本機 Pi release 的 `@earendil-works/pi-*` 型別（見 `tsconfig.json` paths）
- 提交前避免 commit `node_modules/` 與 `package-lock.json`（已列於 `.gitignore`）