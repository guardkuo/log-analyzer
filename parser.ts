import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CONFIG } from "./config.js";
import { REGEX, parseLogDateTime, formatTimestamp, formatLogDateTime } from "./patterns.js";
import {
  type DiskInfo,
  type TicketInfo,
  type ParsedMediaLog,
  type MediaErrorGroupReport,
  searchTicketMap,
  writeTicketSummary,
  writeTicketSummaryReadme,
  backupLogFiles,
  logMediaErrorEvent,
  formatTable,
} from "./reporter.js";
import {
  analyzeTicketDisks,
  type StorageConfig,
  type RebuildRecord,
  type AnalyzeState,
} from "./analyzer.js";

export interface ParseSummary {
  processedCount: number;
  unprocessedCount: number;
  processMoreCount: number;
  totalFailCases: number;
  beforeErr: number;
  afterErr: number;
  failButNotFound: number;
  analysisButNotFail: number;
  totalQmsTickets: number;
}

function getOfficeID(filePath: string): string {
  const pattern = /[A-Za-z]+-\d+/;
  // 由最深層目錄往淺層找，且排除檔名本身：
  // 原版（LogParse.ps1 Get-OfficeID）由左至右扫全路徑，祖先目錄若恰好含同形碼
  // （例如 share 名或部門資料夾）會先於真正的 office 資料夾被擷取；
  // 深層優先在一般佈局下結果相同，僅在祖先干擾時才與原版不同（那正是原版會錯的情況）
  const segments = filePath.split(/[/\\]+/).filter(Boolean);
  for (let i = segments.length - 2; i >= 0; i--) { // -1 排除檔名段
    const m = segments[i].match(pattern);
    if (m) return m[0];
  }
  return "XXX-Unknow";
}

