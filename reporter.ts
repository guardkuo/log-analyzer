import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as XLSX from "xlsx";
import { formatDateYYYYMMDD } from "./patterns.js";

export interface DiskInfo {
  ID: number;
  LDID: string;
  VendorProduct: string;
  Revision: string;
  SerialNumber: string;
  SizeGB: number;
  Failure: number;
  FailureReason: number;
  numOfBadSector: number;
  IgnorenumOfBadSector: number;
  Elapsed: number;
  AdjElapsed: number;
}

export interface TicketInfo {
  ModelName: string;
  QMS: string;
  SN: string;
  reportTime: string;
  LogLocation: string;
  MaxRespTime: string;
  MaxTag: string;
  MaxIOTimeout: string;
  numOfFailDrv: number;
  numOfFailDrvBeforeErr: number;
  numOfFailDrvAfterErr: number;
  numOfFaidDrvNotFound: number;
  numOfDrvNotFailed: number;
  DiskList: DiskInfo[];
}

export interface ParsedMediaLog {
  ID: number;
  SectorDec: bigint;
  SectorHex: string;
  GBZone: number;
  Time: Date;
  Elapsed: number;
  RawLine: string;
  AdjElapsed: number;
}

export interface MediaErrorGroupReport {
  DriveID: number;
  StartSector: string;
  SectorDec: bigint;
  GB_Zone: string;
  StartGB: number;
  ErrorCount: number;
  StartTime: Date;
  EndTime: Date;
  Elapsed: number;
  Duration: string;
}

const README_LINES = [
  "Failure",
  "1:Bad sectors的數量超過threshold",
  "2:Bad sectors的數量小於threshold, 但HDD有error",
  "0:Bad sectors的數量小於threshold, 而且HDD沒有error",
  "當Failure為1時, FailureReason可以判斷HDD error發生時間及型態",
  "FailureReason",
  "1: 第一個error是IO timeout, 而且時間早於Bad sectors的數量超過threshold",
  "2:\t第一個error是Smart Error, 而且時間早於Bad sectors的數量超過threshold",
  "3:\t第一個error是Drive Fail, 而且時間早於Bad sectors的數量超過threshold",
  "4:\t第一個error是LUN reset, 而且時間早於Bad sectors的數量超過threshold",
  "5:\t第一個error是IO high latency, 而且時間早於Bad sectors的數量超過threshold",
  "6:\t第一個error是Target reset, 而且時間早於Bad sectors的數量超過threshold",
  "10: Bad sectors的數量超過threshold, 而且早於所有的 error",
  "當Failure為2時, FailureReason可以判斷HDD error發生的型態",
  "FailureReason",
  "1: IO timeout",
  "2:\tSMART Error",
  "3:\tIO Error",
  "4:\tHW error",
  "-2: Others, need more analysis",
];

