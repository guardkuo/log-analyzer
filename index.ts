import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs/promises";
import { CONFIG } from "./config.js";
import { searchEvtFiles } from "./searchFile.js";
import { parseLogs, type ParseSummary } from "./parser.js";

/** 回傳給 pi 的 details 欄位：各 return 路徑共用同一形狀，避免消費端讀到缺欄位 */
type ToolDetails = {
  found: boolean;
  daysAgo: number;
  summary: ParseSummary | null;
  /** isError 為 true 時說明失敗原因 */
  error?: string;
};

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "analyze_media_errors",
    label: "Analyze Storage Media Errors",
    description:
      "搜尋並解析 Storage 陣列日誌（.evt / .deb / _Conf.txt）中的硬碟 Media Error 與失效事件，自動產出 CSV、Excel Summary 與詳細分析報告。",
    parameters: Type.Object({
      daysAgo: Type.Number({
        minimum: 0,
        description: "搜尋最近幾天內修改的日誌檔案（設為 0 代表不限日期搜尋全部；不可為負數）",
      }),
      inputFile: Type.Optional(
        Type.String({
          description: "若已有一份待分析的檔案路徑清單（如 Search_Report_xxx.txt），可直接指定路徑以跳過網路目錄搜尋",
        })
      ),
      outputDir: Type.Optional(
        Type.String({
          description: "報表輸出目錄路徑，未指定則輸出至 CONFIG.outputFolder",
        })
      ),
    }),
    async execute(_toolCallId, params) {
      // 執行期再驗一次（schema 驗證之外的防線）：負數會讓門檻時間落在未來，永遠搜不到檔案
      if (!Number.isFinite(params.daysAgo) || params.daysAgo < 0) {
        const details: ToolDetails = { found: false, daysAgo: params.daysAgo, summary: null, error: "daysAgo 必須為 ≥ 0 的數字" };
        return {
          content: [
            { type: "text", text: "錯誤：daysAgo 必須為 ≥ 0 的數字（0 代表不限日期搜尋全部），收到：" + params.daysAgo },
          ],
          details,
          isError: true,
        };
      }

      try {
        const workDir = params.outputDir ?? CONFIG.outputFolder;
        await fs.mkdir(workDir, { recursive: true });

        let listFilePath = params.inputFile ?? null;
        if (!listFilePath) {
          listFilePath = await searchEvtFiles(params.daysAgo, workDir);
        }

        if (!listFilePath) {
          const details: ToolDetails = { found: false, daysAgo: params.daysAgo, summary: null };
          return {
            content: [
              {
                type: "text",
                text: "在最近 " + params.daysAgo + " 天內未找到任何符合條件的 .evt 日誌檔案。",
              },
            ],
            details,
          };
        }

        const summary = await parseLogs(listFilePath, workDir);

        const reportText = [
          "Media Error 日誌分析完成！",
          "- 檔案清單來源：" + listFilePath,
          "- 報表輸出目錄：" + workDir,
          "- 已分析日誌數：" + summary.processedCount + " 份（未達門檻略過：" + summary.unprocessedCount + " 份，需進一步確認：" + summary.processMoreCount + " 份）",
          "- 異常硬碟總數：" + summary.totalFailCases + " 顆（QMS 單號數：" + summary.totalQmsTickets + "）",
          "  - Bad Sector 超標早於 Error：" + summary.beforeErr + " 顆",
          "  - Error 發生早於 Bad Sector 超標：" + summary.afterErr + " 顆",
          "  - 未達 Bad Sector 門檻但有 Drive Error：" + summary.failButNotFound + " 顆",
          "  - 僅分析但未失效：" + summary.analysisButNotFail + " 顆",
        ].join("\n");

        const details: ToolDetails = { found: true, daysAgo: params.daysAgo, summary };
        return {
          content: [{ type: "text", text: reportText }],
          details,
        };
      } catch (err) {
        // 不讓原始 exception 直接抛出：給模型有意義的錯誤文字，details 保留失敗原因供 UI 顯示
        const msg = err instanceof Error ? err.message : String(err);
        const details: ToolDetails = { found: false, daysAgo: params.daysAgo, summary: null, error: msg };
        return {
          content: [{ type: "text", text: "Media Error 日誌分析失敗：" + msg }],
          details,
          isError: true,
        };
      }
    },
  });
}