async function getDiskMap(configPath: string): Promise<StorageConfig | null> {
  let content: string;
  try {
    content = await fs.readFile(configPath, "utf8");
    if (!content.trim()) return null;
  } catch {
    return null;
  }

  const modelParts = content.split("Array");
  const modelName = modelParts[0]?.trim() ?? "Unknown";

  const maxRespTime = content.match(/Maximum Drive Response Timeout:\s+(?<Value>\S+)/)?.groups?.Value ?? "N/A";
  const maxTag = content.match(/Maximum Tag Count:\s+(?<Value>\S+)/)?.groups?.Value ?? "8";
  const maxIOTimeout = content.match(/Disk I\/O Timeout\(Sec\):\s+(?<Value>\S+)/)?.groups?.Value ?? "30";

  const diskList = new Array<DiskInfo>();
  const diskBlocks = content.split(/(?=#?Slot)/);

  for (const block of diskBlocks) {
    const idMatch = block.match(/SCSI ID:\s+(?<ID>\d+)/);
    if (idMatch?.groups?.ID) {
      const id = Number(idMatch.groups.ID);
      const ldid = block.match(/LD:\s+(?<LDID>[0-9A-Fa-f]+)/)?.groups?.LDID ?? "N/A";
      const vendor = block.match(/Vender and Product ID:\s+(?<V>.*)/)?.groups?.V.trim() ?? "N/A";
      const rev = block.match(/Revision Number:\s+(?<R>\S+)/)?.groups?.R ?? "N/A";
      const sn = block.match(/Serial Number:\s+(?<S>\S+)/)?.groups?.S ?? "N/A";
      const capStr = block.match(/Disk Capacity \(blocks\):\s+(?<C>\d+)/)?.groups?.C ?? "0";
      const sizeGB = Math.round(((Number(capStr) * 512) / 1024 ** 3) * 100) / 100;

      diskList.push({
        ID: id,
        LDID: ldid,
        VendorProduct: vendor,
        Revision: rev,
        SerialNumber: sn,
        SizeGB: sizeGB,
        Failure: 0,
        FailureReason: -1,
        numOfBadSector: 0,
        IgnorenumOfBadSector: 0,
        Elapsed: 0,
        AdjElapsed: 0,
      });
    }
  }

  diskList.sort((a, b) => a.ID - b.ID);
  return { Model: modelName, MaxRespTime: maxRespTime, MaxTag: maxTag, MaxIOTimeout: maxIOTimeout, DiskList: diskList };
}

function buildParseLog(mediaLines: Array<string>, issueTimestamp: Date): Array<ParsedMediaLog> {
  const result = new Array<ParsedMediaLog>();
  let prevFoundTime: Date | null = null;
  const maxMs = CONFIG.minAnalysisDaysBeforeIssued * 24 * 60 * 60 * 1000;

  for (const line of mediaLines) {
    const idMatch = line.match(REGEX.scsiId);
    const foundTime = parseLogDateTime(line);
    if (!idMatch?.groups?.ID || !foundTime) continue;
    if (issueTimestamp.getTime() - foundTime.getTime() > maxMs) continue;

    const foundID = Number(idMatch.groups.ID);
    const hexMatch = line.match(REGEX.sectorHex);
    const foundSector = hexMatch?.groups?.Hex ? BigInt("0x" + hexMatch.groups.Hex) : 0n;
    const elapsedMatch = line.match(REGEX.elapsedSec);
    const elapsed = elapsedMatch?.groups?.Sec ? Number(elapsedMatch.groups.Sec) : 0;

    let adjElapsed = elapsed;
    if (prevFoundTime) {
      const diffSec = Math.floor((foundTime.getTime() - prevFoundTime.getTime()) / 1000);
      if (diffSec < elapsed) adjElapsed = diffSec;
    }

    result.push({
      ID: foundID,
      SectorDec: foundSector,
      SectorHex: "0x" + foundSector.toString(16).toUpperCase(),
      GBZone: Number(foundSector / CONFIG.sectorsPerGB),
      Time: foundTime,
      Elapsed: elapsed,
      RawLine: line,
      AdjElapsed: adjElapsed,
    });
    prevFoundTime = foundTime;
  }
  return result;
}

function createGroupEntry(entries: Array<ParsedMediaLog>, spend: number): MediaErrorGroupReport {
  const bySector = entries.slice().sort((a, b) => (a.SectorDec < b.SectorDec ? -1 : a.SectorDec > b.SectorDec ? 1 : 0));
  const byTime = entries.slice().sort((a, b) => a.Time.getTime() - b.Time.getTime());
  const minSector = bySector[0].SectorDec;
  const startTime = byTime[0].Time;
  const endTime = byTime[byTime.length - 1].Time;
  const durationMins = Math.round(((endTime.getTime() - startTime.getTime()) / 60000) * 10) / 10;

  return {
    DriveID: entries[0].ID,
    StartSector: "0x" + minSector.toString(16).toUpperCase(),
    SectorDec: minSector,
    GB_Zone: "GB_" + entries[0].GBZone,
    StartGB: entries[0].GBZone,
    ErrorCount: entries.length,
    StartTime: startTime,
    EndTime: endTime,
    Elapsed: spend / entries.length,
    Duration: durationMins + " mins",
  };
}

function splitMediaErrorGroup(logsObj: Array<ParsedMediaLog>, sortByTimeFirst: boolean): Array<MediaErrorGroupReport> {
  const groups = new Map<string, Array<ParsedMediaLog>>();
  for (const item of logsObj) {
    const key = item.ID + "_" + item.GBZone;
    const list = groups.get(key) ?? new Array<ParsedMediaLog>();
    list.push(item);
    groups.set(key, list);
  }

  const report = new Array<MediaErrorGroupReport>();
  const thresholdMs = CONFIG.minThresholdMinutes * 60 * 1000;

  for (const group of groups.values()) {
    const sorted = group.slice().sort((a, b) =>
      sortByTimeFirst
        ? a.Time.getTime() - b.Time.getTime() || a.GBZone - b.GBZone
        : a.GBZone - b.GBZone || a.Time.getTime() - b.Time.getTime()
    );

    let currentEntries = new Array<ParsedMediaLog>();
    let lastTime: Date | null = null;
    let elapsed = 0;

    for (const entry of sorted) {
      if (lastTime && Math.abs(entry.Time.getTime() - lastTime.getTime()) > thresholdMs) {
        report.push(createGroupEntry(currentEntries, elapsed));
        currentEntries = new Array<ParsedMediaLog>();
        lastTime = entry.Time;
        elapsed = entry.Elapsed;
      } else {
        elapsed += entry.Elapsed;
      }
      currentEntries.push(entry);
      if (!lastTime) lastTime = entry.Time;
    }

    if (currentEntries.length > 0) {
      report.push(createGroupEntry(currentEntries, elapsed));
    }
  }
  return report;
}

/** 逐檔輸出清單：由 parseLogs 建立、傳入 processOneEvtFile 累積 */
interface ProcessLists {
  summaryList: Array<string>;
  summary1List: Array<string>;
  processFileList: Array<string>;
  unprocessFileList: Array<string>;
  processMoreFileList: Array<string>;
}

/**
 * 處理單一 evt 檔（原 parseLogs 迴圈主體）。
 * 例外會往外拋，由 parseLogs 的呼叫端捕捉並記入 error.log，
 * 避免單一檔案失敗（網路磁機中斷、檔案被鎖等）中斷整批分析與總結報表。
 */
async function processOneEvtFile(
  rawEvtPath: string,
  outDir: string,
  state: AnalyzeState,
  lists: ProcessLists
): Promise<void> {
  const { summaryList, summary1List, processFileList, unprocessFileList, processMoreFileList } = lists;

  let evtPath = rawEvtPath;
  try {
    await fs.access(evtPath);
  } catch {
    // 原版僅 Write-Warning；補進 error.log 避免無聲略過、無法對帳
    state.errorLogList.push("[略過] 檔案不存在或無法存取: " + rawEvtPath);
    return;
  }

  const fileInfo = path.parse(evtPath);
  const origStat = await fs.stat(evtPath);
  const officeID = getOfficeID(evtPath);
  const idPart = fileInfo.name.split(".")[0];

  if (CONFIG.useDebLog) {
    const fullPath = path.join(fileInfo.dir, idPart + ".evt+deb.0.5.full.txt");
    try {
      await fs.access(fullPath);
      evtPath = fullPath;
    } catch {
      // 維持原 evtPath
    }
  }

  const evtContent = await fs.readFile(evtPath, "utf8");
  const evtLines = evtContent.split(/\r?\n/);
  const mediaErrMatches = evtLines.filter((l) => REGEX.mediaErrorCol7.test(l));

  if (mediaErrMatches.length < CONFIG.minMatchCount) {
    if (mediaErrMatches.length > 0) {
      state.logList.push("[跳過] 檔案: " + evtPath + " (僅 " + mediaErrMatches.length + " 筆，未達門檻)");
    }
    unprocessFileList.push(evtPath);
    return;
  }

  let configFilePath = path.join(fileInfo.dir, idPart + "_Conf.txt");
  try {
    await fs.access(configFilePath);
  } catch {
    configFilePath = path.join(fileInfo.dir, "config.txt");
    try {
      await fs.access(configFilePath);
    } catch {
      state.errorLogList.push("找不到檔案: " + configFilePath);
      unprocessFileList.push(evtPath);
      return;
    }
  }

  // 同一張 ticket 可能有多份 log：兩個 DB 都要檢查，
  // 否則第一次分析無失效硬碟（只進 analysisQMSTicketDB）時，後續 log 會重複分析並產生重複列
  const isDuplicateTicket = (t: TicketInfo) => t.QMS === officeID && t.SN === idPart;
  if (state.allQMSTicketDB.some(isDuplicateTicket) || state.analysisQMSTicketDB.some(isDuplicateTicket)) {
    state.errorLogList.push("忽略檔案: " + configFilePath + ", " + officeID + " 已分析");
    unprocessFileList.push(evtPath);
    return;
  }

  const qmsIssueTime = origStat.birthtime.getTime() > 0 ? origStat.birthtime : origStat.mtime;
  const timestamp = formatTimestamp(qmsIssueTime);
  const logDirection = path.dirname(evtPath);

  const thisTicket: TicketInfo = {
    ModelName: "0",
    QMS: officeID,
    SN: idPart,
    reportTime: timestamp,
    LogLocation: logDirection,
    MaxRespTime: "0",
    MaxTag: "0",
    MaxIOTimeout: "0",
    numOfFailDrv: 0,
    numOfFailDrvBeforeErr: 0,
    numOfFailDrvAfterErr: 0,
    numOfFaidDrvNotFound: 0,
    numOfDrvNotFailed: 0,
    DiskList: new Array<DiskInfo>(),
  };

  processFileList.push(evtPath);
  const storageConfig = await getDiskMap(configFilePath);
  const diskMap = new Map<number, string>();

  if (storageConfig) {
    thisTicket.ModelName = storageConfig.Model;
    thisTicket.MaxRespTime = storageConfig.MaxRespTime;
    thisTicket.MaxTag = storageConfig.MaxTag;
    thisTicket.MaxIOTimeout = storageConfig.MaxIOTimeout;
    for (const item of storageConfig.DiskList) {
      diskMap.set(
        item.ID,
        "SCSI ID:" + item.ID + " " + item.VendorProduct + " REV:" + item.Revision + " (SN:" + item.SerialNumber + ") (Capacity:" + item.SizeGB + " GB)"
      );
    }
  }
  summaryList.push(evtPath + " : " + mediaErrMatches[0].trim());
  const parsedLogsObj = buildParseLog(mediaErrMatches, qmsIssueTime);
  const finalReport = splitMediaErrorGroup(parsedLogsObj, false);
  const analysisReport = splitMediaErrorGroup(parsedLogsObj, true);
  const sortedFinalReport = finalReport.slice().sort(
    (a, b) => a.DriveID - b.DriveID || (a.SectorDec < b.SectorDec ? -1 : a.SectorDec > b.SectorDec ? 1 : 0)
  );
  const sortedFinalAnalysisReport = analysisReport.slice().sort(
    (a, b) => a.DriveID - b.DriveID || a.StartTime.getTime() - b.StartTime.getTime()
  );
  const drvFailedMatches = evtLines.filter((l) => REGEX.pattern1Col7.test(l));
  const subOutDir =
    drvFailedMatches.length === 0 ? path.join(outDir, "NoDrvFail", officeID) : path.join(outDir, officeID);
  await fs.mkdir(subOutDir, { recursive: true });
  await fs.copyFile(configFilePath, path.join(subOutDir, idPart + "config" + timestamp + ".txt"));
  const debList = new Array<string>();
  const debPath = path.join(fileInfo.dir, idPart + ".deb.0.5.full.txt");
  try {
    const debContent = await fs.readFile(debPath, "utf8");
    for (const line of debContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && REGEX.debKeyword.test(trimmed)) {
        debList.push(trimmed);
      }
    }
  } catch {
    // 無 deb 檔
  }
  const maxAnalysisMs = CONFIG.minAnalysisDaysBeforeIssued * 24 * 60 * 60 * 1000;
  const drvErrMatches = evtLines.filter((l) => {
    if (!REGEX.drvErrCol7.test(l)) return false;
    const dt = parseLogDateTime(l);
    return dt !== null && qmsIssueTime.getTime() - dt.getTime() < maxAnalysisMs;
  });
  if (drvErrMatches.length === 0) {
    // 對齊原版 LogParse.ps1 L700-713 的刻意修正：有 media error 但無 drive fail 事件
    // （例如 drive 還沒失效）是正常情況，不可 return，否則這類 HDD 不會有任何記錄；
    // 往下跑時 Get-Drive-Failure-Event 回傳 null，自然走非 drive fail 分支，
    // media error 報告仍會寫進 NoDrvFail 資料夾並計入 analysisQMSTicketDB
    state.logList.push("[僅 media error] 檔案: " + evtPath + " (無 drive fail 事件，繼續記錄 media error 報告)");
  }
  const rebuildSeq = new Array<RebuildRecord>();
  for (const line of evtLines) {
    if (!REGEX.rebuildCol7.test(line)) continue;
    const dt = parseLogDateTime(line);
    if (!dt) continue;
    const startM = line.match(REGEX.rebuildStart);
    if (startM?.groups?.LD) {
      const ld = startM.groups.LD;
      const existing = rebuildSeq.find((r) => r.LDID === ld && r.EndTime === null);
      if (existing) {
        // 同 LD 在尚未收尾前又出現一次開始事件：目前行為是起點往後移（區間變窄）
        if (dt.getTime() !== existing.StartTime.getTime()) {
          state.errorLogList.push(
            officeID + ": LD " + ld + " rebuild 開始事件重複，StartTime 由 " +
              formatLogDateTime(existing.StartTime) + " 改為 " + formatLogDateTime(dt)
          );
        }
        existing.StartTime = dt;
      } else {
        rebuildSeq.push({ LDID: ld, StartTime: dt, EndTime: null });
      }
    } else {
      const cmpltM = line.match(REGEX.rebuildCmplt);
      if (cmpltM?.groups?.LD) {
        // RebuildRecord 一律與 StartTime 同時建立（見上方 push）， StartTime 不會為 null
        const existing = rebuildSeq.find(
          (r) => r.LDID === cmpltM.groups!.LD && r.EndTime === null
        );
        if (existing) existing.EndTime = dt;
        else {
          // 孤立完成事件：開始事件落在日誌範圍外或被過濾掉，該段重建期間對判定不可見
          state.errorLogList.push(
            officeID + ": LD " + cmpltM.groups.LD + " rebuild 完成事件找不到對應的開始事件（起點可能在日誌範圍外）: " +
              formatLogDateTime(dt)
          );
        }
      }
    }
  }
  const { doMore, supportElapsed } = analyzeTicketDisks({
    officeID,
    idPart,
    qmsIssueTime,
    thisTicket,
    storageConfig,
    diskMap,
    sortedFinalAnalysisReport,
    drvErrMatches,
    debList,
    rebuildSeq,
    state,
  });
  const baseName = fileInfo.name;
  const mediaErrOutPath = path.join(subOutDir, baseName + "_" + timestamp + "_mediaerror.txt");
  const reportSections = [
    "=== Disk Media Error Analysis Report (Grouped by ID) ===\r\nGenerated on: " + new Date() + "\r\nIssued on: " + qmsIssueTime + "\r\n",
    formatTable(parsedLogsObj, ["ID", "SectorHex", "GBZone", "Time", "Elapsed", "AdjElapsed"]),
    formatTable(sortedFinalReport, ["DriveID", "StartSector", "GB_Zone", "ErrorCount", "StartTime", "EndTime", "Duration", "Elapsed"]),
    formatTable(sortedFinalAnalysisReport, ["DriveID", "StartSector", "GB_Zone", "ErrorCount", "StartTime", "EndTime", "Duration", "Elapsed"]),
  ].filter(Boolean);
  await fs.writeFile(mediaErrOutPath, reportSections.join("\r\n\r\n") + "\r\n", "utf8");
  if (supportElapsed && storageConfig) {
    await logMediaErrorEvent(officeID, parsedLogsObj, storageConfig.DiskList, path.join(outDir, CONFIG.mediaErrorSummaryFile));
  }
  const csvPath = path.join(subOutDir, "Disk_Error_Report_" + baseName + "_" + timestamp + ".csv");
  const csvCols: Array<keyof MediaErrorGroupReport> = [
    "DriveID", "StartSector", "GB_Zone", "ErrorCount", "StartTime", "EndTime", "Duration", "Elapsed",
  ];
  const csvBody = [
    csvCols.join(","),
    ...sortedFinalReport.map((r) =>
      csvCols.map((c) => '"' + (r[c] instanceof Date ? (r[c] as Date).toISOString() : String(r[c])) + '"').join(",")
    ),
  ].join("\r\n");
  await fs.writeFile(csvPath, "\uFEFF" + csvBody, "utf8");
  if (drvFailedMatches.length > 0) {
    const evtFiltered = evtLines
      .map((l) => l.trim())
      .filter((l) => {
        if (!l) return false;
        const cols = l.split(/\s+/);
        return cols.length >= 7 && REGEX.pattern2Col7.test(" " + l);
      });
    if (evtFiltered.length > 0) {
      summary1List.push(evtPath + " : " + mediaErrMatches[0].trim());
      const merged = evtFiltered.concat(debList).sort((a, b) => {
        const ta = parseLogDateTime(a)?.getTime() ?? 0;
        const tb = parseLogDateTime(b)?.getTime() ?? 0;
        return ta - tb;
      });
      await fs.writeFile(path.join(subOutDir, baseName + "_" + timestamp + "_error.txt"), merged.join("\r\n") + "\r\n", "utf8");
      if (CONFIG.backupLogFile) {
        await backupLogFiles(fileInfo.dir, idPart, timestamp, subOutDir);
      }
    }
  }
  if (doMore) processMoreFileList.push(evtPath);
}

export async function parseLogs(inputFile: string, outDir: string): Promise<ParseSummary> {
  const rawListContent = await fs.readFile(inputFile, "utf8");
  const filePaths = rawListContent
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const summaryList = new Array<string>();
  const summary1List = new Array<string>();
  const processFileList = new Array<string>();
  const unprocessFileList = new Array<string>();
  const processMoreFileList = new Array<string>();

  const lists: ProcessLists = { summaryList, summary1List, processFileList, unprocessFileList, processMoreFileList };

  const state: AnalyzeState = {
    allQMSTicketDB: new Array<TicketInfo>(),
    analysisQMSTicketDB: new Array<TicketInfo>(),
    errorLogList: new Array<string>(),
    logList: new Array<string>(),
    analysisResultList: new Array<string>(),
    analysisDisks: new Array<{ Vendor: string; Model: string; Count: number }>(),
    numOfDrvFailCase: 0,
    numOfFailDrvBeforeErr: 0,
    numOfFailDrvAfterErr: 0,
    totalFailButNotFound: 0,
    totalAnalysisButNotFail: 0,
  };

  for (const rawEvtPath of filePaths) {
    try {
      await processOneEvtFile(rawEvtPath, outDir, state, lists);
    } catch (err) {
      // 單一檔案失敗不中斷整批：記入 error.log 後繼續處理下一檔
      state.errorLogList.push("[例外] 處理失敗: " + rawEvtPath + " - " + (err instanceof Error ? err.message : String(err)));
    }
  }

  // 輸出總結報告
  if (summaryList.length > 0) {
    await fs.writeFile(path.join(outDir, CONFIG.resultFile), summaryList.join("\r\n") + "\r\n", "utf8");
    if (summary1List.length > 0) {
      await fs.writeFile(path.join(outDir, CONFIG.resultFile1), summary1List.join("\r\n") + "\r\n", "utf8");
    }
  }
  if (state.logList.length > 0) {
    await fs.writeFile(path.join(outDir, CONFIG.logFile), state.logList.join("\r\n") + "\r\n", "utf8");
  }
  if (state.errorLogList.length > 0) {
    await fs.writeFile(path.join(outDir, CONFIG.errorLogFile), state.errorLogList.join("\r\n") + "\r\n", "utf8");
  }
  if (state.analysisResultList.length > 0) {
    state.analysisResultList.push(
      "Total case: " + state.numOfDrvFailCase + ", Failed Drive before errors: " + state.numOfFailDrvBeforeErr + ", Failed Drive after errors: " + state.numOfFailDrvAfterErr
    );
    await fs.writeFile(path.join(outDir, CONFIG.analysisFile + ".txt"), state.analysisResultList.join("\r\n") + "\r\n", "utf8");
    const sumLines: string[] = [
      "============================================================",
      "QMS        SN     numOfFailDrv numOfFailDrvBeforeErr numOfFailDrvAfterErr numOfFaidDrvNotFound     numOfDrvNotFailed",
      "---        --     ------------ --------------------- -------------------- --------------------",
    ];
    let numOfDisk = 0;
    let numOfBefore = 0;
    let numOfAfter = 0;
    let numOfNotFound = 0;
    let numOfNotFailed = 0;
    for (const ticket of state.allQMSTicketDB) {
      if (searchTicketMap(state.allQMSTicketDB, ticket) <= 0) {
        sumLines.push(
          ticket.QMS + " " + ticket.SN + "        " + ticket.numOfFailDrv + "               " + ticket.numOfFailDrvBeforeErr + "                " + ticket.numOfFailDrvAfterErr + "                           " + ticket.numOfFaidDrvNotFound + "                 " + ticket.numOfDrvNotFailed
        );
        numOfDisk += ticket.numOfFailDrv;
        numOfBefore += ticket.numOfFailDrvBeforeErr;
        numOfAfter += ticket.numOfFailDrvAfterErr;
        numOfNotFound += ticket.numOfFaidDrvNotFound;
        numOfNotFailed += ticket.numOfDrvNotFailed;
      }
    }
    sumLines.push("---        --     ------------ --------------------- --------------------");
    sumLines.push(
      "     " + state.allQMSTicketDB.length + "                    " + numOfDisk + "               " + numOfBefore + "                " + numOfAfter + "                           " + numOfNotFound + "                        " + numOfNotFailed
    );
    await fs.writeFile(path.join(outDir, CONFIG.summaryFile + ".txt"), sumLines.join("\r\n") + "\r\n", "utf8");
    // Summary1.txt：失效 ticket 明細 + 失效硬碟型號統計（對應原版 LogParse.ps1 L1366-1370，移植時遺漏）
    const summary1Sections: Array<string> = [];
    if (state.allQMSTicketDB.length > 0) {
      summary1Sections.push(
        "=== All QMS Ticket DB ===\r\n" +
          formatTable(
            state.allQMSTicketDB,
            ["QMS", "SN", "ModelName", "numOfFailDrv", "numOfFailDrvBeforeErr", "numOfFailDrvAfterErr", "numOfFaidDrvNotFound", "numOfDrvNotFailed"]
          )
      );
    }
    if (state.analysisDisks.length > 0) {
      summary1Sections.push("=== Failed Disk Models ===\r\n" + formatTable(state.analysisDisks, ["Vendor", "Model", "Count"]));
    }
    if (summary1Sections.length > 0) {
      await fs.writeFile(path.join(outDir, CONFIG.summaryFile + "1.txt"), summary1Sections.join("\r\n\r\n") + "\r\n", "utf8");
    }
    await writeTicketSummary(CONFIG.summaryFile, outDir, state.allQMSTicketDB);
    await writeTicketSummary(CONFIG.summaryFile + "_unfailure", outDir, state.analysisQMSTicketDB);
    await writeTicketSummaryReadme(outDir);
  }
  await fs.writeFile(path.join(outDir, "unprocessedfile.txt"), unprocessFileList.join("\r\n") + "\r\n", "utf8");
  await fs.writeFile(path.join(outDir, "processedfile.txt"), processFileList.join("\r\n") + "\r\n", "utf8");
  await fs.writeFile(path.join(outDir, "processmorefile.txt"), processMoreFileList.join("\r\n") + "\r\n", "utf8");
  return {
    processedCount: processFileList.length,
    unprocessedCount: unprocessFileList.length,
    processMoreCount: processMoreFileList.length,
    totalFailCases: state.numOfDrvFailCase,
    beforeErr: state.numOfFailDrvBeforeErr,
    afterErr: state.numOfFailDrvAfterErr,
    failButNotFound: state.totalFailButNotFound,
    analysisButNotFail: state.totalAnalysisButNotFail,
    totalQmsTickets: state.allQMSTicketDB.length,
  };
}