function escapeCsvCell(val: unknown): string {
  const str = val === null || val === undefined ? "" : String(val);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function searchTicketMap(ticketMap: TicketInfo[], ticket: TicketInfo): number {
  for (const item of ticketMap) {
    if (item === ticket) continue; // 排除自我比對，否則呼叫端的 <= 0 過濾永遠成立（去重失效）
    if (item.QMS === ticket.QMS && item.SN === ticket.SN) {
      return -1;
    } else if (
      item.SN === ticket.SN &&
      item.numOfFailDrv === ticket.numOfFailDrv &&
      item.numOfFailDrvBeforeErr === ticket.numOfFailDrvBeforeErr &&
      item.numOfFailDrvAfterErr === ticket.numOfFailDrvAfterErr &&
      item.numOfFaidDrvNotFound === ticket.numOfFaidDrvNotFound &&
      item.numOfDrvNotFailed === ticket.numOfDrvNotFailed
    ) {
      return 1;
    }
  }
  return 0;
}

export async function writeTicketSummary(
  baseName: string,
  outDir: string,
  qmsDB: TicketInfo[]
): Promise<void> {
  const rows: Record<string, unknown>[] = [];

  for (const ticket of qmsDB) {
    const dup = searchTicketMap(qmsDB, ticket);
    if (dup <= 0) {
      for (const disk of ticket.DiskList) {
        rows.push({
          Model: ticket.ModelName,
          QMS: ticket.QMS,
          LogLocationText: ticket.LogLocation,
          ChassisSN: ticket.SN,
          MaxRespTime: ticket.MaxRespTime,
          MaxTag: ticket.MaxTag,
          MaxIOTimeout: ticket.MaxIOTimeout,
          Timestamp: ticket.reportTime,
          DiskID: disk.ID,
          LDID: disk.LDID,
          VendorProduct: disk.VendorProduct,
          Revision: disk.Revision,
          DiskSN: disk.SerialNumber,
          SizeGB: disk.SizeGB,
          Failure: disk.Failure,
          FailureReason: disk.FailureReason,
          numOfBadSector: disk.numOfBadSector,
          IgnorenumOfBadSector: disk.IgnorenumOfBadSector,
          Elapsed: disk.Elapsed,
        });
      }
    }
  }

  // 1. 輸出 CSV
  const csvHeaders = [
    "Model", "QMS", "ChassisSN", "MaxRespTime", "MaxTag", "MaxIOTimeout",
    "DiskID", "LDID", "VendorProduct", "Revision", "DiskSN", "SizeGB",
    "Failure", "FailureReason", "numOfBadSector", "IgnorenumOfBadSector",
    "LogLocation", "Elapsed", "Timestamp",
  ];
  const csvLines = [csvHeaders.join(",")];
  for (const r of rows) {
    // HYPERLINK 公式內的字串常數以 " 包圍，值內出現 " 必須加倍（公式層逸出），
    // 否則路徑/SN 含引號時公式破損；外層再經 escapeCsvCell 做 CSV 層逸出（雙重包圍是正確的）
    const escFormula = (v: unknown) => String(v ?? "").replace(/"/g, '""');
    const hyperlink = `=HYPERLINK("${escFormula(r.LogLocationText)}","${escFormula(r.QMS)}")`;
    const line = [
      r.Model, r.QMS, r.ChassisSN, r.MaxRespTime, r.MaxTag, r.MaxIOTimeout,
      r.DiskID, r.LDID, r.VendorProduct, r.Revision, r.DiskSN, r.SizeGB,
      r.Failure, r.FailureReason, r.numOfBadSector, r.IgnorenumOfBadSector,
      hyperlink, r.Elapsed, r.Timestamp,
    ].map(escapeCsvCell).join(",");
    csvLines.push(line);
  }
  await fs.writeFile(path.join(outDir, `${baseName}.csv`), "\uFEFF" + csvLines.join("\r\n"), "utf8");

  // 2. 輸出 Excel (.xlsx)
  const excelPath = path.join(outDir, `summary${formatDateYYYYMMDD()}.xlsx`);
  let wb: XLSX.WorkBook;
  try {
    const existingBuf = await fs.readFile(excelPath);
    wb = XLSX.read(existingBuf, { type: "buffer" });
  } catch {
    wb = XLSX.utils.book_new();
  }

  const excelHeaders = [
    "Model", "LogLocation", "ChassisSN", "MaxRespTime", "MaxTag", "MaxIOTimeout",
    "DiskID", "LDID", "VendorProduct", "Revision", "DiskSN", "SizeGB",
    "Failure", "FailureReason", "numOfBadSector", "IgnorenumOfBadSector",
    "Timestamp", "Elapsed",
  ];
  const aoa: unknown[][] = [excelHeaders];
  for (const r of rows) {
    aoa.push([
      r.Model, r.QMS, r.ChassisSN, r.MaxRespTime, r.MaxTag, r.MaxIOTimeout,
      r.DiskID, r.LDID, r.VendorProduct, r.Revision, r.DiskSN, r.SizeGB,
      r.Failure, r.FailureReason, r.numOfBadSector, r.IgnorenumOfBadSector,
      r.Timestamp, r.Elapsed,
    ]);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  // 設定超連結與欄寬
  rows.forEach((r, idx) => {
    const cellRef = XLSX.utils.encode_cell({ r: idx + 1, c: 1 });
    if (ws[cellRef]) {
      ws[cellRef].l = { Target: String(r.LogLocationText), Tooltip: String(r.QMS) };
    }
  });
  ws["!cols"] = excelHeaders.map((h) => ({ wch: Math.max(h.length + 4, 14) }));

  // 若已存在同名工作表則替換
  const existingIdx = wb.SheetNames.indexOf(baseName);
  if (existingIdx !== -1) {
    wb.SheetNames.splice(existingIdx, 1);
    delete wb.Sheets[baseName];
  }
  XLSX.utils.book_append_sheet(wb, ws, baseName);
  const outBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  await fs.writeFile(excelPath, outBuf);
}

export async function writeTicketSummaryReadme(outDir: string): Promise<void> {
  const excelPath = path.join(outDir, `summary${formatDateYYYYMMDD()}.xlsx`);
  let wb: XLSX.WorkBook;
  try {
    const existingBuf = await fs.readFile(excelPath);
    wb = XLSX.read(existingBuf, { type: "buffer" });
  } catch {
    wb = XLSX.utils.book_new();
  }

  const aoa = README_LINES.map((line) => [line]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 80 }];

  const existingIdx = wb.SheetNames.indexOf("Readme");
  if (existingIdx !== -1) {
    wb.SheetNames.splice(existingIdx, 1);
    delete wb.Sheets["Readme"];
  }
  XLSX.utils.book_append_sheet(wb, ws, "Readme");
  const outBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  await fs.writeFile(excelPath, outBuf);
}

export async function backupLogFiles(
  srcDir: string,
  serialNumber: string,
  timeStamp: string,
  outPutDir: string
): Promise<void> {
  const suffixes = [".deb.0.5.full.txt", ".evt.0.5.full.txt", ".evt+deb.0.5.full.txt"];
  for (const suffix of suffixes) {
    const srcFileName = `${serialNumber}${suffix}`;
    const srcPath = path.join(srcDir, srcFileName);
    try {
      await fs.access(srcPath);
      const baseName = path.parse(srcPath).name;
      await fs.copyFile(srcPath, path.join(outPutDir, `${baseName}_${timeStamp}.txt`));
    } catch {
      // 檔案不存在則跳過
    }
  }
}

export async function logMediaErrorEvent(
  qms: string,
  mediaErrorEvent: ParsedMediaLog[],
  diskList: DiskInfo[],
  outFile: string
): Promise<void> {
  const seenIds = new Set<number>();
  const lines: string[] = [
    "Ticket\tID\tVendorProduct\tRevision\tDiskSN",
  ];

  for (const item of mediaErrorEvent) {
    if (!seenIds.has(item.ID)) {
      seenIds.add(item.ID);
      const disk = diskList.find((d) => d.ID === item.ID);
      if (disk) {
        lines.push(`${qms}\t${disk.ID}\t${disk.VendorProduct}\t${disk.Revision}\t${disk.SerialNumber}`);
      }
    }
  }

  lines.push("");
  lines.push("ID\tSectorHex\tGBZone\tTime\tElapsed\tAdjElapsed");
  for (const ev of mediaErrorEvent) {
    lines.push(`${ev.ID}\t${ev.SectorHex}\t${ev.GBZone}\t${ev.Time.toISOString()}\t${ev.Elapsed}\t${ev.AdjElapsed}`);
  }
  lines.push("");

  await fs.appendFile(outFile, lines.join("\r\n") + "\r\n", "utf8");
}

export function formatTable<T extends object>(rows: T[], cols: (keyof T)[]): string {
  if (rows.length === 0) return "";
  const strRows = rows.map((r) =>
    cols.map((c) => {
      const val = r[c];
      return val instanceof Date ? val.toLocaleString("sv-SE") : String(val ?? "");
    })
  );
  const widths = cols.map((c, idx) =>
    Math.max(String(c).length, ...strRows.map((sr) => sr[idx].length))
  );
  const header = cols.map((c, i) => String(c).padEnd(widths[i])).join("  ");
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  const body = strRows.map((sr) => sr.map((cell, i) => cell.padEnd(widths[i])).join("  ")).join("\r\n");
  return `${header}\r\n${sep}\r\n${body}`;
}
