export const CONFIG = {
  // 輸出檔案名稱 (對應 LogParseCfg.ps1)
  resultFile: "Match_Result.txt",
  resultFile1: "All_Match_Result.txt",
  errorLogFile: "error.log",
  logFile: "LogParse.log",
  analysisFile: "AnalysisReport",
  summaryFile: "Summary",
  mediaErrorSummaryFile: "mediaerror_event.txt",

  // 門檻與時間參數
  minMatchCount: 20,              // 少於 20 行則忽略
  defMaxNumOfBadSector: 9,        // 大於 9 個區域(不含)判定為 BadSector 超標
  defMinNumOfBadSector: 1,        // 介於 1~9 個區域時檢查是否有其他 Drive Error
  backupLogFile: false,           // 是否備份原始 Log (對應 $BackupLogFile)
  useDebLog: true,                // 是否優先使用 .evt+deb.0.5.full.txt

  // 運算常數 (對應 MediaErrorPattern.ps1)
  sectorsPerGB: 2097152n,         // 1GB = 2097152 sectors (512-byte)
  weekThresholdDays: 7,           // Bad Sector 過期天數
  minThresholdMinutes: 10,        // 同一群 Bad Sector 最大間隔分鐘數
  ignoreErrorBeforeScan: false,   // 是否忽略 Drive Scan 之前的 Error
  minAnalysisDaysBeforeIssued: 180,

  // 搜尋設定 (對應 searchfile.ps1)
  targetFolder: "\\\\tsd-server\\RD-Share\\",
  fileNameSuffix: ".evt.0.5.full.txt",
  minSizeMB: 0,
  searchFolders: ["Japan-office", "Pan-asia-office", "CN", "EU", "USA_office"],

  // 輸出設定：未指定 outputDir 時的報表落點
  // （不用 process.cwd()，否則會跟著啟動 pi 的位置写進隨機目錄）
  outputFolder: "E:\\tmp\\LogAnalysis",
} as const;

export const ERROR_CODES = {
  IOTimeout: 1,
  SmartDetect: 2,
  DrvFailed: 3,
  MediaError: 10,
} as const;
