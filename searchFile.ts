import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CONFIG } from "./config.js";
import { formatDateYYYYMMDD } from "./patterns.js";

async function walkFiles(
  dir: string,
  suffix: string,
  minBytes: number,
  daysAgo: number,
  dateThresholdMs: number,
  results: string[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(fullPath, suffix, minBytes, daysAgo, dateThresholdMs, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(suffix.toLowerCase())) {
      try {
        const stat = await fs.stat(fullPath);
        if (stat.size >= minBytes && (daysAgo === 0 || stat.mtimeMs >= dateThresholdMs)) {
          results.push(fullPath);
        }
      } catch {
        // 忽略無權限或暫時鎖定的檔案
      }
    }
  }
}

export async function searchEvtFiles(daysAgo: number, outDir: string): Promise<string | null> {
  const now = Date.now();
  const dateThresholdMs = now - daysAgo * 24 * 60 * 60 * 1000;
  const skipThresholdMs = now - 180 * 24 * 60 * 60 * 1000;
  const minBytes = CONFIG.minSizeMB * 1024 * 1024;
  const today = formatDateYYYYMMDD();
  const outputFile = path.join(outDir, `Search_Report_${today}.txt`);

  let totalFound = 0;

  for (const folder of CONFIG.searchFolders) {
    const searchFolder = path.join(CONFIG.targetFolder, folder);
    try {
      await fs.access(searchFolder);
    } catch {
      continue;
    }

    let searchTargets: string[] = [];
    if (daysAgo !== 0) {
      const entries = await fs.readdir(searchFolder, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const subPath = path.join(searchFolder, entry.name);
          const stat = await fs.stat(subPath);
          if (stat.mtimeMs >= skipThresholdMs) {
            searchTargets.push(subPath);
          }
        }
      }
      if (searchTargets.length === 0) continue;
    } else {
      searchTargets = [searchFolder];
    }

    const folderResults: string[] = [];
    for (const target of searchTargets) {
      await walkFiles(target, CONFIG.fileNameSuffix, minBytes, daysAgo, dateThresholdMs, folderResults);
    }

    if (folderResults.length > 0) {
      totalFound += folderResults.length;
      // 加上 UTF-8 BOM 與原本 PowerShell Out-File -Encoding utf8BOM 保持一致
      const content = folderResults.join("\r\n") + "\r\n";
      try {
        await fs.access(outputFile);
        await fs.appendFile(outputFile, content, "utf8");
      } catch {
        await fs.writeFile(outputFile, "\uFEFF" + content, "utf8");
      }
    }
  }

  return totalFound > 0 ? outputFile : null;
}
